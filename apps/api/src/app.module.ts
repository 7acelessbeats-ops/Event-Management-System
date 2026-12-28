import {
  Module,
  type DynamicModule,
  type MiddlewareConsumer,
  type NestModule,
} from "@nestjs/common";
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import type { NextFunction, Request, Response } from "express";
import type { Database } from "@ep/db";
import { CORRELATION_HEADER, runWithContext } from "@ep/observability";
import { CONFIG, DATABASE, NOTIFIER } from "./tokens.js";
import type { AppConfig } from "./config.js";
import type { Notifier } from "./common/notifier.js";
import { DbService } from "./common/db.service.js";
import { AuthGuard, PermissionGuard } from "./common/guards.js";
import { ProblemFilter } from "./common/problem.filter.js";
import { ImpersonationAuditInterceptor } from "./common/impersonation-audit.interceptor.js";
import { TokenService } from "./auth/token.service.js";
import { AuthService } from "./auth/auth.service.js";
import { AuthController } from "./auth/auth.controller.js";
import { TenantsService } from "./tenants/tenants.service.js";
import { TenantsController } from "./tenants/tenants.controller.js";
import { RbacService } from "./rbac/rbac.service.js";
import { RbacController } from "./rbac/rbac.controller.js";
import { AdminService } from "./admin/admin.service.js";
import { AdminController } from "./admin/admin.controller.js";
import { HealthController } from "./health.controller.js";
import { RateLimitGuard, RateLimiter, securityHeaders } from "./common/rate-limit.js";
import { VenuesService } from "./venues/venues.service.js";
import { VenuesController } from "./venues/venues.controller.js";
import { EventsService } from "./events/events.service.js";
import { EventsController } from "./events/events.controller.js";
import { InventoryService } from "./inventory/inventory.service.js";
import { HoldsService } from "./inventory/holds.service.js";
import { InventoryEvents } from "./inventory/inventory-events.js";
import { InventoryController } from "./inventory/inventory.controller.js";
import { HoldSweeper, PaymentPoller } from "./inventory/sweeper.js";
import { CheckoutService, OrderEvents } from "./payments/checkout.service.js";
import { PaymentsController } from "./payments/payments.controller.js";
import { TicketPassService } from "./tickets/ticket-pass.service.js";
import { WaSender } from "./whatsapp/sender.service.js";
import { WaShop } from "./whatsapp/shop.service.js";
import { WaDelivery } from "./whatsapp/delivery.service.js";
import { WaRouter } from "./whatsapp/router.service.js";
import { WaIngress } from "./whatsapp/ingress.service.js";
import { WaFlows } from "./whatsapp/flows.service.js";
import { WaWorker } from "./whatsapp/worker.js";
import { WhatsAppController } from "./whatsapp/whatsapp.controller.js";
import { WalletService } from "./tickets/wallet.service.js";
import { ScannerService } from "./scanning/scanner.service.js";
import { DashboardsService } from "./scanning/dashboards.service.js";
import { WalletScanController } from "./scanning/wallet-scan.controller.js";
import { BookingsService } from "./bookings/bookings.service.js";
import { BookingsController, BookingsWorker } from "./bookings/bookings.controller.js";
import { ResaleService } from "./resale/resale.service.js";

export interface AppDeps {
  config: AppConfig;
  db: Database;
  notifier: Notifier;
}

function correlation(req: Request, res: Response, next: NextFunction) {
  const incoming = req.headers[CORRELATION_HEADER];
  const id = typeof incoming === "string" && /^[\w-]{8,64}$/.test(incoming) ? incoming : undefined;
  runWithContext(id ? { correlationId: id } : {}, () => {
    next();
  });
}

@Module({})
export class AppModule implements NestModule {
  static register(deps: AppDeps): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        HealthController,
        AuthController,
        TenantsController,
        RbacController,
        AdminController,
        VenuesController,
        EventsController,
        InventoryController,
        PaymentsController,
        WhatsAppController,
        WalletScanController,
        BookingsController,
      ],
      providers: [
        { provide: CONFIG, useValue: deps.config },
        { provide: DATABASE, useValue: deps.db },
        { provide: NOTIFIER, useValue: deps.notifier },
        DbService,
        TokenService,
        AuthService,
        TenantsService,
        RbacService,
        AdminService,
        VenuesService,
        EventsService,
        InventoryService,
        HoldsService,
        InventoryEvents,
        HoldSweeper,
        PaymentPoller,
        CheckoutService,
        OrderEvents,
        TicketPassService,
        WaSender,
        WaShop,
        WaDelivery,
        WaRouter,
        WaIngress,
        WaFlows,
        WaWorker,
        WalletService,
        ScannerService,
        DashboardsService,
        BookingsService,
        BookingsWorker,
        ResaleService,
        // Guard order matters: authenticate, then authorise.
        RateLimiter,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
        { provide: APP_GUARD, useClass: RateLimitGuard },
        { provide: APP_INTERCEPTOR, useClass: ImpersonationAuditInterceptor },
        { provide: APP_FILTER, useClass: ProblemFilter },
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(securityHeaders, correlation).forRoutes("*");
  }
}
