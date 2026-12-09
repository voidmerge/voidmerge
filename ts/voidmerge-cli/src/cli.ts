#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Command, Option } from "commander";
import {
  runCtxConfig,
  runCtxSetup,
  runHealth,
  runObjGet,
  runObjList,
  runObjPut,
} from "./commands.js";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const VERSION: string = pkg.version;

const program = new Command();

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
    ).env("VM_CTX_ADMIN_TOKENS"),
  )
  .addOption(
    new Option(
      "--timeout-secs <secs>",
      "Timeout for functions (env: VM_TIMEOUT_SECS=) (def: 10.0)",
    ).env("VM_TIMEOUT_SECS"),
  )
  .addOption(
    new Option(
      "--max-heap-bytes <bytes>",
      "Max memory for functions (env: VM_MAX_HEAP_BYTES=) (def: 33554432)",
    ).env("VM_MAX_HEAP_BYTES"),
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
    ).env("VM_CTX_ADMIN_TOKENS"),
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
      "Json string for ctx env metadata (env: VM_ENV=)",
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
    ).env("VM_PREFIX"),
  )
  .addOption(
    new Option(
      "--created-gt <number>",
      "Filter by items with created_secs larger than the supplied number. (env: VM_CREATED_GT=) (def: 0.0)",
    ).env("VM_CREATED_GT"),
  )
  .addOption(
    new Option(
      "--limit <number>",
      "Limit response to provided number. (env: VM_LIMIT=) (def: list all items in the store)",
    ).env("VM_LIMIT"),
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
      "The expiresSecs to store (env: VM_EXPIRE=)",
    ).env("VM_EXPIRE"),
  )
  .action(async (opts) => {
    await runObjPut(opts);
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
