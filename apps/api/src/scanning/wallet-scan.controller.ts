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
  Query,
} from "@nestjs/common";
import { z } from "zod";
import {
  CurrentAuth,
  CurrentTenant,
  PlatformAdmin,
  RequirePermission,
  RequireTenant,
} from "../common/decorators.js";
import { parse } from "../common/zod.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";
import { ConsentBody, ProfileBody, WalletService } from "../tickets/wallet.service.js";
import { GateBody, ScanBody, ScannerService } from "./scanner.service.js";
import { DashboardsService } from "./dashboards.service.js";

const uuid = () => new ParseUUIDPipe();

@Controller("v1")
export class WalletScanController {
  constructor(
    @Inject(WalletService) private readonly wallet: WalletService,
    @Inject(ScannerService) private readonly scanner: ScannerService,
    @Inject(DashboardsService) private readonly dash: DashboardsService,
  ) {}

  // ------------------------------------------------------------ attendee wallet (Req 1.6)
  @Get("me/tickets")
  myTickets(@CurrentAuth() a: AuthUser) {
    return this.wallet.tickets(a);
  }

  @Get("me/tickets/:id/qr-seed")
  seed(@CurrentAuth() a: AuthUser, @Param("id", uuid()) id: string) {
    return this.wallet.qrSeed(a, id);
  }

  @Patch("me")
  profile(@CurrentAuth() a: AuthUser, @Body() b: unknown) {
    return this.wallet.updateProfile(a, parse(ProfileBody, b));
  }

  @Get("me/export")
  export(@CurrentAuth() a: AuthUser) {
    return this.wallet.exportMe(a);
  }

  @Delete("me")
  erase(@CurrentAuth() a: AuthUser, @Body() b: unknown) {
    parse(z.object({ confirm: z.literal("DELETE MY DATA") }), b);
    return this.wallet.eraseMe(a);
  }

  @Get("me/consents")
  consents(@CurrentAuth() a: AuthUser) {
    return this.wallet.consents(a);
  }

  @Put("me/consents")
  setConsent(@CurrentAuth() a: AuthUser, @Body() b: unknown) {
    return this.wallet.setConsent(a, parse(ConsentBody, b));
  }

  // ------------------------------------------------------------ gates and scanning (Req 6.2)
  @Post("events/:id/gates")
  @HttpCode(201)
  @RequirePermission("scan.devices.manage", { eventParam: "id" })
  gate(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.scanner.createGate(a, t, id, parse(GateBody, b));
  }

  @Get("events/:id/gates")
  @RequirePermission("scan.perform", { eventParam: "id" })
  gates(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
  ) {
    return this.scanner.gates(a, t, id);
  }

  @Post("scanner/events/:eventId/gates/:gateId/scan")
  @HttpCode(200)
  @RequirePermission("scan.perform", { eventParam: "eventId", gateParam: "gateId" })
  scan(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("eventId", uuid()) eventId: string,
    @Param("gateId", uuid()) gateId: string,
    @Body() b: unknown,
  ) {
    return this.scanner.scan(a, t, eventId, gateId, parse(ScanBody, b));
  }

  // ------------------------------------------------------------ dashboards (Req 1.3.5, 1.2.1)
  @Get("dashboard")
  @RequireTenant()
  @RequirePermission("event.view")
  organizer(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess) {
    return this.dash.organizer(a, t);
  }

  @Get("admin/overview")
  @PlatformAdmin()
  admin(@CurrentAuth() a: AuthUser, @Query("from") from?: string, @Query("to") to?: string) {
    const q = parse(
      z.object({
        from: z.string().datetime({ offset: true }).optional(),
        to: z.string().datetime({ offset: true }).optional(),
      }),
      { from, to },
    );
    const end = q.to ? new Date(q.to) : new Date();
    const start = q.from ? new Date(q.from) : new Date(end.getTime() - 30 * 86400_000);
    return this.dash.admin(a, start, end);
  }
}
