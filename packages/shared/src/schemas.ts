import { z } from "zod";

/** Shared request/response schemas used by API, web, mobile and WhatsApp services. */

export const Channel = z.enum(["web", "app", "whatsapp", "kiosk", "box_office", "api"]);
export type Channel = z.infer<typeof Channel>;

export const E164 = z.string().regex(/^\+[1-9]\d{6,14}$/, "phone must be E.164, e.g. +27821234567");

export const Id = z.string().min(1).max(64);

export const HoldItem = z.discriminatedUnion("type", [
  z.object({ type: z.literal("seat"), unitIds: z.array(Id).min(1).max(20) }),
  z.object({ type: z.literal("ga"), ticketTypeId: Id, quantity: z.number().int().min(1).max(50) }),
  z.object({ type: z.literal("add_on"), addOnId: Id, quantity: z.number().int().min(1).max(50) }),
]);
export type HoldItem = z.infer<typeof HoldItem>;

/** POST /v1/holds — same contract for every channel (Req 3.2.2, 4.2.1). */
export const CreateHoldRequest = z.object({
  eventId: Id,
  sessionId: Id.optional(),
  channel: Channel,
  items: z.array(HoldItem).min(1).max(20),
  contact: z.object({ phone: E164.optional(), email: z.string().email().optional() }).optional(),
});
export type CreateHoldRequest = z.infer<typeof CreateHoldRequest>;

export const Pricing = z.object({
  subtotalMinor: z.number().int(),
  feesMinor: z.number().int(),
  taxMinor: z.number().int(),
  totalMinor: z.number().int(),
  currency: z.string().length(3),
});

export const CreateHoldResponse = z.object({
  holdId: Id,
  expiresAt: z.string().datetime(),
  items: z.array(HoldItem),
  pricing: Pricing,
});
export type CreateHoldResponse = z.infer<typeof CreateHoldResponse>;

/** Domain event envelope carried by the outbox and the bus (design.md §7). */
export const EventEnvelope = z.object({
  id: z.string(),
  type: z.string().regex(/^[a-z_]+\.[a-z_]+$/),
  aggregate: z.string(),
  aggregateId: z.string(),
  tenantId: z.string().nullable(),
  occurredAt: z.string().datetime(),
  correlationId: z.string().optional(),
  payload: z.record(z.unknown()),
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;
