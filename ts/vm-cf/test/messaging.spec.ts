import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { Message, MessageApp, CtxSetup } from "@voidmerge/voidmerge-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Msg } from "../src/handlers/messaging.js";

/**
 * A unique context per test, so each test gets a fresh Durable Object instance.
 */
let ctxCounter = 0;
function uniqueCtx(): string {
  ctxCounter += 1;
  return `msg-ctx-${ctxCounter}`;
}

/** The typed `MSG` Durable Object stub for a context. */
function msgStub(ctx: string): DurableObjectStub<Msg> {
  return env.MSG.getByName(ctx) as unknown as DurableObjectStub<Msg>;
}

/** Issue a request through the worker. */
function req(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`https://server.example${path}`, init);
}

/**
 * A listener WebSocket plus helpers that consume frames by type, ignoring
 * frames of the other kind.
 */
interface Listener {
  ws: WebSocket;
  /** Resolve with the next text frame. */
  nextText: () => Promise<string>;
  /** Resolve with the next binary frame. */
  nextFrame: () => Promise<Uint8Array>;
}

/** Open a listener WebSocket for a channel. */
async function openListener(ctx: string, msgId: string): Promise<Listener> {
  const res = await req(`/${ctx}/_vm_/msg-listen/${msgId}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) {
    throw new Error("response had no webSocket");
  }
  ws.binaryType = "arraybuffer";

  const queue: (string | Uint8Array)[] = [];
  const waiters: (() => void)[] = [];
  ws.addEventListener("message", (ev: MessageEvent) => {
    const data = ev.data;
    queue.push(
      typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer),
    );
    for (const wake of waiters.slice()) {
      wake();
    }
  });

  // Attach the listener before accepting so the server's immediate "req-ping"
  // control frame is not missed.
  ws.accept();

  function take<T extends string | Uint8Array>(
    match: (m: string | Uint8Array) => m is T,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const attempt = () => {
        const i = queue.findIndex(match);
        if (i < 0) {
          return;
        }
        waiters.splice(waiters.indexOf(attempt), 1);
        clearTimeout(timer);
        resolve(queue.splice(i, 1)[0] as T);
      };
      const timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(attempt), 1);
        reject(new Error("timed out"));
      }, 5000);
      waiters.push(attempt);
      attempt();
    });
  }

  return {
    ws,
    nextText: () => take((m): m is string => typeof m === "string"),
    nextFrame: () => take((m): m is Uint8Array => typeof m !== "string"),
  };
}

afterEach(async () => {
  await abortAllDurableObjects();
});

describe("msg-listen handler", () => {
  it("requires a WebSocket upgrade", async () => {
    const res = await req(`/${uniqueCtx()}/_vm_/msg-listen/nope`);
    expect(res.status).toBe(426);
  });

  it("returns 404 for an unknown channel", async () => {
    const ctx = uniqueCtx();
    const res = await req(`/${ctx}/_vm_/msg-listen/unknown`, {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(404);
  });
});

describe("message channels", () => {
  it("creates channels and lists only attached listeners", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    const { msgId } = await stub.msgNew();
    expect(msgId.length).toBeGreaterThan(0);

    // No listener yet.
    expect(await stub.msgList()).toEqual({ msgIdList: [] });

    const { ws } = await openListener(ctx, msgId);
    expect(await stub.msgList()).toEqual({ msgIdList: [msgId] });

    ws.close();
  });

  it("delivers an app message to an attached listener", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    const { msgId } = await stub.msgNew();
    const listener = await openListener(ctx, msgId);

    const frame = listener.nextFrame();
    await stub.msgSend({ msgId, msg: new Uint8Array([1, 2, 3]) });

    const decoded = Message.fromMsgpack(await frame);
    expect(decoded).toBeInstanceOf(MessageApp);
    expect(decoded.msg).toEqual(new Uint8Array([1, 2, 3]));

    listener.ws.close();
  });

  it("sends a req-ping control frame on attach", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    const { msgId } = await stub.msgNew();
    const listener = await openListener(ctx, msgId);

    expect(await listener.nextText()).toBe("req-ping");

    listener.ws.close();
  });

  it("reports failure for an unknown channel", async () => {
    const ctx = uniqueCtx();
    expect(
      await msgStub(ctx).msgSend({ msgId: "missing", msg: new Uint8Array() }),
    ).toBe(false);
  });

  it("closes the channel once the listener disconnects", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    const { msgId } = await stub.msgNew();
    const { ws } = await openListener(ctx, msgId);
    expect(await stub.msgList()).toEqual({ msgIdList: [msgId] });

    ws.close(1000, "done");
    await vi.waitFor(async () => {
      expect(await stub.msgList()).toEqual({ msgIdList: [] });
    });

    expect(await stub.msgSend({ msgId, msg: new Uint8Array() })).toBe(false);
  });

  it("keeps delivering after the Durable Object hibernates", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    const { msgId } = await stub.msgNew();
    const listener = await openListener(ctx, msgId);

    await evictDurableObject(stub, { webSockets: "hibernate" });

    const frame = listener.nextFrame();
    await stub.msgSend({ msgId, msg: new Uint8Array([9, 8, 7]) });

    const decoded = Message.fromMsgpack(await frame);
    expect(decoded).toBeInstanceOf(MessageApp);
    expect(decoded.msg).toEqual(new Uint8Array([9, 8, 7]));

    listener.ws.close();
  });

  it("closes channels when the context is deleted via /ctx-setup", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    const { msgId } = await stub.msgNew();
    const { ws } = await openListener(ctx, msgId);
    expect(await stub.msgList()).toEqual({ msgIdList: [msgId] });

    const closed = new Promise<void>((resolve) => {
      ws.addEventListener("close", () => resolve());
    });

    const res = await req("/ctx-setup", {
      method: "PUT",
      headers: { Authorization: "Bearer test" },
      body: new CtxSetup({ c: ctx, d: true }).toMsgpack(),
    });
    expect(res.status).toBe(200);

    await closed;
    await vi.waitFor(async () => {
      expect(await stub.msgList()).toEqual({ msgIdList: [] });
    });

    // The close handler must not resurrect `lastSocketAt`, so the DO can abort
    // promptly rather than lingering for `ABORT_MS`.
    await vi.waitFor(async () => {
      const last = await runInDurableObject(stub, async (_instance, state) =>
        state.storage.get<number>("lastSocketAt"),
      );
      expect(last).toBeUndefined();
    });
  });
});

describe("cleanup alarm", () => {
  it("reschedules while a channel is pending", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    await stub.msgNew();

    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      await instance.alarm();
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it("aborts when there is nothing to serve", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    await expect(
      runInDurableObject(stub, async (instance) => {
        await instance.alarm();
      }),
    ).rejects.toThrow(/no active websockets/);
  });

  it("closes a legacy listener after the migration window", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    const { msgId } = await stub.msgNew();
    const { ws } = await openListener(ctx, msgId);

    const closed = new Promise<void>((resolve) => {
      ws.addEventListener("close", () => resolve());
    });

    await runInDurableObject(stub, async (instance, state) => {
      for (const server of state.getWebSockets()) {
        server.serializeAttachment({
          msgId,
          attachedAt: Date.now() - 6 * 60_000,
        });
      }
      await instance.alarm();
    });

    await closed;
  });

  it("keeps a listener that answers req-ping", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    const { msgId } = await stub.msgNew();
    const listener = await openListener(ctx, msgId);

    expect(await listener.nextText()).toBe("req-ping");
    listener.ws.send("ping");

    // Wait for the runtime to record the auto-response.
    await vi.waitFor(async () => {
      await runInDurableObject(stub, async (_instance, state) => {
        const server = state.getWebSockets()[0];
        expect(state.getWebSocketAutoResponseTimestamp(server)).not.toBeNull();
      });
    });

    // Even with a stale attach time, the heartbeat keeps the socket alive.
    await runInDurableObject(stub, async (instance, state) => {
      for (const server of state.getWebSockets()) {
        server.serializeAttachment({
          msgId,
          attachedAt: Date.now() - 6 * 60_000,
        });
      }
      await instance.alarm();
      expect(state.getWebSockets().length).toBe(1);
    });

    listener.ws.close();
  });
});
