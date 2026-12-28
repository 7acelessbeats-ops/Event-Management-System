import type { Row, Seat, SectionEl, TableEl } from "./model.js";

/** Row and seat generators for the builder's "add block" and "add table" tools (Req 2.1.2). */

export type RowLabelStyle = "letters" | "numbers" | { prefix: string };
export type SeatNumbering = "ltr" | "rtl" | "odd_even" | "even_odd";

let counter = 0;
/** Short unique ids. The builder swaps in its own id source when needed. */
export function nextId(prefix: string): string {
  counter += 1;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}`;
}

/** A, B … Z, AA, AB … (spreadsheet style). */
export function letterLabel(i: number): string {
  let n = i + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function rowLabel(i: number, style: RowLabelStyle, skipI = true): string {
  if (style === "numbers") return String(i + 1);
  if (typeof style === "object") return `${style.prefix}${i + 1}`;
  if (!skipI) return letterLabel(i);
  // Theatres often skip "I" (looks like 1). Map index past it.
  let idx = -1;
  let found = -1;
  while (found < i) {
    idx += 1;
    if (letterLabel(idx) !== "I") found += 1;
  }
  return letterLabel(idx);
}

/**
 * Seat numbers for one row, left to right as drawn.
 * - ltr: 1..n   - rtl: n..1
 * - odd_even: odds from the centre out on the left, evens on the right (US theatre style),
 *   rendered left to right: …5 3 1 2 4 6…
 */
export function seatNumbers(n: number, style: SeatNumbering, start = 1): number[] {
  const seq = Array.from({ length: n }, (_, i) => start + i);
  if (style === "ltr") return seq;
  if (style === "rtl") return seq.reverse();
  const odds = seq.filter((x) => x % 2 === 1);
  const evens = seq.filter((x) => x % 2 === 0);
  const [left, right] = style === "odd_even" ? [odds, evens] : [evens, odds];
  return [...left.slice().reverse(), ...right];
}

export interface SectionSpec {
  label: string;
  x: number;
  y: number;
  rotation?: number;
  rows: number;
  /** Same count for every row, or one count per row. */
  seatsPerRow: number | number[];
  rowLabels?: RowLabelStyle;
  numbering?: SeatNumbering;
  startNumber?: number;
  seatSpacing?: number;
  rowSpacing?: number;
  /** Arc in degrees across the widest row (0 = straight). */
  curveDeg?: number;
  /** Centre shorter rows under the widest one. */
  centerRows?: boolean;
}

export function generateSection(spec: SectionSpec): SectionEl {
  const sp = spec.seatSpacing ?? 50;
  const rs = spec.rowSpacing ?? 60;
  const counts = Array.from({ length: spec.rows }, (_, i) =>
    Array.isArray(spec.seatsPerRow)
      ? (spec.seatsPerRow[i] ?? spec.seatsPerRow.at(-1) ?? 0)
      : spec.seatsPerRow,
  );
  const widest = Math.max(...counts, 1);
  const curve = ((spec.curveDeg ?? 0) * Math.PI) / 180;
  const radius = curve > 0 ? ((widest - 1) * sp) / curve : 0;

  const rows: Row[] = counts.map((count, ri) => {
    const nums = seatNumbers(count, spec.numbering ?? "ltr", spec.startNumber ?? 1);
    const offset = spec.centerRows === false ? 0 : ((widest - count) * sp) / 2;
    const seats: Seat[] = nums.map((num, si) => {
      let x = offset + si * sp;
      let y = ri * rs;
      if (radius > 0) {
        const r = radius + ri * rs;
        const centre = ((widest - 1) * sp) / 2;
        const theta = (x - centre) / radius;
        x = centre + r * Math.sin(theta);
        // Ends of each row bend toward the stage (stage is at -y), like a real auditorium.
        y = ri * rs - r * (1 - Math.cos(theta));
      }
      return { id: nextId("s"), label: String(num), x: round(x), y: round(y) };
    });
    return { id: nextId("r"), label: rowLabel(ri, spec.rowLabels ?? "letters"), seats };
  });

  return {
    id: nextId("sec"),
    type: "section",
    label: spec.label,
    x: spec.x,
    y: spec.y,
    rotation: spec.rotation ?? 0,
    rows,
  };
}

export interface TableSpec {
  label: string;
  x: number;
  y: number;
  seats: number;
  shape?: "round" | "rect";
  size?: number;
}

/** Gala/banquet table with seats around it, numbered clockwise from the top. */
export function generateTable(spec: TableSpec): TableEl {
  const size = spec.size ?? 180;
  const shape = spec.shape ?? "round";
  const r = size / 2 + 35;
  const seats: Seat[] = Array.from({ length: spec.seats }, (_, i) => {
    const a = (2 * Math.PI * i) / spec.seats - Math.PI / 2;
    return {
      id: nextId("s"),
      label: String(i + 1),
      x: round(Math.cos(a) * r),
      y: round(Math.sin(a) * r),
    };
  });
  return {
    id: nextId("tbl"),
    type: "table",
    label: spec.label,
    shape,
    x: spec.x,
    y: spec.y,
    rotation: 0,
    w: size,
    h: shape === "round" ? size : size * 0.6,
    seats,
  };
}

/** Lay out N tables in a grid (gala dinners). Labels 1..N unless a prefix is given. */
export function generateTableGrid(opts: {
  count: number;
  perRow: number;
  seats: number;
  x: number;
  y: number;
  gap?: number;
  prefix?: string;
}): TableEl[] {
  const gap = opts.gap ?? 320;
  return Array.from({ length: opts.count }, (_, i) =>
    generateTable({
      label: `${opts.prefix ?? ""}${i + 1}`,
      seats: opts.seats,
      x: opts.x + (i % opts.perRow) * gap,
      y: opts.y + Math.floor(i / opts.perRow) * gap,
    }),
  );
}

const round = (n: number) => Math.round(n * 10) / 10;
