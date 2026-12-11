import { VmCfTestServer } from "./vm-cf-test-server.js";
import { VmNodeTestServer } from "./vm-node-test-server.js";
import * as VM from "./index.js";

/// `cf dev` boots Vite and workerd, which can take a while (especially the
/// first run, when workerd may need to be downloaded).
const TIMEOUT = 120000;

describe("voidmerge-client vm-cf", () => {
  const test: { vm: null | VmCfTestServer; url: string } = {
    vm: null,
    url: "http://127.0.0.1:0",
  };

  const teardown = async () => {
    if (!test.vm) {
      return;
    }
    await test.vm.kill();
    test.vm = null;
  };

  const setup = async (bundle: string) => {
    await teardown();
    test.vm = await VmCfTestServer.spawn(
      `ts/test-integration/dist/bundle-${bundle}.js`,
      { emitMarker: false, startupTimeoutMs: TIMEOUT },
    );
    test.url = `http://127.0.0.1:${test.vm.port()}`;
  };

  afterEach(async () => {
    await teardown();
  });

  it(
    "health",
    async () => {
      await setup("obj-simple");
      await VM.health(test.url);
    },
    TIMEOUT,
  );

  it(
    "simple put,list,get",
    async () => {
      await setup("obj-simple");

      const { meta } = await VM.objPut({
        url: test.url,
        token: "test",
        ctx: "test",
        appPath: "bob",
        data: new TextEncoder().encode("hello"),
      });

      const { metaList } = await VM.objList({
        url: test.url,
        token: "test",
        ctx: "test",
        appPathPrefix: "b",
      });

      expect(metaList).toEqual([meta]);

      const { meta: meta2, data } = await VM.objGet({
        url: test.url,
        token: "test",
        ctx: "test",
        appPath: "bob",
      });

      expect(meta2).toEqual(meta);
      expect(new TextDecoder().decode(data)).toEqual("hello");
    },
    TIMEOUT,
  );

  it(
    "backup list, get, put",
    async () => {
      await setup("obj-simple");

      const { meta } = await VM.objPut({
        url: test.url,
        token: "test",
        ctx: "test",
        appPath: "alice",
        data: new TextEncoder().encode("hello"),
      });

      const { metaList } = await VM.objBackupList({
        url: test.url,
        token: "test",
      });
      expect(metaList).toContain(meta);
      // The context's `ctx_doc` rows are surfaced as synthesized x/d metas.
      expect(metaList.some((m) => m.startsWith("x/test/setup/"))).toBe(true);
      expect(metaList.some((m) => m.startsWith("d/test/config/"))).toBe(true);

      const got = await VM.objBackupGet({
        url: test.url,
        token: "test",
        meta,
      });
      expect(got.meta).toEqual(meta);
      expect(new TextDecoder().decode(got.data)).toEqual("hello");

      const restored = meta.replace("/alice/", "/alice2/");
      const put = await VM.objBackupPut({
        url: test.url,
        token: "test",
        meta: restored,
        data: got.data,
      });
      expect(put.meta).toEqual(restored);

      const { meta: meta2, data } = await VM.objGet({
        url: test.url,
        token: "test",
        ctx: "test",
        appPath: "alice2",
      });
      expect(meta2).toEqual(restored);
      expect(new TextDecoder().decode(data)).toEqual("hello");
    },
    TIMEOUT,
  );

  it(
    "cross-impl restore from the rust server",
    async () => {
      // Collect an archive from the Rust server.
      const rust = await VmNodeTestServer.spawn(
        "ts/test-integration/dist/bundle-obj-simple.js",
      );
      const archive: { meta: string; data: Uint8Array }[] = [];
      try {
        const rustUrl = `http://127.0.0.1:${rust.port()}`;
        await VM.objPut({
          url: rustUrl,
          token: "test",
          ctx: "test",
          appPath: "alice",
          data: new TextEncoder().encode("hello"),
        });
        const { metaList } = await VM.objBackupList({
          url: rustUrl,
          token: "test",
        });
        for (const meta of metaList) {
          const got = await VM.objBackupGet({
            url: rustUrl,
            token: "test",
            meta,
          });
          archive.push({ meta: got.meta, data: got.data });
        }
      } finally {
        await rust.kill();
      }

      // The Rust archive includes x/test/setup and d/test/config; restoring it
      // onto CF routes those into `ctx_doc`.
      await setup("obj-simple");
      for (const { meta, data } of archive) {
        await VM.objBackupPut({ url: test.url, token: "test", meta, data });
      }

      const { data } = await VM.objGet({
        url: test.url,
        token: "test",
        ctx: "test",
        appPath: "alice",
      });
      expect(new TextDecoder().decode(data)).toEqual("hello");
    },
    TIMEOUT,
  );

  it(
    "simple msg",
    async () => {
      await setup("msg-simple");

      const { body } = await VM.fnCall({
        url: test.url,
        ctx: "test",
        path: "listen",
      });

      const msgId = new TextDecoder().decode(body);

      let res: null | ((r: any) => void) = null;
      let rej: null | ((r: any) => void) = null;
      let wait = new Promise((g, b) => {
        res = g;
        rej = b;
      });

      const listener = await VM.MsgListener.connect({
        url: test.url,
        ctx: "test",
        msgId,
        handler: (input) => {
          if (input.err) {
            if (rej) {
              rej(input.err);
            }
          } else {
            if (
              res &&
              input.msg &&
              input.msg.type === "app" &&
              input.msg.msg instanceof Uint8Array
            ) {
              res(new TextDecoder().decode(input.msg.msg));
            }
          }
        },
      });

      await VM.fnCall({
        url: test.url,
        ctx: "test",
        path: "sendall",
        body: new TextEncoder().encode("hello"),
      });

      const msg = await wait;

      await listener.close();

      expect(msg).toEqual("hello");
    },
    TIMEOUT,
  );

  // NOTE: `cron-simple` is not covered here because the vm-cf worker does not
  // yet implement cron / scheduled handling.
});
