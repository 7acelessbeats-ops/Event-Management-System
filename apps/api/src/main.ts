import "reflect-metadata";
import { createLogger, initTracing } from "@ep/observability";
import { loadMigrations, migrate, MIGRATION_DIRS, PgDatabase } from "@ep/db";

const tracing = initTracing({ serviceName: "api" });
const log = createLogger({ service: "api" });

async function bootstrap() {
  // Nest is imported after tracing starts so its HTTP layer is instrumented.
  const { NestFactory } = await import("@nestjs/core");
  const { AppModule } = await import("./app.module.js");
  const { loadConfig } = await import("./config.js");
  const { LogNotifier } = await import("./common/notifier.js");

  const config = await loadConfig();
  const url = process.env.DATABASE_URL ?? "postgres://ep:ep_dev_only@127.0.0.1:5432/ep";
  const db = PgDatabase.fromUrl(url);
  if (config.env === "dev") await migrate(db, await loadMigrations(MIGRATION_DIRS));

  const app = await NestFactory.create(
    AppModule.register({ config, db, notifier: new LogNotifier() }),
    {
      logger: ["error", "warn"],
      rawBody: true,
    },
  );
  app.getHttpAdapter().getInstance().set("trust proxy", 1);
  app.enableShutdownHooks();
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "127.0.0.1";
  await app.listen(port, host);
  log.info({ port, host }, "api listening");

  process.on("SIGTERM", () => {
    void app
      .close()
      .then(() => db.close())
      .then(() => tracing.shutdown());
  });
}

bootstrap().catch((err) => {
  log.fatal({ err }, "api failed to start");
  process.exit(1);
});
