/**
 * Pricing engine (Req 3.1.2, 3.1.3, 3.1.7, 5.2.2). Pure functions, integer cents only.
 * Same code runs for web checkout, WhatsApp and the box office, so totals always match.
 */

export type FeeMode = "pass_on" | "absorb";
export type TicketKind = "reserved" | "ga" | "table" | "timed" | "pass" | "bundle" | "donation";

export interface PriceWindow {
  id: string;
  label: string;
  priceMinor: number;
  startsAt?: Date | null;
  endsAt?: Date | null;
  /** Window closes once this many of the ticket type are sold (e.g. first 200 early bird). */
  qtyThreshold?: number | null;
  /** Lower wins when several windows are open. */
  priority: number;
}

export interface TicketRules {
  minPerOrder?: number;
  /** Buyer must also have one of these ticket types in the same order. */
  requiresAnyOf?: string[];
  /** Hidden until an access code unlocks it. */
  accessCodeRequired?: boolean;
  /** Members-only etc.; checked by the caller and passed in `ctx.eligibleGroups`. */
  group?: string;
}

export interface TicketTypeInput {
  id: string;
  name: string;
  kind: TicketKind;
  feeMode: FeeMode;
  maxPerOrder: number;
  maxPerAccount?: number | null;
  rules?: TicketRules;
  windows: PriceWindow[];
  /** Tickets sold so far (for quantity-based windows). */
  sold: number;
  /** For donation/pay-what-you-want: the minimum amount. */
  minDonationMinor?: number;
}

export interface AddOnInput {
  id: string;
  name: string;
  priceMinor: number;
  stock?: number | null;
  sold: number;
}

export interface FeeRule {
  /** Per ticket, fixed part. */
  fixedMinor: number;
  /** Per ticket, % of face value in basis points. */
  bps: number;
  /** Cap per ticket; null = no cap. */
  capMinor?: number | null;
}

export interface TaxRule {
  rateBps: number; // e.g. 1500 = 15% VAT (South Africa)
  inclusive: boolean;
}

export interface CartLine {
  ticketTypeId?: string;
  addOnId?: string;
  qty: number;
  /** Donation tickets only. */
  amountMinor?: number;
}

export interface QuoteContext {
  now: Date;
  currency: string;
  fee: FeeRule;
  tax: TaxRule;
  /** Ticket types unlocked by valid access codes. */
  unlocked?: ReadonlySet<string>;
  eligibleGroups?: ReadonlySet<string>;
  /** Already bought by this account, per ticket type (max per account). */
  accountBought?: ReadonlyMap<string, number>;
}

export type QuoteErrorCode =
  | "UNKNOWN_ITEM"
  | "NOT_ON_SALE"
  | "LOCKED"
  | "NOT_ELIGIBLE"
  | "MAX_PER_ORDER"
  | "MIN_PER_ORDER"
  | "MAX_PER_ACCOUNT"
  | "REQUIRES_TICKET"
  | "DONATION_TOO_LOW"
  | "OUT_OF_STOCK"
  | "BAD_QUANTITY";

export interface QuoteError {
  code: QuoteErrorCode;
  itemId: string;
  message: string;
}

export interface QuoteLine {
  kind: "ticket" | "add_on";
  itemId: string;
  name: string;
  qty: number;
  windowId?: string;
  windowLabel?: string;
  unitPriceMinor: number;
  /** Booking fee per unit (always computed, even when absorbed). */
  unitFeeMinor: number;
  feeMode: FeeMode;
  /** What the buyer pays for this line. */
  lineTotalMinor: number;
  /** VAT contained in the line's face value. */
  taxMinor: number;
}

export interface Quote {
  ok: boolean;
  currency: string;
  lines: QuoteLine[];
  errors: QuoteError[];
  subtotalMinor: number; // face value (incl. exclusive tax added)
  feesMinor: number; // fees the buyer pays
  absorbedFeesMinor: number; // fees the organizer pays
  taxMinor: number;
  totalMinor: number; // what the buyer pays
}

export interface ActivePrice {
  window: PriceWindow;
  /** When this price stops applying, if known. */
  endsAt: Date | null;
}

/** The price that applies right now, or null if not on sale (Req 3.1.2). */
export function activePrice(
  tt: Pick<TicketTypeInput, "windows" | "sold">,
  now: Date,
): ActivePrice | null {
  const open = tt.windows.filter(
    (w) =>
      (!w.startsAt || w.startsAt <= now) &&
      (!w.endsAt || now < w.endsAt) &&
      (w.qtyThreshold == null || tt.sold < w.qtyThreshold),
  );
  if (open.length === 0) return null;
  open.sort((a, b) => a.priority - b.priority || a.priceMinor - b.priceMinor);
  const w = open[0]!;
  return { window: w, endsAt: w.endsAt ?? null };
}

/** Next window to open after `now` (for "on sale from…" labels). */
export function nextWindow(tt: Pick<TicketTypeInput, "windows">, now: Date): PriceWindow | null {
  const future = tt.windows.filter((w) => w.startsAt && w.startsAt > now);
  future.sort((a, b) => a.startsAt!.getTime() - b.startsAt!.getTime());
  return future[0] ?? null;
}

const divRound = (n: number, d: number) => {
  // Half-up integer division for non-negative n.
  const q = Math.floor(n / d);
  return n - q * d >= d / 2 ? q + 1 : q;
};

export function ticketFee(priceMinor: number, fee: FeeRule): number {
  if (priceMinor <= 0) return 0; // free tickets carry no fee
  const f = fee.fixedMinor + divRound(priceMinor * fee.bps, 10_000);
  return fee.capMinor != null ? Math.min(f, fee.capMinor) : f;
}

/** Tax on a face value. Inclusive: tax inside the price. Exclusive: added on top. */
export function taxFor(priceMinor: number, tax: TaxRule): { gross: number; tax: number } {
  if (tax.rateBps <= 0 || priceMinor <= 0) return { gross: priceMinor, tax: 0 };
  if (tax.inclusive)
    return { gross: priceMinor, tax: divRound(priceMinor * tax.rateBps, 10_000 + tax.rateBps) };
  const t = divRound(priceMinor * tax.rateBps, 10_000);
  return { gross: priceMinor + t, tax: t };
}

/** Price a cart. Never throws on business rules; returns `errors` the UI can show per line. */
export function quote(
  ticketTypes: readonly TicketTypeInput[],
  addOns: readonly AddOnInput[],
  cart: readonly CartLine[],
  ctx: QuoteContext,
): Quote {
  const tts = new Map(ticketTypes.map((t) => [t.id, t]));
  const aos = new Map(addOns.map((a) => [a.id, a]));
  const errors: QuoteError[] = [];
  const lines: QuoteLine[] = [];
  const err = (code: QuoteErrorCode, itemId: string, message: string) =>
    errors.push({ code, itemId, message });

  // Merge duplicate cart lines for limits.
  const qtyByTicket = new Map<string, number>();
  for (const l of cart)
    if (l.ticketTypeId)
      qtyByTicket.set(l.ticketTypeId, (qtyByTicket.get(l.ticketTypeId) ?? 0) + l.qty);

  for (const l of cart) {
    if (!Number.isInteger(l.qty) || l.qty < 1) {
      err("BAD_QUANTITY", l.ticketTypeId ?? l.addOnId ?? "?", "Quantity must be at least 1");
      continue;
    }
    if (l.ticketTypeId) {
      const tt = tts.get(l.ticketTypeId);
      if (!tt) {
        err("UNKNOWN_ITEM", l.ticketTypeId, "Ticket type not found");
        continue;
      }
      const r = tt.rules ?? {};
      if (r.accessCodeRequired && !ctx.unlocked?.has(tt.id)) {
        err("LOCKED", tt.id, "Needs an access code");
        continue;
      }
      if (r.group && !ctx.eligibleGroups?.has(r.group)) {
        err("NOT_ELIGIBLE", tt.id, "Not available to you");
        continue;
      }
      const total = qtyByTicket.get(tt.id) ?? l.qty;
      if (total > tt.maxPerOrder)
        err("MAX_PER_ORDER", tt.id, `At most ${tt.maxPerOrder} per order`);
      if (r.minPerOrder && total < r.minPerOrder)
        err("MIN_PER_ORDER", tt.id, `At least ${r.minPerOrder} per order`);
      if (
        tt.maxPerAccount != null &&
        total + (ctx.accountBought?.get(tt.id) ?? 0) > tt.maxPerAccount
      ) {
        err("MAX_PER_ACCOUNT", tt.id, `At most ${tt.maxPerAccount} per person`);
      }
      if (r.requiresAnyOf?.length && !r.requiresAnyOf.some((id) => qtyByTicket.has(id))) {
        err("REQUIRES_TICKET", tt.id, "Add a qualifying ticket first");
      }
      const ap = activePrice(tt, ctx.now);
      if (!ap) {
        err("NOT_ON_SALE", tt.id, "Not on sale right now");
        continue;
      }
      let unit = ap.window.priceMinor;
      if (tt.kind === "donation") {
        const min = Math.max(tt.minDonationMinor ?? 0, unit);
        unit = l.amountMinor ?? min;
        if (!Number.isInteger(unit) || unit < min) {
          err("DONATION_TOO_LOW", tt.id, "Amount is below the minimum");
          continue;
        }
      }
      const { gross, tax } = taxFor(unit, ctx.tax);
      const fee = tt.kind === "donation" ? 0 : ticketFee(unit, ctx.fee);
      lines.push({
        kind: "ticket",
        itemId: tt.id,
        name: tt.name,
        qty: l.qty,
        windowId: ap.window.id,
        windowLabel: ap.window.label,
        unitPriceMinor: gross,
        unitFeeMinor: fee,
        feeMode: tt.feeMode,
        lineTotalMinor: (gross + (tt.feeMode === "pass_on" ? fee : 0)) * l.qty,
        taxMinor: tax * l.qty,
      });
    } else if (l.addOnId) {
      const ao = aos.get(l.addOnId);
      if (!ao) {
        err("UNKNOWN_ITEM", l.addOnId, "Add-on not found");
        continue;
      }
      if (ao.stock != null && ao.sold + l.qty > ao.stock) {
        err("OUT_OF_STOCK", ao.id, "Not enough left");
        continue;
      }
      const { gross, tax } = taxFor(ao.priceMinor, ctx.tax);
      lines.push({
        kind: "add_on",
        itemId: ao.id,
        name: ao.name,
        qty: l.qty,
        unitPriceMinor: gross,
        unitFeeMinor: 0,
        feeMode: "absorb",
        lineTotalMinor: gross * l.qty,
        taxMinor: tax * l.qty,
      });
    }
  }

  const subtotal = lines.reduce((a, l) => a + l.unitPriceMinor * l.qty, 0);
  const fees = lines
    .filter((l) => l.feeMode === "pass_on")
    .reduce((a, l) => a + l.unitFeeMinor * l.qty, 0);
  const absorbed = lines
    .filter((l) => l.kind === "ticket" && l.feeMode === "absorb")
    .reduce((a, l) => a + l.unitFeeMinor * l.qty, 0);
  const taxTotal = lines.reduce((a, l) => a + l.taxMinor, 0);
  // Duplicate errors (same code+item from merged lines) are noise.
  const uniq = [...new Map(errors.map((e) => [`${e.code}|${e.itemId}`, e])).values()];
  return {
    ok: uniq.length === 0 && lines.length > 0,
    currency: ctx.currency,
    lines,
    errors: uniq,
    subtotalMinor: subtotal,
    feesMinor: fees,
    absorbedFeesMinor: absorbed,
    taxMinor: taxTotal,
    totalMinor: subtotal + fees,
  };
}
