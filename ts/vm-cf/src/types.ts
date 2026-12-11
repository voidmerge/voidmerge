import type { Hono } from "hono";

/**
 * Re-export the shared VoidMerge wire types (MessagePack `rmp-serde` named
 * representation) from `@voidmerge/voidmerge-types`.
 */
export * from "@voidmerge/voidmerge-types";

/**
 * The shared Hono application type, bound to the Worker {@link Env}.
 */
export type App = Hono<{ Bindings: Env }>;
