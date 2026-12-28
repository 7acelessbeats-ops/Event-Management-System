/** Organizer brand-hub slugs: platform.com/{slug} (Req 1.3.1, 1.3.2). */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "about",
  "account",
  "admin",
  "api",
  "app",
  "apps",
  "assets",
  "auth",
  "billing",
  "blog",
  "cart",
  "checkout",
  "contact",
  "dashboard",
  "developers",
  "docs",
  "events",
  "explore",
  "help",
  "home",
  "ical",
  "legal",
  "login",
  "logout",
  "me",
  "news",
  "oauth",
  "organizer",
  "organizers",
  "pay",
  "payments",
  "pricing",
  "privacy",
  "queue",
  "register",
  "resale",
  "scanner",
  "search",
  "settings",
  "signup",
  "static",
  "status",
  "support",
  "terms",
  "tickets",
  "venue",
  "venues",
  "wa",
  "wallet",
  "webhooks",
  "www",
]);

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;

export type SlugError = "too_short" | "too_long" | "bad_chars" | "double_dash" | "reserved";

export function normalizeSlug(input: string): string {
  return input.trim().toLowerCase();
}

/** Returns null when valid, else the reason. Uniqueness is checked by the DB (citext UNIQUE). */
export function validateSlug(input: string): SlugError | null {
  const s = normalizeSlug(input);
  if (s.length < 3) return "too_short";
  if (s.length > 48) return "too_long";
  if (!SLUG_RE.test(s)) return "bad_chars";
  if (s.includes("--")) return "double_dash";
  if (RESERVED_SLUGS.has(s)) return "reserved";
  return null;
}

/** Turn a display name into a slug candidate. */
export function slugify(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 48)
    .replace(/-+$/g, "");
}
