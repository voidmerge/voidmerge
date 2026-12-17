import { describe, expect, it, vi } from "vitest";
import { msgNamespace, schedulerNamespace } from "../src/do-ns.js";

/**
 * A Durable Object namespace stub that records `jurisdiction()` calls and
 * returns a distinct scoped object, so passthrough and scoping are
 * distinguishable.
 */
function stubNamespace(): {
  ns: DurableObjectNamespace;
  jurisdiction: ReturnType<typeof vi.fn>;
  scoped: DurableObjectNamespace;
} {
  const scoped = { marker: "scoped" } as unknown as DurableObjectNamespace;
  const jurisdiction = vi.fn(() => scoped);
  const ns = { jurisdiction } as unknown as DurableObjectNamespace;
  return { ns, jurisdiction, scoped };
}

/** A minimal `Env` carrying only the bindings `do-ns.ts` reads. */
function stubEnv(
  jurisdiction: string,
  msg: DurableObjectNamespace,
  cron: DurableObjectNamespace,
): Env {
  return {
    VM_CF_JURISDICTION: jurisdiction,
    MSG: msg,
    CRON: cron,
  } as unknown as Env;
}

/** Every jurisdiction the allowlist accepts. */
const VALID_JURISDICTIONS = ["eu", "us", "fedramp", "fedramp-high"];

describe("do-ns", () => {
  describe("msgNamespace", () => {
    it("passes the MSG namespace through unchanged when no jurisdiction is set", () => {
      const msg = stubNamespace();
      const cron = stubNamespace();
      const env = stubEnv("", msg.ns, cron.ns);
      expect(msgNamespace(env)).toBe(msg.ns);
      expect(msg.jurisdiction).not.toHaveBeenCalled();
    });

    it.each(VALID_JURISDICTIONS)("scopes MSG to %s", (jurisdiction) => {
      const msg = stubNamespace();
      const cron = stubNamespace();
      const env = stubEnv(jurisdiction, msg.ns, cron.ns);
      expect(msgNamespace(env)).toBe(msg.scoped);
      expect(msg.jurisdiction).toHaveBeenCalledExactlyOnceWith(jurisdiction);
      expect(cron.jurisdiction).not.toHaveBeenCalled();
    });

    it("throws on a jurisdiction outside the allowlist", () => {
      const msg = stubNamespace();
      const cron = stubNamespace();
      const env = stubEnv("mars", msg.ns, cron.ns);
      expect(() => msgNamespace(env)).toThrow(
        /invalid VM_CF_JURISDICTION: mars/,
      );
      expect(msg.jurisdiction).not.toHaveBeenCalled();
    });
  });

  describe("schedulerNamespace", () => {
    it("passes the CRON namespace through unchanged when no jurisdiction is set", () => {
      const msg = stubNamespace();
      const cron = stubNamespace();
      const env = stubEnv("", msg.ns, cron.ns);
      expect(schedulerNamespace(env)).toBe(cron.ns);
      expect(cron.jurisdiction).not.toHaveBeenCalled();
    });

    it.each(VALID_JURISDICTIONS)("scopes CRON to %s", (jurisdiction) => {
      const msg = stubNamespace();
      const cron = stubNamespace();
      const env = stubEnv(jurisdiction, msg.ns, cron.ns);
      expect(schedulerNamespace(env)).toBe(cron.scoped);
      expect(cron.jurisdiction).toHaveBeenCalledExactlyOnceWith(jurisdiction);
      expect(msg.jurisdiction).not.toHaveBeenCalled();
    });

    it("throws on a jurisdiction outside the allowlist", () => {
      const msg = stubNamespace();
      const cron = stubNamespace();
      const env = stubEnv("mars", msg.ns, cron.ns);
      expect(() => schedulerNamespace(env)).toThrow(
        /invalid VM_CF_JURISDICTION: mars/,
      );
      expect(cron.jurisdiction).not.toHaveBeenCalled();
    });
  });
});
