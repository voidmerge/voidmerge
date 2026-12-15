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

## fn_mib_milli pricing

cf dynamic workers are allocated 128 MiB of memory. The default heap max (32) is not honored, but also concurrent calls go into the same dynamic worker. For reasonable load this evens out, but on the edges makes extra memory available for infrequent requests, and possibility of OOM on many concurrent requests. This may need to be addressed depending on usage.
