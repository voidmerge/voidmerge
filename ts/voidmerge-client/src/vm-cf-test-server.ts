import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { ctxConfig, ctxSetup } from "./index.js";

/**
 * Options for {@link VmCfTestServer.spawn}.
 */
export interface VmCfTestServerOptions {
  /**
   * Path to a JSON file used as the context's `e` (env metadata) value.
   */
  codeEnvFile?: string;

  /**
   * Context to create/configure. Defaults to `test`.
   */
  ctx?: string;

  /**
   * Sysadmin and ctxadmin token. Defaults to `test`.
   */
  token?: string;

  /**
   * Address to bind, for example `127.0.0.1:8080`. When omitted a free port on
   * `127.0.0.1` is chosen. A port of `0` also chooses a free port.
   */
  httpAddr?: string;

  /**
   * Bind host when {@link httpAddr} is not supplied. Defaults to `127.0.0.1`.
   */
  host?: string;

  /**
   * Bind port when {@link httpAddr} is not supplied. Defaults to `0` (free).
   */
  port?: number;

  /**
   * Location of the `ts/vm-cf` project. Defaults to the sibling directory of
   * this package inside the voidmerge repository.
   */
  serverDir?: string;

  /**
   * How long to wait for the dev server to become healthy, in milliseconds.
   * Defaults to 60000.
   */
  startupTimeoutMs?: number;

  /**
   * Directory for local miniflare state. When omitted a temporary directory is
   * used and removed on `kill()`. `VM_CF_PERSIST` is honored as well.
   */
  persistDir?: string;

  /**
   * Re-read the code file (and code env) and re-configure the context whenever
   * it changes. Defaults to false.
   */
  watchCode?: boolean;

  /**
   * Forward the dev server's stdout/stderr to this process. Defaults to false.
   */
  forwardOutput?: boolean;

  /**
   * Print the `#vm#listening#host:port#` marker once the context is ready.
   * Defaults to true.
   */
  emitMarker?: boolean;
}

/**
 * Runs the TypeScript/Cloudflare vm-cf worker as a local test server.
 *
 * This is the vm-cf analogue of `VmNodeTestServer`: it boots `cf dev`, waits
 * for the worker to become healthy, creates a `test` context, loads the supplied
 * code, and then exposes its URL. The server keeps running until {@link kill}.
 *
 * Local state is isolated in a temporary directory by default, and the child
 * process is killed as a group so workerd/Vite do not leak.
 */
export class VmCfTestServer {
  #proc: ChildProcess;
  #url: URL;
  #persistDir: string;
  #managedPersist: boolean;
  #watchers: FSWatcher[];
  #codeFile: string;
  #codeEnvFile?: string;
  #ctx: string;
  #token: string;
  #killed = false;

  private constructor(input: {
    proc: ChildProcess;
    url: URL;
    persistDir: string;
    managedPersist: boolean;
    watchers: FSWatcher[];
    codeFile: string;
    codeEnvFile?: string;
    ctx: string;
    token: string;
  }) {
    this.#proc = input.proc;
    this.#url = input.url;
    this.#persistDir = input.persistDir;
    this.#managedPersist = input.managedPersist;
    this.#watchers = input.watchers;
    this.#codeFile = input.codeFile;
    this.#codeEnvFile = input.codeEnvFile;
    this.#ctx = input.ctx;
    this.#token = input.token;
  }

  /**
   * Spawn a vm-cf test server, wait for it to be healthy, then create and
   * configure a context with the supplied code.
   */
  static async spawn(
    codeFile: string,
    opts: VmCfTestServerOptions = {},
  ): Promise<VmCfTestServer> {
    const code = await readFile(codeFile, "utf8");
    const codeEnv = await readCodeEnv(opts.codeEnvFile);

    const vmCfDir =
      opts.serverDir ?? fileURLToPath(new URL("../../vm-cf", import.meta.url));
    const script = join(vmCfDir, "scripts", "dev.mjs");
    try {
      await access(script);
    } catch {
      throw new Error(
        `vm-cf test server not found at ${script}; ` +
          "set serverDir to the voidmerge ts/vm-cf checkout",
      );
    }

    const bind = resolveBind(opts);
    const port = bind.port === 0 ? await freePort(bind.host) : bind.port;
    const connectHost = connectHostFor(bind.host);
    const url = new URL(`http://${formatHost(connectHost)}:${port}/`);

    const configuredPersist = opts.persistDir ?? env.VM_CF_PERSIST;
    const managedPersist = configuredPersist === undefined;
    const persistDir =
      configuredPersist ?? (await mkdtemp(join(tmpdir(), "vm-cf-test-")));

    const ctx = opts.ctx ?? "test";
    const token = opts.token ?? "test";

    const proc = spawn(
      process.execPath,
      [script, "--port", String(port), "--strictPort", "--host", bind.host],
      {
        cwd: vmCfDir,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...env,
          CI: "1",
          VM_CF_PERSIST: persistDir,
          // The worker validates sysadmin requests against this secret; the
          // same token is used to create/configure the test context below.
          VM_SYS_ADMIN_TOKENS: token,
        },
      },
    );

    let output = "";
    let exitErr: Error | null = null;
    const onData = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-16384);
      if (opts.forwardOutput) {
        process.stderr.write(chunk);
      }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("error", (err) => {
      exitErr = err;
    });
    proc.on("exit", (code, signal) => {
      if (code !== 0 && signal === null) {
        exitErr = new Error(`vm-cf dev exited with code ${code}`);
      }
    });

    try {
      await waitForHealth(
        proc,
        url,
        opts.startupTimeoutMs ?? 60000,
        () => exitErr,
        () => output,
      );

      await ctxSetup({
        url,
        token,
        ctx,
        ctxAdmin: [token],
        timeoutSecs: 10.0,
        maxHeapBytes: 33554432,
      });
      await ctxConfig({
        url,
        token,
        ctx,
        ctxAdmin: [token],
        code,
        codeEnv,
      });
    } catch (err) {
      killProc(proc, "SIGKILL");
      if (managedPersist) {
        await removePersistDir(persistDir);
      }
      throw err;
    }

    const watchers: FSWatcher[] = [];
    const reload = debounce(async () => {
      try {
        const nextCode = await readFile(codeFile, "utf8");
        const nextEnv = await readCodeEnv(opts.codeEnvFile);
        await ctxConfig({
          url,
          token,
          ctx,
          ctxAdmin: [token],
          code: nextCode,
          codeEnv: nextEnv,
        });
        process.stderr.write(`#vm#reloaded#${url.host}#\n`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`#vm#reload-error#${msg}#\n`);
      }
    }, 200);

    if (opts.watchCode) {
      for (const file of [codeFile, opts.codeEnvFile]) {
        if (!file) {
          continue;
        }
        try {
          watchers.push(watch(file, { persistent: false }, reload));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`#vm#watch-error#${msg}#\n`);
        }
      }
    }

    const server = new VmCfTestServer({
      proc,
      url,
      persistDir,
      managedPersist,
      watchers,
      codeFile,
      codeEnvFile: opts.codeEnvFile,
      ctx,
      token,
    });

    if (opts.emitMarker !== false) {
      process.stderr.write(`#vm#listening#${url.host}#\n`);
    }

    return server;
  }

  /** The server URL, for example `http://127.0.0.1:8080/`. */
  url(): URL {
    return this.#url;
  }

  /** The bound port. */
  port(): number {
    return Number(this.#url.port);
  }

  /** The local state directory backing this server. */
  persistDir(): string {
    return this.#persistDir;
  }

  /** Resolves when the underlying dev server exits. */
  wait(): Promise<void> {
    if (this.#proc.exitCode !== null || this.#proc.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#proc.once("exit", () => resolve());
    });
  }

  /** Re-read the code file and re-configure the context. */
  async reload(): Promise<void> {
    const code = await readFile(this.#codeFile, "utf8");
    const codeEnv = await readCodeEnv(this.#codeEnvFile);
    await ctxConfig({
      url: this.#url,
      token: this.#token,
      ctx: this.#ctx,
      ctxAdmin: [this.#token],
      code,
      codeEnv,
    });
  }

  /** Stop the server and clean up temporary state. */
  async kill(): Promise<void> {
    if (this.#killed) {
      return;
    }
    this.#killed = true;

    for (const watcher of this.#watchers) {
      watcher.close();
    }
    this.#watchers = [];

    if (this.#proc.exitCode === null && this.#proc.signalCode === null) {
      killProc(this.#proc, "SIGTERM");
      await waitExit(this.#proc, 3000);
      if (this.#proc.exitCode === null && this.#proc.signalCode === null) {
        killProc(this.#proc, "SIGKILL");
        await waitExit(this.#proc, 1000);
      }
    }

    if (this.#managedPersist) {
      await removePersistDir(this.#persistDir);
    }
  }
}

/**
 * Remove a miniflare state directory.
 *
 * `maxRetries`/`retryDelay` let `fs.rm` wait out the brief window on Windows
 * where a just-killed process still holds handles on its state files (EBUSY).
 */
function removePersistDir(dir: string): Promise<void> {
  return rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
}

/** Read and parse an optional JSON code-env file. */
async function readCodeEnv(path?: string): Promise<unknown> {
  if (!path) {
    return undefined;
  }
  return JSON.parse(await readFile(path, "utf8"));
}

/** Resolve the requested bind host/port. */
function resolveBind(opts: VmCfTestServerOptions): {
  host: string;
  port: number;
} {
  if (opts.httpAddr !== undefined) {
    return parseHttpAddr(opts.httpAddr);
  }
  return {
    host: opts.host ?? "127.0.0.1",
    port: opts.port ?? 0,
  };
}

/** Parse a `host:port` address, including bracketed IPv6 hosts. */
function parseHttpAddr(addr: string): { host: string; port: number } {
  let host: string;
  let portStr: string;

  if (addr.startsWith("[")) {
    const end = addr.indexOf("]");
    if (end < 0 || addr[end + 1] !== ":") {
      throw new Error(`invalid http address: ${addr}`);
    }
    host = addr.slice(1, end);
    portStr = addr.slice(end + 2);
  } else {
    const idx = addr.lastIndexOf(":");
    if (idx < 0) {
      throw new Error(`invalid http address: ${addr}`);
    }
    host = addr.slice(0, idx) || "127.0.0.1";
    portStr = addr.slice(idx + 1);
  }

  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid http address: ${addr}`);
  }
  return { host, port };
}

/** The host to poll when the bind host is a wildcard. */
function connectHostFor(host: string): string {
  if (host === "0.0.0.0") {
    return "127.0.0.1";
  }
  if (host === "::") {
    return "::1";
  }
  return host;
}

/** Format a host for use inside a URL. */
function formatHost(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/** Find a free port on the given host. */
function freePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Poll the health endpoint until the dev server is ready. */
async function waitForHealth(
  proc: ChildProcess,
  url: URL,
  timeoutMs: number,
  exitErr: () => Error | null,
  output: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const err = exitErr();
    if (err) {
      throw new Error(
        `vm-cf test server exited during startup: ${err.message}` +
          formatOutput(output()),
      );
    }

    if (Date.now() > deadline) {
      killProc(proc, "SIGKILL");
      throw new Error(
        `timed out waiting for vm-cf dev server at ${url.host}` +
          formatOutput(output()),
      );
    }

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.status === 200) {
        return;
      }
    } catch {
      // not listening yet
    }

    await delay(100);
  }
}

function formatOutput(output: string): string {
  const text = output.trim();
  return text.length > 0 ? `\n${text}` : "";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function debounce(fn: () => Promise<void>, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      void fn();
    }, ms);
  };
}

function waitExit(proc: ChildProcess, timeoutMs: number): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.off("exit", onExit);
      resolve();
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve();
    };
    proc.once("exit", onExit);
  });
}

function killProc(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (proc.pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    // Windows has no process groups, and `proc.kill` only reaps the direct
    // child (`node scripts/dev.mjs`). The `cf dev` -> Vite -> workerd
    // grandchildren keep their file handles open, which makes the later
    // `rm(persistDir)` fail with EBUSY. `taskkill /T` walks the tree so those
    // handles are released before we clean up state.
    const res = spawnSync("taskkill", ["/pid", String(proc.pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (res.error === undefined) {
      return;
    }
    // taskkill unavailable: fall through to a direct kill.
  } else {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // fall through to a direct kill
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // already gone
  }
}
