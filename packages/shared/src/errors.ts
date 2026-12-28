/** RFC 9457 problem details used by every API (design.md §6). */
export const ERROR_CODES = {
  SEAT_UNAVAILABLE: 409,
  CALENDAR_CONFLICT: 409,
  HOLD_EXPIRED: 410,
  QUEUE_REQUIRED: 429,
  RATE_LIMITED: 429,
  PRICE_ABOVE_CAP: 422,
  VALIDATION_FAILED: 422,
  QR_EXPIRED: 422,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  UNAUTHENTICATED: 401,
  IDEMPOTENCY_CONFLICT: 409,
  CONFLICT: 409,
  SLUG_TAKEN: 409,
  INSUFFICIENT_BALANCE: 409,
  TENANT_REQUIRED: 400,
  BAD_REQUEST: 400,
  MFA_REQUIRED: 403,
  OTP_INVALID: 401,
  OTP_LOCKED: 429,
  INTERNAL: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: ErrorCode;
  detail?: string;
  instance?: string;
  [ext: string]: unknown;
}

export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly extensions: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "AppError";
    this.status = ERROR_CODES[code];
  }

  toProblem(instance?: string): ProblemDetails {
    return {
      type: `https://errors.platform.com/${this.code.toLowerCase().replace(/_/g, "-")}`,
      title: this.code,
      status: this.status,
      code: this.code,
      detail: this.message,
      ...(instance ? { instance } : {}),
      ...this.extensions,
    };
  }
}
