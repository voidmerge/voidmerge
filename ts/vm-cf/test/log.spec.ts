import { afterEach, describe, expect, it, vi } from "vitest";
import { configureLog, isProduction, log } from "../src/log.js";

/** A minimal `Env` carrying just the mode binding. */
function envWith(mode?: string): Env {
  return { VM_CF_MODE: mode } as unknown as Env;
}

describe("log", () => {
  afterEach(() => {
    // Reset to the non-production default so tests do not leak mode.
    configureLog(envWith());
    vi.restoreAllMocks();
  });

  it("always emits info, warn, and error", () => {
    configureLog(envWith("production"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});

    log.error("boom");
    log.warn("careful");
    log.info("hello");

    expect(error).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledOnce();
  });

  it("suppresses diag in production", () => {
    configureLog(envWith("production"));
    const info = vi.spyOn(console, "log").mockImplementation(() => {});

    log.diag("trace");

    expect(info).not.toHaveBeenCalled();
    expect(isProduction()).toBe(true);
  });

  it("emits diag outside production", () => {
    configureLog(envWith("staging"));
    const info = vi.spyOn(console, "log").mockImplementation(() => {});

    log.diag("trace");

    expect(info).toHaveBeenCalledOnce();
    expect(isProduction()).toBe(false);
  });

  it("treats a missing mode as non-production", () => {
    configureLog(envWith(undefined));
    const info = vi.spyOn(console, "log").mockImplementation(() => {});

    log.diag("trace");

    expect(info).toHaveBeenCalledOnce();
  });
});
