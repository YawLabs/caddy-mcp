import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Shared gate for the suites that run the BUILT CLI (dist/index.js), directly
 * (server.test.ts) or through the bin launcher (launcher.test.ts).
 *
 * Not a test file: vitest only collects `*.test.ts` / `*.spec.ts`, and this
 * lives under src/tests/, which tsconfig.build.json excludes from the bundle.
 */

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const DIST_CLI = join(REPO_ROOT, "dist", "index.js");

/**
 * Why the built-CLI tests cannot run, or undefined when they can.
 *
 * `npm test` does not build, so dist/index.js is whatever the last build left.
 * Run against a build older than the source, those tests exercise old code: a
 * regression passes them and a fix fails them. So a dist older than the newest
 * source file (src/tests excluded -- tests are not in the bundle) counts as
 * absent. mtime is a proxy: an edit-and-revert also marks dist stale, which
 * errs toward skipping, never toward testing old code.
 */
export function builtCliSkipReason(distCli: string, srcDir: string): string | undefined {
  if (!existsSync(distCli)) return "dist/index.js is not built";
  const builtAt = statSync(distCli).mtimeMs;
  const testsDir = join(srcDir, "tests");
  let newest: { path: string; mtimeMs: number } | undefined;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path !== testsDir) walk(path);
      } else if (entry.isFile()) {
        const { mtimeMs } = statSync(path);
        if (!newest || mtimeMs > newest.mtimeMs) newest = { path, mtimeMs };
      }
    }
  };
  walk(srcDir);
  if (newest && newest.mtimeMs > builtAt) {
    return `dist/index.js is older than ${relative(dirname(srcDir), newest.path).replace(/\\/g, "/")} -- run npm run build`;
  }
  return undefined;
}

/** The gate for THIS repo's dist and src, evaluated once per importing suite. */
export function repoBuiltCliSkipReason(): string | undefined {
  return builtCliSkipReason(DIST_CLI, join(REPO_ROOT, "src"));
}
