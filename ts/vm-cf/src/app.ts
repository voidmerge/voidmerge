import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { HttpError } from "./errors.js";
import { registerHandlers } from "./handlers/index.js";
import type { App } from "./types.js";

/**
 * Maximum accepted request body size (10 MiB), mirroring the Rust server.
 */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * Build the Hono application with the VoidMerge middleware and routes.
 *
 * Middleware (applied to every route):
 * - CORS: the `Origin` is reflected and the `Access-Control-Request-Headers`
 *   are mirrored on preflight, matching the Rust server.
 * - Body limit: requests over 10 MiB are rejected with a 413.
 * - Error handling: thrown {@link HttpError}s become plain-text responses with
 *   their status code; anything else becomes a 500.
 */
export function createApp(): App {
  const app = new Hono<{ Bindings: Env }>();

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
    if (err instanceof HttpError) {
      return c.text(err.message, err.status as ContentfulStatusCode);
    }
    return c.text("internal server error", 500);
  });

  app.notFound((c) => c.text("not found", 404));

  registerHandlers(app);

  return app;
}
