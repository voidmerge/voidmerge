#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Command, InvalidArgumentError, Option } from "commander";
import {
  runCtxConfig,
  runCtxSetup,
  runHealth,
  runObjBackup,
  runObjBackupStream,
  runObjGet,
  runObjList,
  runObjPut,
  runObjRestore,
  runObjRestoreStream,
  runTest,
} from "./commands.js";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const VERSION: string = pkg.version;

/**
 * A floating point CLI value, mirroring the Rust CLI's strict `f64::parse`
 * (invalid input is an error rather than a silent `NaN`).
 */
const F64_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
function argF64(value: string): number {
  if (!F64_RE.test(value)) {
    throw new InvalidArgumentError(`invalid number '${value}'`);
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new InvalidArgumentError(`invalid number '${value}'`);
  }
  return num;
}

/**
 * An unsigned integer CLI value. The Rust CLI parses `--limit` as a `u32` and
 * `--max-heap-bytes` as a `usize`.
 */
function argU32(value: string): number {
  if (!/^\+?\d+$/.test(value)) {
    throw new InvalidArgumentError(`invalid integer '${value}'`);
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0 || num > 0xffffffff) {
    throw new InvalidArgumentError(`invalid integer '${value}'`);
  }
  return num;
}

function argU64(value: string): number {
  if (!/^\+?\d+$/.test(value)) {
    throw new InvalidArgumentError(`invalid integer '${value}'`);
  }
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new InvalidArgumentError(`invalid integer '${value}'`);
  }
  return num;
}

/**
 * Accumulate a repeatable, comma-delimited list option, mirroring minimist's
 * behavior in the Rust CLI (`--ctx-admin a,b --ctx-admin c`).
 */
function argList(value: string, previous: string[]): string[] {
  return [...previous, ...value.split(",")];
}

const program = new Command();

// NOTE: the Rust CLI prints `voidmerge <ver>` (via `CARGO_PKG_NAME`); this
// tool intentionally identifies as `vm <ver>`.
program
  .name("vm")
  .description(
    "VoidMerge: The open-source, developer friendly web services platform.",
  )
  .version(`vm ${VERSION}`, "-v, --version", "Print version info");

program
  .command("version")
  .description("Print version info")
  .action(() => {
    process.stdout.write(`vm ${VERSION}\n`);
  });

program
  .command("health")
  .description("Execute a health check against a server")
  .addOption(
    new Option("--url <url>", "The server url (env: VM_URL=)")
      .env("VM_URL")
      .makeOptionMandatory(),
  )
  .action(async (opts) => {
    await runHealth({ url: opts.url });
  });

program
  .command("test")
  .description("Run a local test server (sysadmin: 'test', ctx: 'test')")
  .addOption(
    new Option("--target <target>", "Server implementation to run (def: cf)")
      .choices(["cf", "rust"])
      .default("cf"),
  )
  .addOption(
    new Option(
      "--http-addr <addr>",
      "Http server address to bind (env: VM_HTTP_ADDR=) " +
        "(def: random port for cf, 127.0.0.1:8080 for rust)",
    ).env("VM_HTTP_ADDR"),
  )
  .addOption(
    new Option(
      "--code-file <path>",
      "Javascript code for the context (env: VM_CODE=)",
    )
      .env("VM_CODE")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--code-env <path>",
      "Path to a JSON file for ctx env metadata (env: VM_ENV=)",
    ).env("VM_ENV"),
  )
  .addOption(
    new Option(
      "--watch-code",
      "Reload the context when the code/code-env file changes (target cf only)",
    ).default(false),
  )
  .action(async (opts) => {
    await runTest(opts);
  });

program
  .command("ctx-setup")
  .description("Setup a context (sysadmin)")
  .addOption(
    new Option("--url <url>", "The server url (env: VM_URL=)")
      .env("VM_URL")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--token <token>",
      "The sysadmin api token to use (env: VM_TOKEN=)",
    )
      .env("VM_TOKEN")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option("--context <context>", "The context to configure (env: VM_CTX=)")
      .env("VM_CTX")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option("--delete", "Delete the context (env: VM_DELETE=)").env(
      "VM_DELETE",
    ),
  )
  .addOption(
    new Option(
      "--ctx-admin <tokens>",
      "CtxAdmin tokens to setup in the context (env: VM_CTX_ADMIN_TOKENS=, comma delimited)",
    )
      .env("VM_CTX_ADMIN_TOKENS")
      .argParser(argList)
      .default([]),
  )
  .addOption(
    new Option(
      "--timeout-secs <secs>",
      "Timeout for functions (env: VM_TIMEOUT_SECS=) (def: 10.0)",
    )
      .env("VM_TIMEOUT_SECS")
      .argParser(argF64)
      .default(10.0),
  )
  .addOption(
    new Option(
      "--max-heap-bytes <bytes>",
      "Max memory for functions (env: VM_MAX_HEAP_BYTES=) (def: 33554432)",
    )
      .env("VM_MAX_HEAP_BYTES")
      .argParser(argU64)
      .default(33554432),
  )
  .action(async (opts) => {
    await runCtxSetup(opts);
  });

program
  .command("ctx-config")
  .description("Configure a context (ctxadmin)")
  .addOption(
    new Option("--url <url>", "The server url (env: VM_URL=)")
      .env("VM_URL")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--token <token>",
      "The ctxadmin api token to use (env: VM_TOKEN=)",
    )
      .env("VM_TOKEN")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option("--context <context>", "The context to configure (env: VM_CTX=)")
      .env("VM_CTX")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--ctx-admin <tokens>",
      "CtxAdmin tokens to setup in the context (env: VM_CTX_ADMIN_TOKENS=, comma delimited)",
    )
      .env("VM_CTX_ADMIN_TOKENS")
      .argParser(argList)
      .default([]),
  )
  .addOption(
    new Option(
      "--code-file <path>",
      "Javascript code for the context (env: VM_CODE=)",
    )
      .env("VM_CODE")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--code-env <path>",
      "Path to a JSON file for ctx env metadata (env: VM_ENV=)",
    ).env("VM_ENV"),
  )
  .action(async (opts) => {
    await runCtxConfig(opts);
  });

program
  .command("obj-list")
  .description("List objects in a context store (ctxadmin)")
  .addOption(
    new Option("--url <url>", "The server url (env: VM_URL=)")
      .env("VM_URL")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--token <token>",
      "The ctxadmin api token to use (env: VM_TOKEN=)",
    )
      .env("VM_TOKEN")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option("--context <context>", "The context to configure (env: VM_CTX=)")
      .env("VM_CTX")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--prefix <prefix>",
      "The appPathPrefix to filter by (env: VM_PREFIX=)",
    )
      .env("VM_PREFIX")
      .default(""),
  )
  .addOption(
    new Option(
      "--created-gt <number>",
      "Filter by items with created_secs larger than the supplied number. (env: VM_CREATED_GT=) (def: 0.0)",
    )
      .env("VM_CREATED_GT")
      .argParser(argF64)
      .default(0.0),
  )
  .addOption(
    new Option(
      "--limit <number>",
      "Limit response to provided number. (env: VM_LIMIT=) (def: list all items in the store)",
    )
      .env("VM_LIMIT")
      .argParser(argU32),
  )
  .action(async (opts) => {
    await runObjList(opts);
  });

program
  .command("obj-get")
  .description(
    "Get an object from a context store (ctxadmin)\n" +
      "Will print the meta path to stderr\n" +
      "Will print the data content to stdout",
  )
  .addOption(
    new Option("--url <url>", "The server url (env: VM_URL=)")
      .env("VM_URL")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--token <token>",
      "The ctxadmin api token to use (env: VM_TOKEN=)",
    )
      .env("VM_TOKEN")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option("--context <context>", "The context to configure (env: VM_CTX=)")
      .env("VM_CTX")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--app-path <app_path>",
      "The appPath to fetch (env: VM_APP_PATH=)",
    )
      .env("VM_APP_PATH")
      .makeOptionMandatory(),
  )
  .action(async (opts) => {
    await runObjGet(opts);
  });

program
  .command("obj-put")
  .description(
    "Put an object into the context store (ctxadmin)\n" +
      "Reads data from stdin",
  )
  .addOption(
    new Option("--url <url>", "The server url (env: VM_URL=)")
      .env("VM_URL")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--token <token>",
      "The ctxadmin api token to use (env: VM_TOKEN=)",
    )
      .env("VM_TOKEN")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option("--context <context>", "The context to configure (env: VM_CTX=)")
      .env("VM_CTX")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--app-path <app_path>",
      "The appPath to store (env: VM_APP_PATH=)",
    )
      .env("VM_APP_PATH")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--create <timestamp>",
      "The createdSecs to store (env: VM_CREATE=)",
    ).env("VM_CREATE"),
  )
  .addOption(
    new Option(
      "--expire <timestamp>",
      "The expiresSecs to store (env: VM_EXPIRE=) (def: 0.0)",
    )
      .env("VM_EXPIRE")
      .default("0.0"),
  )
  .action(async (opts) => {
    await runObjPut(opts);
  });

program
  .command("obj-backup")
  .description(
    "Stream a single context's objects as tar to stdout (ctxadmin)\n" +
      "Pipe through gzip for compression",
  )
  .addOption(
    new Option("--url <url>", "The server url (env: VM_URL=)")
      .env("VM_URL")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--token <token>",
      "The ctxadmin api token to use (env: VM_TOKEN=)",
    )
      .env("VM_TOKEN")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option("--context <context>", "The context to configure (env: VM_CTX=)")
      .env("VM_CTX")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--created-gt <number>",
      "Filter by items with created_secs larger than the supplied number. This allows for incrementals. (env: VM_CREATED_GT=) (def: 0.0)",
    )
      .env("VM_CREATED_GT")
      .argParser(argF64)
      .default(0.0),
  )
  .action(async (opts) => {
    await runObjBackup(opts);
  });

program
  .command("obj-backup-stream")
  .description(
    "Stream a full server backup as tar to stdout (sysadmin)\n" +
      "Pipe through gzip for compression",
  )
  .addOption(
    new Option("--url <url>", "The server url (env: VM_URL=)")
      .env("VM_URL")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--token <token>",
      "The sysadmin api token to use (env: VM_TOKEN=)",
    )
      .env("VM_TOKEN")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--created-gt <number>",
      "Filter by items with created_secs larger than the supplied number. This allows for incrementals. (env: VM_CREATED_GT=) (def: 0.0)",
    )
      .env("VM_CREATED_GT")
      .argParser(argF64)
      .default(0.0),
  )
  .action(async (opts) => {
    await runObjBackupStream(opts);
  });

program
  .command("obj-restore")
  .description(
    "Restore a single context's objects from tar on stdin (ctxadmin)\n" +
      "This is a merge, not a wipe: an existing object with a newer\n" +
      "created_secs is kept. Entries are written into --context, so an\n" +
      "archive from one context can be restored into another.",
  )
  .addOption(
    new Option("--url <url>", "The server url (env: VM_URL=)")
      .env("VM_URL")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--token <token>",
      "The ctxadmin api token to use (env: VM_TOKEN=)",
    )
      .env("VM_TOKEN")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option("--context <context>", "The context to configure (env: VM_CTX=)")
      .env("VM_CTX")
      .makeOptionMandatory(),
  )
  .action(async (opts) => {
    await runObjRestore(opts);
  });

program
  .command("obj-restore-stream")
  .description(
    "Restore a full server backup from tar on stdin (sysadmin)\n" +
      "This is a merge, not a wipe: an existing object with a newer\n" +
      "created_secs is kept.\n" +
      "WARNING: this will restore the raw data, but any new contexts\n" +
      "created will not be running. You will need to restart the server\n" +
      "to access new contexts.",
  )
  .addOption(
    new Option("--url <url>", "The server url (env: VM_URL=)")
      .env("VM_URL")
      .makeOptionMandatory(),
  )
  .addOption(
    new Option(
      "--token <token>",
      "The sysadmin api token to use (env: VM_TOKEN=)",
    )
      .env("VM_TOKEN")
      .makeOptionMandatory(),
  )
  .action(async (opts) => {
    await runObjRestoreStream(opts);
  });

program.action(() => {
  program.help();
});

try {
  await program.parseAsync(process.argv);
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`\n-----\n${msg}\n-----\n`);
  process.stderr.write("\n`vm --help` for additional info\n");
  process.exit(1);
}
