import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import { AppError } from "@ep/shared";
import { CurrentAuth, CurrentTenant, Public, RequirePermission } from "../common/decorators.js";
import { parse } from "../common/zod.js";
import type { AppRequest, AuthUser, TenantAccess } from "../common/auth-types.js";
import { CheckoutBody, CheckoutService, ProviderBody, RefundBody } from "./checkout.service.js";
import { TicketPassService } from "../tickets/ticket-pass.service.js";

const uuid = () => new ParseUUIDPipe();
const tok = (h?: string) => {
  if (!h || h.length < 20 || h.length > 100)
    throw new AppError("UNAUTHENTICATED", "Send the X-Order-Token you got at checkout");
  return h;
};

@Controller()
export class PaymentsController {
  constructor(
    @Inject(CheckoutService) private readonly co: CheckoutService,
    @Inject(TicketPassService) private readonly passes: TicketPassService,
  ) {}

  @Post("v1/checkout")
  @Public()
  @HttpCode(201)
  checkout(@Body() b: unknown, @Req() req: AppRequest) {
    return this.co.createOrder(parse(CheckoutBody, b), { userId: req.auth?.userId });
  }

  @Get("v1/orders/:id")
  @Public()
  order(@Param("id", uuid()) id: string, @Headers("x-order-token") t?: string) {
    return this.co.getOrder(id, tok(t));
  }

  @Post("v1/orders/:id/payment-intents")
  @Public()
  @HttpCode(201)
  pay(@Param("id", uuid()) id: string, @Body() b: unknown, @Headers("x-order-token") t?: string) {
    return this.co.startPayment(id, tok(t), parse(ProviderBody, b).provider);
  }

  @Post("v1/orders/:id/payment-links")
  @Public()
  @HttpCode(201)
  link(@Param("id", uuid()) id: string, @Headers("x-order-token") t?: string) {
    return this.co.createPaymentLink(id, tok(t));
  }

  @Get("v1/pay/links/:token")
  @Public()
  openLink(@Param("token") token: string) {
    if (!/^[\w-]{40,60}$/.test(token)) throw new AppError("NOT_FOUND", "Link not found");
    return this.co.openLink(token);
  }

  @Post("v1/pay/links/:token/start")
  @Public()
  @HttpCode(201)
  startLink(@Param("token") token: string, @Body() b: unknown) {
    if (!/^[\w-]{40,60}$/.test(token)) throw new AppError("NOT_FOUND", "Link not found");
    return this.co.startFromLink(token, parse(ProviderBody, b).provider);
  }

  /** Gateways post here. Signature checked on the raw bytes before anything else. */
  @Post("webhooks/payments/:provider")
  @Public()
  @HttpCode(200)
  webhook(@Param("provider") provider: string, @Req() req: AppRequest & { rawBody?: Buffer }) {
    if (!req.rawBody) throw new AppError("BAD_REQUEST", "Empty body");
    return this.co.handleWebhook(provider, req.rawBody, req.headers, req.ip ?? "");
  }

  @Post("v1/orders/:id/refunds")
  @HttpCode(201)
  @RequirePermission("order.refund")
  refund(
    @CurrentAuth() a: AuthUser,
    @CurrentTenant() t: TenantAccess,
    @Param("id", uuid()) id: string,
    @Body() b: unknown,
  ) {
    return this.co.refund(a, t, id, parse(RefundBody, b));
  }

  @Get("v1/finance/balances")
  @RequirePermission("payout.view")
  balances(@CurrentAuth() a: AuthUser, @CurrentTenant() t: TenantAccess) {
    return this.co.balances(a, t);
  }

  @Get("v1/orders/:id/tickets/:ticketId/pass.pdf")
  @Public()
  async pdf(
    @Param("id", uuid()) id: string,
    @Param("ticketId", uuid()) ticketId: string,
    @Headers("x-order-token") t: string | undefined,
    @Res() res: Response,
  ) {
    await this.co.getOrder(id, tok(t)); // proves the buyer owns the order
    const pdf = await this.passes.pdfFor(ticketId, id);
    res
      .type("application/pdf")
      .setHeader("content-disposition", `inline; filename="ticket-${pdf.code}.pdf"`)
      .send(pdf.bytes);
  }
}
