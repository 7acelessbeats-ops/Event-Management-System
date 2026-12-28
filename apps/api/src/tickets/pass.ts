import { randomBytes, sign, verify, type KeyObject, createPublicKey } from "node:crypto";
import QRCode from "qrcode";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

/**
 * Static QR for passes that cannot rotate (PDF, print, WhatsApp image) — design §5.3.
 * Payload: TKS1.<ticket id>.<secret version>.<Ed25519 signature>. A transfer bumps the
 * version, so every old static QR stops scanning.
 */
export function staticQrPayload(ticketId: string, version: number, key: KeyObject): string {
  const msg = Buffer.from(`${ticketId}.${version}`);
  return `TKS1.${ticketId}.${version}.${sign(null, msg, key).toString("base64url")}`;
}

export function verifyStaticQr(
  payload: string,
  publicKey: KeyObject,
): { ticketId: string; version: number } | null {
  const m = /^TKS1\.([0-9a-f-]{36})\.(\d+)\.([\w-]+)$/.exec(payload);
  if (!m) return null;
  const ok = verify(
    null,
    Buffer.from(`${m[1]}.${m[2]}`),
    publicKey,
    Buffer.from(m[3]!, "base64url"),
  );
  return ok ? { ticketId: m[1]!, version: Number(m[2]) } : null;
}

export const publicKeyOf = (k: KeyObject) => createPublicKey(k);

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // no 0/O/1/I
export function ticketCode(): string {
  const b = randomBytes(10);
  return Array.from(b, (x) => CODE_ALPHABET[x % 32]).join("");
}

export function qrPng(payload: string): Promise<Buffer> {
  return QRCode.toBuffer(payload, { errorCorrectionLevel: "M", margin: 2, width: 600 });
}

export interface PassInfo {
  eventTitle: string;
  startsAt: Date;
  venue: string | null;
  ticketType: string;
  holder: string | null;
  code: string;
  seat?: string | null;
  qrPayload: string;
}

/** One-page PDF pass with a scannable QR (Req 4.2.5). */
export async function passPdf(p: PassInfo): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle(`${p.eventTitle} — ${p.code}`);
  const page = doc.addPage([420, 640]);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawRectangle({ x: 0, y: 520, width: 420, height: 120, color: rgb(0.48, 0.36, 1) });
  page.drawText(p.eventTitle.slice(0, 40), {
    x: 24,
    y: 590,
    size: 20,
    font: bold,
    color: rgb(1, 1, 1),
  });
  page.drawText(
    p.startsAt.toLocaleString("en-ZA", {
      dateStyle: "full",
      timeStyle: "short",
      timeZone: "Africa/Johannesburg",
    }),
    {
      x: 24,
      y: 562,
      size: 11,
      font,
      color: rgb(1, 1, 1),
    },
  );
  if (p.venue)
    page.drawText(p.venue.slice(0, 60), { x: 24, y: 542, size: 11, font, color: rgb(1, 1, 1) });
  const png = await doc.embedPng(await qrPng(p.qrPayload));
  page.drawImage(png, { x: 70, y: 180, width: 280, height: 280 });
  const lines: [string, string][] = [
    ["Ticket", p.ticketType],
    ...(p.seat ? ([["Seat", p.seat]] as [string, string][]) : []),
    ["Name", p.holder ?? "—"],
    ["Code", p.code],
  ];
  lines.forEach(([k, v], i) => {
    page.drawText(k.toUpperCase(), {
      x: 24,
      y: 140 - i * 26,
      size: 9,
      font: bold,
      color: rgb(0.45, 0.42, 0.6),
    });
    page.drawText(v.slice(0, 50), { x: 110, y: 140 - i * 26, size: 12, font });
  });
  page.drawText("Show this code at the gate. Do not share it.", {
    x: 24,
    y: 24,
    size: 9,
    font,
    color: rgb(0.45, 0.42, 0.6),
  });
  return Buffer.from(await doc.save());
}
