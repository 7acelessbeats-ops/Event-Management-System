import { createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import {
  exportPKCS8,
  exportSPKI,
  generateKeyPair,
  importPKCS8,
  importSPKI,
  type KeyLike,
} from "jose";

/** HTTP client used for every outbound call (payment gateways, Meta). Swapped for a stub in tests. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface PayFastConfig {
  merchantId: string;
  merchantKey: string;
  passphrase: string;
  sandbox: boolean;
  /** Source IPs allowed to send ITNs. Empty = skip the check (sandbox/tests only). */
  allowedIps: string[];
}

export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
}

export interface WhatsAppConfig {
  appSecret: string;
  verifyToken: string;
  accessToken: string;
  phoneNumberId: string;
  wabaId: string;
  graphUrl: string;
  /** PEM private key whose public half is registered for Flows encryption. */
  flowPrivateKey: KeyObject;
  /** Published Flow id; when empty the bot uses chat buttons instead of a Flow. */
  flowId: string;
  /** Messages per second per number (Meta tier limit). */
  ratePerSec: number;
}

export interface AppConfig {
  env: "dev" | "test" | "staging" | "prod";
  issuer: string;
  jwtPrivateKey: KeyLike;
  jwtPublicKey: KeyLike;
  accessTtlSec: number;
  refreshTtlDays: number;
  otpTtlSec: number;
  otpPepper: string;
  /** 32-byte key for encrypting MFA secrets. KMS-backed in deployed envs. */
  mfaKey: Buffer;
  /** 32-byte key for encrypting ticket QR secrets (design §5.3). */
  ticketKey: Buffer;
  /** Ed25519 key that signs static QR codes (PDF / WhatsApp image). */
  qrSigningKey: KeyObject;
  /** Where buyers open payment links, e.g. https://pay.platform.com */
  publicBaseUrl: string;
  /** Where gateways send webhooks, e.g. https://api.platform.com */
  apiBaseUrl: string;
  payfast: PayFastConfig;
  stripe: StripeConfig;
  whatsapp: WhatsAppConfig;
  fetch: FetchLike;
  /** Multiplies every rate limit (tests run many requests from one IP). */
  rateLimitMultiplier: number;
  /** Role switched to per transaction when the pool logs in as owner (dev/test only). */
  appRole?: string;
  /** Return OTP codes in API responses. Never true outside dev/test. */
  echoOtp: boolean;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`Missing env ${key}`);
  return v;
}

function key32(env: NodeJS.ProcessEnv, name: string): Buffer {
  const b = Buffer.from(required(env, name), "base64");
  if (b.length !== 32) throw new Error(`${name} must be 32 bytes base64`);
  return b;
}

/** Deployed config. Secrets come from env injected by the secrets manager. */
export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<AppConfig> {
  const appEnv = (env.APP_ENV ?? "dev") as AppConfig["env"];
  if (appEnv === "dev" || appEnv === "test") return devConfig(appEnv);
  return {
    env: appEnv,
    issuer: env.AUTH_ISSUER ?? "https://api.platform.com",
    jwtPrivateKey: await importPKCS8(required(env, "AUTH_JWT_PRIVATE_KEY"), "EdDSA"),
    jwtPublicKey: await importSPKI(required(env, "AUTH_JWT_PUBLIC_KEY"), "EdDSA"),
    accessTtlSec: Number(env.AUTH_ACCESS_TTL_SEC ?? 600),
    refreshTtlDays: Number(env.AUTH_REFRESH_TTL_DAYS ?? 30),
    otpTtlSec: 600,
    otpPepper: required(env, "OTP_PEPPER"),
    mfaKey: key32(env, "MFA_ENCRYPTION_KEY"),
    ticketKey: key32(env, "TICKET_ENCRYPTION_KEY"),
    qrSigningKey: createPrivateKey(required(env, "QR_SIGNING_KEY")),
    publicBaseUrl: required(env, "PUBLIC_BASE_URL"),
    apiBaseUrl: required(env, "API_BASE_URL"),
    payfast: {
      merchantId: required(env, "PAYFAST_MERCHANT_ID"),
      merchantKey: required(env, "PAYFAST_MERCHANT_KEY"),
      passphrase: required(env, "PAYFAST_PASSPHRASE"),
      sandbox: env.PAYFAST_SANDBOX === "true",
      // PayFast's published ITN source ranges are set in env per their docs.
      allowedIps: (env.PAYFAST_ALLOWED_IPS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    },
    stripe: {
      secretKey: required(env, "STRIPE_SECRET_KEY"),
      webhookSecret: required(env, "STRIPE_WEBHOOK_SECRET"),
    },
    whatsapp: {
      appSecret: required(env, "WA_APP_SECRET"),
      verifyToken: required(env, "WA_VERIFY_TOKEN"),
      accessToken: required(env, "WA_ACCESS_TOKEN"),
      phoneNumberId: required(env, "WA_PHONE_NUMBER_ID"),
      wabaId: required(env, "WA_WABA_ID"),
      graphUrl: env.WA_GRAPH_URL ?? "https://graph.facebook.com/v21.0",
      flowPrivateKey: createPrivateKey({
        key: required(env, "WA_FLOW_PRIVATE_KEY"),
        passphrase: env.WA_FLOW_KEY_PASSPHRASE,
      }),
      flowId: env.WA_FLOW_ID ?? "",
      ratePerSec: Number(env.WA_RATE_PER_SEC ?? 20),
    },
    fetch: (url, init) => fetch(url, init),
    rateLimitMultiplier: Number(env.RATE_LIMIT_MULTIPLIER ?? 1),
    echoOtp: false,
  };
}

/** Throwaway keys for local dev and tests. Gateways point at sandboxes. */
export async function devConfig(env: "dev" | "test" = "dev"): Promise<AppConfig> {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { extractable: true });
  const priv = await importPKCS8(await exportPKCS8(privateKey), "EdDSA");
  const pub = await importSPKI(await exportSPKI(publicKey), "EdDSA");
  const flow = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const qr = generateKeyPairSync("ed25519");
  return {
    env,
    issuer: "http://localhost",
    jwtPrivateKey: priv,
    jwtPublicKey: pub,
    accessTtlSec: 600,
    refreshTtlDays: 30,
    otpTtlSec: 600,
    otpPepper: randomBytes(16).toString("hex"),
    mfaKey: randomBytes(32),
    ticketKey: randomBytes(32),
    qrSigningKey: qr.privateKey,
    publicBaseUrl: "http://localhost:3001",
    apiBaseUrl: "http://localhost:3000",
    payfast: {
      merchantId: "10000100",
      merchantKey: "46f0cd694581a",
      passphrase: "dev-passphrase",
      sandbox: true,
      allowedIps: [],
    },
    stripe: {
      secretKey: "sk_test_dev",
      webhookSecret: "whsec_dev_" + randomBytes(8).toString("hex"),
    },
    whatsapp: {
      appSecret: randomBytes(16).toString("hex"),
      verifyToken: "dev-verify-token",
      accessToken: "dev-access-token",
      phoneNumberId: "100000000000001",
      wabaId: "200000000000001",
      graphUrl: "https://graph.facebook.com/v21.0",
      flowPrivateKey: flow.privateKey,
      flowId: "",
      ratePerSec: 1000,
    },
    // Dev/test never call real gateways unless a test installs a stub.
    fetch: async (url) => {
      throw new Error(`Outbound HTTP is disabled in ${env}: ${url}`);
    },
    appRole: "ep_app",
    rateLimitMultiplier: env === "test" ? 50 : 5,
    echoOtp: true,
  };
}
