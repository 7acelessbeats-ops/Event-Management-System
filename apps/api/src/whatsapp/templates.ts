/** Message templates the platform number needs (Req 4.3.1, 4.3.2). Approval status comes from Meta. */
export interface TemplateDef {
  name: string;
  category: "utility" | "marketing" | "authentication";
  body: string;
  header?: "document" | "image";
  buttons?: string[];
}

export const TEMPLATES: TemplateDef[] = [
  {
    name: "order_confirmation",
    category: "utility",
    header: "document",
    body: "Your tickets for {{1}} on {{2}} are attached. Show the QR code at the gate. Code: {{3}}.",
  },
  {
    name: "event_reminder",
    category: "utility",
    body: "Reminder: {{1}} starts {{2}} at {{3}}. Your tickets are in your wallet.",
  },
  {
    name: "venue_change",
    category: "utility",
    body: "Update for {{1}}: {{2}}. Your tickets still work.",
  },
  {
    name: "waitlist_claim",
    category: "utility",
    buttons: ["Claim tickets"],
    body: "Good news: tickets for {{1}} are free. Claim them in the next 15 minutes: {{2}}",
  },
  {
    name: "abandoned_cart",
    category: "marketing",
    body: "Still thinking about {{1}}? Tickets are going fast.",
  },
  { name: "otp", category: "authentication", body: "{{1}} is your verification code." },
  {
    name: "transfer_received",
    category: "utility",
    body: "{{1}} sent you a ticket for {{2}}. Reply MY TICKETS to see it.",
  },
  {
    name: "hold_reminder",
    category: "utility",
    body: "Your tickets for {{1}} are held for 2 more minutes. Pay here: {{2}}",
  },
];

/** Cloud API template message body. */
export function templateMessage(
  name: string,
  params: string[],
  header?: { type: "document" | "image"; mediaId: string; filename?: string },
) {
  const components: Record<string, unknown>[] = [];
  if (header) {
    components.push({
      type: "header",
      parameters: [
        {
          type: header.type,
          [header.type]: {
            id: header.mediaId,
            ...(header.filename ? { filename: header.filename } : {}),
          },
        },
      ],
    });
  }
  if (params.length)
    components.push({ type: "body", parameters: params.map((text) => ({ type: "text", text })) });
  return { type: "template", template: { name, language: { code: "en" }, components } };
}
