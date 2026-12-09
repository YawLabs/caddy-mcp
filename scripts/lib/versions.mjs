// Version helpers and the "run main() only when invoked directly" guard, shared
// by the scripts in scripts/ (check-oam-floor.mjs, check-yaw-mcp-floor.mjs,
// runtime.mjs). One copy so the floor checkers and the build/typecheck runtime
// probe cannot disagree about what a version string means.
//
// bin/caddy-mcp.mjs keeps its OWN parseVersion on purpose: it is the published
// launcher, shipped alone in the npm tarball ("files" carries bin/caddy-mcp.mjs,
// not scripts/), so it cannot import from here.

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** "1.2.3" or "v1.2.3" (leading whitespace ignored) -> [1, 2, 3], else null. */
export function parseVersion(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** -1, 0 or 1, comparing two [major, minor, patch] arrays. */
export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/**
 * True when `argv1` (process.argv[1]) names the module at `moduleUrl`. Node
 * realpaths the main module's URL (unless --preserve-symlinks-main) but leaves
 * argv[1] as typed, so from a junctioned or symlinked checkout a raw compare of
 * the two was false: main() never ran and the script exited 0 in silence, which
 * reads as a pass. Both sides are realpath'd, so the answer holds with or
 * without --preserve-symlinks-main. Same idiom as yaw-mcp's
 * scripts/verify-oam-floor.mjs.
 */
export function isMainModule(argv1, moduleUrl) {
  if (!argv1) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(argv1) === real(fileURLToPath(moduleUrl));
}
