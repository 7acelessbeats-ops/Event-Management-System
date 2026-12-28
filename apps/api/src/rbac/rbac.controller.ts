import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from "@nestjs/common";
import { CurrentAuth, CurrentTenant, RequirePermission } from "../common/decorators.js";
import { parse } from "../common/zod.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";
import {
  CreateRoleBody,
  InviteMemberBody,
  RbacService,
  UpdateMemberBody,
  UpdateRoleBody,
} from "./rbac.service.js";

@Controller("v1")
export class RbacController {
  constructor(@Inject(RbacService) private readonly rbac: RbacService) {}

  @Get("roles")
  @RequirePermission("tenant.roles.manage")
  roles(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess) {
    return this.rbac.listRoles(a, t);
  }

  @Post("roles")
  @HttpCode(201)
  @RequirePermission("tenant.roles.manage")
  createRole(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess, @Body() body: unknown) {
    return this.rbac.createRole(a, t, parse(CreateRoleBody, body));
  }

  @Put("roles/:id/permissions")
  @RequirePermission("tenant.roles.manage")
  updateRole(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ) {
    return this.rbac.updateRole(a, t, id, parse(UpdateRoleBody, body));
  }

  @Delete("roles/:id")
  @HttpCode(204)
  @RequirePermission("tenant.roles.manage")
  deleteRole(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", new ParseUUIDPipe()) id: string,
  ) {
    return this.rbac.deleteRole(a, t, id);
  }

  @Get("members")
  @RequirePermission("tenant.members.manage")
  members(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess) {
    return this.rbac.listMembers(a, t);
  }

  @Post("members")
  @HttpCode(201)
  @RequirePermission("tenant.members.manage")
  invite(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess, @Body() body: unknown) {
    return this.rbac.inviteMember(a, t, parse(InviteMemberBody, body));
  }

  @Patch("members/:id")
  @RequirePermission("tenant.members.manage")
  update(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ) {
    return this.rbac.updateMember(a, t, id, parse(UpdateMemberBody, body));
  }

  @Delete("members/:id")
  @HttpCode(204)
  @RequirePermission("tenant.members.manage")
  remove(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", new ParseUUIDPipe()) id: string,
  ) {
    return this.rbac.removeMember(a, t, id);
  }
}
