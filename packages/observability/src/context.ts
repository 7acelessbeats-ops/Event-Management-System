import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/**
 * Request-scoped context. Every log line and span carries these IDs (Req 7.4.1).
 * Set once at the edge of a request, queue message or job.
 */
export interface RequestContext {
  correlationId: string;
  tenantId?: string;
  userId?: string;
  orderId?: string;
  channel?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(ctx: Partial<RequestContext>, fn: () => T): T {
  const parent = storage.getStore();
  const merged: RequestContext = {
    ...parent,
    ...ctx,
    correlationId: ctx.correlationId ?? parent?.correlationId ?? randomUUID(),
  };
  return storage.run(merged, fn);
}

export function getContext(): RequestContext | undefined {
  return storage.getStore();
}

/** Add fields to the current context (e.g. orderId once it is known). */
export function enrichContext(fields: Partial<Omit<RequestContext, "correlationId">>): void {
  const ctx = storage.getStore();
  if (ctx) Object.assign(ctx, fields);
}

export const CORRELATION_HEADER = "x-correlation-id";
