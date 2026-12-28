import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { Resource } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import { trace, type Attributes } from "@opentelemetry/api";
import { getContext } from "./context.js";

export interface TracingOptions {
  serviceName: string;
  serviceVersion?: string;
  /** Defaults to OTEL_EXPORTER_OTLP_ENDPOINT or http://localhost:4318 */
  endpoint?: string;
}

/** Start OpenTelemetry tracing. Call once, before other imports run their I/O. */
export function initTracing(opts: TracingOptions): { shutdown: () => Promise<void> } {
  const endpoint =
    opts.endpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318";
  const sdk = new NodeSDK({
    resource: new Resource({
      [ATTR_SERVICE_NAME]: opts.serviceName,
      [ATTR_SERVICE_VERSION]: opts.serviceVersion ?? "0.0.0",
      "deployment.environment": process.env.APP_ENV ?? "dev",
    }),
    traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
  });
  sdk.start();
  return { shutdown: () => sdk.shutdown() };
}

/** Copy request context IDs onto the active span so traces are searchable by tenant/order. */
export function contextSpanAttributes(): Attributes {
  const ctx = getContext();
  if (!ctx) return {};
  const attrs: Attributes = { "app.correlation_id": ctx.correlationId };
  if (ctx.tenantId) attrs["app.tenant_id"] = ctx.tenantId;
  if (ctx.orderId) attrs["app.order_id"] = ctx.orderId;
  if (ctx.channel) attrs["app.channel"] = ctx.channel;
  return attrs;
}

export function tagActiveSpan(): void {
  trace.getActiveSpan()?.setAttributes(contextSpanAttributes());
}
