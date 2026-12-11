#!/usr/bin/env node
/**
 * Local dev launcher for the vm-cf worker.
 *
 * Applies the D1 migrations to the same (optionally isolated) state directory
 * the dev server will use, then starts `cf dev`, forwarding any extra
 * arguments (for example `--port` / `--strictPort`).
 *
 * `VM_CF_PERSIST` selects the state directory. The Vite config reads the same
 * variable so miniflare and the migration command agree on where state lives.
 *
 * NOTE: `@cloudflare/vite-plugin` is declared in this project's package.json
 * but is hoisted to the repository root `node_modules`. Before starting `cf
 * dev`, the `cf` CLI checks that the plugin can be resolved from the project's
 * own `node_modules`, or from a detected workspace root. Its workspace-root
 * detection compares a `path.relative()` result (which uses backslashes on
 * Windows) against npm workspace glob paths (which use forward slashes), so on
 * Windows it fails to detect the workspace and only searches
 * `ts/vm-cf/node_modules`, where the hoisted plugin is not present. The root
 * `package.json` therefore lists this package as `ts/vm-*` instead of
 * `ts/vm-cf`: the glob makes `cf` build the package path with the OS path
 * joiner, so the comparison succeeds on Windows too. Do not "simplify" that
 * entry back to `ts/vm-cf` without re-testing on Windows.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DB_CTX_ID } from "../ids.js";

const vmCfDir = fileURLToPath(new URL("..", import.meta.url));
const localCf = fileURLToPath(
  new URL("../../../node_modules/cf/bin/cf", import.meta.url),
);
// `bin/cf` is an extensionless Node script that relies on its `#!/usr/bin/env
// node` shebang. Windows cannot execute such files directly (spawn reports
// ENOENT), so run the local copy through the current Node binary. Fall back to
// a `cf` on PATH when no local install exists.
const useLocalCf = existsSync(localCf);
const cfCmd = useLocalCf ? process.execPath : "cf";
const cfArgs = useLocalCf ? [localCf] : [];

function run(cmd, args, opts) {
  return new Promise((res, rej) => {
    const proc = spawn(cmd, args, {
      ...opts,
      stdio: ["ignore", "inherit", "inherit"],
    });
    proc.on("error", rej);
    proc.on("exit", (code, signal) => {
      if (code === 0) {
        res();
      } else {
        rej(new Error(`${cmd} exited with ${code ?? signal}`));
      }
    });
  });
}

const persist = process.env.VM_CF_PERSIST;
const migrateArgs = ["d1", "migrations", "apply", DB_CTX_ID, "--local"];
if (persist) {
  migrateArgs.push("--persist-to", persist);
}

try {
  await run(cfCmd, [...cfArgs, ...migrateArgs], {
    cwd: vmCfDir,
    env: { ...process.env, CI: "1" },
  });
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : err}\n`);
  process.exit(1);
}

const dev = spawn(cfCmd, [...cfArgs, "dev", "--", ...process.argv.slice(2)], {
  cwd: vmCfDir,
  stdio: "inherit",
  env: { ...process.env, CI: "1" },
});

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    try {
      dev.kill(sig);
    } catch {
      // already gone
    }
  });
}

dev.on("error", (err) => {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
});

dev.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
