//
// Long-running integration test runner.
//
// Creates a uniquely named context on a target VoidMerge server, pushes the
// `test-long` bundle into it, and then runs a few basic checks once a minute
// until interrupted. On SIGINT/SIGTERM it makes a best effort to delete the
// context it created.
//
// Usage (note the `--` required by npm to forward flags):
//
//   npm run test-long -- --url <url> --token <sysadmin-token>
//
// The url/token may also be supplied via the VM_URL / VM_TOKEN environment
// variables.
//
// Connectivity is tolerated: individual round failures are reported but the
// loop continues. Two consecutive rounds with errors exit the script non-zero.

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  ctxConfig,
  ctxSetup,
  fnCall,
  health,
  MsgListener,
} from "@voidmerge/voidmerge-client";
import type { Message } from "@voidmerge/voidmerge-client";

/**
 * Built bundle pushed into the context under test. The runner is compiled to
 * `dist/`, where the esbuild bundle is also emitted, so this is a sibling.
 */
const BUNDLE = fileURLToPath(new URL("./bundle-test-long.js", import.meta.url));

/** How often (milliseconds) the checks run and the report is printed. */
const REPORT_INTERVAL_MS = 60_000;

/** How long to wait for a message to round-trip before dropping the listener. */
const MSG_TIMEOUT_MS = 5_000;

/** Consecutive error rounds tolerated before exiting non-zero. */
const MAX_CONSECUTIVE_ERROR_ROUNDS = 2;

/**
 * Cron must make progress at least once within this window, or it counts as an
 * error. vm-cf clamps cron to 60s granularity and rounds due times to
 * wall-clock minute boundaries, so a 60s report window aliases against it (you
 * see +1 / no-change / +1); this window tolerates that phase drift while still
 * catching a genuinely stalled cron.
 */
const CRON_STALL_MS = 300_000;

/** Context creation parameters, matching VmCfTestServer's defaults. */
const TIMEOUT_SECS = 10.0;
const MAX_HEAP_BYTES = 33554432;

/**
 * Client-side deadline for the `fn-hang` check. Must sit above the server's
 * execution timeout ({@link TIMEOUT_SECS}), so a rejection near this value
 * means the *client* aborted rather than the server.
 */
const FN_HANG_TIMEOUT_MS = 25_000;

interface Opts {
  url: string;
  token: string;
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function decodeJson(body: Uint8Array): { ok?: boolean; error?: unknown } {
  return JSON.parse(new TextDecoder().decode(body));
}

/** Reject with `message` if `promise` does not settle within `ms`. */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function usage(): string {
  return [
    "usage: npm run test-long -- --url <url> --token <token>",
    "",
    "  --url <url>      target server url (env: VM_URL)",
    "  --token <token>  sysadmin api token (env: VM_TOKEN)",
    "  -h, --help       show this help",
    "",
    "Creates a random 'test-long-<hash>' context, pushes the test-long",
    "bundle, and runs basic checks once per minute until ctrl-c.",
  ].join("\n");
}

function parseOpts(): Opts {
  let parsed: { values: { url?: string; token?: string; help?: boolean } };
  try {
    parsed = parseArgs({
      options: {
        url: { type: "string" },
        token: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
    });
  } catch (err) {
    process.stderr.write(`${errMsg(err)}\n\n`);
    process.stderr.write(`${usage()}\n`);
    process.exit(2);
  }

  const { values } = parsed;

  if (values.help) {
    process.stdout.write(`${usage()}\n`);
    process.exit(0);
  }

  const url = values.url ?? process.env.VM_URL;
  const token = values.token ?? process.env.VM_TOKEN;

  if (!url || !token) {
    const missing: string[] = [];
    if (!url) {
      missing.push("--url (or VM_URL)");
    }
    if (!token) {
      missing.push("--token (or VM_TOKEN)");
    }
    process.stderr.write(
      `missing required option(s): ${missing.join(", ")}\n\n`,
    );
    process.stderr.write(`${usage()}\n`);
    process.exit(2);
  }

  return { url, token };
}

/** Human-friendly elapsed time from `startMs` to now. */
function formatElapsed(startMs: number): string {
  const secs = Math.floor((Date.now() - startMs) / 1000);
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return `${h}h${String(m).padStart(2, "0")}m${String(s).padStart(2, "0")}s`;
}

async function main(): Promise<void> {
  const { url, token } = parseOpts();

  const ctx = `test-long-${randomBytes(4).toString("hex")}`;

  // Read the bundle up front so we fail before creating any server state.
  const code = await readFile(BUNDLE, "utf8");

  let created = false;
  try {
    process.stdout.write(`creating context: ${ctx} on ${url}\n`);
    await ctxSetup({
      url,
      token,
      ctx,
      ctxAdmin: [token],
      timeoutSecs: TIMEOUT_SECS,
      maxHeapBytes: MAX_HEAP_BYTES,
    });
    created = true;

    process.stdout.write(`pushing bundle: ${BUNDLE}\n`);
    await ctxConfig({ url, token, ctx, ctxAdmin: [token], code });
  } catch (err) {
    // Best effort: if the context was created, try to remove it before we bail.
    if (created) {
      try {
        await ctxSetup({ url, token, ctx, delete: true });
        process.stderr.write(`cleaned up context: ${ctx}\n`);
      } catch (delErr) {
        process.stderr.write(
          `failed to clean up context ${ctx}: ${errMsg(delErr)}\n`,
        );
      }
    }
    throw err;
  }

  const startMs = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  let shuttingDown = false;
  let signalCount = 0;

  // --- messaging connection (reused across rounds) ---

  let listener: MsgListener | null = null;
  // Bumped whenever the connection is torn down so a late handler from an old
  // listener cannot resolve a future round's wait.
  let listenerGen = 0;
  let waitForMsg: {
    resolve: (value: string) => void;
    reject: (err: Error) => void;
  } | null = null;

  const onMsg = (input: { err?: Error; msg?: Message }): void => {
    if (input.err) {
      // Tear the connection down through the one cleanup path so the listener,
      // generation guard, and pending waiter are all reset consistently.
      const waiter = waitForMsg;
      void cleanupListener();
      waiter?.reject(input.err);
      return;
    }
    const msg = input.msg;
    if (msg?.type === "app") {
      const value = new TextDecoder().decode(msg.msg);
      waitForMsg?.resolve(value);
      waitForMsg = null;
    }
  };

  const ensureListener = async (): Promise<void> => {
    if (listener) {
      return;
    }
    const gen = ++listenerGen;
    const { body } = await fnCall({ url, ctx, path: "msg-new" });
    const parsed = decodeJson(body) as {
      ok?: boolean;
      error?: unknown;
      msgId?: string;
    };
    if (!parsed.ok) {
      throw new Error(`msg-new failed: ${String(parsed.error)}`);
    }
    const msgId = parsed.msgId;
    if (!msgId) {
      throw new Error("msg-new did not return a msgId");
    }
    listener = await MsgListener.connect({
      url,
      ctx,
      msgId,
      handler: (input) => {
        if (gen === listenerGen) {
          onMsg(input);
        }
      },
    });
  };

  const cleanupListener = async (): Promise<void> => {
    const old = listener;
    listener = null;
    listenerGen += 1;
    waitForMsg = null;
    if (old) {
      try {
        await old.close();
      } catch {
        // already gone
      }
    }
  };

  // --- checks ---

  const checkHealth = async (): Promise<Check> => {
    try {
      await health(url);
      return { name: "health", ok: true, detail: "ok" };
    } catch (err) {
      return { name: "health", ok: false, detail: errMsg(err) };
    }
  };

  const checkObj = async (): Promise<Check> => {
    try {
      const { body } = await fnCall({ url, ctx, path: "obj" });
      const parsed = decodeJson(body);
      return parsed.ok
        ? { name: "obj", ok: true, detail: "put/list/get/rm round-trip" }
        : { name: "obj", ok: false, detail: String(parsed.error) };
    } catch (err) {
      return { name: "obj", ok: false, detail: errMsg(err) };
    }
  };

  const checkMsg = async (): Promise<Check> => {
    try {
      await ensureListener();
    } catch (err) {
      await cleanupListener();
      return {
        name: "msg",
        ok: false,
        detail: `connect failed: ${errMsg(err)}`,
      };
    }

    const expected = `test-long-ping-${Date.now()}`;
    const wait = new Promise<string>((resolve, reject) => {
      waitForMsg = { resolve, reject };
    });

    try {
      await fnCall({
        url,
        ctx,
        path: "msg-send",
        body: new TextEncoder().encode(expected),
      });
      const got = await withTimeout(
        wait,
        MSG_TIMEOUT_MS,
        "timeout waiting for message",
      );
      if (got !== expected) {
        return {
          name: "msg",
          ok: false,
          detail: `unexpected payload: ${JSON.stringify(got)}`,
        };
      }
      return {
        name: "msg",
        ok: true,
        detail: `received ${got.length} bytes`,
      };
    } catch (err) {
      await cleanupListener();
      return { name: "msg", ok: false, detail: errMsg(err) };
    } finally {
      waitForMsg = null;
    }
  };

  let lastCronSecs: number | null = null;
  let lastCronProgressMs: number | null = null;
  const checkCron = async (): Promise<Check> => {
    try {
      const { body } = await fnCall({ url, ctx, path: "status" });
      const parsed = decodeJson(body) as {
        ok?: boolean;
        error?: unknown;
        cronRuns?: number;
        lastCronSecs?: number | null;
      };
      if (!parsed.ok) {
        return { name: "cron", ok: false, detail: String(parsed.error) };
      }

      // Progress is measured by the newest cron run's timestamp, not a total
      // count: the marker objects expire, so the count is not monotonic.
      const observed =
        typeof parsed.lastCronSecs === "number" ? parsed.lastCronSecs : null;
      const runs = Number(parsed.cronRuns);
      const nowMs = Date.now();
      const age =
        observed === null
          ? null
          : Math.max(0, Math.floor(nowMs / 1000 - observed));
      const ageText = age === null ? "never" : `${age}s ago`;

      // The first observation only establishes a baseline; cron has not
      // necessarily run yet at this point.
      if (lastCronProgressMs === null) {
        lastCronSecs = observed;
        lastCronProgressMs = nowMs;
        return { name: "cron", ok: true, detail: `baseline (last ${ageText})` };
      }

      const progressed =
        observed !== null && (lastCronSecs === null || observed > lastCronSecs);

      if (progressed) {
        lastCronSecs = observed;
        lastCronProgressMs = nowMs;
        return {
          name: "cron",
          ok: true,
          detail: `last ${ageText} (${runs} recent runs)`,
        };
      }

      // No newer run this round. Tolerate it while we are within the stall
      // window; fail only once cron has been quiet for too long.
      const stallMs = nowMs - lastCronProgressMs;
      if (stallMs >= CRON_STALL_MS) {
        return {
          name: "cron",
          ok: false,
          detail: `no cron progress in ${Math.floor(
            stallMs / 1000,
          )}s (last ${ageText})`,
        };
      }

      return {
        name: "cron",
        ok: true,
        detail: `no change yet (last ${ageText}); stall ${Math.floor(
          stallMs / 1000,
        )}s / ${CRON_STALL_MS / 1000}s`,
      };
    } catch (err) {
      return { name: "cron", ok: false, detail: errMsg(err) };
    }
  };

  // --- negative checks ---

  // The bundle throws uncaught on this path, so the server must turn it into a
  // non-2xx (500) and the client must reject.
  const checkFnError = async (): Promise<Check> => {
    try {
      await fnCall({ url, ctx, path: "fn-throw" });
      return {
        name: "fn-err",
        ok: false,
        detail: "fn-throw unexpectedly succeeded",
      };
    } catch (err) {
      return { name: "fn-err", ok: true, detail: errMsg(err) };
    }
  };

  // The bundle's obj-put on this path must be rejected by RequestObjCheck.
  const checkObjCheckError = async (): Promise<Check> => {
    try {
      const { body } = await fnCall({ url, ctx, path: "obj-reject" });
      const parsed = decodeJson(body) as {
        ok?: boolean;
        detail?: string;
        error?: unknown;
      };
      return parsed.ok
        ? {
            name: "objchk",
            ok: true,
            detail: parsed.detail || "objPut rejected as expected",
          }
        : {
            name: "objchk",
            ok: false,
            detail: `objPut was not rejected: ${String(parsed.error ?? "")}`,
          };
    } catch (err) {
      return { name: "objchk", ok: false, detail: errMsg(err) };
    }
  };

  // The bundle parks forever on this path; the server's execution timeout must
  // abort it well before our client deadline, and the error must look like a
  // timeout (not a client-side abort).
  const checkFnTimeout = async (): Promise<Check> => {
    const startMs = Date.now();
    try {
      await fnCall({
        url,
        ctx,
        path: "fn-hang",
        timeoutMs: FN_HANG_TIMEOUT_MS,
      });
      return {
        name: "fn-tout",
        ok: false,
        detail: "fn-hang unexpectedly succeeded",
      };
    } catch (err) {
      const elapsedMs = Date.now() - startMs;
      if (elapsedMs >= FN_HANG_TIMEOUT_MS - 1000) {
        return {
          name: "fn-tout",
          ok: false,
          detail: `client aborted before server timeout (${elapsedMs}ms)`,
        };
      }
      const msg = errMsg(err);
      if (!msg.toLowerCase().includes("timeout")) {
        return {
          name: "fn-tout",
          ok: false,
          detail: `unexpected error: ${msg}`,
        };
      }
      return {
        name: "fn-tout",
        ok: true,
        detail: `server timed out after ${elapsedMs}ms`,
      };
    }
  };

  // After the timeout above, the context must still answer normal requests —
  // this is the leak/wedge check that motivates running the negative checks on
  // every round.
  const checkFnRecovered = async (): Promise<Check> => {
    try {
      const { body } = await fnCall({ url, ctx, path: "status" });
      const parsed = decodeJson(body);
      return parsed.ok
        ? {
            name: "recover",
            ok: true,
            detail: "context responsive after timeout",
          }
        : {
            name: "recover",
            ok: false,
            detail: `status failed: ${String(parsed.error)}`,
          };
    } catch (err) {
      return { name: "recover", ok: false, detail: errMsg(err) };
    }
  };

  // --- shutdown ---

  const shutdown = async (reason: string, code: number): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    if (timer !== undefined) {
      clearTimeout(timer);
    }
    await cleanupListener();

    process.stderr.write(`\n${reason}, shutting down...\n`);
    try {
      await ctxSetup({ url, token, ctx, delete: true });
      process.stderr.write(`deleted context: ${ctx}\n`);
      process.exit(code);
    } catch (err) {
      process.stderr.write(`failed to delete context ${ctx}: ${errMsg(err)}\n`);
      process.exit(code === 0 ? 1 : code);
    }
  };

  const onSignal = (signal: string): void => {
    signalCount += 1;
    if (signalCount > 1) {
      process.stderr.write("\nsecond interrupt: forcing exit\n");
      process.exit(130);
    }
    void shutdown(`received ${signal}`, 0);
  };

  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  // --- report loop ---

  let consecutiveErrorRounds = 0;

  const report = async (): Promise<void> => {
    const header = `[${new Date().toISOString()}] ctx=${ctx} elapsed=${formatElapsed(
      startMs,
    )}`;

    const checks = [
      await checkHealth(),
      await checkObj(),
      await checkMsg(),
      await checkCron(),
      await checkFnError(),
      await checkObjCheckError(),
      await checkFnTimeout(),
      await checkFnRecovered(),
    ];

    let errors = 0;
    let lines = `${header}\n`;
    for (const check of checks) {
      if (!check.ok) {
        errors += 1;
      }
      lines += `  ${check.name.padEnd(6)} ${check.ok ? "ok" : "FAIL"}: ${
        check.detail
      }\n`;
    }

    if (errors > 0) {
      consecutiveErrorRounds += 1;
      lines += `  round: ${errors} error(s) (consecutive: ${consecutiveErrorRounds})\n`;
    } else {
      consecutiveErrorRounds = 0;
    }

    process.stdout.write(lines);

    if (consecutiveErrorRounds >= MAX_CONSECUTIVE_ERROR_ROUNDS) {
      await shutdown(
        `${MAX_CONSECUTIVE_ERROR_ROUNDS} consecutive error rounds`,
        1,
      );
    }
  };

  process.stdout.write(
    `running: ctrl-c to stop and delete the context (checks every ${
      REPORT_INTERVAL_MS / 1000
    }s)\n`,
  );

  // Self-schedule each round only after the previous one finishes, so a slow or
  // hung server can never cause overlapping rounds (which would corrupt the
  // shared message waiter and cron accounting).
  const loop = async (): Promise<void> => {
    try {
      await report();
    } catch (err) {
      process.stderr.write(`\nreport failed: ${errMsg(err)}\n`);
    }
    if (!shuttingDown) {
      timer = setTimeout(() => void loop(), REPORT_INTERVAL_MS);
    }
  };

  void loop();
}

try {
  await main();
} catch (err) {
  process.stderr.write(`\n${errMsg(err)}\n`);
  process.exit(1);
}
