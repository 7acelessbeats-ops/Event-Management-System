import { describe, expect, it } from "vitest";
import { slugify, validateSlug } from "../src/slugs.js";
import { CreateHoldRequest } from "../src/schemas.js";
import { AppError } from "../src/errors.js";

describe("slugs", () => {
  it("accepts good slugs and rejects reserved ones case-insensitively (Req 1.3.2)", () => {
    expect(validateSlug("jazz-fest-cpt")).toBeNull();
    expect(validateSlug("Admin")).toBe("reserved");
    expect(validateSlug("checkout")).toBe("reserved");
    expect(validateSlug("ab")).toBe("too_short");
    expect(validateSlug("bad_slug")).toBe("bad_chars");
    expect(validateSlug("-start")).toBe("bad_chars");
    expect(validateSlug("a--b")).toBe("double_dash");
  });

  it("slugifies names", () => {
    expect(slugify("  Café del Mar — Cape Town! ")).toBe("cafe-del-mar-cape-town");
  });
});

describe("CreateHoldRequest", () => {
  it("parses a mixed WhatsApp hold", () => {
    const r = CreateHoldRequest.parse({
      eventId: "evt_1",
      channel: "whatsapp",
      items: [
        { type: "seat", unitIds: ["u1", "u2"] },
        { type: "ga", ticketTypeId: "tt_ga", quantity: 2 },
      ],
      contact: { phone: "+27821234567" },
    });
    expect(r.items).toHaveLength(2);
  });

  it("rejects bad phone and unknown channel", () => {
    expect(
      CreateHoldRequest.safeParse({
        eventId: "e",
        channel: "fax",
        items: [{ type: "ga", ticketTypeId: "t", quantity: 1 }],
      }).success,
    ).toBe(false);
    expect(
      CreateHoldRequest.safeParse({
        eventId: "e",
        channel: "web",
        items: [{ type: "ga", ticketTypeId: "t", quantity: 1 }],
        contact: { phone: "0821234567" },
      }).success,
    ).toBe(false);
  });
});

describe("AppError", () => {
  it("renders RFC 9457 problem details", () => {
    const p = new AppError("SEAT_UNAVAILABLE", "Seat taken", { unavailable: ["u2"] }).toProblem();
    expect(p).toMatchObject({ status: 409, code: "SEAT_UNAVAILABLE", unavailable: ["u2"] });
    expect(p.type).toContain("seat-unavailable");
  });
});
