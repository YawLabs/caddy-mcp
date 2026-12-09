// Runtime selection shared by the build and typecheck scripts.
//
// Policy: oam is the DEFAULT and Node is the FALLBACK. oam is a separate
// TypeScript runtime (https://oamjs.org) that is not an npm dependency, so it
// is never assumed present -- every caller must degrade to the Node path when
// `findOam()` returns null, and a contributor with only Node installed must
// still get a working build and typecheck.
//
// Discovery order:
//   1. $OAM_BIN                   -- explicit path wins (CI images, non-PATH installs)
//   2. the installed locations    -- $OAM_INSTALL_DIR, %LOCALAPPDATA%\oam\bin, ~/.oam/bin
//   3. `oam` on PATH
//   4. null                       -- caller falls back to Node
//
// WHY INSTALLED LOCATIONS OUTRANK PATH
// A developer working on oam itself usually has `oam/target/release` on PATH,
// and a build directory's contents change underneath you: a concurrent
// `cargo build` replaces the binary mid-run, and freshly-written bytes are
// unscanned, uncached and cold. A timing taken against a moving target is not
// a measurement of anything.
//
// That is not hypothetical -- it produced a wrong conclusion in this repo. A
// benchmark in the binary build script recorded `oam run` at 853 ms against node's
// 701 ms and concluded oam should not be used at launch. It is not slower.
// Measured against an INSTALLED oam, interleaved, n=12 medians:
//
//     caddy-mcp (deps from node_modules)   node 213 ms   oam 184 ms   0.86x
//     npmjs-mcp (zero-dep bundle)          node 167 ms   oam 112 ms   0.67x
//
// A caution about the numbers, recorded because it cost real time: an earlier
// revision here reported a 5.0x penalty for running out of `target/`. That was
// measured while a concurrent session was rebuilding oam, so every exec hit
// different bytes. It does NOT reproduce -- the same comparison on a settled
// tree gives 1.03x. The rule (do not benchmark out of `target/`) is sound; the
// mechanism was misdiagnosed as permanent per-exec rescanning when it was a
// moving file. Prefer an installed copy so the binary is stable for the run.
//
// Escape hatch: CADDY_MCP_RUNTIME=node forces the Node path even when oam is
// installed, so a regression can be bisected against the Node toolchain
// without uninstalling anything.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { compareVersions } from "./lib/versions.mjs";

const isWin = process.platform === "win32";
const exeName = isWin ? "oam.exe" : "oam";

/**
 * Bound on each `oam --version` probe, the same as the launcher's
 * (bin/caddy-mcp.mjs): a wedged oam on PATH must not hang `npm run typecheck`
 * or the binary build -- a timed-out candidate is skipped like a broken one.
 */
export const VERSION_PROBE_TIMEOUT_MS = 5_000;

/**
 * True when `--version` output carries oam's own banner ("oam 0.22.0" at the
 * start of a line), the same test as the launcher's oamBanner. Answering
 * `--version` is not enough: OAM_BIN pointing at node ("v22.x.y") would be
 * accepted, and the typecheck would run `node check .` and fail instead of
 * falling back to tsc (or the binary build would try to compile with node).
 */
function isOamBanner(text) {
  return /^oam\s+\d+\.\d+\.\d+/m.test(text);
}

/** [major, minor, patch] from a banner isOamBanner accepted. */
function bannerVersion(text) {
  const m = /^oam\s+(\d+)\.(\d+)\.(\d+)/m.exec(text);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * The per-user locations oamjs.org's installers write to. Both forms are
 * checked on Windows: the installer defaults to %LOCALAPPDATA%\oam\bin there,
 * but oam's own docs name ~/.oam/bin first and OAM_INSTALL_DIR can put it
 * either place, so checking only one silently misses a real install.
 *
 * $OAM_INSTALL_DIR itself comes first: it is where the installer was TOLD to
 * put oam, so it beats the defaults. Same order and same shape (the executable
 * directly inside that directory) as the launcher's discoverOamPaths in
 * bin/caddy-mcp.mjs -- the two must agree on which install is "the" install.
 */
function installedCandidates() {
  const home = homedir();
  const paths = [join(home, ".oam", "bin", exeName)];
  if (isWin) {
    paths.unshift(join(process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "oam", "bin", exeName));
  }
  if (process.env.OAM_INSTALL_DIR) paths.unshift(join(process.env.OAM_INSTALL_DIR, exeName));
  return paths;
}

/**
 * Absolute paths for `oam` on PATH, so callers see WHERE it came from.
 *
 * bin/caddy-mcp.mjs carries its OWN discovery, and the two are deliberately not
 * shared: this one walks the full PATHEXT on Windows, the launcher's is
 * restricted to `.exe`. Node cannot spawn a .cmd/.bat without `shell: true`
 * (execFileSync throws EINVAL on current Node -- see scripts/lint.mjs's
 * npmCliPath), and the launcher names a skipped shim on stderr, so its
 * discovery collects only what it can execute -- a collected shim would just
 * fail its version probe and add a misleading "could not be run" note. Here
 * every candidate is probed with execFileSync inside a try (see findOam below),
 * so an oam.cmd / oam.bat shim is collected, throws EINVAL, and is skipped like
 * any broken candidate: the wider walk costs one failed probe per shim and
 * gains nothing, but it cannot pick a shim or fail the caller. Kept as-is
 * rather than narrowed so the two discovery paths stay as documented.
 * The launcher also asks EVERY candidate for its version and takes the newest;
 * this returns the first that runs (and, when a `min` is passed, meets it).
 * Keep them separate.
 */
function pathCandidates() {
  const found = [];
  const exts = isWin ? (process.env.PATHEXT ?? ".EXE").split(";").filter(Boolean) : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of isWin ? exts : [""]) {
      const candidate = join(dir, isWin ? `oam${ext.toLowerCase()}` : "oam");
      if (existsSync(candidate)) found.push(candidate);
    }
  }
  return found;
}

/**
 * True when a path sits inside a Cargo build output directory.
 * Those are the binaries a concurrent `cargo build` can replace mid-run, so a
 * timing taken against one may span different bytes (see the header).
 */
export function isBuildTreeBinary(p) {
  const n = p.replaceAll(sep, "/").toLowerCase();
  return n.includes("/target/release/") || n.includes("/target/debug/");
}

/**
 * Resolve an oam executable, or null when oam should not be used.
 * Verifies the binary actually runs and identifies as oam -- a stale $OAM_BIN,
 * a broken PATH entry or a non-oam binary must degrade to Node rather than
 * fail the build.
 *
 * Returns `{ cmd, version, fromBuildTree }`. `fromBuildTree` is true when the
 * only oam available lives under `target/`; callers doing anything
 * timing-sensitive should surface that rather than publish the number.
 *
 * `require: true` makes absence an ERROR instead of a fallback. Used by the
 * binary build, where silently swapping runtimes would make the release
 * artifact depend on workstation state (see the note in build-binary-oam.mjs).
 *
 * `min` ([major, minor, patch]) skips any oam older than it, so the first
 * candidate AT OR ABOVE the floor wins rather than the first that runs: a stale
 * ~/.oam/bin copy must not outrank a current oam on PATH. The binary build
 * passes the launcher's OAM_MIN, so the release artifact is never compiled by
 * an oam the launcher would refuse to serve on; with `require` and no candidate
 * at the floor, it throws. The typecheck passes no `min` -- it emits nothing,
 * so any oam's checker will do.
 */
export function findOam({ require = false, min } = {}) {
  // Case-insensitive, matching the launcher's own read of the same variable
  // (bin/caddy-mcp.mjs lowercases it): `=NODE` must force the Node path here
  // too, or the typecheck silently uses oam the launcher would have refused.
  if ((process.env.CADDY_MCP_RUNTIME ?? "").trim().toLowerCase() === "node") {
    if (require) {
      throw new Error("CADDY_MCP_RUNTIME=node conflicts with an explicit request for the oam runtime.");
    }
    return null;
  }

  const candidates = [];
  // An explicit OAM_BIN is an instruction, not a hint -- it is never reordered,
  // and a build-tree path given deliberately is still honoured (flagged, not
  // overridden).
  if (process.env.OAM_BIN) candidates.push(process.env.OAM_BIN);
  // Installed copies before PATH: see the note at the top of this file.
  candidates.push(...installedCandidates());
  candidates.push(...pathCandidates());

  const belowFloor = [];
  for (const cmd of candidates) {
    if (!existsSync(cmd)) continue;
    try {
      const out = execFileSync(cmd, ["--version"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        // Bounded like the launcher's probe: a wedged oam must not hang the
        // typecheck or the build with no way out.
        timeout: VERSION_PROBE_TIMEOUT_MS,
        windowsHide: true,
      });
      // Runs, but is not oam (node, some other tool on PATH): try the next one.
      if (!isOamBanner(out)) continue;
      if (min && compareVersions(bannerVersion(out), min) < 0) {
        belowFloor.push(`${out.trim()} (${cmd})`);
        continue;
      }
      return { cmd, version: out.trim(), fromBuildTree: isBuildTreeBinary(cmd) };
    } catch {
      // Not executable, wrong arch, wedged (timed out), or a stale entry -- try
      // the next candidate.
    }
  }

  if (require && belowFloor.length > 0) {
    throw new Error(
      `oam ${min.join(".")} or newer is required, but every oam found is older: ${belowFloor.join(", ")}. ` +
        "Run `oam self-update`, or set $OAM_BIN to a current oam.",
    );
  }
  if (require) {
    throw new Error(
      "the oam runtime is required but no working oam was found. " +
        "Set $OAM_BIN to the executable, or install oam (https://oamjs.org) so it is " +
        "on PATH or in ~/.oam/bin.",
    );
  }
  return null;
}

/** One-line banner so build output always states which runtime produced it. */
export function describeRuntime(oam) {
  if (!oam) return `runtime: node ${process.version} (oam not found -- using the Node fallback)`;
  const warning = oam.fromBuildTree
    ? "\n  WARNING: this oam lives in a cargo target/ directory. Builds are fine, but do NOT" +
      "\n  take timings from it -- a concurrent cargo build replaces the binary mid-run and" +
      "\n  fresh bytes are cold, so the number measures the build, not the runtime." +
      "\n  Use an installed oam (~/.oam/bin) for anything timing-sensitive."
    : "";
  return `runtime: ${oam.version} (${oam.cmd}) -- set CADDY_MCP_RUNTIME=node to force the Node path${warning}`;
}
