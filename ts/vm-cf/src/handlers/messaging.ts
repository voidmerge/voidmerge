import { DurableObject } from "cloudflare:workers";
import { notImplemented } from "../errors.js";
import type { App } from "../types.js";

/**
 * Register the context messaging routes.
 *
 * - `GET /:ctx/_vm_/msg-listen/:msg_id` - WebSocket message channel
 *   (no token is checked at the HTTP layer).
 */
export function registerMessaging(app: App): void {
  app.get("/:ctx/_vm_/msg-listen/:msg_id", (c) => notImplemented(c));
}

/**
 * Stub Durable Object backing the `MSG` binding.
 *
 * This is a placeholder: it accepts a WebSocket upgrade and exposes a
 * `broadcast` helper, but is not yet wired into the `msg-listen` handler. The
 * real implementation will look similar to the experiment in `poc.ts`, but is
 * expected to diverge (per-peer routing, presence, etc.).
 */
export class Msg extends DurableObject<Env> {
  /**
   * Construct a new message Durable Object.
   */
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
  }

  /**
   * Accept an incoming WebSocket upgrade.
   */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Send a MessagePack frame to every connected listener.
   *
   * TODO: remove once the real messaging implementation replaces this stub.
   */
  async broadcast(message: Uint8Array): Promise<number> {
    let delivered = 0;

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
        delivered++;
      } catch {
        try {
          ws.close(1011, "Send failed");
        } catch {
          // Already closed.
        }
      }
    }

    return delivered;
  }

  /**
   * Listen-only connections: any client frame closes the connection.
   */
  async webSocketMessage(ws: WebSocket): Promise<void> {
    ws.close(1008, "Listen-only connection");
  }

  /**
   * Propagate a clean close.
   */
  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code);
    } catch {
      // Already closed.
    }
  }

  /**
   * Close on transport error.
   */
  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Already closed.
    }
  }
}
