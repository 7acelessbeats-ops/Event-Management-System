import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import { AppError } from "@ep/shared";
import { createLogger } from "@ep/observability";
import { CurrentAuth, CurrentTenant, Public, RequirePermission } from "../common/decorators.js";
import { parse } from "../common/zod.js";
import type { AppRequest, AuthUser, TenantAccess } from "../common/auth-types.js";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { BookingsService, EntryBody, InquiryBody, QuoteBody } from "./bookings.service.js";
import { ConfirmBody, ListBody, ResaleService, TransferBody } from "../resale/resale.service.js";

const uuid = () => new ParseUUIDPipe();
const log = createLogger({ service: "api" });

@Controller()
export class BookingsController {
  constructor(
    @Inject(BookingsService) private readonly b: BookingsService,
    @Inject(ResaleService) private readonly r: ResaleService,
  ) {}

  // ------------------------------------------------------------ venue calendar
  @Post("v1/spaces/:id/calendar-entries")
  @HttpCode(201)
  @RequirePermission("calendar.manage")
  entry(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() body: unknown,
  ) {
    return this.b.createEntry(a, t, id, parse(EntryBody, body));
  }

  @Get("v1/spaces/:id/calendar")
  @RequirePermission("venue.view")
  calendar(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const q = parse(
      z.object({
        from: z.string().datetime({ offset: true }).optional(),
        to: z.string().datetime({ offset: true }).optional(),
      }),
      { from, to },
    );
    return this.b.list(a, t, id, q.from, q.to);
  }

  @Post("v1/calendar-entries/:id/confirm")
  @HttpCode(200)
  @RequirePermission("calendar.manage")
  confirm(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
  ) {
    return this.b.confirm(a, t, id);
  }

  @Post("v1/calendar-entries/:id/challenge")
  @HttpCode(200)
  @RequirePermission("calendar.manage")
  challenge(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() body: unknown,
  ) {
    return this.b.challenge(
      a,
      t,
      id,
      parse(z.object({ hours: z.number().int().min(1).max(336).default(48) }), body ?? {}).hours,
    );
  }

  @Delete("v1/calendar-entries/:id")
  @RequirePermission("calendar.manage")
  release(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
  ) {
    return this.b.release(a, t, id);
  }

  // ------------------------------------------------------------ RFP
  @Post("v1/inquiries")
  @HttpCode(201)
  @RequirePermission("event.create")
  inquiry(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess, @Body() body: unknown) {
    return this.b.createInquiry(a, t, parse(InquiryBody, body));
  }

  @Get("v1/inquiries")
  @RequirePermission("venue.view")
  inquiries(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess) {
    return this.b.inquiries(a, t);
  }

  @Post("v1/inquiries/:id/quotes")
  @HttpCode(201)
  @RequirePermission("inquiry.respond")
  quote(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() body: unknown,
  ) {
    return this.b.quote(a, t, id, parse(QuoteBody, body));
  }

  @Post("v1/quotes/:id/accept")
  @HttpCode(200)
  @RequirePermission("event.create")
  accept(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
  ) {
    return this.b.acceptQuote(a, t, id);
  }

  // ------------------------------------------------------------ iCal
  @Post("v1/spaces/:id/ical-export")
  @HttpCode(201)
  @RequirePermission("calendar.manage")
  icalExport(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
  ) {
    return this.b.createIcalExport(a, t, id);
  }

  @Post("v1/spaces/:id/ical-imports")
  @HttpCode(201)
  @RequirePermission("calendar.manage")
  icalImport(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() body: unknown,
  ) {
    return this.b.addIcalImport(
      a,
      t,
      id,
      parse(z.object({ url: z.string().url().startsWith("https://").max(1000) }), body).url,
    );
  }

  @Post("v1/ical-imports/:id/sync")
  @HttpCode(200)
  @RequirePermission("calendar.manage")
  icalSync(@CurrentTenant() t: TenantAccess, @Param("id", uuid()) id: string) {
    return this.b.syncIcalFeed(t.tenantId, id);
  }

  @Get("ical/:token")
  @Public()
  async ics(@Param("token") token: string, @Res() res: Response) {
    const m = /^([\w-]{30,40})\.ics$/.exec(token);
    if (!m) throw new AppError("NOT_FOUND", "Feed not found");
    res.type("text/calendar; charset=utf-8").send(await this.b.icalFeed(m[1]!));
  }

  // ------------------------------------------------------------ transfers + resale
  @Post("v1/me/tickets/:id/transfers")
  @HttpCode(201)
  transfer(@CurrentAuth() a: AuthUser, @Param("id", uuid()) id: string, @Body() body: unknown) {
    return this.r.startTransfer(a, id, parse(TransferBody, body));
  }

  @Post("v1/me/transfers/:id/confirm")
  @HttpCode(200)
  confirmTransfer(
    @CurrentAuth() a: AuthUser,
    @Param("id", uuid()) id: string,
    @Body() body: unknown,
  ) {
    return this.r.confirmTransfer(a, id, parse(ConfirmBody, body).code);
  }

  @Post("v1/me/tickets/:id/resale")
  @HttpCode(201)
  listForResale(
    @CurrentAuth() a: AuthUser,
    @Param("id", uuid()) id: string,
    @Body() body: unknown,
  ) {
    return this.r.list(a, id, parse(ListBody, body));
  }

  @Delete("v1/me/resale/:id")
  withdraw(@CurrentAuth() a: AuthUser, @Param("id", uuid()) id: string) {
    return this.r.withdraw(a, id);
  }

  @Get("v1/public/events/:id/resale")
  @Public()
  listings(@Param("id", uuid()) id: string) {
    return this.r.publicListings(id);
  }

  @Post("v1/resale/:id/hold")
  @Public()
  @HttpCode(201)
  holdListing(@Param("id", uuid()) id: string, @Req() req: AppRequest) {
    return this.r.holdListing(id, req.auth?.userId);
  }
}

/** Expire holds and challenges, nudge slow inquiry replies, re-pull iCal feeds. Off in tests. */
@Injectable()
export class BookingsWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(BookingsService) private readonly b: BookingsService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap() {
    if (this.config.env === "test") return;
    this.timer = setInterval(
      () => void this.b.sweep().catch((err) => log.error({ err }, "calendar sweep failed")),
      60_000,
    );
    this.timer.unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }
}
