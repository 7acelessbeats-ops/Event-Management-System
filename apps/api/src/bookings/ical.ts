/** Minimal RFC 5545 support for venue calendar sync (Req 2.3.8). */

export interface IcsEvent {
  uid: string;
  summary: string;
  start: Date;
  end: Date;
  tentative?: boolean;
}

const fmt = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
const esc = (s: string) =>
  s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** Lines longer than 75 octets are folded with CRLF + space. */
function fold(line: string): string {
  const out: string[] = [];
  let rest = line;
  while (rest.length > 74) {
    out.push(rest.slice(0, 74));
    rest = " " + rest.slice(74);
  }
  out.push(rest);
  return out.join("\r\n");
}

export function toIcs(name: string, events: IcsEvent[]): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Encore//Venue Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${esc(name)}`,
    ...events.flatMap((e) => [
      "BEGIN:VEVENT",
      `UID:${e.uid}`,
      `DTSTAMP:${fmt(new Date())}`,
      `DTSTART:${fmt(e.start)}`,
      `DTEND:${fmt(e.end)}`,
      `SUMMARY:${esc(e.summary)}`,
      `STATUS:${e.tentative ? "TENTATIVE" : "CONFIRMED"}`,
      "TRANSP:OPAQUE",
      "END:VEVENT",
    ]),
    "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}

function parseDate(v: string): Date | null {
  // 20270601T190000Z | 20270601T190000 (floating/TZID → treated as SAST) | 20270601 (all-day)
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v.trim());
  if (!m) return null;
  const [, y, mo, d, h = "00", mi = "00", s = "00", z] = m;
  if (z) return new Date(Date.UTC(+y!, +mo! - 1, +d!, +h, +mi, +s));
  // Floating and TZID times are read as South African time (venues are local).
  return new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}+02:00`);
}

export function parseIcs(text: string): IcsEvent[] {
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const out: IcsEvent[] = [];
  let cur: (Partial<IcsEvent> & { cancelled?: boolean }) | null = null;
  for (const raw of lines) {
    if (raw === "BEGIN:VEVENT") cur = {};
    else if (raw === "END:VEVENT") {
      if (cur?.start && !cur.cancelled) {
        const end = cur.end ?? new Date(cur.start.getTime() + 24 * 3600_000);
        if (end > cur.start)
          out.push({
            uid: cur.uid ?? `${cur.start.getTime()}`,
            summary: cur.summary ?? "Busy",
            start: cur.start,
            end,
          });
      }
      cur = null;
    } else if (cur) {
      const i = raw.indexOf(":");
      if (i < 0) continue;
      const key = raw.slice(0, i).split(";")[0];
      const val = raw.slice(i + 1);
      if (key === "UID") cur.uid = val;
      else if (key === "SUMMARY")
        cur.summary = val.replace(/\\([,;\\])/g, "$1").replace(/\\n/gi, " ");
      else if (key === "DTSTART") cur.start = parseDate(val) ?? undefined;
      else if (key === "DTEND") cur.end = parseDate(val) ?? undefined;
      else if (key === "STATUS" && val === "CANCELLED") cur.cancelled = true;
    }
    if (out.length >= 2000) break;
  }
  return out;
}
