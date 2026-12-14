use crate::{JsError, JsResult};
use JsError::*;
use deno_core::v8;

/// The timeout used for evaluating the setup code.
const SETUP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

pub type FnName = &'static str;

/// Message mechanism for controling operations within the javascript thread.
pub enum Call<Input, Output> {
    Call {
        fn_name: FnName,
        input: Input,
        resp: tokio::sync::oneshot::Sender<JsResult<Output>>,
        timeout: std::time::Duration,
    },
}

/// Type for receiving messages to control the javascript thread
type CallRecv<Input, Output> = tokio::sync::mpsc::Receiver<Call<Input, Output>>;

/// This is the main thread entry point.
///
/// However, it just sets up a single threaded tokio runtime
/// then delegates to [js_thread_loop_async].
pub fn js_thread_loop<Input, Output>(
    config: crate::VmJsConfig,
    cancel: tokio_util::sync::CancellationToken,
    call_recv: CallRecv<Input, Output>,
    ready_send: tokio::sync::oneshot::Sender<()>,
) where
    Input: 'static + Send + serde::Serialize,
    Output: 'static + Send + serde::de::DeserializeOwned,
{
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    runtime.block_on(async {
        let cancel_fut = cancel.clone().cancelled_owned();
        let js_fut =
            js_thread_loop_async(cancel, config, call_recv, ready_send);

        tokio::select! {
            _ = cancel_fut => (),
            _ = js_fut => (),
        }
    });
}

/// The actual javascript workhorse thread function.
pub async fn js_thread_loop_async<Input, Output>(
    cancel: tokio_util::sync::CancellationToken,
    config: crate::VmJsConfig,
    mut call_recv: CallRecv<Input, Output>,
    ready_send: tokio::sync::oneshot::Sender<()>,
) where
    Input: 'static + Send + serde::Serialize,
    Output: 'static + Send + serde::de::DeserializeOwned,
{
    // Set up our allocator for tracking and enforcing array buffer
    // allocations. Also returns a budget handle for accessing that
    // allocation info. The quota here is the full `max_mem_bytes`; the
    // monitor thread enforces the combined (heap + arraybuffer) limit,
    // while this bounds any single arraybuffer allocation so it can't
    // wildly overshoot before the monitor samples.
    let (ab_budget, ab_allocator) =
        crate::alloc::new_tracking_allocator(config.max_mem_bytes);

    // Get the array of deno_core extensions that will be loaded.
    let extensions = (config.extension_cb)();

    // Construct the runtime
    let mut js_runtime = deno_core::JsRuntime::new(deno_core::RuntimeOptions {
        create_params: Some(
            v8::CreateParams::default()
                // set up heap limit as a fallback
                .heap_limits(0, config.max_mem_bytes)
                // set up our custom allocator
                .array_buffer_allocator(ab_allocator),
        ),
        // use the supplied extensions
        extensions,
        ..Default::default()
    });

    // set up the heap limit callback handler
    let isolate_handle = js_runtime.v8_isolate().thread_safe_handle();
    let cancel2 = cancel.clone();
    js_runtime.add_near_heap_limit_callback(move |cur, _init| {
        // the monitor thread manages the true memory usage
        // including our arraybuffers.
        // this is a fallback incase the memory usage increases
        // just in the heap faster than the monitor check interval
        cancel2.cancel();
        isolate_handle.terminate_execution();

        // we will terminate, but don't want a crash in the mean time
        cur.saturating_mul(2)
    });

    // Set up call memory monitoring
    let isolate_handle = js_runtime.v8_isolate().thread_safe_handle();
    let _mon_g = crate::monitor::register_monitor(
        cancel,
        isolate_handle,
        config.max_mem_bytes,
        ab_budget.clone(),
    );
    let mon_uniq = _mon_g.0;

    // notify that the thread is up and running
    let _ = ready_send.send(());

    let mut did_setup = false;

    // Run the incoming call commands. We use a labeled loop and `break 'run`
    // rather than `return` so that we always fall through to the explicit
    // drops below: the isolate must be destroyed *before* the monitor guard
    // is released.
    //
    // The monitor thread hands the `Arc<Monitor>` raw pointer to
    // `request_interrupt`, and a queued interrupt can still run on the
    // isolate thread while the isolate is being torn down. If the monitor
    // entry were removed from the map (freeing the `Arc`) first, that
    // callback would dereference freed memory (use-after-free / SIGSEGV).
    'run: loop {
        let call = match call_recv.recv().await {
            Some(call) => call,
            None => break 'run,
        };

        let (fn_name, input, resp, timeout) = match call {
            Call::Call {
                fn_name,
                input,
                resp,
                timeout,
            } => (fn_name, input, resp, timeout),
        };

        // check setup
        if !did_setup {
            did_setup = true;

            // use hardcoded timeout for setup code
            crate::monitor::set_timeout(mon_uniq, SETUP_TIMEOUT);

            // execute setup code
            let res = js_runtime.execute_script("<setup>", config.code.clone());

            crate::monitor::clear_timeout(mon_uniq);

            if let Err(err) = res {
                // if setup gave an error respond with that error to the
                // first call request.
                let err = std::io::Error::other(format!(
                    "failed to load javascript code: {err:?}"
                ));
                let _ = resp.send(Err(JsError::Fatal(err)));
                break 'run;
            }
        }

        // execute the actual javascript call, responding correctly
        let call_res =
            exec_call(&mut js_runtime, fn_name, input, timeout, mon_uniq).await;

        // if the arraybuffer allocator rejected an allocation at any point
        // during the call, the isolate is over its memory quota and must be
        // torn down, even if the javascript caught the error and returned
        // normally
        if ab_budget.is_over() {
            let _ = resp.send(Err(Fatal(std::io::Error::other(
                "javascript exceeded its array buffer memory quota",
            ))));
            break 'run;
        }

        match call_res {
            Ok(output) => {
                let _ = resp.send(Ok(output));
            }
            Err(NonFatal(err)) => {
                let _ = resp.send(Err(NonFatal(err)));
                // if we got a non-fatal error, we can continue
                continue;
            }
            Err(Fatal(err)) => {
                let _ = resp.send(Err(Fatal(err)));
                // if we got a fatal error, exit the thread loop
                break 'run;
            }
        }
    }

    // The isolate must be fully destroyed before the monitor entry is removed
    // from the map, so that no queued interrupt callback can dereference the
    // `Arc<Monitor>` after it has been freed (see the comment on `'run`).
    // `js_runtime` is declared before `_mon_g`, so the default drop order
    // would release the monitor first; drop them explicitly in the safe order.
    drop(js_runtime);
    drop(_mon_g);
}

async fn exec_call<Input, Output>(
    js_runtime: &mut deno_core::JsRuntime,
    fn_name: FnName,
    input: Input,
    timeout: std::time::Duration,
    mon_uniq: usize,
) -> JsResult<Output>
where
    Input: 'static + Send + serde::Serialize,
    Output: 'static + Send + serde::de::DeserializeOwned,
{
    // Extract jsFn as a typed function binding from globalThis
    let js_fn: v8::Global<v8::Function> = {
        let ctx = js_runtime.main_context();
        v8::scope_with_context!(scope, js_runtime.v8_isolate(), ctx);
        let global_obj = scope.get_current_context().global(scope);
        let key = v8::String::new(scope, fn_name).ok_or(NonFatal(
            std::io::Error::other("failed import v8 fn_name str"),
        ))?;
        let val = global_obj
            .get(scope, key.into())
            .ok_or(NonFatal(std::io::Error::other("fn_name not on global")))?;
        let func = v8::Local::<v8::Function>::try_from(val).map_err(
            JsError::non_fatal("fn_name undefined or not a function"),
        )?;
        v8::Global::new(scope, func)
    };

    // Build the call argument
    let input: v8::Global<v8::Value> = {
        let ctx = js_runtime.main_context();
        v8::scope_with_context!(scope, js_runtime.v8_isolate(), ctx);
        let input: v8::Local<v8::Value> = serde_v8::to_v8(scope, input)
            .map_err(JsError::non_fatal("serializing input to v8"))?;
        v8::Global::new(scope, input)
    };

    crate::monitor::set_timeout(mon_uniq, timeout);

    // Call via typed binding; drive the event loop while the async fn runs
    let call = js_runtime.call_with_args(&js_fn, &[input]);

    // Bound the whole call at the event-loop level. The monitor interrupt
    // cannot reach a parked event loop (e.g. `await` on a timer or async
    // op), so this tokio timer is the authoritative await-time bound. The
    // monitor remains the bound for CPU-bound code, which never yields to
    // the executor and therefore never lets this timer fire.
    let event_loop_result = tokio::time::timeout(
        timeout,
        js_runtime.with_event_loop_promise(call, Default::default()),
    )
    .await;

    crate::monitor::clear_timeout(mon_uniq);

    let event_loop_result = match event_loop_result {
        Ok(res) => res,
        Err(_elapsed) => {
            // timed out while parked; a timeout is fatal because the
            // isolate could hold zombie promises that would infect future
            // calls
            crate::monitor::mark_timed_out(mon_uniq);
            return Err(JsError::Fatal(std::io::Error::other(
                "javascript execution timed out",
            )));
        }
    };

    let output = match event_loop_result {
        Ok(output) => output,
        Err(err) => {
            // normalize a monitor-enforced timeout (CPU-bound code that
            // the tokio timer above could not interrupt) into a clear,
            // fatal timeout error
            if crate::monitor::timed_out(mon_uniq) {
                return Err(JsError::Fatal(std::io::Error::other(
                    "javascript execution timed out",
                )));
            }
            match err.into_kind() {
                deno_core::error::CoreErrorKind::Js(err) => {
                    return Err(JsError::non_fatal(
                        "javascript execution error",
                    )(err));
                }
                deno_core::error::CoreErrorKind::JsBox(err) => {
                    return Err(JsError::non_fatal(
                        "javascript execution error",
                    )(err));
                }
                deno_core::error::CoreErrorKind::Io(err) => {
                    return Err(JsError::non_fatal("javascript io error")(err));
                }
                deno_core::error::CoreErrorKind::Data(err) => {
                    return Err(JsError::non_fatal("javascript data error")(
                        err,
                    ));
                }
                deno_core::error::CoreErrorKind::Url(err) => {
                    return Err(JsError::non_fatal("javascript url error")(
                        err,
                    ));
                }
                // NOTE - more of these deno_errors may be non-fatal
                //        if so, they should be moved above this comment
                //        all other errors are treated as fatal
                //        and this isolate thread must shut down
                err => {
                    return Err(JsError::fatal("error executing v8 call")(err));
                }
            }
        }
    };

    let output = {
        let ctx = js_runtime.main_context();
        v8::scope_with_context!(scope, js_runtime.v8_isolate(), ctx);
        let output = v8::Local::new(scope, output);
        serde_v8::from_v8(scope, output)
            .map_err(JsError::non_fatal("deserializing v8 output"))?
    };

    Ok(output)
}
