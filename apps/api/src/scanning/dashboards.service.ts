import { Inject, Injectable } from "@nestjs/common";
import { DbService } from "../common/db.service.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";

/** Organizer dashboard (Req 1.3.5) and platform admin overview (Req 1.2.1). */
@Injectable()
export class DashboardsService {
  constructor(@Inject(DbService) private readonly dbs: DbService) {}

  organizer(auth: AuthUser, t: TenantAccess) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const events = (
        await tx.query<{
          id: string;
          title: string;
          status: string;
          starts_at: Date;
          sold: number;
          capacity: number | null;
          seats: number;
          gross: string;
          refunded: string;
          checked_in: number;
        }>(
          `SELECT e.id, e.title, e.status::text, e.starts_at,
                  coalesce((SELECT sum(sold) FROM ticket_types x WHERE x.event_id = e.id), 0)::int AS sold,
                  (SELECT sum(capacity) FROM ticket_types x WHERE x.event_id = e.id AND x.capacity IS NOT NULL)::int AS capacity,
                  (SELECT count(*) FROM inventory_units u WHERE u.event_id = e.id)::int AS seats,
                  coalesce((SELECT sum(total_minor) FROM orders o WHERE o.event_id = e.id AND o.status IN ('paid', 'partially_refunded', 'refunded')), 0) AS gross,
                  coalesce((SELECT sum(refunded_minor) FROM orders o WHERE o.event_id = e.id), 0) AS refunded,
                  (SELECT count(DISTINCT ticket_id) FROM scan_events s WHERE s.event_id = e.id AND s.result = 'admitted')::int AS checked_in
             FROM events e WHERE e.tenant_id = $1 ORDER BY e.starts_at`,
          [t.tenantId],
        )
      ).rows;
      // Net = what the organizer is owed per event, straight from the ledger.
      const net = new Map(
        (
          await tx.query<{ event_id: string; net: string }>(
            `SELECT o.event_id, sum(CASE WHEN le.direction = 'credit' THEN le.amount_minor ELSE -le.amount_minor END) AS net
               FROM ledger_entries le JOIN ledger_accounts a ON a.id = le.account_id AND a.code = 'organizer_payable' AND a.tenant_id = $1
               JOIN ledger_transactions lt ON lt.id = le.transaction_id JOIN orders o ON o.id = lt.order_id
              GROUP BY o.event_id`,
            [t.tenantId],
          )
        ).rows.map((r) => [r.event_id, Number(r.net)]),
      );
      const channels = (
        await tx.query<{ event_id: string; channel: string; n: number }>(
          "SELECT event_id, channel::text, count(*)::int AS n FROM orders WHERE tenant_id = $1 AND status IN ('paid', 'partially_refunded') GROUP BY 1, 2",
          [t.tenantId],
        )
      ).rows;
      const list = events.map((e) => ({
        id: e.id,
        title: e.title,
        status: e.status,
        startsAt: e.starts_at,
        sold: e.sold,
        capacity: (e.capacity ?? 0) + e.seats || null,
        grossMinor: Number(e.gross),
        refundedMinor: Number(e.refunded),
        netMinor: net.get(e.id) ?? 0,
        checkedIn: e.checked_in,
        channels: Object.fromEntries(
          channels.filter((c) => c.event_id === e.id).map((c) => [c.channel, c.n]),
        ),
      }));
      return {
        totals: {
          grossMinor: list.reduce((a, e) => a + e.grossMinor, 0),
          netMinor: list.reduce((a, e) => a + e.netMinor, 0),
          sold: list.reduce((a, e) => a + e.sold, 0),
          checkedIn: list.reduce((a, e) => a + e.checkedIn, 0),
        },
        events: list,
      };
    });
  }

  admin(auth: AuthUser, from: Date, to: Date) {
    return this.dbs.forAdmin(auth, async (tx) => {
      const money = (
        await tx.query<{
          orders_paid: string;
          gmv_minor: string;
          fees_minor: string;
          refunds_minor: string;
          tickets_sold: string;
          currency: string;
        }>("SELECT * FROM platform_overview($1, $2)", [from, to])
      ).rows;
      const commission = (
        await tx.query<{ currency: string; n: string }>(
          `SELECT a.currency, sum(CASE WHEN le.direction = 'credit' THEN le.amount_minor ELSE -le.amount_minor END) AS n
           FROM ledger_entries le JOIN ledger_accounts a ON a.id = le.account_id JOIN ledger_transactions lt ON lt.id = le.transaction_id
          WHERE a.tenant_id IS NULL AND a.code IN ('platform_commission_revenue', 'platform_fee_revenue') AND lt.occurred_at >= $1 AND lt.occurred_at < $2
          GROUP BY a.currency`,
          [from, to],
        )
      ).rows;
      const tenants = (
        await tx.query<{ type: string; verification_status: string; n: number }>(
          "SELECT type::text, verification_status::text, count(*)::int AS n FROM tenants GROUP BY 1, 2 ORDER BY 1, 2",
        )
      ).rows;
      const pending = (
        await tx.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM kyc_submissions WHERE status = 'pending'",
        )
      ).rows[0]!.n;
      return {
        period: { from: from.toISOString(), to: to.toISOString() },
        byCurrency: money.map((m) => ({
          currency: m.currency,
          ordersPaid: Number(m.orders_paid),
          gmvMinor: Number(m.gmv_minor),
          feesMinor: Number(m.fees_minor),
          refundsMinor: Number(m.refunds_minor),
          platformRevenueMinor: Number(commission.find((c) => c.currency === m.currency)?.n ?? 0),
        })),
        ticketsSold: Number(money[0]?.tickets_sold ?? 0),
        tenants,
        pendingVerifications: pending,
      };
    });
  }
}
