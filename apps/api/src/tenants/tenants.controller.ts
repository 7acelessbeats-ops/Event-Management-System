import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Res } from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import {
  CurrentAuth,
  CurrentTenant,
  Public,
  RequirePermission,
  RequireTenant,
} from "../common/decorators.js";
import { parse } from "../common/zod.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";
import { CreateTenantBody, TenantsService } from "./tenants.service.js";

@Controller("v1")
export class TenantsController {
  constructor(@Inject(TenantsService) private readonly tenants: TenantsService) {}

  @Get("me")
  me(@CurrentAuth() auth: AuthUser) {
    return this.tenants.me(auth);
  }

  @Post("tenants")
  @HttpCode(201)
  create(@CurrentAuth() auth: AuthUser, @Body() body: unknown) {
    return this.tenants.create(auth, parse(CreateTenantBody, body));
  }

  @Get("tenant")
  @RequireTenant()
  current(@CurrentAuth() auth: AuthUser, @CurrentTenant() t: TenantAccess) {
    return this.tenants.current(auth, t);
  }

  @Patch("tenant/slug")
  @RequirePermission("tenant.settings")
  changeSlug(
    @CurrentAuth() auth: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Body() body: unknown,
  ) {
    return this.tenants.changeSlug(auth, t, parse(z.object({ slug: z.string() }), body).slug);
  }

  @Get("public/hubs/:slug")
  @Public()
  async hub(@Param("slug") slug: string, @Res({ passthrough: true }) res: Response) {
    const r = await this.tenants.resolveHub(slug);
    if (r.redirect) {
      res.status(301).setHeader("Location", `/v1/public/hubs/${encodeURIComponent(r.hub.slug)}`);
    }
    return r.hub;
  }
}
