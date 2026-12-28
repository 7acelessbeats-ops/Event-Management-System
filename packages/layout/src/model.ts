import { z } from "zod";

/**
 * Venue layout document (Req 2.1). One JSON doc per immutable layout version.
 * Coordinates are in layout units (1 unit ≈ 1 cm at the default zoom).
 * Seat positions are relative to their section/table origin.
 */

export const SeatAttrs = z
  .object({
    accessible: z.boolean().optional(),
    companion: z.boolean().optional(),
    restrictedView: z.boolean().optional(),
    obstructed: z.boolean().optional(),
    /** Unsellable (broken seat, camera position, social distancing). */
    killed: z.boolean().optional(),
  })
  .strict();
export type SeatAttrs = z.infer<typeof SeatAttrs>;

const Id = z.string().min(1).max(40);
const Label = z.string().trim().min(1).max(20);
const Num = z.number().finite();

export const Seat = z
  .object({ id: Id, label: Label, x: Num, y: Num, attrs: SeatAttrs.optional() })
  .strict();
export type Seat = z.infer<typeof Seat>;

export const Row = z.object({ id: Id, label: Label, seats: z.array(Seat).max(500) }).strict();
export type Row = z.infer<typeof Row>;

const Placed = { id: Id, x: Num, y: Num, rotation: Num.default(0) };

export const SectionEl = z
  .object({ ...Placed, type: z.literal("section"), label: Label, rows: z.array(Row).max(300) })
  .strict();

export const TableEl = z
  .object({
    ...Placed,
    type: z.literal("table"),
    label: Label,
    shape: z.enum(["round", "rect"]),
    w: Num.positive(),
    h: Num.positive(),
    seats: z.array(Seat).min(1).max(40),
  })
  .strict();

export const GaZoneEl = z
  .object({
    ...Placed,
    type: z.literal("ga_zone"),
    label: Label,
    /** Polygon points relative to x,y. */
    points: z
      .array(z.tuple([Num, Num]))
      .min(3)
      .max(64),
    capacity: z.number().int().positive().max(200_000),
  })
  .strict();

export const ShapeEl = z
  .object({
    ...Placed,
    type: z.enum(["stage", "gate", "aisle", "decor"]),
    label: z.string().max(40).optional(),
    w: Num.positive(),
    h: Num.positive(),
  })
  .strict();

export const LayoutElement = z.discriminatedUnion("type", [SectionEl, TableEl, GaZoneEl, ShapeEl]);
export type LayoutElement = z.infer<typeof LayoutElement>;
export type SectionEl = z.infer<typeof SectionEl>;
export type TableEl = z.infer<typeof TableEl>;
export type GaZoneEl = z.infer<typeof GaZoneEl>;

export const MAX_SEATS = 150_000;

export const LayoutDoc = z
  .object({
    schema: z.literal(1),
    width: Num.positive(),
    height: Num.positive(),
    elements: z.array(LayoutElement).max(5_000),
  })
  .strict();
export type LayoutDoc = z.infer<typeof LayoutDoc>;

export function emptyLayout(width = 4000, height = 3000): LayoutDoc {
  return { schema: 1, width, height, elements: [] };
}
