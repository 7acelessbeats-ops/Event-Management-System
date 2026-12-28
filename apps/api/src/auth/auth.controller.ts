import { Body, Controller, HttpCode, Inject, Post, Req } from "@nestjs/common";
import { z } from "zod";
import { E164 } from "@ep/shared";
import { CurrentAuth, Public } from "../common/decorators.js";
import { RateLimit } from "../common/rate-limit.js";
import { parse } from "../common/zod.js";
import type { AppRequest, AuthUser } from "../common/auth-types.js";
import { AuthService } from "./auth.service.js";

const OtpRequest = z.union([
  z.object({ email: z.string().email().max(254) }),
  z.object({ phone: E164 }),
]);
const OtpVerify = z.object({ challengeId: z.string().uuid(), code: z.string().regex(/^\d{6}$/) });
const Refresh = z.object({ refreshToken: z.string().min(20).max(200) });
const MfaCode = z.object({ code: z.string().regex(/^\d{6}$/) });
const PasswordLogin = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(128),
});
const SetPassword = z.object({
  password: z.string().max(128),
  currentPassword: z.string().max(128).optional(),
});

@Controller("v1/auth")
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Post("otp/request")
  @RateLimit("auth", 20)
  @Public()
  @HttpCode(202)
  request(@Body() body: unknown) {
    const b = parse(OtpRequest, body);
    return this.auth.requestOtp(
      "email" in b ? { kind: "email", value: b.email } : { kind: "phone", value: b.phone },
    );
  }

  @Post("otp/verify")
  @RateLimit("auth", 20)
  @Public()
  @HttpCode(200)
  verify(@Body() body: unknown, @Req() req: AppRequest) {
    const b = parse(OtpVerify, body);
    return this.auth.verifyOtp(b.challengeId, b.code, {
      ip: req.ip,
      userAgent: req.headers["user-agent"],
    });
  }

  @Post("password/login")
  @RateLimit("auth", 20)
  @Public()
  @HttpCode(200)
  passwordLogin(@Body() body: unknown, @Req() req: AppRequest) {
    const b = parse(PasswordLogin, body);
    return this.auth.passwordLogin(b.email, b.password, {
      ip: req.ip,
      userAgent: req.headers["user-agent"],
    });
  }

  @Post("password")
  @HttpCode(204)
  setPassword(@CurrentAuth() a: AuthUser, @Body() body: unknown) {
    const b = parse(SetPassword, body);
    return this.auth.setPassword(a, b.password, b.currentPassword);
  }

  @Post("refresh")
  @Public()
  @HttpCode(200)
  refresh(@Body() body: unknown) {
    return this.auth.refresh(parse(Refresh, body).refreshToken);
  }

  @Post("logout")
  @HttpCode(204)
  logout(@CurrentAuth() a: AuthUser) {
    return this.auth.logout(a);
  }

  @Post("mfa/enroll")
  @HttpCode(200)
  enroll(@CurrentAuth() a: AuthUser) {
    return this.auth.mfaEnroll(a);
  }

  @Post("mfa/confirm")
  @HttpCode(200)
  confirm(@CurrentAuth() a: AuthUser, @Body() body: unknown) {
    return this.auth.mfaVerify(a, parse(MfaCode, body).code, "confirm");
  }

  @Post("mfa/verify")
  @HttpCode(200)
  stepUp(@CurrentAuth() a: AuthUser, @Body() body: unknown) {
    return this.auth.mfaVerify(a, parse(MfaCode, body).code, "step_up");
  }
}
