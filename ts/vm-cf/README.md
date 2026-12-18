# cloudflare implementation of voidmerge

## logging

Logs are emitted through `src/log.ts` with four levels:

- `info`, `warn`, `error` — always emitted. These mark infrequent lifecycle
  events (`info`: context create/config/delete, watchdog ticks), recoverable or
  configuration problems (`warn`: auth denials, a context with no code), and
  failures (`error`: 5xx responses, guest errors, timeouts, scheduler/meter and
  Stripe failures). A non-`HttpError` reaching the Hono error handler is logged
  in full (message + stack) while the client-facing body stays opaque.
- `diag` — per-request/per-operation tracing, emitted **only outside
  production**. Includes request start/end with status and duration keyed by the
  Cloudflare `cf-ray`, per-context breadcrumbs in the function path, and each
  `VM.*` capability call.

The mode comes from the `VM_CF_MODE` binding, set by `cloudflare.config.ts` to
the `cf deploy --mode <environment>` value (`dev` locally). Only the exact value
`production` suppresses diagnostics; staging and local dev keep them on.

Read the logs for a deployed Worker with:

```
cf observability tail --worker vm-cf-staging
```

## data residency

A deployment can be pinned to a Cloudflare jurisdiction (for example the EU) by
setting the `VM_CF_JURISDICTION` environment variable at deploy time (see the
`deploy-vm-cf` workflow). The value flows into `cloudflare.config.ts`, which:

- sets it on the `D1` and `R2` bindings, and
- binds it as the `VM_CF_JURISDICTION` Worker variable.

At runtime, `src/do-ns.ts` reads that binding to reach the `MSG` and `CRON`
Durable Object namespaces through `namespace.jurisdiction(...)`, so their data is
stored in the same jurisdiction. The scoping is centralized there because a name
resolved through the plain namespace and through a jurisdiction sub-namespace are
different objects; every call site must agree.

An empty/absent `VM_CF_JURISDICTION` means no jurisdiction.

## edge geo header

`src/region.ts` forwards the Cloudflare edge's EU-country signal to context code:

- `x-vm-is-eu-country: 1` is added to the headers a context function receives
  (its `req.headers`) when `request.cf.isEUCountry === "1"`.
- The header is absent for non-EU clients, when the edge cannot determine a
  country, and on runtimes without `request.cf` (local dev, tests, the Rust
  server). Absence therefore means "not EU or unknown".

The value is derived from `cf`, not from the incoming headers, so a
client-supplied value of the same name is overwritten and cannot be spoofed. The
Worker does not restrict requests by geography; application logic decides what to
do with the signal.

## fn_mib_milli pricing

cf dynamic workers are allocated 128 MiB of memory. The default heap max (32) is not honored, but also concurrent calls go into the same dynamic worker. For reasonable load this evens out, but on the edges makes extra memory available for infrequent requests, and possibility of OOM on many concurrent requests. This may need to be addressed depending on usage.
