import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from "@nestjs/common";
import { z } from "zod";
import {
  CurrentAuth,
  CurrentTenant,
  PlatformAdmin,
  RequirePermission,
} from "../common/decorators.js";
import { parse } from "../common/zod.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";
import { AdminService, DecisionBody, ImpersonateBody, KycBody } from "./admin.service.js";

@Controller("v1")
export class AdminController {
  constructor(@Inject(AdminService) private readonly admin: AdminService) {}

  /** Tenant side: send verification documents. */
  @Post("verification")
  @HttpCode(201)
  @RequirePermission("tenant.settings")
  submit(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess, @Body() body: unknown) {
    return this.admin.submitKyc(a, t, parse(KycBody, body));
  }

  @Get("admin/verifications")
  @PlatformAdmin()
  queue(@CurrentAuth() a: AuthUser, @Query("status") status?: string) {
    return this.admin.verificationQueue(
      a,
      parse(z.enum(["pending", "approved", "rejected"]).default("pending"), status),
    );
  }

  @Post("admin/verifications/:id/decision")
  @PlatformAdmin()
  decide(
    @CurrentAuth() a: AuthUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ) {
    return this.admin.decide(a, id, parse(DecisionBody, body));
  }

  @Post("admin/impersonations")
  @HttpCode(201)
  @PlatformAdmin()
  impersonate(@CurrentAuth() a: AuthUser, @Body() body: unknown) {
    return this.admin.impersonate(a, parse(ImpersonateBody, body));
  }

  @Delete("admin/impersonations/:id")
  @HttpCode(204)
  @PlatformAdmin()
  end(@CurrentAuth() a: AuthUser, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.admin.endImpersonation(a, id);
  }
}
