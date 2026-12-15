import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { HttpError } from "./errors.js";
import { registerHandlers } from "./handlers/index.js";
import { configureLog, errDetail, log, requestId } from "./log.js";
import type { App } from "./types.js";

/**
 * Maximum accepted request body size (10 MiB), mirroring the Rust server.
 */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * Build the Hono application with the VoidMerge middleware and routes.
 *
 * Middleware (applied to every route):
 * - Logging: configures the logger from the bindings and traces the request.
 *   Registered first so it is the outermost middleware and sees every route.
 * - CORS: the `Origin` is reflected and the `Access-Control-Request-Headers`
 *   are mirrored on preflight, matching the Rust server.
 * - Body limit: requests over 10 MiB are rejected with a 413.
 * - Error handling: thrown {@link HttpError}s become plain-text responses with
 *   their status code; anything else becomes a 500. Errors are always logged
 *   with their full detail, but the client-facing body stays opaque.
 */
export function createApp(): App {
  const app = new Hono<{ Bindings: Env }>();

  app.use("*", async (c, next) => {
    // The environment is constant per isolate, but this is cheap and keeps the
    // logger correct even if the module is reused across test cases.
    configureLog(c.env);

    const id = requestId(c);
    const start = performance.now();
    log.diag(`req start ${c.req.method} ${c.req.path} cf-ray=${id}`);

    await next();

    const ms = Math.round(performance.now() - start);
    const status = c.res.status;
    if (status >= 500) {
      log.error(
        `req ${c.req.method} ${c.req.path} -> ${status} (${ms}ms) cf-ray=${id}`,
      );
    } else {
      log.diag(
        `req end ${c.req.method} ${c.req.path} -> ${status} (${ms}ms) cf-ray=${id}`,
      );
    }
  });

  app.use(
    "*",
    cors({
      // Reflect the request `Origin`; credentials are allowed.
      origin: (origin) => origin,
      credentials: true,
      // `allowHeaders` is intentionally left empty: the CORS middleware
      // mirrors `Access-Control-Request-Headers` on preflight.
    }),
  );

  app.use(
    "*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.text("payload too large", 413),
    }),
  );

  app.onError((err, c) => {
    const id = requestId(c);
    if (err instanceof HttpError) {
      if (err.status >= 500) {
        log.error(
          `http ${err.status} ${c.req.method} ${c.req.path} cf-ray=${id}: ${err.message}`,
        );
      } else {
        log.diag(
          `http ${err.status} ${c.req.method} ${c.req.path} cf-ray=${id}: ${err.message}`,
        );
      }
      return c.text(err.message, err.status as ContentfulStatusCode);
    }

    // A non-HttpError is a bug or an infrastructure failure. Log the full
    // detail (message + stack) but keep the client-facing body opaque so no
    // internals leak.
    log.error(
      `unhandled error ${c.req.method} ${c.req.path} cf-ray=${id}`,
      errDetail(err),
    );
    return c.text("internal server error", 500);
  });

  app.notFound((c) => {
    log.diag(`not found ${c.req.method} ${c.req.path} cf-ray=${requestId(c)}`);
    return c.text("not found", 404);
  });

  registerHandlers(app);

  return app;
}
