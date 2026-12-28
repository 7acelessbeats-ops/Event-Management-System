import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import type { Queryable } from "@ep/db";
import { expandInventory, type LayoutDoc } from "@ep/layout";
import { AppError } from "@ep/shared";
import { DbService } from "../common/db.service.js";
import { audit } from "../common/audit.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";

export const AttachSeatmapBody = z.object({
  layoutId: z.string().uuid(),
  version: z.union([z.number().int().positive(), z.literal("latest")]).default("latest"),
});

const Label = z.string().trim().min(1).max(20);
export const TierMappingBody = z.object({
  assignments: z
    .array(
      z.object({
        ticketTypeId: z.string().uuid(),
        sections: z.array(Label).max(500).optional(),
        rows: z
          .array(z.object({ section: Label, row: Label }))
          .max(2000)
          .optional(),
        seatKeys: z.array(z.string().max(80)).max(20_000).optional(),
        tables: z.array(Label).max(1000).optional(),
        zones: z.array(Label).max(200).optional(),
      }),
    )
    .min(1)
    .max(100),
});

export const OrgHoldBody = z.object({
  unitKeys: z.array(z.string().max(80)).min(1).max(5_000),
  label: z.string().trim().min(1).max(60).optional(),
});

/** Seat order for best-available: rows front to back, seats left to right. */
function orderedUnits(doc: LayoutDoc) {
  const out: {
    key: string;
    kind: string;
    container: string;
    row: string | null;
    seat: string;
    rowOrder: number;
    seatOrder: number;
    attrs: unknown;
  }[] = [];
  for (const el of doc.elements) {
    if (el.type === "section") {
      el.rows.forEach((r, ri) =>
        [...r.seats]
          .sort((a, b) => a.x - b.x)
          .forEach((s, si) => {
            if (s.attrs?.killed) return;
            out.push({
              key: `sec:${el.label}|row:${r.label}|seat:${s.label}`,
              kind: "seat",
              container: el.label,
              row: r.label,
              seat: s.label,
              rowOrder: ri,
              seatOrder: si,
              attrs: s.attrs ?? {},
            });
          }),
      );
    } else if (el.type === "table") {
      el.seats.forEach((s, si) => {
        if (s.attrs?.killed) return;
        out.push({
          key: `tbl:${el.label}|seat:${s.label}`,
          kind: "table_seat",
          container: el.label,
          row: null,
          seat: s.label,
          rowOrder: 0,
          seatOrder: si,
          attrs: s.attrs ?? {},
        });
      });
    }
  }
  return out;
}

@Injectable()
export class InventoryService {
  constructor(@Inject(DbService) private readonly dbs: DbService) {}

  private async draftEvent(tx: Queryable, t: TenantAccess, id: string) {
    const r = await tx.query<{ status: string; space_id: string | null }>(
      "SELECT status, space_id FROM events WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
      [id, t.tenantId],
    );
    if (!r.rows[0]) throw new AppError("NOT_FOUND", "Event not found");
    return r.rows[0];
  }

  /** Freeze a layout version onto the event and create its inventory (Req 2.2.1). */
  attachSeatmap(
    auth: AuthUser,
    t: TenantAccess,
    eventId: string,
    b: z.infer<typeof AttachSeatmapBody>,
  ) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const ev = await this.draftEvent(tx, t, eventId);
      if (ev.status !== "draft")
        throw new AppError("CONFLICT", "Seat maps can only change while the event is a draft");
      // Own layout, or one of a published venue (RLS decides visibility).
      const lv = await tx.query<{ version: number; doc: LayoutDoc; space_id: string }>(
        `SELECT v.version, v.doc, l.space_id FROM layout_versions v JOIN layouts l ON l.id = v.layout_id
          WHERE v.layout_id = $1 ${b.version === "latest" ? "ORDER BY v.version DESC LIMIT 1" : "AND v.version = $2"}`,
        b.version === "latest" ? [b.layoutId] : [b.layoutId, b.version],
      );
      const v = lv.rows[0];
      if (!v) throw new AppError("NOT_FOUND", "Layout version not found");
      if (ev.space_id && v.space_id !== ev.space_id)
        throw new AppError("VALIDATION_FAILED", "That layout belongs to a different space");

      const active = await tx.query(
        "SELECT 1 FROM holds WHERE event_id = $1 AND status = 'active' LIMIT 1",
        [eventId],
      );
      if (active.rows[0]) throw new AppError("CONFLICT", "Event has active holds");
      await tx.query(
        "DELETE FROM hold_items WHERE hold_id IN (SELECT id FROM holds WHERE event_id = $1)",
        [eventId],
      );
      await tx.query("DELETE FROM inventory_units WHERE event_id = $1", [eventId]);
      await tx.query("DELETE FROM ga_pools WHERE event_id = $1 AND key LIKE 'ga:%'", [eventId]);
      await tx.query("DELETE FROM event_seatmaps WHERE event_id = $1", [eventId]);

      await tx.query(
        "INSERT INTO event_seatmaps (event_id, tenant_id, layout_id, layout_version, doc) VALUES ($1, $2, $3, $4, $5::jsonb)",
        [eventId, t.tenantId, b.layoutId, v.version, JSON.stringify(v.doc)],
      );
      const units = orderedUnits(v.doc);
      // One statement for the whole map: 80k seats insert in a single round trip.
      if (units.length) {
        await tx.query(
          `INSERT INTO inventory_units (tenant_id, event_id, key, kind, container, row_label, seat_label, row_order, seat_order, attrs)
           SELECT $1, $2, u.key, u.kind, u.container, u.row, u.seat, u."rowOrder", u."seatOrder", u.attrs
             FROM jsonb_to_recordset($3::jsonb) AS u(key text, kind text, container text, row text, seat text, "rowOrder" int, "seatOrder" int, attrs jsonb)`,
          [t.tenantId, eventId, JSON.stringify(units)],
        );
      }
      const zones = expandInventory(v.doc).filter((i) => i.kind === "ga");
      for (const z of zones) {
        await tx.query(
          "INSERT INTO ga_pools (tenant_id, event_id, key, label, capacity) VALUES ($1, $2, $3, $4, $5)",
          [t.tenantId, eventId, z.key, z.containerLabel, z.capacity ?? 0],
        );
      }
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "event.seatmap_attached",
        entity: "event",
        entityId: eventId,
        diff: { layoutId: b.layoutId, version: v.version },
      });
      return {
        eventId,
        layoutId: b.layoutId,
        version: v.version,
        seats: units.length,
        zones: zones.map((z) => ({ label: z.containerLabel, capacity: z.capacity })),
      };
    });
  }

  /** Assign ticket types to sections, rows, seats, tables or zones (Req 2.2.2). */
  mapTiers(auth: AuthUser, t: TenantAccess, eventId: string, b: z.infer<typeof TierMappingBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      await this.draftEvent(tx, t, eventId);
      const tts = new Map(
        (
          await tx.query<{ id: string; kind: string; name: string }>(
            "SELECT id, kind, name FROM ticket_types WHERE event_id = $1",
            [eventId],
          )
        ).rows.map((r) => [r.id, r]),
      );
      let seats = 0;
      let zones = 0;
      for (const a of b.assignments) {
        const tt = tts.get(a.ticketTypeId);
        if (!tt)
          throw new AppError(
            "VALIDATION_FAILED",
            `Ticket type ${a.ticketTypeId} is not on this event`,
          );
        const seatSel =
          a.sections?.length || a.rows?.length || a.seatKeys?.length || a.tables?.length;
        if (seatSel && !["reserved", "table"].includes(tt.kind))
          throw new AppError("VALIDATION_FAILED", `${tt.name} is not a seated ticket type`);
        if (a.zones?.length && !["ga", "timed", "pass"].includes(tt.kind))
          throw new AppError("VALIDATION_FAILED", `${tt.name} is not a standing ticket type`);
        const set = `UPDATE inventory_units SET ticket_type_id = $2, version = version + 1 WHERE event_id = $1 AND status <> 'sold' AND `;
        if (a.sections?.length)
          seats +=
            (
              await tx.query(set + "kind = 'seat' AND container = ANY($3::text[])", [
                eventId,
                tt.id,
                a.sections,
              ])
            ).rowCount ?? 0;
        if (a.tables?.length)
          seats +=
            (
              await tx.query(set + "kind = 'table_seat' AND container = ANY($3::text[])", [
                eventId,
                tt.id,
                a.tables,
              ])
            ).rowCount ?? 0;
        if (a.seatKeys?.length)
          seats +=
            (await tx.query(set + "key = ANY($3::text[])", [eventId, tt.id, a.seatKeys]))
              .rowCount ?? 0;
        if (a.rows?.length) {
          seats +=
            (
              await tx.query(
                set +
                  "(container, row_label) IN (SELECT r->>'section', r->>'row' FROM jsonb_array_elements($3::jsonb) r)",
                [eventId, tt.id, JSON.stringify(a.rows)],
              )
            ).rowCount ?? 0;
        }
        if (a.zones?.length) {
          zones +=
            (
              await tx.query(
                "UPDATE ga_pools SET ticket_type_id = $2 WHERE event_id = $1 AND key LIKE 'ga:%' AND label = ANY($3::text[])",
                [eventId, tt.id, a.zones],
              )
            ).rowCount ?? 0;
        }
      }
      const summary = await this.summaryTx(tx, eventId);
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "event.tiers_mapped",
        entity: "event",
        entityId: eventId,
        diff: { seats, zones },
      });
      return { updatedSeats: seats, updatedZones: zones, ...summary };
    });
  }

  /** Keep seats off sale for sponsors, artists or press (Req 2.2.3). */
  orgHold(
    auth: AuthUser,
    t: TenantAccess,
    eventId: string,
    b: z.infer<typeof OrgHoldBody>,
    release: boolean,
  ) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      await this.draftEvent(tx, t, eventId);
      const r = release
        ? await tx.query(
            "UPDATE inventory_units SET status = 'available', org_hold_label = NULL, version = version + 1 WHERE event_id = $1 AND key = ANY($2::text[]) AND status = 'org_hold'",
            [eventId, b.unitKeys],
          )
        : await tx.query(
            `UPDATE inventory_units SET status = 'org_hold', org_hold_label = $3, version = version + 1
              WHERE event_id = $1 AND key = ANY($2::text[]) AND status = 'available'`,
            [eventId, b.unitKeys, b.label ?? "Organizer hold"],
          );
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: release ? "event.org_hold_released" : "event.org_hold",
        entity: "event",
        entityId: eventId,
        diff: { count: r.rowCount, label: b.label },
      });
      return { changed: r.rowCount ?? 0, skipped: b.unitKeys.length - (r.rowCount ?? 0) };
    });
  }

  async summaryTx(tx: Queryable, eventId: string) {
    const byStatus = await tx.query<{ status: string; n: number }>(
      "SELECT status::text, count(*)::int AS n FROM inventory_units WHERE event_id = $1 GROUP BY 1",
      [eventId],
    );
    const unmapped = await tx.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM inventory_units WHERE event_id = $1 AND ticket_type_id IS NULL AND status = 'available'",
      [eventId],
    );
    const pools = await tx.query<{
      label: string;
      ticket_type_id: string | null;
      capacity: number;
      held: number;
      sold: number;
    }>(
      "SELECT label, ticket_type_id, capacity, held, sold FROM ga_pools WHERE event_id = $1 ORDER BY label",
      [eventId],
    );
    return {
      seats: Object.fromEntries(byStatus.rows.map((r) => [r.status, r.n])),
      unmappedSeats: unmapped.rows[0]?.n ?? 0,
      unmappedZones: pools.rows.filter((p) => !p.ticket_type_id).map((p) => p.label),
      pools: pools.rows.map((p) => ({
        label: p.label,
        ticketTypeId: p.ticket_type_id,
        capacity: p.capacity,
        held: p.held,
        sold: p.sold,
      })),
    };
  }

  summary(auth: AuthUser, t: TenantAccess, eventId: string) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const e = await tx.query("SELECT 1 FROM events WHERE id = $1 AND tenant_id = $2", [
        eventId,
        t.tenantId,
      ]);
      if (!e.rows[0]) throw new AppError("NOT_FOUND", "Event not found");
      return this.summaryTx(tx, eventId);
    });
  }

  /** Public seat map: geometry plus buy-able or not (Req 1.4.6). */
  publicSeatmap(eventId: string) {
    return this.dbs.anonymous(async (tx) => {
      const doc =
        (await tx.query<{ doc: unknown }>("SELECT public_seatmap_doc($1) AS doc", [eventId]))
          .rows[0]?.doc ?? null;
      const seats = (
        await tx.query<{
          unit_id: string;
          key: string;
          ticket_type_id: string | null;
          available: boolean;
        }>("SELECT * FROM public_seat_status($1)", [eventId])
      ).rows;
      const pools = (
        await tx.query<{
          pool_id: string;
          label: string;
          ticket_type_id: string | null;
          available: number;
        }>("SELECT * FROM public_pool_status($1)", [eventId])
      ).rows;
      if (!doc && seats.length === 0 && pools.length === 0) {
        const owner = (
          await tx.query<{ status: string }>("SELECT status::text FROM event_owner($1)", [eventId])
        ).rows[0];
        if (owner?.status !== "published") throw new AppError("NOT_FOUND", "Event not found");
      }
      return {
        doc,
        seats: seats.map((s) => ({
          id: s.unit_id,
          key: s.key,
          ticketTypeId: s.ticket_type_id,
          available: s.available,
        })),
        pools: pools.map((p) => ({
          id: p.pool_id,
          label: p.label,
          ticketTypeId: p.ticket_type_id,
          available: p.available,
        })),
      };
    });
  }
}
