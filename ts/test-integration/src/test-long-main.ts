//
// Long-running integration test runner.
//
// Creates a uniquely named context on a target VoidMerge server, pushes the
// `test-long` bundle into it, and then prints a status report once a minute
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
// The `test-long` bundle is a placeholder for now; see `./test-long.ts`.

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  ctxConfig,
  ctxSetup,
  fnCall,
  health,
} from "@voidmerge/voidmerge-client";

/**
 * Built bundle pushed into the context under test. The runner is compiled to
 * `dist/`, where the esbuild bundle is also emitted, so this is a sibling.
 */
const BUNDLE = fileURLToPath(new URL("./bundle-test-long.js", import.meta.url));

/** How often (milliseconds) the status report is printed. */
const REPORT_INTERVAL_MS = 60_000;

/** Context creation parameters, matching VmCfTestServer's defaults. */
const TIMEOUT_SECS = 10.0;
const MAX_HEAP_BYTES = 33554432;

interface Opts {
  url: string;
  token: string;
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
    "bundle, and prints a status report once per minute until ctrl-c.",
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
    process.stderr.write(`${err instanceof Error ? err.message : err}\n\n`);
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

/**
 * Print one status report.
 *
 * This is a placeholder: it checks server health and calls the test-long
 * bundle's function endpoint, printing whatever it returns. The real test
 * logic will replace/extend this.
 */
async function report(input: {
  url: string;
  ctx: string;
  startMs: number;
}): Promise<void> {
  const { url, ctx, startMs } = input;
  const header = `[${new Date().toISOString()}] ctx=${ctx} elapsed=${formatElapsed(
    startMs,
  )}`;

  let healthStatus = "ok";
  try {
    await health(url);
  } catch (err) {
    healthStatus = `FAIL (${err instanceof Error ? err.message : err})`;
  }

  let fnStatus = "n/a";
  try {
    const res = await fnCall({ url, ctx, path: "" });
    fnStatus = new TextDecoder().decode(res.body);
  } catch (err) {
    fnStatus = `error: ${err instanceof Error ? err.message : err}`;
  }

  process.stdout.write(`${header} health=${healthStatus} status=${fnStatus}\n`);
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
          `failed to clean up context ${ctx}: ${
            delErr instanceof Error ? delErr.message : delErr
          }\n`,
        );
      }
    }
    throw err;
  }

  const startMs = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;

  let shuttingDown = false;
  let signalCount = 0;

  const shutdown = async (signal: string): Promise<void> => {
    signalCount += 1;
    if (signalCount > 1) {
      process.stderr.write("\nsecond interrupt: forcing exit\n");
      process.exit(130);
    }
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    clearInterval(timer);
    process.stderr.write(`\nreceived ${signal}, shutting down...\n`);

    try {
      await ctxSetup({ url, token, ctx, delete: true });
      process.stderr.write(`deleted context: ${ctx}\n`);
      process.exit(0);
    } catch (err) {
      process.stderr.write(
        `failed to delete context ${ctx}: ${
          err instanceof Error ? err.message : err
        }\n`,
      );
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  process.stdout.write(
    `running: ctrl-c to stop and delete the context (reporting every ${
      REPORT_INTERVAL_MS / 1000
    }s)\n`,
  );

  await report({ url, ctx, startMs });
  timer = setInterval(
    () => void report({ url, ctx, startMs }),
    REPORT_INTERVAL_MS,
  );
}

try {
  await main();
} catch (err) {
  process.stderr.write(`\n${err instanceof Error ? err.message : err}\n`);
  process.exit(1);
}
