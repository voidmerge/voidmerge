import {
  CtxConfig,
  CtxSetup,
  Message,
  MessageApp,
  ObjGetResponse,
  ObjListResponse,
} from "@voidmerge/voidmerge-types";

export {
  CtxConfig,
  CtxSetup,
  Message,
  MessageApp,
  MessagePeer,
  ObjGetResponse,
  ObjListResponse,
} from "@voidmerge/voidmerge-types";

/**
 * Default per-request timeout in milliseconds.
 */
const DEFAULT_TIMEOUT_MS = 30000;

/**
 * Optional per-request tuning shared by the client API calls.
 */
export interface RequestOptions {
  /**
   * Per-request timeout in milliseconds. Defaults to 30000.
   * A timeout aborts the request rather than hanging indefinitely.
   */
  timeoutMs?: number;

  /**
   * When true, send a `Connection: close` header so the connection is not
   * reused from a pool. This is a safeguard against stale keep-alive
   * connections on Node (browsers ignore this header and manage their own
   * connection pooling). Defaults to false.
   */
  connectionClose?: boolean;
}

/**
 * Fetch with a bounded per-request timeout. Uses `AbortSignal.timeout` when
 * available and falls back to an `AbortController` + timer otherwise.
 */
async function fetchWithTimeout(
  url: URL | string,
  opts: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  if (typeof AbortSignal !== "undefined" && "timeout" in AbortSignal) {
    return await fetch(url, {
      ...opts,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function handle(res: Response): Promise<Uint8Array> {
  if (res.status >= 400) {
    const msg = await res.text();
    throw new Error(`error(${res.status}): ${msg}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function get(
  url: URL | string,
  path: string,
  query?: { [k: string]: string },
  token?: string,
  opts?: RequestOptions,
): Promise<Uint8Array> {
  const getUrl = new URL(url);
  getUrl.pathname = path;
  if (query) {
    for (const k in query) {
      getUrl.searchParams.set(k, query[k]);
    }
  }
  const headers: { [k: string]: string } = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (opts?.connectionClose) {
    headers.Connection = "close";
  }
  const init: RequestInit = {};
  if (Object.keys(headers).length > 0) {
    init.headers = headers;
  }
  return await handle(
    await fetchWithTimeout(getUrl, init, opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
}

async function put(
  url: URL | string,
  path: string,
  token: string,
  body: Uint8Array,
  opts?: RequestOptions,
): Promise<Uint8Array> {
  const putUrl = new URL(url);
  putUrl.pathname = path;

  const buf = body.slice(0, body.byteLength);

  const headers: { [k: string]: string } = {
    Authorization: `Bearer ${token}`,
  };
  if (opts?.connectionClose) {
    headers.Connection = "close";
  }

  const res = await fetchWithTimeout(
    putUrl,
    {
      body: buf,
      headers,
      method: "PUT",
    },
    opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );

  return await handle(res);
}

/**
 * Execute a simple health check on a VoidMerge server.
 */
export async function health(url: URL | string, opts?: RequestOptions) {
  await get(url, "", undefined, undefined, opts);
}

/**
 * Execute a "RequestFn" call on a VoidMerge server.
 */
export async function fnCall(
  input: {
    url: URL | string;
    ctx: string;
    path: string;
    headers?: { [k: string]: string };
    body?: Uint8Array;
  } & RequestOptions,
): Promise<{
  status: number;
  body: Uint8Array;
  headers: { [k: string]: string };
}> {
  const {
    url,
    ctx,
    path,
    headers,
    body,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    connectionClose = false,
  } = input;

  const fnUrl = new URL(url);
  fnUrl.pathname = `${ctx}/${path}`;

  const opts: RequestInit = {
    method: "GET",
  };

  if (body instanceof Uint8Array) {
    opts.method = "PUT";
    opts.body = body.slice().buffer;
  }

  const outHeaders: { [k: string]: string } = { ...headers };
  if (connectionClose) {
    outHeaders.Connection = "close";
  }
  if (Object.keys(outHeaders).length > 0) {
    opts.headers = outHeaders;
  }

  const res = await fetchWithTimeout(fnUrl, opts, timeoutMs);

  if (res.status >= 400) {
    const msg = await res.text();
    throw new Error(`error(${res.status}): ${msg}`);
  }

  const out: {
    status: number;
    body: Uint8Array;
    headers: { [k: string]: string };
  } = {
    status: res.status,
    headers: {},
    body: new Uint8Array(await res.arrayBuffer()),
  };

  for (const [k, v] of res.headers) {
    out.headers[k] = v;
  }

  return out;
}

/**
 * Set up (or delete) a VoidMerge server context. Requires a sysadmin token.
 */
export async function ctxSetup(
  input: {
    url: URL | string;
    token: string;
    ctx: string;
    delete?: boolean;
    ctxAdmin?: string[];
    timeoutSecs?: number;
    maxHeapBytes?: number;
  } & RequestOptions,
): Promise<void> {
  const {
    url,
    token,
    ctx,
    delete: del,
    ctxAdmin,
    timeoutSecs,
    maxHeapBytes,
  } = input;
  const setup = new CtxSetup({
    c: ctx,
    d: del,
    x: ctxAdmin,
    t: timeoutSecs,
    h: maxHeapBytes,
  });
  await put(url, "ctx-setup", token, setup.toMsgpack(), input);
}

/**
 * Configure a VoidMerge server context. Requires a ctxadmin token.
 */
export async function ctxConfig(
  input: {
    url: URL | string;
    token: string;
    ctx: string;
    ctxAdmin?: string[];
    code?: string;
    codeEnv?: unknown;
  } & RequestOptions,
): Promise<void> {
  const { url, token, ctx, ctxAdmin, code, codeEnv } = input;
  const config = new CtxConfig({
    c: ctx,
    x: ctxAdmin,
    l: code,
    e: codeEnv,
  });
  await put(url, `${ctx}/_vm_/config`, token, config.toMsgpack(), input);
}

/**
 * A VoidMerge listening websocket connection
 */
export class MsgListener {
  #ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
  }

  /**
   * Open a new msg listener websocket connection with the provided handler.
   */
  static async connect(input: {
    url: URL | string;
    ctx: string;
    msgId: string;
    handler: (input: { err?: Error; msg?: Message }) => void;
  }): Promise<MsgListener> {
    return await new Promise((res, rej) => {
      const { url, ctx, msgId, handler } = input;

      const listenUrl = new URL(url);
      listenUrl.pathname = `${ctx}/_vm_/msg-listen/${msgId}`;

      const ws = new WebSocket(listenUrl);
      ws.binaryType = "arraybuffer";

      const listener = new MsgListener(ws);

      const timer = setTimeout(() => {
        clearTimeout(timer);
        rej("timeout opening websocket");
      }, 10000);

      ws.onopen = () => {
        clearTimeout(timer);
        res(listener);
      };

      ws.onclose = (evt: any) => {
        clearTimeout(timer);
        const reason = evt.reason || evt.toString();
        handler({ err: new Error(`closed: ${reason}`) });
      };

      ws.onerror = (err: any) => {
        clearTimeout(timer);
        err = err.message || err.type || err.toString();
        rej(new Error(`ws connect error: ${err}`));
        handler({ err: new Error(err) });
      };

      ws.onmessage = (evt: any) => {
        if (!evt || typeof evt !== "object") {
          return;
        }

        if (!evt.data) {
          return;
        }

        // Text frames are control frames, not application messages. The
        // server asks for a heartbeat with `"req-ping"`; we answer with
        // `"ping"`, which the server's runtime auto-responds to with `"pong"`
        // (dropped here). Any other text frame is ignored. Answering only on
        // request keeps the client compatible with the Rust server, which
        // closes the connection on any unsolicited data frame.
        if (typeof evt.data === "string") {
          if (evt.data === "req-ping") {
            try {
              ws.send("ping");
            } catch {
              // The close handler will clean up.
            }
          }
          return;
        }

        let buffer: Uint8Array = new Uint8Array(0);

        if (evt.data instanceof Uint8Array) {
          buffer = evt.data;
        } else if (evt.data instanceof ArrayBuffer) {
          buffer = new Uint8Array(evt.data);
        } else {
          return;
        }

        let msg: Message;
        try {
          msg = Message.fromMsgpack(buffer);
        } catch (_err) {
          return;
        }

        if (msg instanceof MessageApp) {
          handler({ msg });
        }
      };
    });
  }

  /**
   * Close the listener.
   */
  async close(): Promise<void> {
    this.#ws.close();
  }
}

/**
 * Put an object into a VoidMerge server context store.
 */
export async function objPut(
  input: {
    url: URL | string;
    token: string;
    ctx: string;
    appPath: string;
    createdSecs?: string | number;
    expiresSecs?: string | number;
    data: Uint8Array;
  } & RequestOptions,
): Promise<{ meta: string }> {
  const { url, token, ctx, appPath, createdSecs, expiresSecs, data } = input;
  const cs = createdSecs ? createdSecs.toString() : "0";
  const es = expiresSecs ? expiresSecs.toString() : "0";
  const meta = new TextDecoder().decode(
    await put(
      url,
      `${ctx}/_vm_/obj-put/${appPath}/${cs}/${es}`,
      token,
      data,
      input,
    ),
  );
  return { meta };
}

/**
 * List object metadata in a VoidMerge server context store.
 */
export async function objList(
  input: {
    url: URL | string;
    token: string;
    ctx: string;
    appPathPrefix: string;
    createdGt?: string | number;
    limit?: string | number;
  } & RequestOptions,
): Promise<ObjListResponse> {
  const { url, token, ctx, appPathPrefix, createdGt, limit } = input;
  const c = createdGt ? createdGt.toString() : "0";
  const l = limit ? limit.toString() : "1000";
  const res = await get(
    url,
    `${ctx}/_vm_/obj-list/${appPathPrefix}`,
    {
      "created-gt": c,
      limit: l,
    },
    token,
    input,
  );
  return ObjListResponse.fromMsgpack(res);
}

/**
 * Get object data from a VoidMerge server context store.
 */
export async function objGet(
  input: {
    url: URL | string;
    token: string;
    ctx: string;
    appPath: string;
  } & RequestOptions,
): Promise<ObjGetResponse> {
  const { url, token, ctx, appPath } = input;
  const res = await get(
    url,
    `${ctx}/_vm_/obj-get/${appPath}`,
    undefined,
    token,
    input,
  );
  return ObjGetResponse.fromMsgpack(res);
}

/**
 * List object metadata for a full server backup. Requires a sysadmin token.
 */
export async function objBackupList(
  input: {
    url: URL | string;
    token: string;
    createdGt?: string | number;
    limit?: string | number;
  } & RequestOptions,
): Promise<ObjListResponse> {
  const { url, token, createdGt, limit } = input;
  const c = createdGt ? createdGt.toString() : "0";
  const l = limit ? limit.toString() : "1000";
  const res = await get(
    url,
    "_vm_/obj-backup-list",
    { "created-gt": c, limit: l },
    token,
    input,
  );
  return ObjListResponse.fromMsgpack(res);
}

/**
 * Get a single object for a full server backup. Requires a sysadmin token.
 *
 * The stored meta is echoed back in the `X-VM-Meta` response header.
 */
export async function objBackupGet(
  input: {
    url: URL | string;
    token: string;
    meta: string;
  } & RequestOptions,
): Promise<{ meta: string; data: Uint8Array }> {
  const { url, token, meta } = input;
  const getUrl = new URL(url);
  getUrl.pathname = "_vm_/obj-backup-get";
  getUrl.searchParams.set("meta", meta);
  const headers: { [k: string]: string } = {
    Authorization: `Bearer ${token}`,
  };
  if (input.connectionClose) {
    headers.Connection = "close";
  }
  const res = await fetchWithTimeout(
    getUrl,
    { headers },
    input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (res.status >= 400) {
    const msg = await res.text();
    throw new Error(`error(${res.status}): ${msg}`);
  }
  const outMeta = res.headers.get("X-VM-Meta") ?? meta;
  const data = new Uint8Array(await res.arrayBuffer());
  return { meta: outMeta, data };
}

/**
 * Put a single object during a full server restore. Requires a sysadmin token.
 */
export async function objBackupPut(
  input: {
    url: URL | string;
    token: string;
    meta: string;
    data: Uint8Array;
  } & RequestOptions,
): Promise<{ meta: string }> {
  const { url, token, meta, data } = input;
  const putUrl = new URL(url);
  putUrl.pathname = "_vm_/obj-backup-put";
  putUrl.searchParams.set("meta", meta);
  const headers: { [k: string]: string } = {
    Authorization: `Bearer ${token}`,
  };
  if (input.connectionClose) {
    headers.Connection = "close";
  }
  const res = await fetchWithTimeout(
    putUrl,
    {
      body: data.slice(0, data.byteLength),
      headers,
      method: "PUT",
    },
    input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const out = await handle(res);
  return { meta: new TextDecoder().decode(out) };
}
