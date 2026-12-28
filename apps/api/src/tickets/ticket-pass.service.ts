import { Inject, Injectable } from "@nestjs/common";
import { AppError } from "@ep/shared";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { DbService } from "../common/db.service.js";
import { passPdf, qrPng, staticQrPayload } from "./pass.js";

export interface PassFiles {
  ticketId: string;
  code: string;
  png: Buffer;
  pdf: Buffer;
  title: string;
}

/** Builds the scannable QR image and PDF pass for a ticket (Req 4.2.5, design §5.3). */
@Injectable()
export class TicketPassService {
  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  private async load(ticketId: string, orderId?: string) {
    const owner = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ tenant_id: string }>("SELECT tenant_id FROM ticket_owner($1)", [ticketId]),
      )
    ).rows[0];
    if (!owner) throw new AppError("NOT_FOUND", "Ticket not found");
    const r = await this.dbs.run({ tenantId: owner.tenant_id }, (tx) =>
      tx.query<{
        id: string;
        code: string;
        status: string;
        secret_version: number;
        holder_name: string | null;
        order_id: string;
        title: string;
        starts_at: Date;
        venue: string | null;
        tt: string;
        seat: string | null;
      }>(
        `SELECT t.id, t.code, t.status::text, t.secret_version, t.holder_name, t.order_id, e.title, e.starts_at,
                (SELECT name FROM venues v WHERE v.id = e.venue_id) AS venue, tt.name AS tt,
                (SELECT coalesce(u.container || ' ', '') || coalesce('Row ' || u.row_label || ' ', '') || 'Seat ' || u.seat_label
                   FROM inventory_units u WHERE u.id = t.unit_id) AS seat
           FROM tickets t JOIN events e ON e.id = t.event_id JOIN ticket_types tt ON tt.id = t.ticket_type_id WHERE t.id = $1`,
        [ticketId],
      ),
    );
    const t = r.rows[0];
    if (!t || (orderId && t.order_id !== orderId))
      throw new AppError("NOT_FOUND", "Ticket not found");
    if (t.status !== "valid") throw new AppError("CONFLICT", `Ticket is ${t.status}`);
    return t;
  }

  async filesFor(ticketId: string): Promise<PassFiles> {
    const t = await this.load(ticketId);
    const payload = staticQrPayload(t.id, t.secret_version, this.config.qrSigningKey);
    const [png, pdf] = await Promise.all([
      qrPng(payload),
      passPdf({
        eventTitle: t.title,
        startsAt: new Date(t.starts_at),
        venue: t.venue,
        ticketType: t.tt,
        holder: t.holder_name,
        code: t.code,
        seat: t.seat,
        qrPayload: payload,
      }),
    ]);
    return { ticketId: t.id, code: t.code, png, pdf, title: t.title };
  }

  async pdfFor(ticketId: string, orderId: string) {
    await this.load(ticketId, orderId);
    const f = await this.filesFor(ticketId);
    return { code: f.code, bytes: f.pdf };
  }
}
