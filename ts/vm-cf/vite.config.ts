import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

/**
 * When set, local miniflare state is written to this directory (or kept
 * in-memory when set to `false`). The local dev launcher and test harness set
 * this so each run gets its own isolated state.
 */
const persist = process.env.VM_CF_PERSIST;
const persistState =
  persist === undefined
    ? undefined
    : persist === "false"
      ? false
      : { path: persist };

export default defineConfig({
  plugins: [cloudflare({ persistState })],
});
