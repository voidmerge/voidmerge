import { schedulerNamespace } from "./do-ns.js";
import { badRequest } from "./errors.js";
import { log } from "./log.js";

/**
 * The name of the single scheduler instance.
 *
 * A VoidMerge deployment has exactly one scheduler; the meter accumulator lives
 * in its Durable Object storage. Safe-string characters only, so it is a valid
 * Durable Object name.
 *
 * Defined here (rather than in `scheduler.ts`) so the instrumentation in
 * `fn-runner.ts` can address the accumulator without importing `scheduler.ts`,
 * which would create an import cycle.
 */
export const SCHEDULER_NAME = "__vm_scheduler";

/**
 * The meter names, mirroring the Rust `meter_*` functions
 * (`rs/voidmerge/src/meter.rs`).
 */
export type MeterName = "egress_byte" | "fn_mib_milli" | "obj_store_byte_min";

/**
 * A meter snapshot: `{ ctx: { meterName: value } }`.
 *
 * Mirrors the Rust `ContextMap` (`HashMap<Arc<str>, HashMap<&str, u128>>`).
 */
export type MeterSnapshot = Record<string, Record<string, number>>;

/**
 * A single meter increment.
 */
export interface MeterEntry {
  meter: MeterName;
  value: number;
}

/**
 * The RPC shape used to increment meters in the scheduler Durable Object.
 *
 * Entries are batched so one invocation (for example a function call that
 * charges both `fn_mib_milli` and `egress_byte`) costs a single DO round trip.
 */
interface MeterRpc {
  recordMeters(ctx: string, entries: MeterEntry[]): Promise<void>;
}

/**
 * A single Stripe customer and the contexts billed to it.
 */
export interface StripeCustomer {
  /** The Stripe customer id (for example `cus_...`). */
  customer: string;
  /** The contexts whose usage is reported against this customer. */
  contexts: string[];
}

/**
 * A Stripe secret token plus its customer mapping.
 */
export interface StripeToken {
  /** The Stripe secret API token (`sk_...`). */
  token: string;
  /** When true, refuse a session whose `livemode` is false. */
  requireLive: boolean;
  /** The customers billed through this token. */
  customers: StripeCustomer[];
}

/**
 * The Stripe usage reporting configuration.
 *
 * Mirrors `StripeUsageConfig` in the Rust stripe hook and the JSON file it
 * loads (`stripe-usage-config.json`).
 */
export interface StripeUsageConfig {
  /** The `Stripe-Version` header value. */
  stripeVersion: string;
  /** The meter event session endpoint. */
  urlSession: string;
  /** The meter event stream endpoint. */
  urlEvent: string;
  /** The tokens to report through. */
  tokens: StripeToken[];
}

/**
 * The subset of a Stripe meter event session response we consume.
 */
interface StripeSessionResponse {
  authentication_token: string;
  livemode: boolean;
}

/**
 * A single meter event to publish.
 */
interface StripeEvent {
  event_name: string;
  payload: {
    stripe_customer_id: string;
    value: string;
  };
}

/**
 * Assert that a value is a plain (non-array) object.
 */
function expectObject(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest(`invalid ${what}`);
  }
  return value as Record<string, unknown>;
}

/**
 * Assert that `obj[key]` is a string.
 */
function expectString(
  obj: Record<string, unknown>,
  key: string,
  what: string,
): string {
  const value = obj[key];
  if (typeof value !== "string") {
    throw badRequest(`invalid ${what}.${key}`);
  }
  return value;
}

/**
 * Assert that `obj[key]` is a boolean.
 */
function expectBool(
  obj: Record<string, unknown>,
  key: string,
  what: string,
): boolean {
  const value = obj[key];
  if (typeof value !== "boolean") {
    throw badRequest(`invalid ${what}.${key}`);
  }
  return value;
}

/**
 * Assert that `obj[key]` is an array.
 */
function expectArray(
  obj: Record<string, unknown>,
  key: string,
  what: string,
): unknown[] {
  const value = obj[key];
  if (!Array.isArray(value)) {
    throw badRequest(`invalid ${what}.${key}`);
  }
  return value;
}

/**
 * Validate a decoded JSON value as a {@link StripeUsageConfig}.
 *
 * Mirrors the shape the Rust hook deserializes; a missing or wrongly-typed
 * field is a 400. Tokens are stored verbatim (no redaction).
 */
export function validateStripeConfig(raw: unknown): StripeUsageConfig {
  const obj = expectObject(raw, "stripe config");
  const tokensRaw = expectArray(obj, "tokens", "stripe config");

  const tokens: StripeToken[] = tokensRaw.map((entry, i) => {
    const token = expectObject(entry, `stripe config.tokens[${i}]`);
    const customersRaw = expectArray(
      token,
      "customers",
      `stripe config.tokens[${i}]`,
    );
    const customers: StripeCustomer[] = customersRaw.map((customer, j) => {
      const c = expectObject(
        customer,
        `stripe config.tokens[${i}].customers[${j}]`,
      );
      const contextsRaw = expectArray(
        c,
        "contexts",
        `stripe config.tokens[${i}].customers[${j}]`,
      );
      const contexts = contextsRaw.map((ctx, k) => {
        if (typeof ctx !== "string") {
          throw badRequest(
            `invalid stripe config.tokens[${i}].customers[${j}].contexts[${k}]`,
          );
        }
        return ctx;
      });
      return {
        customer: expectString(
          c,
          "customer",
          `stripe config.tokens[${i}].customers[${j}]`,
        ),
        contexts,
      };
    });

    return {
      token: expectString(token, "token", `stripe config.tokens[${i}]`),
      requireLive: expectBool(
        token,
        "requireLive",
        `stripe config.tokens[${i}]`,
      ),
      customers,
    };
  });

  return {
    stripeVersion: expectString(obj, "stripeVersion", "stripe config"),
    urlSession: expectString(obj, "urlSession", "stripe config"),
    urlEvent: expectString(obj, "urlEvent", "stripe config"),
    tokens,
  };
}

/**
 * Increment a meter in the scheduler Durable Object.
 *
 * Fire-and-forget: returns the (error-swallowing) RPC promise so an HTTP
 * handler can keep it alive with `ctx.waitUntil(...)`, or `undefined` when
 * there is nothing to record. A dropped update only under-reports, which is
 * acceptable.
 */
export function recordMeters(
  env: Env,
  ctx: string,
  entries: MeterEntry[],
): Promise<void> | undefined {
  const filtered = entries.filter(
    (entry) => Number.isFinite(entry.value) && entry.value > 0,
  );
  if (filtered.length === 0) {
    return undefined;
  }

  let promise: Promise<void>;
  try {
    const ns = schedulerNamespace(env);
    const stub = ns.getByName(SCHEDULER_NAME) as unknown as MeterRpc;
    promise = stub.recordMeters(ctx, filtered);
  } catch (err) {
    log.error("meter: record dispatch failed", err);
    return undefined;
  }

  return promise.catch((err) => {
    log.error("meter: record failed", err);
  });
}

/**
 * Increment a single meter in the scheduler Durable Object.
 *
 * Convenience wrapper over {@link recordMeters} for call sites that charge only
 * one meter per invocation.
 */
export function recordMeter(
  env: Env,
  ctx: string,
  meter: MeterName,
  value: number,
): Promise<void> | undefined {
  return recordMeters(env, ctx, [{ meter, value }]);
}

/**
 * Report a meter snapshot to Stripe, mirroring the Rust stripe hook.
 *
 * For each configured token, the contexts named by its customers are consumed
 * (removed from `snapshot`, so a context claimed by an earlier token is not
 * double-counted, matching the Rust `HashMap::remove` behavior). Tokens with no
 * matching data are skipped. Errors are logged and the next token is tried;
 * this never throws.
 */
export async function reportStripe(
  config: StripeUsageConfig,
  snapshot: MeterSnapshot,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  for (const token of config.tokens) {
    const events: StripeEvent[] = [];

    for (const customer of token.customers) {
      for (const ctx of customer.contexts) {
        const meters = snapshot[ctx];
        if (meters === undefined) {
          continue;
        }
        delete snapshot[ctx];
        for (const [eventName, value] of Object.entries(meters)) {
          events.push({
            event_name: eventName,
            payload: {
              stripe_customer_id: customer.customer,
              value: String(value),
            },
          });
        }
      }
    }

    if (events.length === 0) {
      continue;
    }

    // Acquire a meter event session token.
    let session: StripeSessionResponse;
    try {
      const res = await fetchImpl(config.urlSession, {
        method: "POST",
        headers: {
          "Stripe-Version": config.stripeVersion,
          Authorization: `Bearer ${token.token}`,
          Accept: "application/json",
        },
      });
      if (!res.ok) {
        log.error(
          "stripe: failed to initiate session",
          res.status,
          await res.text(),
        );
        continue;
      }
      session = (await res.json()) as StripeSessionResponse;
    } catch (err) {
      log.error("stripe: failed to initiate session", err);
      continue;
    }

    if (token.requireLive && !session.livemode) {
      log.error(
        "stripe: config requires live, but stripe returned livemode false",
      );
      continue;
    }

    // Publish the events.
    try {
      const res = await fetchImpl(config.urlEvent, {
        method: "POST",
        headers: {
          "Stripe-Version": config.stripeVersion,
          Authorization: `Bearer ${session.authentication_token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ events }),
      });
      if (!res.ok) {
        log.error(
          "stripe: failed to send events",
          res.status,
          await res.text(),
        );
      }
    } catch (err) {
      log.error("stripe: failed to send events", err);
    }
  }
}
