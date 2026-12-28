import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import { AppError } from "@ep/shared";
import { PlatformAdmin, Public } from "../common/decorators.js";
import { parse } from "../common/zod.js";
import type { AppRequest } from "../common/auth-types.js";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { FlowDecryptError, verifyMetaSignature } from "./crypto.js";
import { WaIngress } from "./ingress.service.js";
import { WaFlows } from "./flows.service.js";

const FlowEnvelope = z.object({
  encrypted_flow_data: z.string().max(200_000),
  encrypted_aes_key: z.string().max(2_000),
  initial_vector: z.string().max(100),
});

@Controller()
export class WhatsAppController {
  constructor(
    @Inject(WaIngress) private readonly ingress: WaIngress,
    @Inject(WaFlows) private readonly flows: WaFlows,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Meta's subscription check (Req 4.4.3). */
  @Get("webhooks/whatsapp")
  @Public()
  challenge(
    @Query("hub.mode") mode: string,
    @Query("hub.verify_token") token: string,
    @Query("hub.challenge") challenge: string,
    @Res() res: Response,
  ) {
    res.type("text/plain").send(this.ingress.verifyChallenge(mode, token, challenge));
  }

  @Post("webhooks/whatsapp")
  @Public()
  @HttpCode(200)
  webhook(
    @Req() req: AppRequest & { rawBody?: Buffer },
    @Headers("x-hub-signature-256") sig?: string,
  ) {
    if (!req.rawBody) throw new AppError("BAD_REQUEST", "Empty body");
    return this.ingress.accept(req.rawBody, sig);
  }

  /** Flows data-exchange endpoint. Body and reply are encrypted; reply is plain base64 text. */
  @Post("wa/flows/endpoint")
  @Public()
  async flow(
    @Req() req: AppRequest & { rawBody?: Buffer },
    @Headers("x-hub-signature-256") sig: string | undefined,
    @Body() b: unknown,
    @Res() res: Response,
  ) {
    if (!req.rawBody || !verifyMetaSignature(this.config.whatsapp.appSecret, req.rawBody, sig))
      throw new AppError("UNAUTHENTICATED", "Bad signature");
    try {
      const out = await this.flows.handle(parse(FlowEnvelope, b));
      res.status(200).type("text/plain").send(out);
    } catch (err) {
      if (err instanceof FlowDecryptError) {
        res.status(421).send(); // tells Meta to re-fetch our public key
        return;
      }
      throw err;
    }
  }

  @Get("v1/admin/whatsapp/dead-letters")
  @PlatformAdmin()
  dead() {
    return this.ingress.deadLetters();
  }

  @Post("v1/admin/whatsapp/dead-letters/:id/replay")
  @PlatformAdmin()
  @HttpCode(200)
  replay(@Param("id") id: string) {
    return this.ingress.replay(id);
  }

  @Get("v1/admin/whatsapp/templates")
  @PlatformAdmin()
  templates() {
    return this.ingress.templates();
  }

  @Post("v1/admin/whatsapp/templates/sync")
  @PlatformAdmin()
  @HttpCode(200)
  sync() {
    return this.ingress.syncTemplates();
  }
}
