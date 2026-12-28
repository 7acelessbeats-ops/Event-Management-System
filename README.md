# Event Ticketing & Venue Marketplace Platform

Spec: `C:\Users\user\.kiro\crew\workspace\.kiro\specs\event-ticketing-platform\` (requirements, design, tasks).

## Layout

| Path                     | What                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `packages/shared`        | Money (minor units), permission catalogue + built-in roles, slugs, error codes, Zod schemas |
| `packages/observability` | Pino logger with redaction, request context (tenant/order/correlation id), OpenTelemetry    |
| `packages/outbox`        | Transactional outbox, relay to the bus, idempotent consumer base, SQL migration             |
| `apps/api`               | API gateway (NestJS from Wave 1.1)                                                          |
| `apps/web`               | Next.js apps (Wave 1.2/1.3)                                                                 |
| `apps/mobile`            | Expo wallet/scanner/kiosk (Wave 1.6)                                                        |
| `services/inventory`     | Hold engine (Wave 1.4)                                                                      |
| `services/messaging`     | WhatsApp gateway (Wave 1.7)                                                                 |
| `infra/terraform`        | AWS af-south-1: VPC, EKS, Aurora Postgres 16, Redis, S3, KMS, Secrets                       |
| `infra/local`            | Docker Compose: Postgres, Redis, NATS JetStream, OTel collector, Jaeger                     |

## Commands

```powershell
corepack pnpm install
corepack pnpm build
corepack pnpm test
corepack pnpm dev:infra   # needs Docker
```
