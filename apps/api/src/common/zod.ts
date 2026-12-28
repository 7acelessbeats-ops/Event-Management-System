import { AppError } from "@ep/shared";
import type { z, ZodTypeAny } from "zod";

/** Validate untrusted input at the edge. Throws a 422 problem with field errors. */
export function parse<S extends ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError("VALIDATION_FAILED", "Request is not valid", {
      errors: r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  return r.data;
}
