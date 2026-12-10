import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { Message, MessageApp } from "@voidmerge/voidmerge-types";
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

/** Open a listener WebSocket for a channel. */
async function openListener(ctx: string, msgId: string): Promise<WebSocket> {
  const res = await req(`/${ctx}/_vm_/msg-listen/${msgId}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) {
    throw new Error("response had no webSocket");
  }
  ws.binaryType = "arraybuffer";
  ws.accept();
  return ws;
}

/** Resolve with the next binary frame received on `ws`. */
function nextFrame(ws: WebSocket): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), 5000);
    ws.addEventListener(
      "message",
      (ev: MessageEvent) => {
        clearTimeout(timer);
        const data = ev.data;
        if (data instanceof ArrayBuffer) {
          resolve(new Uint8Array(data));
        } else if (data instanceof Uint8Array) {
          resolve(data);
        } else {
          reject(new Error("unexpected message type"));
        }
      },
      { once: true },
    );
  });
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

    const ws = await openListener(ctx, msgId);
    expect(await stub.msgList()).toEqual({ msgIdList: [msgId] });

    ws.close();
  });

  it("delivers an app message to an attached listener", async () => {
    const ctx = uniqueCtx();
    const stub = msgStub(ctx);

    const { msgId } = await stub.msgNew();
    const ws = await openListener(ctx, msgId);

    const frame = nextFrame(ws);
    await stub.msgSend({ msgId, msg: new Uint8Array([1, 2, 3]) });

    const decoded = Message.fromMsgpack(await frame);
    expect(decoded).toBeInstanceOf(MessageApp);
    expect(decoded.msg).toEqual(new Uint8Array([1, 2, 3]));

    ws.close();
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
    const ws = await openListener(ctx, msgId);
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
    const ws = await openListener(ctx, msgId);

    await evictDurableObject(stub, { webSockets: "hibernate" });

    const frame = nextFrame(ws);
    await stub.msgSend({ msgId, msg: new Uint8Array([9, 8, 7]) });

    const decoded = Message.fromMsgpack(await frame);
    expect(decoded).toBeInstanceOf(MessageApp);
    expect(decoded.msg).toEqual(new Uint8Array([9, 8, 7]));

    ws.close();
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
});
