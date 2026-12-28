import { LayoutDoc, MAX_SEATS, type LayoutElement, type SeatAttrs } from "./model.js";

export interface LayoutIssue {
  code: "INVALID_SHAPE" | "DUPLICATE_ID" | "DUPLICATE_LABEL" | "TOO_MANY_SEATS" | "EMPTY";
  message: string;
  /** Element/row/seat ids the builder should highlight (Req 2.1.6). */
  ids: string[];
  path?: string;
}

export interface LayoutStats {
  sections: number;
  tables: number;
  gaZones: number;
  seats: number;
  sellableSeats: number;
  accessibleSeats: number;
  killedSeats: number;
  gaCapacity: number;
  /** Seats + GA capacity. */
  totalCapacity: number;
}

export interface ValidationResult {
  ok: boolean;
  doc?: LayoutDoc;
  issues: LayoutIssue[];
  stats?: LayoutStats;
}

function dupes<T>(items: T[], key: (t: T) => string, id: (t: T) => string): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const it of items) {
    const k = key(it).toLowerCase();
    m.set(k, [...(m.get(k) ?? []), id(it)]);
  }
  return new Map([...m].filter(([, v]) => v.length > 1));
}

/** Shape check + label rules + capacity. Pure; used by the builder live and by the API on save. */
export function validateLayout(input: unknown): ValidationResult {
  const parsed = LayoutDoc.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.slice(0, 50).map((i) => ({
        code: "INVALID_SHAPE" as const,
        message: i.message,
        ids: [],
        path: i.path.join("."),
      })),
    };
  }
  const doc = parsed.data;
  const issues: LayoutIssue[] = [];

  // Every id unique across the whole doc.
  const allIds: string[] = [];
  for (const el of doc.elements) {
    allIds.push(el.id);
    if (el.type === "section")
      for (const r of el.rows) allIds.push(r.id, ...r.seats.map((s) => s.id));
    if (el.type === "table") allIds.push(...el.seats.map((s) => s.id));
  }
  const idSeen = new Set<string>();
  const idDupes = new Set<string>();
  for (const id of allIds) (idSeen.has(id) ? idDupes : idSeen).add(id);
  if (idDupes.size > 0)
    issues.push({ code: "DUPLICATE_ID", message: "Ids must be unique", ids: [...idDupes] });

  // Section and table labels are unique among sellable containers.
  const containers = doc.elements.filter(
    (e): e is Extract<LayoutElement, { type: "section" | "table" | "ga_zone" }> =>
      e.type === "section" || e.type === "table" || e.type === "ga_zone",
  );
  for (const [label, ids] of dupes(
    containers,
    (e) => `${e.type}:${e.label}`,
    (e) => e.id,
  )) {
    issues.push({
      code: "DUPLICATE_LABEL",
      message: `Two areas share the label ${label.split(":")[1]}`,
      ids,
    });
  }

  for (const el of doc.elements) {
    if (el.type === "section") {
      for (const [label, ids] of dupes(
        el.rows,
        (r) => r.label,
        (r) => r.id,
      )) {
        issues.push({
          code: "DUPLICATE_LABEL",
          message: `Section ${el.label} has row ${label.toUpperCase()} twice`,
          ids,
        });
      }
      for (const r of el.rows) {
        for (const [label, ids] of dupes(
          r.seats,
          (s) => s.label,
          (s) => s.id,
        )) {
          issues.push({
            code: "DUPLICATE_LABEL",
            message: `Seat ${el.label} ${r.label}-${label} appears twice`,
            ids,
          });
        }
      }
    }
    if (el.type === "table") {
      for (const [label, ids] of dupes(
        el.seats,
        (s) => s.label,
        (s) => s.id,
      )) {
        issues.push({
          code: "DUPLICATE_LABEL",
          message: `Table ${el.label} has seat ${label} twice`,
          ids,
        });
      }
    }
  }

  const stats = layoutStats(doc);
  if (stats.seats > MAX_SEATS) {
    issues.push({
      code: "TOO_MANY_SEATS",
      message: `Layouts are limited to ${MAX_SEATS} seats`,
      ids: [],
    });
  }
  if (stats.totalCapacity === 0) {
    issues.push({
      code: "EMPTY",
      message: "Add at least one seat, table or standing zone",
      ids: [],
    });
  }
  return { ok: issues.length === 0, doc, issues, stats };
}

export function layoutStats(doc: LayoutDoc): LayoutStats {
  const s: LayoutStats = {
    sections: 0,
    tables: 0,
    gaZones: 0,
    seats: 0,
    sellableSeats: 0,
    accessibleSeats: 0,
    killedSeats: 0,
    gaCapacity: 0,
    totalCapacity: 0,
  };
  const countSeat = (a?: SeatAttrs) => {
    s.seats += 1;
    if (a?.killed) s.killedSeats += 1;
    else s.sellableSeats += 1;
    if (a?.accessible && !a.killed) s.accessibleSeats += 1;
  };
  for (const el of doc.elements) {
    if (el.type === "section") {
      s.sections += 1;
      for (const r of el.rows) for (const seat of r.seats) countSeat(seat.attrs);
    } else if (el.type === "table") {
      s.tables += 1;
      for (const seat of el.seats) countSeat(seat.attrs);
    } else if (el.type === "ga_zone") {
      s.gaZones += 1;
      s.gaCapacity += el.capacity;
    }
  }
  s.totalCapacity = s.sellableSeats + s.gaCapacity;
  return s;
}

/** One sellable unit, with a stable key used for event inventory (Wave 1.4.1). */
export interface InventoryItem {
  key: string; // e.g. "sec:Block A|row:C|seat:12"
  kind: "seat" | "table_seat" | "ga";
  containerId: string;
  containerLabel: string;
  rowLabel?: string;
  seatLabel?: string;
  attrs?: SeatAttrs;
  capacity?: number;
}

export function expandInventory(doc: LayoutDoc): InventoryItem[] {
  const out: InventoryItem[] = [];
  for (const el of doc.elements) {
    if (el.type === "section") {
      for (const r of el.rows) {
        for (const seat of r.seats) {
          if (seat.attrs?.killed) continue;
          out.push({
            key: `sec:${el.label}|row:${r.label}|seat:${seat.label}`,
            kind: "seat",
            containerId: el.id,
            containerLabel: el.label,
            rowLabel: r.label,
            seatLabel: seat.label,
            ...(seat.attrs ? { attrs: seat.attrs } : {}),
          });
        }
      }
    } else if (el.type === "table") {
      for (const seat of el.seats) {
        if (seat.attrs?.killed) continue;
        out.push({
          key: `tbl:${el.label}|seat:${seat.label}`,
          kind: "table_seat",
          containerId: el.id,
          containerLabel: el.label,
          seatLabel: seat.label,
          ...(seat.attrs ? { attrs: seat.attrs } : {}),
        });
      }
    } else if (el.type === "ga_zone") {
      out.push({
        key: `ga:${el.label}`,
        kind: "ga",
        containerId: el.id,
        containerLabel: el.label,
        capacity: el.capacity,
      });
    }
  }
  return out;
}

/** Screen-reader friendly list of the map (Req 7.3.5): areas → rows → seats with features. */
export interface AccessibleArea {
  label: string;
  kind: "section" | "table" | "standing";
  rows: { label: string | null; seats: { label: string; features: string[] }[] }[];
  capacity?: number;
}

export function toAccessibleList(doc: LayoutDoc): AccessibleArea[] {
  const features = (a?: SeatAttrs) =>
    [
      a?.accessible && "wheelchair accessible",
      a?.companion && "companion seat",
      a?.restrictedView && "restricted view",
      a?.obstructed && "obstructed view",
    ].filter((x): x is string => Boolean(x));
  const natural = new Intl.Collator("en", { numeric: true });
  const areas: AccessibleArea[] = [];
  for (const el of doc.elements) {
    if (el.type === "section") {
      areas.push({
        label: el.label,
        kind: "section",
        rows: el.rows.map((r) => ({
          label: r.label,
          seats: r.seats
            .filter((s) => !s.attrs?.killed)
            .map((s) => ({ label: s.label, features: features(s.attrs) }))
            .sort((a, b) => natural.compare(a.label, b.label)),
        })),
      });
    } else if (el.type === "table") {
      areas.push({
        label: `Table ${el.label}`,
        kind: "table",
        rows: [
          {
            label: null,
            seats: el.seats
              .filter((s) => !s.attrs?.killed)
              .map((s) => ({ label: s.label, features: features(s.attrs) })),
          },
        ],
      });
    } else if (el.type === "ga_zone") {
      areas.push({ label: el.label, kind: "standing", rows: [], capacity: el.capacity });
    }
  }
  return areas.sort((a, b) => natural.compare(a.label, b.label));
}
