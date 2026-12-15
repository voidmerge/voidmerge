import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VmNodeTestServer } from "@voidmerge/voidmerge-client/vm-node-test-server";

/// since the test server is spawned via `cargo run` it may take a while
const TIMEOUT = 60000;

const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));
const OBJ_SIMPLE = "ts/test-integration/dist/bundle-obj-simple.js";
const RUST_MANIFEST = "rs/voidmerge/Cargo.toml";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const VERSION: string = pkg.version;

interface CliResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

function runCli(args: string[], input?: Uint8Array): Promise<CliResult> {
  return new Promise((res, rej) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("VM_")) {
        delete env[key];
      }
    }
    const proc = spawn(process.execPath, [CLI, ...args], { env });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    proc.stdout.on("data", (d) => stdout.push(d));
    proc.stderr.on("data", (d) => stderr.push(d));
    proc.on("error", rej);
    proc.on("close", (code) =>
      res({
        code: code ?? 0,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      }),
    );
    if (input) {
      proc.stdin.write(input);
    }
    proc.stdin.end();
  });
}

/**
 * Run the Rust `vm` CLI.
 *
 * Uses the installed `vm` binary in CI (mirroring `VmNodeTestServer`),
 * falling back to `cargo run` locally.
 */
function runRustCli(args: string[], input?: Uint8Array): Promise<CliResult> {
  return new Promise((res, rej) => {
    let pname = "vm";
    const pargs = [...args];
    if (!process.env.CI) {
      pname = "cargo";
      pargs.unshift("run", "--manifest-path", RUST_MANIFEST, "--");
    }
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("VM_")) {
        delete env[key];
      }
    }
    const proc = spawn(pname, pargs, { env });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    proc.stdout.on("data", (d) => stdout.push(d));
    proc.stderr.on("data", (d) => stderr.push(d));
    proc.on("error", rej);
    proc.on("close", (code) =>
      res({
        code: code ?? 0,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      }),
    );
    if (input) {
      proc.stdin.write(input);
    }
    proc.stdin.end();
  });
}

describe("voidmerge-cli", () => {
  let vm: VmNodeTestServer | null = null;
  let url = "";

  const teardown = async () => {
    if (!vm) {
      return;
    }
    await vm.kill();
    vm = null;
  };

  const setup = async (bundle: string) => {
    await teardown();
    vm = await VmNodeTestServer.spawn(bundle);
    url = `http://127.0.0.1:${vm.port()}`;
  };

  afterEach(async () => {
    await teardown();
  });

  it(
    "prints version",
    async () => {
      const res = await runCli(["version"]);
      expect(res.code).toEqual(0);
      expect(res.stdout.toString().trim()).toEqual(`vm ${VERSION}`);

      const flag = await runCli(["--version"]);
      expect(flag.stdout.toString().trim()).toEqual(`vm ${VERSION}`);
    },
    TIMEOUT,
  );

  it(
    "requires a url",
    async () => {
      const res = await runCli(["health"]);
      expect(res.code).not.toEqual(0);
      expect(res.stderr.toString()).toContain("--url");
    },
    TIMEOUT,
  );

  it(
    "rejects invalid numeric options",
    async () => {
      const badLimit = await runCli(["obj-list", "--limit", "abc"]);
      expect(badLimit.code).not.toEqual(0);
      expect(badLimit.stderr.toString()).toContain("invalid integer");

      const badCreatedGt = await runCli(["obj-list", "--created-gt", "abc"]);
      expect(badCreatedGt.code).not.toEqual(0);
      expect(badCreatedGt.stderr.toString()).toContain("invalid number");
    },
    TIMEOUT,
  );

  it(
    "health",
    async () => {
      await setup(OBJ_SIMPLE);
      const health = await runCli(["health", "--url", url]);
      expect(health.code).toEqual(0);
    },
    TIMEOUT,
  );

  it(
    "obj-put / obj-get / obj-list",
    async () => {
      await setup(OBJ_SIMPLE);

      const put = await runCli(
        [
          "obj-put",
          "--url",
          url,
          "--token",
          "test",
          "--context",
          "test",
          "--app-path",
          "bob",
        ],
        new TextEncoder().encode("hello"),
      );
      expect(put.code).toEqual(0);
      const putMeta = put.stderr.toString().trim();
      expect(putMeta).toMatch(/^#vm#meta#c\/test\/bob\/.*#$/);

      const get = await runCli([
        "obj-get",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
        "--app-path",
        "bob",
      ]);
      expect(get.code).toEqual(0);
      expect(get.stdout.toString()).toEqual("hello");
      expect(get.stderr.toString()).toContain("#vm#meta#c/test/bob/");

      const list = await runCli([
        "obj-list",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
        "--prefix",
        "b",
      ]);
      expect(list.code).toEqual(0);
      expect(list.stdout.toString()).toContain("c/test/bob/");
      expect(list.stderr.toString().trim()).toEqual("#vm#list-count#1#");
    },
    TIMEOUT,
  );

  it(
    "obj-backup-stream / obj-restore-stream",
    async () => {
      await setup(OBJ_SIMPLE);

      const put = await runCli(
        [
          "obj-put",
          "--url",
          url,
          "--token",
          "test",
          "--context",
          "test",
          "--app-path",
          "alice",
        ],
        new TextEncoder().encode("hello"),
      );
      expect(put.code).toEqual(0);

      const backup = await runCli([
        "obj-backup-stream",
        "--url",
        url,
        "--token",
        "test",
      ]);
      expect(backup.code).toEqual(0);
      expect(backup.stdout.length).toBeGreaterThan(0);
      expect(backup.stderr.toString()).toContain("#vm#createdGt#");

      const restore = await runCli(
        ["obj-restore-stream", "--url", url, "--token", "test"],
        backup.stdout,
      );
      expect(restore.code).toEqual(0);
      expect(restore.stderr.toString()).toContain(
        "#vm#obj-restore-stream#complete#",
      );

      const get = await runCli([
        "obj-get",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
        "--app-path",
        "alice",
      ]);
      expect(get.stdout.toString()).toEqual("hello");
    },
    TIMEOUT,
  );

  it(
    "obj-backup / obj-restore (single ctx)",
    async () => {
      await setup(OBJ_SIMPLE);

      const put = await runCli(
        [
          "obj-put",
          "--url",
          url,
          "--token",
          "test",
          "--context",
          "test",
          "--app-path",
          "carol",
        ],
        new TextEncoder().encode("hello"),
      );
      expect(put.code).toEqual(0);
      const putMeta = put.stderr.toString().trim();

      const backup = await runCli([
        "obj-backup",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
      ]);
      expect(backup.code).toEqual(0);
      expect(backup.stdout.length).toBeGreaterThan(0);
      expect(backup.stderr.toString()).toContain("#vm#meta#c/test/carol/");
      expect(backup.stderr.toString()).toContain("#vm#createdGt#");

      const restore = await runCli(
        ["obj-restore", "--url", url, "--token", "test", "--context", "test"],
        backup.stdout,
      );
      expect(restore.code).toEqual(0);
      expect(restore.stderr.toString()).toContain("#vm#meta#c/test/carol/");
      expect(restore.stderr.toString()).toContain("#vm#obj-restore#complete#");

      const get = await runCli([
        "obj-get",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
        "--app-path",
        "carol",
      ]);
      expect(get.code).toEqual(0);
      expect(get.stdout.toString()).toEqual("hello");
      expect(get.stderr.toString()).toContain(putMeta);
    },
    TIMEOUT,
  );

  it(
    "cross-CLI tar round-trip (long names)",
    async () => {
      await setup(OBJ_SIMPLE);

      // A >100-byte app path forces a GNU long-name tar entry.
      const appPath = "a".repeat(120);
      const put = await runCli(
        [
          "obj-put",
          "--url",
          url,
          "--token",
          "test",
          "--context",
          "test",
          "--app-path",
          appPath,
        ],
        new TextEncoder().encode("hello"),
      );
      expect(put.code).toEqual(0);

      // Rust backup -> TS restore.
      const rustBackup = await runRustCli([
        "obj-backup-stream",
        "--url",
        url,
        "--token",
        "test",
      ]);
      expect(rustBackup.code).toEqual(0);
      expect(rustBackup.stdout.length).toBeGreaterThan(0);
      const tsRestore = await runCli(
        ["obj-restore-stream", "--url", url, "--token", "test"],
        rustBackup.stdout,
      );
      expect(tsRestore.code).toEqual(0);

      // TS backup -> Rust restore.
      const tsBackup = await runCli([
        "obj-backup-stream",
        "--url",
        url,
        "--token",
        "test",
      ]);
      expect(tsBackup.code).toEqual(0);
      const rustRestore = await runRustCli(
        ["obj-restore-stream", "--url", url, "--token", "test"],
        tsBackup.stdout,
      );
      expect(rustRestore.code).toEqual(0);

      // The long-named object survived both directions.
      const get = await runCli([
        "obj-get",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
        "--app-path",
        appPath,
      ]);
      expect(get.code).toEqual(0);
      expect(get.stdout.toString()).toEqual("hello");
    },
    TIMEOUT,
  );

  it(
    "rust ctx obj-backup / obj-restore (tar and zip)",
    async () => {
      await setup(OBJ_SIMPLE);

      const appPath = "dave";
      const put = await runCli(
        [
          "obj-put",
          "--url",
          url,
          "--token",
          "test",
          "--context",
          "test",
          "--app-path",
          appPath,
        ],
        new TextEncoder().encode("hello"),
      );
      expect(put.code).toEqual(0);

      // Rust ctx tar backup (no --zip-file) -> TS ctx restore.
      const rustTarBackup = await runRustCli([
        "obj-backup",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
      ]);
      expect(rustTarBackup.code).toEqual(0);
      expect(rustTarBackup.stdout.length).toBeGreaterThan(0);
      expect(rustTarBackup.stderr.toString()).toContain("#vm#createdGt#");

      const tsRestore = await runCli(
        ["obj-restore", "--url", url, "--token", "test", "--context", "test"],
        rustTarBackup.stdout,
      );
      expect(tsRestore.code).toEqual(0);
      expect(tsRestore.stderr.toString()).toContain(
        "#vm#obj-restore#complete#",
      );

      // TS ctx tar backup -> Rust ctx restore.
      const tsTarBackup = await runCli([
        "obj-backup",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
      ]);
      expect(tsTarBackup.code).toEqual(0);
      const rustRestore = await runRustCli(
        ["obj-restore", "--url", url, "--token", "test", "--context", "test"],
        tsTarBackup.stdout,
      );
      expect(rustRestore.code).toEqual(0);
      expect(rustRestore.stderr.toString()).toContain(
        "#vm#obj-restore#complete#",
      );

      // The --zip-file path is unchanged: a Rust zip round-trip.
      const dir = mkdtempSync(join(tmpdir(), "vm-obj-backup-"));
      try {
        const zipFile = join(dir, "backup.zip");
        const zipBackup = await runRustCli([
          "obj-backup",
          "--url",
          url,
          "--token",
          "test",
          "--context",
          "test",
          "--zip-file",
          zipFile,
        ]);
        expect(zipBackup.code).toEqual(0);

        const zipRestore = await runRustCli([
          "obj-restore",
          "--url",
          url,
          "--token",
          "test",
          "--context",
          "test",
          "--zip-file",
          zipFile,
        ]);
        expect(zipRestore.code).toEqual(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }

      const get = await runCli([
        "obj-get",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
        "--app-path",
        appPath,
      ]);
      expect(get.code).toEqual(0);
      expect(get.stdout.toString()).toEqual("hello");
    },
    TIMEOUT,
  );

  it(
    "obj-restore cross-context (TS and Rust)",
    async () => {
      await setup(OBJ_SIMPLE);

      const appPath = "erin";
      const put = await runCli(
        [
          "obj-put",
          "--url",
          url,
          "--token",
          "test",
          "--context",
          "test",
          "--app-path",
          appPath,
        ],
        new TextEncoder().encode("hello"),
      );
      expect(put.code).toEqual(0);

      // Create a second, independently-configured context to restore into.
      // A different ctx exercises the `meta.ctx() != ctx` rewrite branch.
      const ctxB = "ctx-b";
      const setupB = await runCli([
        "ctx-setup",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        ctxB,
        "--ctx-admin",
        "test",
      ]);
      expect(setupB.code).toEqual(0);
      const configB = await runCli([
        "ctx-config",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        ctxB,
        "--ctx-admin",
        "test",
        "--code-file",
        OBJ_SIMPLE,
      ]);
      expect(configB.code).toEqual(0);

      // The object must land in `ctx-b`, not the source `test`.
      const expectInCtxB = async () => {
        const res = await runCli([
          "obj-get",
          "--url",
          url,
          "--token",
          "test",
          "--context",
          ctxB,
          "--app-path",
          appPath,
        ]);
        expect(res.code).toEqual(0);
        expect(res.stdout.toString()).toEqual("hello");
        expect(res.stderr.toString()).toContain(`c/${ctxB}/`);
      };

      // TS backup of `test` -> TS restore into `ctx-b`.
      const tsBackup = await runCli([
        "obj-backup",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
      ]);
      expect(tsBackup.code).toEqual(0);
      const tsRestore = await runCli(
        ["obj-restore", "--url", url, "--token", "test", "--context", ctxB],
        tsBackup.stdout,
      );
      expect(tsRestore.code).toEqual(0);
      await expectInCtxB();

      // Rust backup of `test` -> Rust restore into `ctx-b` (tar path).
      const rustBackup = await runRustCli([
        "obj-backup",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
      ]);
      expect(rustBackup.code).toEqual(0);
      const rustRestore = await runRustCli(
        ["obj-restore", "--url", url, "--token", "test", "--context", ctxB],
        rustBackup.stdout,
      );
      expect(rustRestore.code).toEqual(0);
      await expectInCtxB();
    },
    TIMEOUT,
  );

  it(
    "ctx-setup / ctx-config",
    async () => {
      await setup(OBJ_SIMPLE);

      const setupRes = await runCli([
        "ctx-setup",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
        "--ctx-admin",
        "test",
      ]);
      expect(setupRes.code).toEqual(0);

      const configRes = await runCli([
        "ctx-config",
        "--url",
        url,
        "--token",
        "test",
        "--context",
        "test",
        "--ctx-admin",
        "test",
        "--code-file",
        OBJ_SIMPLE,
      ]);
      expect(configRes.code).toEqual(0);
    },
    TIMEOUT,
  );
});
