import type { Queryable } from "@ep/db";
import { AppError } from "@ep/shared";

/** Double-entry ledger (Req 5.2). Append-only; every transaction balances or the DB rejects it. */

export type AccountKind = "asset" | "liability" | "revenue" | "expense";

export interface AccountRef {
  /** null = platform-owned account */
  tenantId: string | null;
  code: string;
  kind: AccountKind;
}

export interface LedgerLine {
  account: AccountRef;
  direction: "debit" | "credit";
  amountMinor: number;
}

export interface PostInput {
  tenantId: string;
  kind: string;
  idempotencyKey: string;
  currency: string;
  orderId?: string;
  refundId?: string;
  memo?: string;
  lines: LedgerLine[];
}

/** Standard accounts. */
export const ACCOUNTS = {
  gatewayClearing: (provider: string): AccountRef => ({
    tenantId: null,
    code: `gateway_clearing:${provider}`,
    kind: "asset",
  }),
  platformFeeRevenue: (): AccountRef => ({
    tenantId: null,
    code: "platform_fee_revenue",
    kind: "revenue",
  }),
  platformCommission: (): AccountRef => ({
    tenantId: null,
    code: "platform_commission_revenue",
    kind: "revenue",
  }),
  organizerPayable: (tenantId: string): AccountRef => ({
    tenantId,
    code: "organizer_payable",
    kind: "liability",
  }),
  /** Money owed to resale sellers, held until the event is over (Req 3.6.4). */
  resaleSellerPayable: (tenantId: string): AccountRef => ({
    tenantId,
    code: "resale_seller_payable",
    kind: "liability",
  }),
};

async function accountId(tx: Queryable, a: AccountRef, currency: string): Promise<string> {
  const find = () =>
    tx.query<{ id: string }>(
      `SELECT id FROM ledger_accounts WHERE tenant_id IS NOT DISTINCT FROM $1 AND code = $2 AND currency = $3`,
      [a.tenantId, a.code, currency],
    );
  const hit = (await find()).rows[0];
  if (hit) return hit.id;
  await tx.query(
    "INSERT INTO ledger_accounts (tenant_id, code, kind, currency) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
    [a.tenantId, a.code, a.kind, currency],
  );
  return (await find()).rows[0]!.id;
}

/** Write one balanced transaction. Re-posting the same idempotency key is a no-op. */
export async function postLedger(tx: Queryable, p: PostInput): Promise<string | null> {
  const lines = p.lines.filter((l) => l.amountMinor !== 0);
  for (const l of lines) {
    if (!Number.isSafeInteger(l.amountMinor) || l.amountMinor < 0)
      throw new AppError("INTERNAL", "Ledger amounts must be positive integers");
  }
  const debit = lines.filter((l) => l.direction === "debit").reduce((a, l) => a + l.amountMinor, 0);
  const credit = lines
    .filter((l) => l.direction === "credit")
    .reduce((a, l) => a + l.amountMinor, 0);
  if (debit !== credit)
    throw new AppError("INTERNAL", `Unbalanced ledger post: ${debit} vs ${credit}`);
  if (lines.length === 0) return null;

  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO ledger_transactions (tenant_id, kind, order_id, refund_id, idempotency_key, memo)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [p.tenantId, p.kind, p.orderId ?? null, p.refundId ?? null, p.idempotencyKey, p.memo ?? null],
  );
  const txId = rows[0]?.id;
  if (!txId) return null; // already posted
  for (const l of lines) {
    await tx.query(
      "INSERT INTO ledger_entries (tenant_id, transaction_id, account_id, direction, amount_minor) VALUES ($1, $2, $3, $4, $5)",
      [p.tenantId, txId, await accountId(tx, l.account, p.currency), l.direction, l.amountMinor],
    );
  }
  return txId;
}

/** Platform commission by plan until split rules arrive (Wave 2): Free 2%, Pro 1%. */
export const commissionBps = (plan: string) => (plan === "pro" ? 100 : 200);
