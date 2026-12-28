import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { z } from "zod";
import { CurrentAuth, CurrentTenant, Public, RequirePermission } from "../common/decorators.js";
import { parse } from "../common/zod.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";
import {
  AccessCodeBody,
  AddOnBody,
  CreateEventBody,
  EventsService,
  QuoteBody,
  SearchQuery,
  SessionBody,
  TicketTypeBody,
  UpdateEventBody,
} from "./events.service.js";

const uuid = () => new ParseUUIDPipe();

@Controller("v1")
export class EventsController {
  constructor(@Inject(EventsService) private readonly ev: EventsService) {}

  @Post("events")
  @HttpCode(201)
  @RequirePermission("event.create")
  create(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess, @Body() b: unknown) {
    return this.ev.create(a, t, parse(CreateEventBody, b));
  }

  @Get("events")
  @RequirePermission("event.view")
  list(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Query("status") status?: string,
  ) {
    return this.ev.list(
      a,
      t,
      parse(z.enum(["draft", "published", "paused", "ended", "cancelled"]).optional(), status),
    );
  }

  @Get("events/:id")
  @RequirePermission("event.view", { eventParam: "id" })
  get(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
  ) {
    return this.ev.get(a, t, id);
  }

  @Patch("events/:id")
  @RequirePermission("event.edit", { eventParam: "id" })
  update(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.ev.update(a, t, id, parse(UpdateEventBody, b));
  }

  @Post("events/:id/ticket-types")
  @HttpCode(201)
  @RequirePermission("event.edit", { eventParam: "id" })
  ticketType(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.ev.addTicketType(a, t, id, parse(TicketTypeBody, b));
  }

  @Post("events/:id/add-ons")
  @HttpCode(201)
  @RequirePermission("event.edit", { eventParam: "id" })
  addOn(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.ev.addAddOn(a, t, id, parse(AddOnBody, b));
  }

  @Post("events/:id/sessions")
  @HttpCode(201)
  @RequirePermission("event.edit", { eventParam: "id" })
  session(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.ev.addSession(a, t, id, parse(SessionBody, b));
  }

  @Post("events/:id/access-codes")
  @HttpCode(201)
  @RequirePermission("event.edit", { eventParam: "id" })
  code(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.ev.addAccessCode(a, t, id, parse(AccessCodeBody, b));
  }

  @Post("events/:id/publish")
  @HttpCode(200)
  @RequirePermission("event.publish", { eventParam: "id" })
  publish(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    const opts = parse(z.object({ confirmUnmapped: z.boolean().optional() }), b ?? {});
    return this.ev.publish(a, t, id, opts);
  }

  @Get("public/events")
  @Public()
  search(@Query() q: unknown) {
    return this.ev.search(parse(SearchQuery, q));
  }

  @Get("public/events/:id")
  @Public()
  publicEvent(@Param("id", uuid()) id: string) {
    return this.ev.publicEvent(id);
  }

  @Post("public/events/:id/quote")
  @Public()
  @HttpCode(200)
  quote(@Param("id", uuid()) id: string, @Body() b: unknown) {
    return this.ev.quote(id, parse(QuoteBody, b));
  }
}
