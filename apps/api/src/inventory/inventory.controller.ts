import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  Sse,
} from "@nestjs/common";
import type { Observable } from "rxjs";
import { AppError } from "@ep/shared";
import { CurrentAuth, CurrentTenant, Public, RequirePermission } from "../common/decorators.js";
import { parse } from "../common/zod.js";
import { RateLimit } from "../common/rate-limit.js";
import type { AppRequest, AuthUser, TenantAccess } from "../common/auth-types.js";
import {
  AttachSeatmapBody,
  InventoryService,
  OrgHoldBody,
  TierMappingBody,
} from "./inventory.service.js";
import { CreateHoldBody, HoldsService } from "./holds.service.js";
import { InventoryEvents, type SeatmapDelta } from "./inventory-events.js";

const uuid = () => new ParseUUIDPipe();

function token(h: string | undefined): string {
  if (!h || h.length < 20 || h.length > 100)
    throw new AppError("UNAUTHENTICATED", "Send the X-Hold-Token you got when the hold was made");
  return h;
}

@Controller("v1")
export class InventoryController {
  constructor(
    @Inject(InventoryService) private readonly inv: InventoryService,
    @Inject(HoldsService) private readonly holds: HoldsService,
    @Inject(InventoryEvents) private readonly events: InventoryEvents,
  ) {}

  // ------------------------------------------------------------ organizer
  @Post("events/:id/seatmap")
  @HttpCode(201)
  @RequirePermission("event.edit", { eventParam: "id" })
  attach(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.inv.attachSeatmap(a, t, id, parse(AttachSeatmapBody, b));
  }

  @Put("events/:id/tier-mapping")
  @RequirePermission("event.edit", { eventParam: "id" })
  map(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.inv.mapTiers(a, t, id, parse(TierMappingBody, b));
  }

  @Post("events/:id/org-holds")
  @HttpCode(200)
  @RequirePermission("event.edit", { eventParam: "id" })
  orgHold(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.inv.orgHold(a, t, id, parse(OrgHoldBody, b), false);
  }

  @Delete("events/:id/org-holds")
  @HttpCode(200)
  @RequirePermission("event.edit", { eventParam: "id" })
  orgRelease(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.inv.orgHold(a, t, id, parse(OrgHoldBody, b), true);
  }

  @Get("events/:id/inventory")
  @RequirePermission("event.view", { eventParam: "id" })
  summary(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
  ) {
    return this.inv.summary(a, t, id);
  }

  // ------------------------------------------------------------ buyers (any channel)
  @Get("public/events/:id/seatmap")
  @Public()
  seatmap(@Param("id", uuid()) id: string) {
    return this.inv.publicSeatmap(id);
  }

  @Sse("public/events/:id/seatmap/stream")
  @Public()
  stream(@Param("id", uuid()) id: string): Observable<{ data: SeatmapDelta }> {
    return this.events.stream(id);
  }

  @Post("holds")
  @RateLimit("holds", 600)
  @Public()
  @HttpCode(201)
  create(@Body() b: unknown, @Req() req: AppRequest, @Headers("idempotency-key") idem?: string) {
    if (idem !== undefined && !/^[\w-]{8,100}$/.test(idem))
      throw new AppError("BAD_REQUEST", "Idempotency-Key must be 8–100 letters, digits, - or _");
    return this.holds.create(parse(CreateHoldBody, b), {
      userId: req.auth?.userId,
      idempotencyKey: idem,
    });
  }

  @Get("holds/:id")
  @Public()
  get(@Param("id", uuid()) id: string, @Headers("x-hold-token") tok?: string) {
    return this.holds.get(id, token(tok));
  }

  @Post("holds/:id/extend")
  @Public()
  @HttpCode(200)
  extend(@Param("id", uuid()) id: string, @Headers("x-hold-token") tok?: string) {
    return this.holds.extend(id, token(tok));
  }

  @Delete("holds/:id")
  @Public()
  @HttpCode(204)
  release(@Param("id", uuid()) id: string, @Headers("x-hold-token") tok?: string) {
    return this.holds.release(id, token(tok));
  }
}
