import { readFile } from "node:fs/promises";
import { parseObjMeta } from "@voidmerge/voidmerge-types";
import {
  ctxConfig,
  ctxSetup,
  health,
  objGet,
  objList,
  objPut,
} from "@voidmerge/voidmerge-client";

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
