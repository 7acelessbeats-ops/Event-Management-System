import {
  Inject,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from "@nestjs/common";
import { from, switchMap, type Observable } from "rxjs";
import { DbService } from "./db.service.js";
import { audit } from "./audit.js";
import type { AppRequest } from "./auth-types.js";

/** Every request made while impersonating is written to the tenant's audit log (Req 1.1.5). */
@Injectable()
export class ImpersonationAuditInterceptor implements NestInterceptor {
  constructor(@Inject(DbService) private readonly dbs: DbService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const imp = req.auth?.impersonation;
    if (!imp || !req.auth) return next.handle();
    const auth = req.auth;
    return from(
      this.dbs.run({ userId: auth.userId, tenantId: imp.tenantId }, (tx) =>
        audit(tx, auth, {
          tenantId: imp.tenantId,
          action: "impersonation.request",
          diff: { method: req.method, path: req.path },
          ip: req.ip,
        }),
      ),
    ).pipe(switchMap(() => next.handle()));
  }
}
