import { MessageApp } from "@voidmerge/voidmerge-types";
import { DurableObject } from "cloudflare:workers";
import { msgNamespace } from "../do-ns.js";
import { configureLog, log } from "../log.js";
import { base64UrlNoPad } from "../obj-store.js";
import type { App } from "../types.js";

/**
 * How often the cleanup alarm runs, in milliseconds.
 */
const CLEANUP_MS = 30_000;

/**
 * Close a WebSocket that has not been heard from in this long.
 *
 * Liveness is observed through the automatic `"ping"`/`"pong"` reply: the
 * server sends an application-level `"req-ping"` and a capable client answers
 * with `"ping"`, which the runtime auto-responds to with `"pong"` (recording a
 * new {@link DurableObjectState.getWebSocketAutoResponseTimestamp}).
 */
const WS_IDLE_MS = 60_000;

/**
 * Application-level control frame the server sends to ask a client for a
 * heartbeat. A capable client answers with `"ping"`.
 */
const REQ_PING = "req-ping";

/**
 * Close a legacy client (one that has never answered a `"req-ping"`) after
 * this long.
 *
 * Legacy clients predate the heartbeat, so they cannot be probed for liveness.
 * They are allowed a migration window and then dropped, which bounds how long
 * a half-open legacy socket can keep the Durable Object alive.
 */
const LEGACY_IDLE_MS = 5 * 60_000;

/**
 * Drop a channel created by `msgNew` that never had a listener attach.
 */
const PENDING_IDLE_MS = 30_000;

/**
 * Abort the Durable Object once it has had no WebSockets for this long.
 */
const ABORT_MS = 60_000;

/**
 * Maximum number of messages buffered on a channel before a listener attaches.
 *
 * Mirrors the Rust server's `tokio::sync::mpsc::channel(32)`.
 */
const PENDING_LIMIT = 32;

/**
 * Per-connection state persisted across hibernation via
 * `WebSocket.serializeAttachment`.
 */
interface Attachment {
  /** The channel this socket is listening on. */
  msgId: string;

  /** When the socket was accepted (ms since epoch). */
  attachedAt: number;
}

/**
 * A message channel within a context.
 */
interface Channel {
  /** The attached listener, or `null` before one connects. */
  ws: WebSocket | null;

  /** Frames sent before a listener attached (bounded by {@link PENDING_LIMIT}). */
  queue: Uint8Array[];

  /** When the channel was created (ms since epoch). */
  createdAt: number;
}

/**
 * Generate a random, URL-safe channel id.
 *
 * Mirrors the Rust server's 24 random bytes encoded as base64url without
 * padding.
 */
function randomMsgId(): string {
  return base64UrlNoPad(crypto.getRandomValues(new Uint8Array(24)));
}

/**
 * Register the context messaging routes.
 *
 * - `GET /:ctx/_vm_/msg-listen/:msg_id` - WebSocket message channel
 *   (no token is checked at the HTTP layer).
 */
export function registerMessaging(app: App): void {
  app.get("/:ctx/_vm_/msg-listen/:msg_id", (c) => {
    if (c.req.header("Upgrade") !== "websocket") {
      return c.text("Expected Upgrade: websocket", 426);
    }

    const ctx = c.req.param("ctx");
    return msgNamespace(c.env).getByName(ctx).fetch(c.req.raw);
  });
}

/**
 * Durable Object backing the `MSG` binding.
 *
 * One instance per context. It owns the context's message channels, attaches
 * listen-only WebSockets to them, and forwards application messages encoded as
 * MessagePack `Message::App` frames. It uses the WebSocket Hibernation API, so
 * it can be evicted while clients stay connected; per-socket state is restored
 * from the socket attachment.
 */
export class Msg extends DurableObject<Env> {
  /**
   * Live channels, keyed by `msgId`.
   */
  #channels = new Map<string, Channel>();

  /**
   * Set while {@link Msg.rmCtx} tears down the context's channels.
   *
   * The WebSocket close/error handlers normally stamp `lastSocketAt`; during a
   * delete that would immediately resurrect the key `rmCtx` just cleared, so
   * those stamps are suppressed and the DO can abort promptly.
   */
  #deleting = false;

  /**
   * Construct a new message Durable Object.
   */
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    configureLog(env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
  }

  /**
   * Restore channels for sockets that survived hibernation.
   */
  #rebuild(): void {
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment | null;
      if (!attachment || typeof attachment.msgId !== "string") {
        continue;
      }
      if (!this.#channels.has(attachment.msgId)) {
        this.#channels.set(attachment.msgId, {
          ws,
          queue: [],
          createdAt: attachment.attachedAt ?? Date.now(),
        });
      }
    }
  }

  /**
   * Schedule the cleanup alarm if one is not already pending.
   */
  async #ensureAlarm(): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null) {
      await this.ctx.storage.setAlarm(Date.now() + CLEANUP_MS);
    }
  }

  /**
   * Create a new message channel.
   */
  async msgNew(): Promise<{ msgId: string }> {
    // A recreated context reuses this instance; clear any prior delete state.
    this.#deleting = false;
    const msgId = randomMsgId();
    log.diag(`msgNew ctx=${this.ctx.id.name ?? "-"} msgId=${msgId}`);
    this.#channels.set(msgId, { ws: null, queue: [], createdAt: Date.now() });
    await this.#ensureAlarm();
    return { msgId };
  }

  /**
   * List the ids of channels with an attached listener.
   */
  async msgList(): Promise<{ msgIdList: string[] }> {
    this.#rebuild();
    const msgIdList: string[] = [];
    for (const [msgId, channel] of this.#channels) {
      if (channel.ws !== null) {
        msgIdList.push(msgId);
      }
    }
    return { msgIdList };
  }

  /**
   * Close every channel in the context.
   *
   * Called when the context is deleted. Mirrors the Rust `Msg::rm_ctx`, which
   * drops all of a context's channels.
   */
  async rmCtx(): Promise<void> {
    // Suppress the close handlers' `lastSocketAt` stamps: otherwise closing the
    // context's sockets would re-write the key we are about to clear.
    this.#deleting = true;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1001, "context deleted");
      } catch {
        // Already closed.
      }
    }
    this.#channels.clear();
    await this.ctx.storage.delete("lastSocketAt");
  }

  /**
   * Send an application message to a channel.
   *
   * Returns `false` (rather than throwing, which crosses the RPC boundary noisily)
   * when the channel is unknown, closed, or its buffer is full.
   */
  async msgSend(input: { msgId: string; msg: Uint8Array }): Promise<boolean> {
    this.#rebuild();

    const channel = this.#channels.get(input.msgId);
    if (!channel) {
      return false;
    }

    const frame = new MessageApp({ msg: input.msg }).toMsgpack();

    if (channel.ws !== null) {
      try {
        channel.ws.send(frame);
      } catch {
        channel.ws = null;
        return false;
      }
    } else if (channel.queue.length < PENDING_LIMIT) {
      channel.queue.push(frame);
    } else {
      return false;
    }

    await this.#ensureAlarm();
    return true;
  }

  /**
   * Accept an incoming WebSocket upgrade and attach it to its channel.
   */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }

    const url = new URL(request.url);
    const msgId = url.pathname.split("/").filter(Boolean).pop() ?? "";

    this.#rebuild();

    const channel = this.#channels.get(msgId);
    if (!channel || channel.ws !== null) {
      return new Response("Invalid msgId", { status: 404 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    const attachment: Attachment = { msgId, attachedAt: Date.now() };
    server.serializeAttachment(attachment);

    channel.ws = server;
    await this.ctx.storage.put("lastSocketAt", Date.now());

    for (const frame of channel.queue) {
      try {
        server.send(frame);
      } catch {
        break;
      }
    }
    channel.queue = [];

    // Ask for a heartbeat right away so liveness is established before the
    // first cleanup alarm runs.
    this.#probe(server);

    await this.#ensureAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Listen-only connections: any client frame closes the connection.
   *
   * An automatic `"ping"`/`"pong"` reply is configured in the constructor, so
   * heartbeat frames never reach this handler.
   */
  async webSocketMessage(ws: WebSocket): Promise<void> {
    ws.close(1008, "Listen-only connection");
  }

  /**
   * Drop the channel and complete the closing handshake.
   */
  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    this.#forget(ws);
    if (!this.#deleting) {
      await this.ctx.storage.put("lastSocketAt", Date.now());
    }

    try {
      if (
        code >= 1000 &&
        code < 5000 &&
        ![1004, 1005, 1006, 1015].includes(code)
      ) {
        ws.close(code, reason);
      } else {
        ws.close();
      }
    } catch {
      // Already closed.
    }
  }

  /**
   * Close on transport error.
   */
  async webSocketError(ws: WebSocket): Promise<void> {
    this.#forget(ws);
    if (!this.#deleting) {
      await this.ctx.storage.put("lastSocketAt", Date.now());
    }
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Already closed.
    }
  }

  /**
   * Periodic cleanup: close idle sockets, prune stale channels, and abort the
   * Durable Object once it is no longer serving any WebSockets.
   *
   * Uses an alarm (rather than `setTimeout`) so it survives eviction and
   * hibernation.
   */
  async alarm(): Promise<void> {
    this.#rebuild();

    const now = Date.now();

    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment | null;
      const attachedAt = attachment?.attachedAt ?? now;
      const autoResponse =
        this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null;

      if (autoResponse === null) {
        // The client has never answered a "req-ping". Keep it for a bounded
        // migration window (it may be a slow or legacy client), then drop it.
        if (now - attachedAt > LEGACY_IDLE_MS) {
          this.#forget(ws);
          try {
            ws.close(1001, "legacy idle");
          } catch {
            // Already closed.
          }
        } else {
          this.#probe(ws);
        }
        continue;
      }

      if (now - autoResponse > WS_IDLE_MS) {
        this.#forget(ws);
        try {
          ws.close(1001, "idle");
        } catch {
          // Already closed.
        }
        continue;
      }

      // Still alive: refresh the heartbeat for the next tick.
      this.#probe(ws);
    }

    for (const [msgId, channel] of this.#channels) {
      if (channel.ws === null && now - channel.createdAt > PENDING_IDLE_MS) {
        this.#channels.delete(msgId);
      }
    }

    const hasSockets = this.ctx.getWebSockets().length > 0;
    const hasPending = [...this.#channels.values()].some(
      (channel) => channel.ws === null,
    );

    if (hasSockets || hasPending) {
      await this.ctx.storage.setAlarm(now + CLEANUP_MS);
      return;
    }

    const lastSocketAt =
      (await this.ctx.storage.get<number>("lastSocketAt")) ?? 0;
    if (now - lastSocketAt < ABORT_MS) {
      await this.ctx.storage.setAlarm(now + CLEANUP_MS);
      return;
    }

    this.ctx.abort("no active websockets", { retryAlarm: false });
  }

  /**
   * Ask a client for a heartbeat by sending `"req-ping"`.
   *
   * A capable client answers with `"ping"`, which the runtime auto-responds to
   * with `"pong"` and records a fresh
   * {@link DurableObjectState.getWebSocketAutoResponseTimestamp}. Clients that
   * do not understand the frame simply ignore it (text frames are control
   * frames).
   */
  #probe(ws: WebSocket): void {
    try {
      ws.send(REQ_PING);
    } catch {
      // The close handler will clean up.
    }
  }

  /**
   * Forget the channel associated with a socket.
   */
  #forget(ws: WebSocket): void {
    const attachment = ws.deserializeAttachment() as Attachment | null;
    if (attachment && this.#channels.get(attachment.msgId)?.ws === ws) {
      this.#channels.delete(attachment.msgId);
    }
  }
}
