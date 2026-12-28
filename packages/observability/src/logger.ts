import { pino, type DestinationStream, type Logger, type LoggerOptions } from "pino";
import { trace } from "@opentelemetry/api";
import { getContext } from "./context.js";

/**
 * Paths that must never reach logs: credentials, tokens and personal data (Req 7.3, POPIA).
 */
export const REDACT_PATHS = [
  "password",
  "*.password",
  "token",
  "*.token",
  "accessToken",
  "*.accessToken",
  "secret",
  "*.secret",
  "otp",
  "*.otp",
  "phone",
  "*.phone",
  "email",
  "*.email",
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-hub-signature-256"]',
  "headers.authorization",
  'headers["x-hub-signature-256"]',
];

export interface CreateLoggerOptions {
  service: string;
  level?: string;
  destination?: DestinationStream;
}

export function createLogger(opts: CreateLoggerOptions): Logger {
  const options: LoggerOptions = {
    level: opts.level ?? process.env.LOG_LEVEL ?? "info",
    base: { service: opts.service, env: process.env.APP_ENV ?? "dev" },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    formatters: { level: (label) => ({ level: label }) },
    mixin() {
      const ctx = getContext();
      const span = trace.getActiveSpan()?.spanContext();
      return {
        ...(ctx
          ? {
              correlation_id: ctx.correlationId,
              tenant_id: ctx.tenantId,
              user_id: ctx.userId,
              order_id: ctx.orderId,
              channel: ctx.channel,
            }
          : {}),
        ...(span ? { trace_id: span.traceId, span_id: span.spanId } : {}),
      };
    },
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}
