import { describe, expect, it } from "vitest";
import {
  addElements,
  emptyLayout,
  expandInventory,
  generateSection,
  generateTable,
  generateTableGrid,
  History,
  letterLabel,
  rowLabel,
  seatNumbers,
  setSeatAttrs,
  toAccessibleList,
  validateLayout,
  type LayoutDoc,
} from "../src/index.js";

describe("generators (Req 2.1.1, 2.1.2)", () => {
  it("labels rows like spreadsheets and skips I by default", () => {
    expect([0, 25, 26, 27].map(letterLabel)).toEqual(["A", "Z", "AA", "AB"]);
    expect(Array.from({ length: 10 }, (_, i) => rowLabel(i, "letters"))).toEqual([
      "A",
      "B",
      "C",
      "D",
      "E",
      "F",
      "G",
      "H",
      "J",
      "K",
    ]);
    expect(rowLabel(2, "numbers")).toBe("3");
    expect(rowLabel(0, { prefix: "Row " })).toBe("Row 1");
  });

  it("numbers seats ltr, rtl, odd/even", () => {
    expect(seatNumbers(4, "ltr")).toEqual([1, 2, 3, 4]);
    expect(seatNumbers(4, "rtl")).toEqual([4, 3, 2, 1]);
    expect(seatNumbers(6, "odd_even")).toEqual([5, 3, 1, 2, 4, 6]);
    expect(seatNumbers(3, "ltr", 101)).toEqual([101, 102, 103]);
  });

  it("builds a stadium block with per-row counts and a curve", () => {
    const s = generateSection({
      label: "Block 101",
      x: 0,
      y: 0,
      rows: 3,
      seatsPerRow: [10, 12, 14],
      curveDeg: 30,
    });
    expect(s.rows.map((r) => r.seats.length)).toEqual([10, 12, 14]);
    expect(s.rows.map((r) => r.label)).toEqual(["A", "B", "C"]);
    expect(Number.isFinite(s.rows[2]!.seats[0]!.y)).toBe(true);
  });

  it("builds gala tables in a grid", () => {
    const tables = generateTableGrid({ count: 6, perRow: 3, seats: 10, x: 0, y: 0 });
    expect(tables.map((t) => t.label)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(tables[0]!.seats).toHaveLength(10);
  });
});

function sampleDoc(): LayoutDoc {
  return addElements(emptyLayout(), [
    generateSection({ label: "A", x: 0, y: 0, rows: 2, seatsPerRow: 5 }),
    generateTable({ label: "1", x: 1000, y: 0, seats: 8 }),
    {
      id: "ga1",
      type: "ga_zone",
      label: "Golden Circle",
      x: 0,
      y: 800,
      rotation: 0,
      points: [
        [0, 0],
        [400, 0],
        [400, 200],
      ],
      capacity: 500,
    },
    { id: "stage", type: "stage", x: 0, y: -300, rotation: 0, w: 800, h: 200 },
  ]);
}

describe("validation (Req 2.1.6)", () => {
  it("accepts a good mixed layout and reports capacity", () => {
    const r = validateLayout(sampleDoc());
    expect(r.issues).toEqual([]);
    expect(r.stats).toMatchObject({
      sections: 1,
      tables: 1,
      gaZones: 1,
      seats: 18,
      gaCapacity: 500,
      totalCapacity: 518,
    });
  });

  it("flags duplicate seat labels with the ids to highlight", () => {
    const doc = sampleDoc();
    const sec = doc.elements[0]!;
    if (sec.type !== "section") throw new Error("setup");
    sec.rows[0]!.seats[1]!.label = sec.rows[0]!.seats[0]!.label;
    const r = validateLayout(doc);
    expect(r.ok).toBe(false);
    const dup = r.issues.find((i) => i.code === "DUPLICATE_LABEL");
    expect(dup?.ids).toEqual([sec.rows[0]!.seats[0]!.id, sec.rows[0]!.seats[1]!.id]);
  });

  it("flags duplicate rows and duplicate section labels (case-insensitive)", () => {
    const doc = addElements(sampleDoc(), [
      generateSection({ label: "a", x: 0, y: 2000, rows: 1, seatsPerRow: 2 }),
    ]);
    const r = validateLayout(doc);
    expect(r.issues.some((i) => i.message.includes("share the label"))).toBe(true);
  });

  it("rejects bad shapes and empty layouts", () => {
    expect(
      validateLayout({ schema: 1, width: 10, height: 10, elements: [{ type: "rocket" }] }).ok,
    ).toBe(false);
    expect(validateLayout(emptyLayout()).issues[0]?.code).toBe("EMPTY");
  });
});

describe("attributes, inventory and accessible list (Req 2.1.3, 7.3.5)", () => {
  it("kills and tags seats; killed seats leave inventory", () => {
    let doc = sampleDoc();
    const sec = doc.elements[0]!;
    if (sec.type !== "section") throw new Error("setup");
    const [s1, s2] = sec.rows[0]!.seats;
    doc = setSeatAttrs(doc, new Set([s1!.id]), { accessible: true });
    doc = setSeatAttrs(doc, new Set([s2!.id]), { killed: true });
    const r = validateLayout(doc);
    expect(r.stats).toMatchObject({ sellableSeats: 17, killedSeats: 1, accessibleSeats: 1 });

    const inv = expandInventory(doc);
    expect(inv).toHaveLength(17 + 1); // 17 seats + 1 GA pool
    expect(inv.find((i) => i.kind === "ga")).toMatchObject({
      key: "ga:Golden Circle",
      capacity: 500,
    });
    expect(new Set(inv.map((i) => i.key)).size).toBe(inv.length);

    const list = toAccessibleList(doc);
    const a = list.find((x) => x.label === "A")!;
    expect(a.rows[0]!.seats[0]).toEqual({ label: "1", features: ["wheelchair accessible"] });
    expect(a.rows[0]!.seats.map((s) => s.label)).not.toContain("2");
  });

  it("clearing an attribute removes it", () => {
    let doc = sampleDoc();
    const t = doc.elements[1]!;
    if (t.type !== "table") throw new Error("setup");
    const ids = new Set([t.seats[0]!.id]);
    doc = setSeatAttrs(doc, ids, { companion: true });
    doc = setSeatAttrs(doc, ids, { companion: false });
    const t2 = doc.elements[1]!;
    expect(t2.type === "table" && t2.seats[0]!.attrs).toBeUndefined();
  });
});

describe("history", () => {
  it("undoes and redoes", () => {
    const h = new History(emptyLayout());
    h.apply((d) => addElements(d, [generateTable({ label: "1", x: 0, y: 0, seats: 4 })]));
    h.apply((d) => addElements(d, [generateTable({ label: "2", x: 0, y: 0, seats: 4 })]));
    expect(h.doc.elements).toHaveLength(2);
    expect(h.undo().elements).toHaveLength(1);
    expect(h.redo().elements).toHaveLength(2);
    h.undo();
    h.apply((d) => d);
    expect(h.canRedo).toBe(true); // no-op apply keeps the future
  });
});

describe("scale (Req 2.1.5 data side)", () => {
  it("validates an 80,000-seat stadium quickly", () => {
    const blocks = Array.from({ length: 80 }, (_, i) =>
      generateSection({
        label: `B${i + 1}`,
        x: (i % 10) * 2000,
        y: Math.floor(i / 10) * 2000,
        rows: 40,
        seatsPerRow: 25,
      }),
    );
    const doc = addElements(emptyLayout(30000, 20000), blocks);
    const t0 = performance.now();
    const r = validateLayout(doc);
    const ms = performance.now() - t0;
    expect(r.ok).toBe(true);
    expect(r.stats?.seats).toBe(80_000);
    expect(ms).toBeLessThan(3000);
  });
});
