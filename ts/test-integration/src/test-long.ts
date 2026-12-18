import * as VM from "@voidmerge/voidmerge-code";

/**
 * How often the context runs its cron handler, in seconds.
 *
 * This is a floor on vm-cf, whose scheduler clamps cron to 60s granularity
 * (`MIN_INTERVAL_SECS` in `ts/vm-cf/src/scheduler.ts`). The Rust server honors
 * it directly. 60s is deliberately gentle; this is not a stress test.
 */
const CRON_INTERVAL_SECS = 60;

/**
 * How long each cron marker object lives, in seconds.
 *
 * The cron handler writes one marker object per run; without an expiry these
 * accumulate forever (and eventually saturate the listing's `limit`). An hour
 * bounds them to ~60 entries so the `status` listing always sees the newest
 * run, and the store does not grow without bound. Keep this comfortably larger
 * than the runner's cron stall window so the newest run stays visible.
 */
const CRON_OBJECT_EXPIRES_SECS = 3600;

const ENC = new TextEncoder();
const DEC = new TextDecoder();

/** Build a JSON `ResponseFnOk`. */
function jsonRes(value: unknown): VM.ResponseFnOk {
  return new VM.ResponseFnOk({
    status: 200,
    body: ENC.encode(JSON.stringify(value)),
  });
}

/**
 * Exercise the object primitives end to end: put, list, get, then rm and
 * confirm the object is gone. Throws on the first failed assertion.
 */
async function objRoundTrip(): Promise<void> {
  const appPath = `objtest-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}`;

  const put = await VM.objPut({
    meta: VM.ObjMeta.fromParts({ appPath }),
    data: ENC.encode("hello"),
  });

  const { metaList } = await VM.objList({
    appPathPrefix: "objtest-",
    createdGt: 0.0,
    limit: 100,
  });
  if (!metaList.some((meta) => meta.fullPath() === put.meta.fullPath())) {
    throw new Error("objList did not return the object that was put");
  }

  const got = await VM.objGet({ meta: put.meta });
  if (DEC.decode(got.data) !== "hello") {
    throw new Error("objGet returned the wrong data");
  }

  await VM.objRm({ meta: put.meta });

  let stillThere = false;
  try {
    await VM.objGet({ meta: put.meta });
    stillThere = true;
  } catch (_err) {
    stillThere = false;
  }
  if (stillThere) {
    throw new Error("objGet succeeded after objRm");
  }
}

// The long-running test bundle. It enables a slow cron, answers the runner's
// basic checks (objects, messaging, cron), and approves all object writes.
VM.defineVoidMergeHandler(async (req) => {
  const reqType = req.type;

  if (req instanceof VM.RequestCodeConfig) {
    return new VM.ResponseCodeConfigOk({
      cronIntervalSecs: CRON_INTERVAL_SECS,
    });
  } else if (req instanceof VM.RequestCron) {
    // Record each cron run as a short-lived object so the runner can observe
    // progress (a newer `lastCronSecs`) without the store growing forever.
    await VM.objPut({
      meta: VM.ObjMeta.fromParts({
        appPath: `cron-${Date.now()}`,
        expiresSecs: Date.now() / 1000 + CRON_OBJECT_EXPIRES_SECS,
      }),
      data: ENC.encode(Date.now().toString()),
    });
    return new VM.ResponseCronOk();
  } else if (req instanceof VM.RequestObjCheck) {
    // Reject one magic app-path so the runner can exercise the
    // "RequestObjCheck error" path; approve everything else.
    if (req.meta.appPath().startsWith("objreject-")) {
      throw new Error("objCheck rejected by test");
    }
    return new VM.ResponseObjCheckOk();
  } else if (req instanceof VM.RequestFn) {
    // Deliberately uncaught: exercises the "RequestFn error" path. This must
    // sit outside the try/catch below, or the error would be swallowed into a
    // normal `{ ok: false }` body instead of an error response.
    if (req.path === "fn-throw") {
      throw new Error("intentional RequestFn error");
    }
    try {
      if (req.path === "" || req.path === "status") {
        // The marker objects are short-lived (see CRON_OBJECT_EXPIRES_SECS), so
        // this listing holds only recent runs. `lastCronSecs` is the progress
        // signal; `cronRuns` is the count of retained markers (informational).
        const { metaList } = await VM.objList({
          appPathPrefix: "cron-",
          createdGt: 0.0,
          limit: 1000,
        });
        let lastCronSecs: number | null = null;
        for (const meta of metaList) {
          const createdSecs = meta.createdSecs();
          if (lastCronSecs === null || createdSecs > lastCronSecs) {
            lastCronSecs = createdSecs;
          }
        }
        return jsonRes({
          ok: true,
          cronRuns: metaList.length,
          lastCronSecs,
        });
      } else if (req.path === "obj") {
        await objRoundTrip();
        return jsonRes({ ok: true });
      } else if (req.path === "msg-new") {
        const { msgId } = await VM.msgNew();
        return jsonRes({ ok: true, msgId });
      } else if (req.path === "msg-send") {
        const { msgIdList } = await VM.msgList();
        for (const msgId of msgIdList) {
          await VM.msgSend({ msgId, msg: req.body });
        }
        return jsonRes({ ok: true, sent: msgIdList.length });
      } else if (req.path === "obj-reject") {
        // An obj-put whose app-path trips the RequestObjCheck rejection above;
        // the call must reject and the write must not land.
        let rejected = false;
        let detail = "";
        try {
          await VM.objPut({
            meta: VM.ObjMeta.fromParts({
              appPath: `objreject-${Date.now()}`,
            }),
            data: ENC.encode("should be rejected"),
          });
        } catch (err) {
          rejected = true;
          detail = err instanceof Error ? err.message : String(err);
        }
        return jsonRes({ ok: rejected, rejected, detail });
      } else if (req.path === "fn-hang") {
        // Park past the server's execution timeout so it must abort us. Use a
        // real timer rather than a bare unresolved promise: a pending timer
        // keeps the invocation alive at ~0 CPU, so this exercises the
        // wall-clock deadline. (An unresolved promise with no pending handle is
        // instead torn down immediately by workerd, and a busy-wait would block
        // the event loop so the deadline could never fire.) The timer is longer
        // than any server timeout, so the try/catch below is unreachable.
        await new Promise<void>((resolve) => setTimeout(resolve, 60_000));
      }
      return jsonRes({ ok: false, error: `unknown path: ${req.path}` });
    } catch (err) {
      return jsonRes({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  throw new Error(`Invalid request type: ${reqType}`);
});
