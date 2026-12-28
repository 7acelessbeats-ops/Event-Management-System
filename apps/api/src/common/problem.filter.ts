import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from "@nestjs/common";
import type { Response } from "express";
import { AppError } from "@ep/shared";
import { createLogger, getContext } from "@ep/observability";
import type { AppRequest } from "./auth-types.js";

const log = createLogger({ service: "api" });

/** Every error leaves as RFC 9457 problem+json. Internals never leak. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<AppRequest>();
    const instance = getContext()?.correlationId;

    let body: Record<string, unknown>;
    if (err instanceof AppError) {
      body = err.toProblem(instance);
    } else if (err instanceof HttpException) {
      const status = err.getStatus();
      body = {
        type: "about:blank",
        title: err.name,
        status,
        code: status === 404 ? "NOT_FOUND" : status === 400 ? "BAD_REQUEST" : "INTERNAL",
        detail: err.message,
        instance,
      };
    } else {
      log.error({ err, path: req.path }, "unhandled error");
      body = { type: "about:blank", title: "INTERNAL", status: 500, code: "INTERNAL", instance };
    }
    res.status(Number(body.status)).type("application/problem+json").send(body);
  }
}
