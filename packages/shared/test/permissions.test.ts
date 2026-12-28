import { describe, expect, it } from "vitest";
import {
  BUILTIN_ROLES,
  can,
  isPermission,
  PERMISSIONS,
  type Permission,
} from "../src/permissions.js";

const grant = (
  perms: readonly Permission[],
  scope?: { eventIds?: string[]; gateIds?: string[] },
) => ({
  permissions: new Set(perms),
  scope,
});

describe("permissions", () => {
  it("built-in roles only use catalogue permissions", () => {
    for (const perms of Object.values(BUILTIN_ROLES)) {
      for (const p of perms) expect(isPermission(p)).toBe(true);
    }
  });

  it("owner has every permission; gate scanner only scans", () => {
    expect(new Set(BUILTIN_ROLES.owner)).toEqual(new Set(PERMISSIONS));
    expect(BUILTIN_ROLES.gate_scanner).toEqual(["scan.perform"]);
  });

  it("denies a refund without order.refund (Req 1.4.5)", () => {
    expect(can(grant(BUILTIN_ROLES.event_manager), "order.refund")).toBe(false);
    expect(can(grant(BUILTIN_ROLES.finance), "order.refund")).toBe(true);
  });

  it("event scope blocks other events (Req 1.4.3)", () => {
    const g = grant(["event.edit"], { eventIds: ["evt_1"] });
    expect(can(g, "event.edit", { eventId: "evt_1" })).toBe(true);
    expect(can(g, "event.edit", { eventId: "evt_2" })).toBe(false);
    expect(can(g, "event.edit")).toBe(false);
  });

  it("gate scope limits scanners to assigned gates (Req 1.4.4)", () => {
    const g = grant(["scan.perform"], { eventIds: ["evt_1"], gateIds: ["gate_a"] });
    expect(can(g, "scan.perform", { eventId: "evt_1", gateId: "gate_a" })).toBe(true);
    expect(can(g, "scan.perform", { eventId: "evt_1", gateId: "gate_b" })).toBe(false);
  });
});
