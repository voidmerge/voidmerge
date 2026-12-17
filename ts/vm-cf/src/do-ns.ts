/**
 * Data-residency-scoped Durable Object namespaces.
 *
 * A Durable Object's jurisdiction is chosen by the sub-namespace it is reached
 * through (`namespace.jurisdiction("eu")`), not by the deploy config: a name
 * resolved through the plain namespace and through a jurisdiction sub-namespace
 * are *different* objects. The scope therefore has to be applied at every call
 * site for a given binding.
 *
 * These helpers centralize that decision so the `MSG` and `CRON` namespaces
 * cannot drift apart across the HTTP handlers, the scheduled watchdog, and
 * metering. The value comes from the `VM_CF_JURISDICTION` binding, which
 * `cloudflare.config.ts` populates from the same process environment that
 * configures the D1/R2 bindings.
 */

/**
 * The jurisdictions Cloudflare accepts for `namespace.jurisdiction()`.
 *
 * Mirrors `DurableObjectJurisdiction` in the Workers runtime types, kept as a
 * runtime allowlist so a misconfigured `VM_CF_JURISDICTION` fails loudly here
 * rather than producing an invalid sub-namespace.
 */
const JURISDICTIONS = new Set<string>(["eu", "fedramp", "fedramp-high", "us"]);

/**
 * Scope `ns` to the deployment's configured jurisdiction, or return it
 * unchanged when no jurisdiction is set.
 *
 * The namespace is untyped here; callers apply the RPC shape for their binding.
 */
function scoped(ns: DurableObjectNamespace, env: Env): DurableObjectNamespace {
  const jurisdiction = env.VM_CF_JURISDICTION;
  if (!jurisdiction) {
    return ns;
  }
  if (!JURISDICTIONS.has(jurisdiction)) {
    throw new Error(`invalid VM_CF_JURISDICTION: ${jurisdiction}`);
  }
  return ns.jurisdiction(jurisdiction as DurableObjectJurisdiction);
}

/**
 * The context message Durable Object namespace, scoped to the deployment's
 * jurisdiction.
 *
 * The generated `Env` types the binding loosely, so callers apply the `Msg` RPC
 * shape (mirroring the previous inline casts).
 */
export function msgNamespace(env: Env): DurableObjectNamespace {
  return scoped(env.MSG as unknown as DurableObjectNamespace, env);
}

/**
 * The scheduler Durable Object namespace, scoped to the deployment's
 * jurisdiction.
 */
export function schedulerNamespace(env: Env): DurableObjectNamespace {
  return scoped(env.CRON as unknown as DurableObjectNamespace, env);
}
