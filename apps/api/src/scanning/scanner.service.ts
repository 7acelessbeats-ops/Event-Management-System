import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import type { Queryable } from "@ep/db";
import { AppError, DEFAULT_QR_PERIOD_SEC, parseRotating, verifyRotating } from "@ep/shared";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { DbService } from "../common/db.service.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";
import { decrypt } from "../auth/crypto.js";
import { publicKeyOf, verifyStaticQr } from "../tickets/pass.js";

export const GateBody = z.object({
  name: z.string().trim().min(1).max(40),
  allowedTicketTypeIds: z.array(z.string().uuid()).max(50).default([]),
});

export const ScanBody = z.object({
  payload: z.string().min(10).max(300),
  direction: z.enum(["in", "out"]).default("in"),
  deviceId: z.string().max(80).optional(),
});

type Result =
  "admitted" | "exit" | "rejected" | "duplicate" | "wrong_gate" | "expired_qr" | "invalid";

export interface ScanResponse {
  result: Result;
  reason?: string;
  ticket?: { code: string; holder: string | null; ticketType: string; seat: string | null };
  correctGates?: string[];
  firstScanAt?: string;
}

/** Online gate scanning: rotating + static QR, gate routing, re-entry rules (Req 3.4.2, 3.4.3, 6.2.2, 6.2.7, 6.2.8). */
@Injectable()
export class ScannerService {
  private readonly qrPublicKey;

  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {
    this.qrPublicKey = publicKeyOf(config.qrSigningKey);
  }

  createGate(auth: AuthUser, t: TenantAccess, eventId: string, b: z.infer<typeof GateBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const e = await tx.query("SELECT 1 FROM events WHERE id = $1 AND tenant_id = $2", [
        eventId,
        t.tenantId,
      ]);
      if (!e.rows[0]) throw new AppError("NOT_FOUND", "Event not found");
      const r = await tx
        .query<{ id: string }>(
          "INSERT INTO gates (tenant_id, event_id, name, allowed_ticket_type_ids) VALUES ($1, $2, $3, $4::uuid[]) RETURNING id",
          [t.tenantId, eventId, b.name, b.allowedTicketTypeIds],
        )
        .catch((err: { code?: string }) => {
          if (err.code === "23505") throw new AppError("CONFLICT", "A gate with that name exists");
          throw err;
        });
      return { id: r.rows[0]!.id, ...b };
    });
  }

  gates(auth: AuthUser, t: TenantAccess, eventId: string) {
    return this.dbs.forTenant(
      auth,
      t,
      async (tx) =>
        (
          await tx.query(
            `SELECT id, name, allowed_ticket_type_ids AS "allowedTicketTypeIds" FROM gates WHERE event_id = $1 ORDER BY name`,
            [eventId],
          )
        ).rows,
    );
  }

  async scan(
    auth: AuthUser,
    t: TenantAccess,
    eventId: string,
    gateId: string,
    b: z.infer<typeof ScanBody>,
  ): Promise<ScanResponse> {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const gate = (
        await tx.query<{ id: string; allowed: string[] }>(
          "SELECT id, allowed_ticket_type_ids AS allowed FROM gates WHERE id = $1 AND event_id = $2",
          [gateId, eventId],
        )
      ).rows[0];
      if (!gate) throw new AppError("NOT_FOUND", "Gate not found for this event");
      const out = await this.decide(tx, eventId, gate, b);
      await tx.query(
        "INSERT INTO scan_events (tenant_id, event_id, ticket_id, gate_id, device_id, scanned_by, result, reason) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [
          t.tenantId,
          eventId,
          out.ticketId ?? null,
          gateId,
          b.deviceId ?? null,
          auth.userId,
          out.res.result,
          out.res.reason ?? null,
        ],
      );
      return out.res;
    });
  }

  private async decide(
    tx: Queryable,
    eventId: string,
    gate: { id: string; allowed: string[] },
    b: z.infer<typeof ScanBody>,
  ): Promise<{ res: ScanResponse; ticketId?: string }> {
    const rot = parseRotating(b.payload);
    const stat = rot ? null : verifyStaticQr(b.payload.trim(), this.qrPublicKey);
    const ticketId = rot?.ticketId ?? stat?.ticketId;
    if (!ticketId) return { res: { result: "invalid", reason: "Not one of our tickets" } };

    const tk = (
      await tx.query<{
        id: string;
        event_id: string;
        status: string;
        secret_enc: string;
        secret_version: number;
        code: string;
        holder_name: string | null;
        ticket_type_id: string;
        tt: string;
        seat: string | null;
        settings: { qrRotationSec?: number; reentry?: string };
      }>(
        `SELECT t.id, t.event_id, t.status::text, t.secret_enc, t.secret_version, t.code, t.holder_name, t.ticket_type_id, tt.name AS tt, e.settings,
                (SELECT coalesce(u.container || ' ', '') || coalesce('Row ' || u.row_label || ' ', '') || 'Seat ' || u.seat_label FROM inventory_units u WHERE u.id = t.unit_id) AS seat
           FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id JOIN events e ON e.id = t.event_id WHERE t.id = $1 FOR UPDATE OF t`,
        [ticketId],
      )
    ).rows[0];
    if (!tk) return { res: { result: "invalid", reason: "Ticket not found" } };
    if (tk.event_id !== eventId)
      return { res: { result: "rejected", reason: "This ticket is for another event" }, ticketId };
    const ticket = { code: tk.code, holder: tk.holder_name, ticketType: tk.tt, seat: tk.seat };
    if (tk.status !== "valid")
      return { res: { result: "rejected", reason: `Ticket is ${tk.status}`, ticket }, ticketId };

    if (rot) {
      const v = await verifyRotating(
        rot,
        decrypt(this.config.ticketKey, tk.secret_enc),
        Date.now(),
        tk.settings?.qrRotationSec ?? DEFAULT_QR_PERIOD_SEC,
      );
      if (v === "expired")
        return {
          res: {
            result: "expired_qr",
            reason: "Old code — ask them to refresh the ticket",
            ticket,
          },
          ticketId,
        };
      if (v === "bad")
        return { res: { result: "invalid", reason: "Code does not match", ticket }, ticketId };
    } else if (stat && stat.version !== tk.secret_version) {
      return {
        res: {
          result: "rejected",
          reason: "This copy was replaced (ticket was transferred or re-issued)",
          ticket,
        },
        ticketId,
      };
    }

    if (gate.allowed.length && !gate.allowed.includes(tk.ticket_type_id)) {
      const right = (
        await tx.query<{ name: string }>(
          "SELECT name FROM gates WHERE event_id = $1 AND (allowed_ticket_type_ids = '{}' OR $2 = ANY(allowed_ticket_type_ids)) ORDER BY name",
          [eventId, tk.ticket_type_id],
        )
      ).rows;
      return {
        res: {
          result: "wrong_gate",
          reason: `${tk.tt} uses ${right.map((r) => r.name).join(" or ") || "another gate"}`,
          ticket,
          correctGates: right.map((r) => r.name),
        },
        ticketId,
      };
    }

    const last = (
      await tx.query<{ result: string; scanned_at: Date; gate: string | null }>(
        `SELECT s.result::text, s.scanned_at, g.name AS gate FROM scan_events s LEFT JOIN gates g ON g.id = s.gate_id
          WHERE s.ticket_id = $1 AND s.result IN ('admitted', 'exit') ORDER BY s.scanned_at DESC, s.id DESC LIMIT 1`,
        [ticketId],
      )
    ).rows[0];
    const first = (
      await tx.query<{ scanned_at: Date; gate: string | null }>(
        "SELECT s.scanned_at, g.name AS gate FROM scan_events s LEFT JOIN gates g ON g.id = s.gate_id WHERE s.ticket_id = $1 AND s.result = 'admitted' ORDER BY s.scanned_at LIMIT 1",
        [ticketId],
      )
    ).rows[0];
    const inside = last?.result === "admitted";
    const rule = tk.settings?.reentry ?? "none";

    if (b.direction === "out") {
      if (!inside)
        return { res: { result: "rejected", reason: "Not checked in", ticket }, ticketId };
      return { res: { result: "exit", ticket }, ticketId };
    }
    const dup = (rule === "none" && first) || (rule === "with_exit" && inside);
    if (dup) {
      return {
        res: {
          result: "duplicate",
          reason: `Already in since ${new Date(first!.scanned_at).toLocaleTimeString("en-ZA", { timeZone: "Africa/Johannesburg" })}${first?.gate ? " at " + first.gate : ""}`,
          ticket,
          firstScanAt: new Date(first!.scanned_at).toISOString(),
        },
        ticketId,
      };
    }
    return { res: { result: "admitted", ticket }, ticketId };
  }
}
