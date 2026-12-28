# Security review — MVP (task 1.9.3)

Date: 2026-12-28. Scope: `apps/api`, `packages/*`, migrations 0001–0010. Method: code read + automated tests.

| Area | Control | Evidence |
|---|---|---|
| Tenant isolation | Postgres RLS on every table with `tenant_id`; API runs as `ep_app` (no BYPASSRLS); context set per transaction with `set_config(..., true)` | `packages/db/test/rls.test.ts` fails CI if a tenant table lacks RLS; cross-tenant reads return 404 in `api.e2e.test.ts` |
| Cross-tenant lookups | Only narrow `SECURITY DEFINER` functions with fixed `search_path` (e.g. `event_owner`, `hold_owner`, `intent_owner`) | migrations |
| AuthN | EdDSA access tokens (10 min), rotating refresh tokens (reuse fails), session check on every request, OTP rate + attempt limits, scrypt passwords with 15-min lockout, TOTP 2FA for money/settings | `api.e2e`, `venues-events.e2e` |
| AuthZ | Fixed permission catalogue; event/gate scopes; no granting permissions you lack; last owner protected; platform admin needs MFA; impersonation time-boxed and fully audited | `api.e2e`, `wallet-scan.e2e` |
| Webhooks | Stripe HMAC + 5-min tolerance; PayFast signature + IP allow-list + server validate; Meta `X-Hub-Signature-256` on raw body; all de-duplicated by provider event id | `payments.e2e`, `whatsapp.e2e` |
| Money | Integer minor units; double-entry ledger with deferred balance trigger; append-only grants; amount must match the intent | `payments.e2e` |
| Inventory | Single conditional UPDATE per claim; `CHECK (held + sold <= capacity)`; real-Postgres parallel race test in CI | `holds.e2e`, `race.pg.test.ts` |
| Tickets | Secrets AES-256-GCM encrypted at rest; rotating HMAC QR (±1 step); static QR signed Ed25519 and versioned (transfer/resale kills old copies) | `wallet-scan.e2e`, `phase2.e2e` |
| Rate limits | Per user/IP sliding window; auth 20/min, holds 600/min; webhooks exempt | `phase2.e2e` |
| Headers | nosniff, DENY framing, no-referrer, CSP `default-src 'none'`, HSTS | `phase2.e2e` |
| Logging | Pino redacts tokens, OTPs, phone, email, auth headers, signatures | `observability` tests |
| Privacy (POPIA/GDPR) | Consent log with wording; data export; erasure keeps tax records with buyer anonymised | `phase2.e2e` |

## Open items before production

1. **Secrets** in AWS Secrets Manager; ticket and MFA keys via KMS envelope encryption (today: env keys).
2. **Rate limiter** is per instance (in memory). Move to Redis before running more than one API pod.
3. **Bot defence** (Cloudflare Turnstile, waiting room) — Wave 2.1.4.
4. **Pen test** and dependency audit (`pnpm audit`, Dependabot) — task 4.2.3.
5. **PayFast IP list** must be set in `PAYFAST_ALLOWED_IPS` in every deployed environment.
6. **Load test** `infra/load/holds.k6.js` has not been run yet (needs staging).
