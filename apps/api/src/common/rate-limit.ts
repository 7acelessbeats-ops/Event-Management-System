import {
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
  type NestMiddleware,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { NextFunction, Request, Response } from "express";
import { AppError } from "@ep/shared";
import type { AppRequest } from "./auth-types.js";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";

/**
 * Per-route rate limits (Req 7.3.4). Keyed by user when signed in, else by client IP.
 * In-memory sliding window per API instance; the Redis-backed limiter replaces it behind the same decorator.
 */
export const RATE_KEY = "ep:rate";
export interface RateRule {
  /** Bucket name, so related routes can share a budget. */
  bucket: string;
  perMinute: number;
}
export const RateLimit = (bucket: string, perMinute: number) =>
  SetMetadata(RATE_KEY, { bucket, perMinute } satisfies RateRule);

/** Defaults when a route sets nothing: generous for signed-in users, tighter for anonymous traffic. */
const DEFAULT_ANON = 300;
const DEFAULT_USER = 1200;

@Injectable()
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private sweeps = 0;

  /** Returns seconds to wait, or 0 when allowed. */
  take(key: string, perMinute: number, now = Date.now()): number {
    const from = now - 60_000;
    const arr = (this.hits.get(key) ?? []).filter((t) => t > from);
    if (arr.length >= perMinute) {
      this.hits.set(key, arr);
      return Math.max(1, Math.ceil((arr[0]! + 60_000 - now) / 1000));
    }
    arr.push(now);
    this.hits.set(key, arr);
    if (++this.sweeps % 5000 === 0)
      for (const [k, v] of this.hits) if (!v.some((t) => t > from)) this.hits.delete(k);
    return 0;
  }

  reset() {
    this.hits.clear();
  }
}

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    // Gateways and Meta retry on their own schedule and are signature-checked; never throttle them.
    if (
      req.path.startsWith("/webhooks/") ||
      req.path === "/wa/flows/endpoint" ||
      req.path === "/healthz"
    )
      return true;
    const rule = this.reflector.getAllAndOverride<RateRule>(RATE_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    const who = req.auth?.userId ? `u:${req.auth.userId}` : `ip:${req.ip ?? "?"}`;
    const per =
      (rule?.perMinute ?? (req.auth ? DEFAULT_USER : DEFAULT_ANON)) *
      this.config.rateLimitMultiplier;
    const wait = this.limiter.take(`${rule?.bucket ?? "default"}|${who}`, per);
    if (wait > 0) {
      ctx.switchToHttp().getResponse<Response>().setHeader("retry-after", String(wait));
      throw new AppError("RATE_LIMITED", "Too many requests. Slow down a little.", {
        retryAfterSec: wait,
      });
    }
    return true;
  }
}

/** Baseline security headers for a JSON API (OWASP ASVS V14). */
export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
  res.setHeader("strict-transport-security", "max-age=63072000; includeSubDomains; preload");
  res.setHeader("cross-origin-resource-policy", "same-site");
  res.removeHeader("x-powered-by");
  next();
}
