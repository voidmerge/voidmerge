import { describe, expect, it, vi } from "vitest";
import {
  reportStripe,
  validateStripeConfig,
  type MeterSnapshot,
  type StripeUsageConfig,
} from "../src/meter.js";

const CONFIG: StripeUsageConfig = {
  stripeVersion: "2025-11-17.clover",
  urlSession: "https://api.stripe.test/v2/billing/meter_event_session",
  urlEvent: "https://meter-events.stripe.test/v2/billing/meter_event_stream",
  tokens: [
    {
      token: "sk_test_123",
      requireLive: false,
      customers: [{ customer: "cus_1", contexts: ["ctx-a"] }],
    },
  ],
};

/** A deep clone via JSON, so tests cannot mutate the shared fixture. */
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("validateStripeConfig", () => {
  it("accepts a well-formed config", () => {
    expect(validateStripeConfig(clone(CONFIG))).toEqual(CONFIG);
  });

  it("rejects non-objects", () => {
    expect(() => validateStripeConfig(null)).toThrow();
    expect(() => validateStripeConfig([])).toThrow();
    expect(() => validateStripeConfig("nope")).toThrow();
  });

  it("rejects a missing top-level field", () => {
    const bad = clone(CONFIG) as Record<string, unknown>;
    delete bad.urlEvent;
    expect(() => validateStripeConfig(bad)).toThrow();
  });

  it("rejects a wrongly-typed token field", () => {
    const bad = clone(CONFIG);
    // @ts-expect-error intentionally wrong type
    bad.tokens[0].requireLive = "yes";
    expect(() => validateStripeConfig(bad)).toThrow();
  });

  it("rejects a non-string context", () => {
    const bad = clone(CONFIG);
    // @ts-expect-error intentionally wrong type
    bad.tokens[0].customers[0].contexts = [1];
    expect(() => validateStripeConfig(bad)).toThrow();
  });
});

describe("reportStripe", () => {
  it("posts a session then the events, consuming matched contexts", async () => {
    const calls: {
      url: string;
      init?: Parameters<typeof fetch>[1];
    }[] = [];

    const fetchImpl = vi.fn(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ): Promise<Response> => {
        const url = String(input);
        calls.push({ url, init });
        if (url === CONFIG.urlSession) {
          return new Response(
            JSON.stringify({
              authentication_token: "sess_123",
              livemode: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    ) as unknown as typeof fetch;

    const snapshot: MeterSnapshot = {
      "ctx-a": { egress_byte: 10, fn_mib_milli: 5 },
      unmatched: { egress_byte: 99 },
    };

    await reportStripe(CONFIG, snapshot, fetchImpl);

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(CONFIG.urlSession);
    expect(calls[1].url).toBe(CONFIG.urlEvent);

    const auth = new Headers(calls[0].init?.headers).get("Authorization");
    expect(auth).toBe("Bearer sk_test_123");

    const eventAuth = new Headers(calls[1].init?.headers).get("Authorization");
    expect(eventAuth).toBe("Bearer sess_123");

    const body = JSON.parse(String(calls[1].init?.body)) as {
      events: unknown[];
    };
    expect(body.events).toEqual(
      expect.arrayContaining([
        {
          event_name: "egress_byte",
          payload: { stripe_customer_id: "cus_1", value: "10" },
        },
        {
          event_name: "fn_mib_milli",
          payload: { stripe_customer_id: "cus_1", value: "5" },
        },
      ]),
    );

    // The matched context is consumed; an unmatched one is left for the caller.
    expect(snapshot["ctx-a"]).toBeUndefined();
    expect(snapshot.unmatched).toBeDefined();
  });

  it("skips a token with no matching contexts", async () => {
    const fetchImpl = vi.fn();
    const snapshot: MeterSnapshot = { unmatched: { egress_byte: 1 } };

    await reportStripe(CONFIG, snapshot, fetchImpl as unknown as typeof fetch);

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a non-live session when requireLive is set", async () => {
    const config = clone(CONFIG);
    config.tokens[0].requireLive = true;

    const urls: string[] = [];
    const fetchImpl = vi.fn(
      async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
        urls.push(String(input));
        return new Response(
          JSON.stringify({ authentication_token: "s", livemode: false }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;

    await reportStripe(config, { "ctx-a": { egress_byte: 1 } }, fetchImpl);

    // Only the session request is made; the event stream is skipped.
    expect(urls).toEqual([CONFIG.urlSession]);
  });

  it("continues to the next token after a session failure", async () => {
    const config = clone(CONFIG);
    config.tokens.push({
      token: "sk_test_456",
      requireLive: false,
      customers: [{ customer: "cus_2", contexts: ["ctx-b"] }],
    });

    const urls: string[] = [];
    let sessionCalls = 0;
    const fetchImpl = vi.fn(
      async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
        const url = String(input);
        urls.push(url);
        if (url === CONFIG.urlSession) {
          sessionCalls++;
          // The first token's session fails hard.
          if (sessionCalls === 1) {
            return new Response("nope", { status: 500 });
          }
          return new Response(
            JSON.stringify({ authentication_token: "sess_b", livemode: true }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    ) as unknown as typeof fetch;

    await reportStripe(
      config,
      { "ctx-a": { egress_byte: 1 }, "ctx-b": { egress_byte: 2 } },
      fetchImpl,
    );

    // Two sessions (first fails) and one event post for the second token.
    expect(urls.filter((u) => u === CONFIG.urlSession)).toHaveLength(2);
    expect(urls.filter((u) => u === CONFIG.urlEvent)).toHaveLength(1);
  });
});
