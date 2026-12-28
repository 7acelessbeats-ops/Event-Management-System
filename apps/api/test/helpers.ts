import "reflect-metadata";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { createTestDatabase } from "@ep/db/testing";
import type { Database } from "@ep/db";
import { AppModule } from "../src/app.module.js";
import { devConfig, type AppConfig } from "../src/config.js";
import { MemoryNotifier } from "../src/common/notifier.js";
import { totp } from "../src/auth/totp.js";

/** Records outbound calls and answers them from registered routes. Unmatched calls fail loudly. */
export class FakeHttp {
  readonly calls: { url: string; init?: RequestInit; body: string }[] = [];
  private routes: {
    test: (url: string, init?: RequestInit) => boolean;
    reply: (url: string, init?: RequestInit) => Response | Promise<Response>;
  }[] = [];

  on(
    test: RegExp | ((url: string, init?: RequestInit) => boolean),
    reply: (url: string, init?: RequestInit) => Response | Promise<Response>,
  ) {
    this.routes.unshift({ test: typeof test === "function" ? test : (u) => test.test(u), reply });
    return this;
  }

  json(test: RegExp, body: unknown, status = 200) {
    return this.on(
      test,
      () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
    );
  }

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === "string" ? init.body : init?.body ? "[binary]" : "";
    this.calls.push({ url, init, body });
    const r = this.routes.find((x) => x.test(url, init));
    if (!r) throw new Error(`FakeHttp: no route for ${init?.method ?? "GET"} ${url}`);
    return r.reply(url, init);
  };

  callsTo(re: RegExp) {
    return this.calls.filter((c) => re.test(c.url));
  }
}

export interface TestApp {
  app: INestApplication;
  db: Database;
  config: AppConfig;
  notifier: MemoryNotifier;
  httpOut: FakeHttp;
  http: () => ReturnType<typeof request>;
  close: () => Promise<void>;
}

export async function createTestApp(
  opts: { db?: Database; configure?: (c: AppConfig) => void } = {},
): Promise<TestApp> {
  const db = opts.db ?? (await createTestDatabase());
  const notifier = new MemoryNotifier();
  const config = await devConfig("test");
  const httpOut = new FakeHttp();
  config.fetch = httpOut.fetch;
  opts.configure?.(config);
  const mod = await Test.createTestingModule({
    imports: [AppModule.register({ config, db, notifier })],
  }).compile();
  const app = mod.createNestApplication({ logger: false, rawBody: true });
  await app.init();
  return {
    app,
    db,
    config,
    notifier,
    httpOut,
    http: () => request(app.getHttpServer()),
    close: async () => {
      await app.close();
      await db.close();
    },
  };
}
export interface Session {
  accessToken: string;
  refreshToken: string;
  userId: string;
}

export async function login(t: TestApp, email: string): Promise<Session> {
  const r1 = await t.http().post("/v1/auth/otp/request").send({ email }).expect(202);
  const r2 = await t
    .http()
    .post("/v1/auth/otp/verify")
    .send({ challengeId: r1.body.challengeId, code: r1.body.devCode })
    .expect(200);
  return r2.body as Session;
}

export const bearer = (s: { accessToken: string }) => ({
  Authorization: `Bearer ${s.accessToken}`,
});

/** Enrol TOTP and return an MFA-marked session. */
export async function withMfa(t: TestApp, s: Session): Promise<Session> {
  const e = await t.http().post("/v1/auth/mfa/enroll").set(bearer(s)).expect(200);
  const c = await t
    .http()
    .post("/v1/auth/mfa/confirm")
    .set(bearer(s))
    .send({ code: totp(e.body.secret) })
    .expect(200);
  return { ...s, accessToken: c.body.accessToken };
}

export async function createTenant(t: TestApp, s: Session, slug: string, type = "organizer") {
  const r = await t
    .http()
    .post("/v1/tenants")
    .set(bearer(s))
    .send({ type, slug, displayName: slug.replace(/-/g, " "), country: "ZA", currency: "ZAR" })
    .expect(201);
  return r.body as { id: string; slug: string; ownerRoleId: string };
}
