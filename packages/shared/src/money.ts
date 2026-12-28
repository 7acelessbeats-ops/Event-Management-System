/**
 * Money is always integer minor units (cents) + ISO 4217 currency. Never floats.
 * Req 5.1.3.
 */
export type CurrencyCode = string & { readonly __brand: "CurrencyCode" };

export interface Money {
  readonly amountMinor: bigint;
  readonly currency: CurrencyCode;
}

const CURRENCY_RE = /^[A-Z]{3}$/;

/** Minor-unit exponent per currency. Default 2. */
const EXPONENTS: Record<string, number> = { JPY: 0, KRW: 0, BHD: 3, KWD: 3, OMR: 3 };

export function currency(code: string): CurrencyCode {
  if (!CURRENCY_RE.test(code)) throw new Error(`Invalid currency code: ${code}`);
  return code as CurrencyCode;
}

export function money(amountMinor: bigint | number, code: string): Money {
  const amt = typeof amountMinor === "number" ? toBigIntStrict(amountMinor) : amountMinor;
  return { amountMinor: amt, currency: currency(code) };
}

function toBigIntStrict(n: number): bigint {
  if (!Number.isSafeInteger(n))
    throw new Error(`Amount must be a safe integer of minor units: ${n}`);
  return BigInt(n);
}

function assertSame(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new Error(`Currency mismatch: ${a.currency} vs ${b.currency}`);
  }
}

export function add(a: Money, b: Money): Money {
  assertSame(a, b);
  return { amountMinor: a.amountMinor + b.amountMinor, currency: a.currency };
}

export function subtract(a: Money, b: Money): Money {
  assertSame(a, b);
  return { amountMinor: a.amountMinor - b.amountMinor, currency: a.currency };
}

export function multiply(a: Money, qty: number): Money {
  return { amountMinor: a.amountMinor * toBigIntStrict(qty), currency: a.currency };
}

export function sum(items: readonly Money[], code: string): Money {
  return items.reduce((acc, m) => add(acc, m), money(0n, code));
}

/**
 * Basis points of an amount, rounded half-up (away from zero for positive amounts).
 * 1 bps = 0.01%. e.g. 500 bps = 5%.
 */
export function bps(a: Money, basisPoints: number): Money {
  const p = toBigIntStrict(basisPoints);
  const num = a.amountMinor * p;
  const q = num / 10_000n;
  const r = num % 10_000n;
  const rounded = r * 2n >= 10_000n ? q + 1n : r * 2n <= -10_000n ? q - 1n : q;
  return { amountMinor: rounded, currency: a.currency };
}

/**
 * Split an amount across weights so parts always sum exactly to the total
 * (largest-remainder method). Used for fee splitting and proportional refunds.
 */
export function allocate(total: Money, weights: readonly number[]): Money[] {
  if (weights.length === 0) throw new Error("allocate needs at least one weight");
  const w = weights.map(toBigIntStrict);
  if (w.some((x) => x < 0n)) throw new Error("weights must be >= 0");
  const wSum = w.reduce((a, b) => a + b, 0n);
  if (wSum === 0n) throw new Error("weights must not all be zero");

  const sign = total.amountMinor < 0n ? -1n : 1n;
  const abs = total.amountMinor * sign;
  const base = w.map((x) => (abs * x) / wSum);
  const rema = w.map((x, i) => ({ i, r: (abs * x) % wSum }));
  let left = abs - base.reduce((a, b) => a + b, 0n);
  rema.sort((a, b) => (b.r > a.r ? 1 : b.r < a.r ? -1 : a.i - b.i));
  for (const { i } of rema) {
    if (left === 0n) break;
    base[i] = (base[i] ?? 0n) + 1n;
    left -= 1n;
  }
  return base.map((x) => ({ amountMinor: x * sign, currency: total.currency }));
}

export function exponent(code: string): number {
  return EXPONENTS[code] ?? 2;
}

/** Display-only formatting. Never parse this back into money. */
export function format(m: Money, locale = "en-ZA"): string {
  const exp = exponent(m.currency);
  const neg = m.amountMinor < 0n;
  const abs = neg ? -m.amountMinor : m.amountMinor;
  const div = 10n ** BigInt(exp);
  const whole = abs / div;
  const frac = abs % div;
  const major = Number(whole) + (exp > 0 ? Number(frac) / Number(div) : 0);
  const out = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: m.currency,
    minimumFractionDigits: exp,
    maximumFractionDigits: exp,
  }).format(major);
  return neg ? `-${out}` : out;
}
