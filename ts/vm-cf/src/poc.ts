import { WorkerEntrypoint, DurableObject } from "cloudflare:workers";

export class DbCtx extends WorkerEntrypoint {
  async objGet() {
    await this.env.DB_CTX.prepare(
      `
        INSERT INTO ctx (ctx, code)
        VALUES (?, ?)
        ON CONFLICT(ctx) DO UPDATE SET
          code = excluded.code
        ;
      `,
    )
      .bind("bob", "fred")
      .run();

    const code = await this.env.DB_CTX.prepare(
      `SELECT code FROM ctx WHERE ctx = ?;`,
    )
      .bind("bob")
      .first("code");

    return `got-an-obj-from-main: ${code}`;
  }
}

export class Msg extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async broadcast(message: string): Promise<number> {
    let delivered = 0;

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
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

  async webSocketMessage(ws: WebSocket): Promise<void> {
    ws.close(1008, "Listen-only connection");
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code);
    } catch {
      // Already closed.
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Already closed.
    }
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const sandbox = env.LOADER.get("my-code-id-maybe-hash", async () => {
      return {
        compatibilityDate: "2026-12-07",
        mainModule: "code.js",
        modules: {
          "loaded-module": {
            js: `
              export async function exec() {
                return (await globalThis.VM.objGet()).meta;
              }
            `,
          },
          "code.js": `
            import { WorkerEntrypoint } from "cloudflare:workers";

            export class Code extends WorkerEntrypoint {
              async evaluate() {
                const DB_CTX = this.env.DB_CTX;

                // set up expected globals
                globalThis.VM = {
                  async objGet(_input) {
                    return {
                      meta: await DB_CTX.objGet(),
                      data: new Uint8Array(0),
                    };
                  }
                }

                return await (await import('loaded-module')).exec();
              }
            }
          `,
        },
        // Block outbound fetch() and connect() calls
        globalOutbound: null,
        limits: {
          // Enforce CPU time limits (in milliseconds)
          cpuMs: 30000,
          // Limit sub-requests to prevent infinite loops
          subRequests: 1000,
        },
        env: { DB_CTX: ctx.exports.DbCtx({ props: {} }) },
      };
    });

    const result = await sandbox.getEntrypoint("Code").evaluate();

    return new Response(`Hello World!: ${result}`);
  },
} satisfies ExportedHandler<Env>;
