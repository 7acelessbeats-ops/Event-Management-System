import { Controller, Get } from "@nestjs/common";
import { Public } from "./common/decorators.js";

@Controller()
export class HealthController {
  @Get("healthz")
  @Public()
  health() {
    return { status: "ok", service: "api" };
  }
}
