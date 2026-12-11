import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseObjMeta } from "@voidmerge/voidmerge-types";
import {
  ctxConfig,
  ctxSetup,
  health,
  objBackupGet,
  objBackupList,
  objBackupPut,
  objGet,
  objList,
  objPut,
} from "@voidmerge/voidmerge-client";
import { VmCfTestServer } from "@voidmerge/voidmerge-client/vm-cf-test-server";
import { parseTar } from "nanotar";
import { tarEnd, tarEntry } from "./tar.js";

/**
 * Split a comma-delimited option/environment value into a list, mirroring the
 * Rust CLI's `def_split_env` helper. Already-split lists (from a repeatable
 * option) are passed through unchanged.
 */
export function splitList(value: string | string[] | undefined): string[] {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return value;
  }
  return value.split(",");
}

/**
 * Coerce an option value to a number, falling back to `def` when unset.
 */
function num(value: string | number | undefined, def: number): number {
  if (value === undefined) {
    return def;
  }
  return typeof value === "number" ? value : Number(value);
}

/**
 * Current system time as `f64` seconds, rendered as a string. Mirrors the
 * Rust `safe_now`, which never returns a duplicate value even when called in a
 * tight loop.
 */
let lastNow = 0;
export function safeNow(): string {
  let now = Date.now() / 1000;
  if (now <= lastNow) {
    now = lastNow + 0.000001;
  }
  lastNow = now;
  return now.toString();
}

/**
 * Read all of stdin into a byte array.
 */
async function readStdin(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * Execute a health check against a server.
 */
export async function runHealth(opts: { url: string }): Promise<void> {
  await health(opts.url);
}

/**
 * Setup a context (sysadmin).
 */
export async function runCtxSetup(opts: {
  url: string;
  token: string;
  context: string;
  delete?: boolean;
  ctxAdmin?: string | string[];
  timeoutSecs?: string | number;
  maxHeapBytes?: string | number;
}): Promise<void> {
  await ctxSetup({
    url: opts.url,
    token: opts.token,
    ctx: opts.context,
    delete: Boolean(opts.delete),
    ctxAdmin: splitList(opts.ctxAdmin),
    timeoutSecs: num(opts.timeoutSecs, 10.0),
    maxHeapBytes: num(opts.maxHeapBytes, 33554432),
  });
}

/**
 * Configure a context (ctxadmin).
 */
export async function runCtxConfig(opts: {
  url: string;
  token: string;
  context: string;
  ctxAdmin?: string | string[];
  codeFile: string;
  codeEnv?: string;
}): Promise<void> {
  const code = await readFile(opts.codeFile, "utf8");

  let codeEnv: unknown = null;
  if (opts.codeEnv) {
    codeEnv = JSON.parse(await readFile(opts.codeEnv, "utf8"));
  }

  await ctxConfig({
    url: opts.url,
    token: opts.token,
    ctx: opts.context,
    ctxAdmin: splitList(opts.ctxAdmin),
    code,
    codeEnv,
  });
}

/**
 * List objects in a context store (ctxadmin).
 *
 * The server clamps `limit` to `0..=1000`, so listing more than 1000 entries
 * requires paging. `created-gt` is advanced to the largest `created_secs` seen
 * so far. When no limit is supplied, all entries are listed.
 *
 * Note: `limit` is "up to N matching items" rather than "up to N rows
 * fetched", since any row returned by the server has already matched the
 * prefix/created-gt filter.
 */
export async function runObjList(opts: {
  url: string;
  token: string;
  context: string;
  prefix?: string;
  createdGt?: string | number;
  limit?: string | number;
}): Promise<void> {
  let createdGt = num(opts.createdGt, 0.0);
  let remaining =
    opts.limit === undefined
      ? Infinity
      : Math.max(0, Math.floor(num(opts.limit, 0)));
  let count = 0;

  while (remaining > 0) {
    const next = Math.min(1000, remaining);
    const { metaList } = await objList({
      url: opts.url,
      token: opts.token,
      ctx: opts.context,
      appPathPrefix: opts.prefix ?? "",
      createdGt,
      limit: next,
    });

    if (metaList.length === 0) {
      break;
    }

    for (const meta of metaList) {
      const createdSecs = parseObjMeta(meta).createdSecs;
      if (createdSecs > createdGt) {
        createdGt = createdSecs;
      }
      count += 1;
      remaining -= 1;
      process.stdout.write(`${meta}\n`);
    }
  }

  process.stderr.write(`#vm#list-count#${count}#\n`);
}

/**
 * Get an object from a context store (ctxadmin).
 *
 * The meta path is written to stderr, the raw data content to stdout.
 */
export async function runObjGet(opts: {
  url: string;
  token: string;
  context: string;
  appPath: string;
}): Promise<void> {
  const { meta, data } = await objGet({
    url: opts.url,
    token: opts.token,
    ctx: opts.context,
    appPath: opts.appPath,
  });
  process.stderr.write(`#vm#meta#${meta}#\n`);
  process.stdout.write(data);
}

/**
 * Put an object into the context store (ctxadmin). Reads data from stdin.
 */
export async function runObjPut(opts: {
  url: string;
  token: string;
  context: string;
  appPath: string;
  create?: string;
  expire?: string;
}): Promise<void> {
  const data = await readStdin();
  const { meta } = await objPut({
    url: opts.url,
    token: opts.token,
    ctx: opts.context,
    appPath: opts.appPath,
    createdSecs: opts.create ?? safeNow(),
    expiresSecs: opts.expire ?? "0.0",
    data,
  });
  process.stderr.write(`#vm#meta#${meta}#\n`);
}

/**
 * Write a chunk to stdout, waiting for the stream to drain under backpressure.
 */
async function writeStdout(chunk: Uint8Array): Promise<void> {
  if (process.stdout.write(chunk)) {
    return;
  }
  await new Promise<void>((res) => process.stdout.once("drain", res));
}

/**
 * Stream a full server backup as a tar archive to stdout (sysadmin).
 *
 * Pages the server's `obj-backup-list` (advancing `created-gt` to the largest
 * `created_secs` seen), fetches each blob, and writes one tar entry per object
 * named by its raw meta path as it goes (so the archive is never fully
 * buffered). Pipe through `gzip` for compression.
 *
 * This is a merge on restore, not a wipe: an existing object whose `created` is
 * newer than the archived one is kept.
 */
export async function runObjBackupStream(opts: {
  url: string;
  token: string;
  createdGt?: string | number;
}): Promise<void> {
  let createdGt = num(opts.createdGt, 0.0);

  while (true) {
    const { metaList } = await objBackupList({
      url: opts.url,
      token: opts.token,
      createdGt,
      limit: 1000,
    });

    if (metaList.length === 0) {
      break;
    }

    for (const meta of metaList) {
      const createdSecs = parseObjMeta(meta).createdSecs;
      if (createdSecs > createdGt) {
        createdGt = createdSecs;
      }

      const { meta: outMeta, data } = await objBackupGet({
        url: opts.url,
        token: opts.token,
        meta,
      });
      process.stderr.write(`#vm#meta#${outMeta}#\n`);

      for (const chunk of tarEntry(outMeta, data)) {
        await writeStdout(chunk);
      }
    }
  }

  await writeStdout(tarEnd());
  process.stderr.write(`#vm#createdGt#${createdGt}#\n`);
}

/**
 * Restore a full server backup from a tar archive on stdin (sysadmin).
 *
 * Each tar entry's name is the object's meta path; the entry's data is stored
 * via `obj-backup-put`.
 */
export async function runObjRestoreStream(opts: {
  url: string;
  token: string;
}): Promise<void> {
  const data = await readStdin();
  const files = parseTar(data);

  for (const file of files) {
    if (file.type !== "file" || !file.data) {
      continue;
    }
    const { meta } = await objBackupPut({
      url: opts.url,
      token: opts.token,
      meta: file.name,
      data: file.data,
    });
    process.stderr.write(`#vm#meta#${meta}#\n`);
  }

  process.stderr.write("#vm#obj-restore-stream#complete#\n");
}

/**
 * Run a local test server and block until it is stopped.
 *
 * Both targets create sysadmin token `test` and context `test`, matching the
 * Rust `vm test` command.
 */
export async function runTest(opts: {
  target: "cf" | "rust";
  codeFile: string;
  codeEnv?: string;
  httpAddr?: string;
  watchCode?: boolean;
}): Promise<void> {
  if (opts.target === "cf") {
    await runCfTest(opts);
  } else if (opts.target === "rust") {
    await runRustTest(opts);
  } else {
    throw new Error(`unknown test target: ${String(opts.target)}`);
  }
}

async function runCfTest(opts: {
  codeFile: string;
  codeEnv?: string;
  httpAddr?: string;
  watchCode?: boolean;
}): Promise<void> {
  const server = await VmCfTestServer.spawn(opts.codeFile, {
    codeEnvFile: opts.codeEnv,
    httpAddr: opts.httpAddr,
    watchCode: Boolean(opts.watchCode),
    forwardOutput: true,
  });

  try {
    await waitForShutdown(server.wait());
  } finally {
    await server.kill();
  }
}

async function runRustTest(opts: {
  codeFile: string;
  codeEnv?: string;
  httpAddr?: string;
}): Promise<void> {
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const manifest = join(repoRoot, "rs", "voidmerge", "Cargo.toml");
  if (!existsSync(manifest)) {
    throw new Error(
      "the rust test target requires the voidmerge source tree " +
        `(missing ${manifest}); use --target cf instead`,
    );
  }

  const args = ["run", "--manifest-path", manifest, "--", "test"];
  if (opts.httpAddr) {
    args.push("--http-addr", opts.httpAddr);
  }
  args.push("--code-file", opts.codeFile);
  if (opts.codeEnv) {
    args.push("--code-env", opts.codeEnv);
  }

  const proc = spawn("cargo", args, { stdio: "inherit" });

  await new Promise<void>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`rust test server exited with ${code ?? signal}`));
      }
    });
  });
}

const TEST_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Resolve when a shutdown signal arrives or the server exits. */
function waitForShutdown(serverExit: Promise<void>): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      for (const sig of TEST_SIGNALS) {
        process.off(sig, finish);
      }
      resolve();
    };

    for (const sig of TEST_SIGNALS) {
      process.on(sig, finish);
    }
    void serverExit.then(finish);
  });
}
