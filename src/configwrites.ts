/**
 * A per-process count of config writes that reached Caddy and may have changed
 * it (answered 2xx, or timed out with an unknown outcome).
 *
 * It exists so caddy_remove_route can tell "the previous snapshot [0] is the
 * config from before THIS run of removals" (nothing else has written since) from
 * "something wrote in between" (a leaf caddy_add_route / caddy_reverse_proxy /
 * caddy_config_set / caddy_tls write, none of which pushes a snapshot, so
 * snapshot [0] would still read trigger=caddy_remove_route even though it
 * predates the intervening change). Coalescing onto a stale snapshot would make
 * caddy_revert apply the intervening write away too.
 *
 * Kept out of src/api.ts so the handler tests that `vi.mock("../api.js")`
 * wholesale see the real counter with no extra mock export to keep in step.
 * api.ts notes a write; tools/routes.ts reads the count.
 */
let count = 0;

export function noteConfigWrite(): void {
  count++;
}

export function configWriteCount(): number {
  return count;
}

/** TEST HOOK: module state, so suites reset it between cases. */
export function resetConfigWriteCount(): void {
  count = 0;
}
