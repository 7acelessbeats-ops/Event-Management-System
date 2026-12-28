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
  Put,
  Query,
} from "@nestjs/common";
import { z } from "zod";
import { AppError } from "@ep/shared";
import { CurrentAuth, CurrentTenant, Public, RequirePermission } from "../common/decorators.js";
import { parse } from "../common/zod.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";
import {
  AmenityBody,
  CreateLayoutBody,
  CreateSpaceBody,
  CreateVenueBody,
  SaveVersionBody,
  SpaceAmenitiesBody,
  UpdateVenueBody,
  VenuesService,
} from "./venues.service.js";

const uuid = () => new ParseUUIDPipe();

@Controller("v1")
export class VenuesController {
  constructor(@Inject(VenuesService) private readonly v: VenuesService) {}

  @Post("venues")
  @HttpCode(201)
  @RequirePermission("venue.edit")
  create(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess, @Body() b: unknown) {
    return this.v.createVenue(a, t, parse(CreateVenueBody, b));
  }

  @Get("venues")
  @RequirePermission("venue.view")
  list(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess) {
    return this.v.listVenues(a, t);
  }

  @Get("venues/:id")
  @RequirePermission("venue.view")
  get(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
  ) {
    return this.v.getVenue(a, t, id);
  }

  @Patch("venues/:id")
  @RequirePermission("venue.edit")
  update(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.v.updateVenue(a, t, id, parse(UpdateVenueBody, b));
  }

  @Post("venues/:id/spaces")
  @HttpCode(201)
  @RequirePermission("venue.edit")
  space(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.v.createSpace(a, t, id, parse(CreateSpaceBody, b));
  }

  @Post("amenity-tags")
  @HttpCode(201)
  @RequirePermission("venue.edit")
  amenity(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess, @Body() b: unknown) {
    return this.v.createAmenity(a, t, parse(AmenityBody, b));
  }

  @Get("amenity-tags")
  @RequirePermission("venue.view")
  amenities(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess) {
    return this.v.listAmenities(a, t);
  }

  @Put("spaces/:id/amenities")
  @RequirePermission("venue.edit")
  setAmenities(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.v.setSpaceAmenities(a, t, id, parse(SpaceAmenitiesBody, b));
  }

  @Post("spaces/:id/layouts")
  @HttpCode(201)
  @RequirePermission("layout.edit")
  layout(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.v.createLayout(a, t, id, parse(CreateLayoutBody, b));
  }

  @Get("spaces/:id/layouts")
  @RequirePermission("venue.view")
  layouts(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
  ) {
    return this.v.listLayouts(a, t, id);
  }

  @Post("layouts/:id/versions")
  @HttpCode(201)
  @RequirePermission("layout.edit")
  save(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.v.saveVersion(a, t, id, parse(SaveVersionBody, b).doc);
  }

  @Get("layouts/:id/versions/:version")
  @RequirePermission("venue.view")
  version(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Param("version") version: string,
  ) {
    if (version !== "latest" && !/^\d+$/.test(version))
      throw new AppError("BAD_REQUEST", "version must be a number or 'latest'");
    return this.v.getVersion(a, t, id, version === "latest" ? "latest" : Number(version));
  }

  @Post("layouts/:id/clone")
  @HttpCode(201)
  @RequirePermission("layout.edit")
  clone(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.v.cloneLayout(a, t, id, parse(CreateLayoutBody, b).name);
  }

  @Get("public/venues")
  @Public()
  publicVenues(@Query("city") city?: string) {
    return this.v.publicVenues(parse(z.string().max(80).optional(), city));
  }
}
