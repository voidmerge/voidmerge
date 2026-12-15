/**
 * Minimal leveled logger for the vm-cf Worker.
 *
 * `info`/`warn`/`error` are always emitted: they mark infrequent lifecycle
 * events and failures that must stay visible in production. `diag` is
 * high-volume, per-request/per-operation tracing and is emitted only outside
 * production (see {@link configureLog}).
 *
 * A Worker isolate's environment is fixed for its lifetime, so the mode is
 * cached in a single module-level flag rather than threading `env` through
 * every call site. {@link configureLog} is idempotent and may be called on
 * every request and Durable Object construction.
 */

/**
 * True when running against the `production` deployment.
 *
 * Defaults to `false` so that, before {@link configureLog} runs (or if the
 * binding is absent), diagnostics are enabled. Production is the only mode
 * where diagnostics are suppressed.
 */
let prod = false;

/**
 * Whether the current isolate is configured for production.
 */
export function isProduction(): boolean {
  return prod;
}

/**
 * Configure the logger from the Worker bindings.
 *
 * A deployment is production only when `VM_CF_MODE` is exactly `"production"`;
 * local dev, tests, and staging are all non-production, so diagnostics are on.
 */
export function configureLog(env: Env): void {
  prod = env.VM_CF_MODE === "production";
}

/**
 * The log levels understood by {@link log}.
 */
type Level = "info" | "warn" | "error" | "diag";

/**
 * Emit one line at `level`, prefixed so it is easy to filter in the Cloudflare
 * observability stream.
 */
function emit(level: Level, ...args: unknown[]): void {
  const line = `[vm-cf:${level}]`;
  if (level === "error") {
    console.error(line, ...args);
  } else if (level === "warn") {
    console.warn(line, ...args);
  } else {
    console.log(line, ...args);
  }
}

/**
 * The logger.
 *
 * - `info`, `warn`, `error`: always emitted.
 * - `diag`: emitted only outside production.
 */
export const log = {
  /** An infrequent lifecycle event. Always emitted. */
  info: (...args: unknown[]): void => emit("info", ...args),
  /** A recoverable or configuration problem worth noting. Always emitted. */
  warn: (...args: unknown[]): void => emit("warn", ...args),
  /** A failure. Always emitted. */
  error: (...args: unknown[]): void => emit("error", ...args),
  /** High-volume tracing. Emitted only outside production. */
  diag: (...args: unknown[]): void => {
    if (!prod) {
      emit("diag", ...args);
    }
  },
};

/**
 * Normalize an unknown thrown value for logging.
 *
 * An `Error` contributes its message and stack; anything else is stringified.
 */
export function errDetail(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return err.stack === undefined
      ? { message: err.message }
      : { message: err.message, stack: err.stack };
  }
  return { message: String(err) };
}

/**
 * The request correlation id, from Cloudflare's `cf-ray` header.
 *
 * The header is set by the Cloudflare edge for every request; it is also the
 * identifier shown in the dashboard's logs, so it links the two.
 */
export function requestId(c: {
  req: { header(name: string): string | undefined };
}): string {
  return c.req.header("cf-ray") ?? "-";
}
