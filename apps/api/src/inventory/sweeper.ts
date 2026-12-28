import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { createLogger } from "@ep/observability";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { HoldsService } from "./holds.service.js";
import { CheckoutService } from "../payments/checkout.service.js";

const log = createLogger({ service: "api" });

/** Releases lapsed holds every second so seats come back within 5 s (Req 3.2.5). Off in tests. */
@Injectable()
export class HoldSweeper implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(
    @Inject(HoldsService) private readonly holds: HoldsService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.env === "test") return;
    this.timer = setInterval(() => void this.tick(), 1000);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const n = await this.holds.sweepExpired();
      if (n) log.info({ released: n }, "expired holds released");
    } catch (err) {
      log.error({ err }, "hold sweeper failed");
    } finally {
      this.busy = false;
    }
  }
}

/** Every minute, ask gateways about payments whose webhook is 15+ minutes late (Req 5.1.5). */
@Injectable()
export class PaymentPoller implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(CheckoutService) private readonly checkout: CheckoutService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.env === "test") return;
    this.timer = setInterval(() => {
      this.checkout.pollStale().catch((err) => log.error({ err }, "payment poll failed"));
    }, 60_000);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
