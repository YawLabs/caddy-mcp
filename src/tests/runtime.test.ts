import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Tests for scripts/runtime.mjs, shared by scripts/typecheck.mjs (`npm run
 * typecheck`) and scripts/build-binary-oam.mjs. Its oam probe has to agree with
 * the launcher's (bin/caddy-mcp.mjs), which reads the same variables and probes
 * the same binaries.
 *
 * findOam is exercised in a SUBPROCESS: each case rewrites HOME, PATH,
 * LOCALAPPDATA and friends and poses node as oam with an `--import` preload, and
 * a child keeps all of that out of the vitest worker. The pure helpers
 * (isBuildTreeBinary, describeRuntime) are imported directly instead, through a
 * computed pathToFileURL specifier as update-manifests.test.ts does -- a .mjs
 * outside src/ imports fine from a .ts test; the computed specifier just keeps
 * tsc from trying to resolve the untyped module.
 */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUNTIME = join(REPO_ROOT, "scripts", "runtime.mjs");

const tempDirs: string[] = [];
function mkTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // A leftover temp dir is not a test failure.
    }
  }
});

/**
 * Run a probe script that imports the REAL scripts/runtime.mjs and prints one
 * JSON line. A probe that prints no JSON (an import error, a crash, a timeout)
 * throws with the child's exit status and stderr, rather than returning
 * undefined and leaving the assertion to report a bare mismatch.
 */
function probe(body: string, nodeArgs: string[] = []): unknown {
  const dir = mkTemp("caddy-mcp-runtime-probe-");
  const file = join(dir, "probe.mjs");
  const importLine = `import { findOam } from ${JSON.stringify(pathToFileURL(RUNTIME).href)};`;
  writeFileSync(file, `${importLine}\n${body}`);
  const res = spawnSync(process.execPath, [...nodeArgs, file], {
    encoding: "utf-8",
    env: { ...process.env },
    timeout: 60_000,
  });
  const line = (res.stdout ?? "").trim().split("\n").filter(Boolean).at(-1) ?? "";
  try {
    return JSON.parse(line);
  } catch {
    const how = `status ${res.status}, signal ${res.signal}${res.error ? `, ${res.error.message}` : ""}`;
    throw new Error(`runtime probe printed no JSON (${how})\nstdout: ${res.stdout ?? ""}\nstderr: ${res.stderr ?? ""}`);
  }
}

/**
 * `OAM_BIN` is the Node running the test, and a `--import` preload (the same
 * trick as launcher.test.ts's runOnHost) makes runtime.mjs's `--version` probe
 * of it answer "oam 0.18.0": a runnable binary that identifies as oam, on every
 * platform. Without the preload it answers `v22.x.y` -- runs, but is not oam.
 */
const POSE_AS_OAM = [
  "--import",
  `data:text/javascript,${encodeURIComponent(
    [
      'import poseCp from "node:child_process";',
      'import { syncBuiltinESMExports as poseSync } from "node:module";',
      "const poseReal = poseCp.execFileSync;",
      "poseCp.execFileSync = function (cmd, args, opts) {",
      `  if (cmd === ${JSON.stringify(process.execPath)} && args?.[0] === "--version") return "oam 0.18.0\\n";`,
      "  return poseReal.call(this, cmd, args, opts);",
      "};",
      "poseSync();",
    ].join("\n"),
  )}`,
];

/**
 * Isolation: OAM_BIN is the only discoverable candidate (HOME, LOCALAPPDATA and
 * PATH are an empty temp dir, so a real oam on this box cannot answer).
 * `call` is the findOam invocation, so the `require: true` form can be driven
 * too; a throw prints `{ error }`.
 */
function probeWith(runtime: string, nodeArgs: string[] = POSE_AS_OAM, call = "findOam()"): unknown {
  return probe(
    `process.env.OAM_BIN = ${JSON.stringify(process.execPath)};
process.env.CADDY_MCP_RUNTIME = ${JSON.stringify(runtime)};
process.env.HOME = ${JSON.stringify(mkTemp("caddy-mcp-rt-home-"))};
process.env.USERPROFILE = process.env.HOME;
process.env.LOCALAPPDATA = process.env.HOME;
process.env.PATH = process.env.HOME;
let out;
try { out = ${call}; } catch (e) { out = { error: String(e?.message ?? e) }; }
process.stdout.write(JSON.stringify(out));`,
    nodeArgs,
  );
}

describe("scripts/runtime.mjs: CADDY_MCP_RUNTIME=node skips discovery", () => {
  it("finds the OAM_BIN that answers with oam's banner when no runtime is forced (guards the cases below)", () => {
    // Without this control, the assertions below could pass because OAM_BIN was
    // never accepted, not because discovery was skipped.
    expect(probeWith("")).toEqual({ cmd: process.execPath, version: "oam 0.18.0", fromBuildTree: false });
  });

  it("returns null without probing when the value is a non-lowercase 'node'", () => {
    // The launcher lowercases CADDY_MCP_RUNTIME, so `=NODE` forces Node there;
    // an exact compare here would silently typecheck on oam instead.
    expect(probeWith("NODE")).toBeNull();
  });

  it("returns null without probing for a padded 'node ' too", () => {
    // cmd.exe's `set CADDY_MCP_RUNTIME=node && ...` keeps the space; the
    // launcher trims it, so this must as well.
    expect(probeWith("node ")).toBeNull();
  });

  it("throws under require: true for a non-lowercase 'node' too", () => {
    expect(probeWith("Node", POSE_AS_OAM, "findOam({ require: true })")).toEqual({
      error: expect.stringContaining("CADDY_MCP_RUNTIME=node conflicts"),
    });
  });
});

/**
 * Answering `--version` is not enough: node prints "v22.x.y", and accepting it
 * would make `npm run typecheck` run `node check .` and fail instead of falling
 * back to tsc, and the binary build try to compile with node. findOam requires
 * oam's banner, as the launcher's oamBanner does.
 */
describe("scripts/runtime.mjs: a non-oam OAM_BIN", () => {
  it("skips a binary that runs but does not identify as oam", () => {
    // The real node, unposed, as the only candidate.
    expect(probeWith("", [])).toBeNull();
  });

  it("is no oam at all under require: true", () => {
    expect(probeWith("", [], "findOam({ require: true })")).toEqual({
      error: expect.stringContaining("no working oam was found"),
    });
  });
});

/**
 * The release binary needs an oam at the launcher's floor; the typecheck does
 * not. findOam's `min` skips older candidates, so discovery ORDER (installed
 * locations before PATH) cannot let a stale copy compile the artifact.
 */
describe("scripts/runtime.mjs: the build's oam floor", () => {
  it("still accepts an old oam when no floor is passed (the typecheck path)", () => {
    expect(probeWith("", POSE_AS_OAM, "findOam({ require: true })")).toEqual({
      cmd: process.execPath,
      version: "oam 0.18.0",
      fromBuildTree: false,
    });
  });

  it("accepts an oam exactly at the floor", () => {
    expect(probeWith("", POSE_AS_OAM, "findOam({ require: true, min: [0, 18, 0] })")).toEqual({
      cmd: process.execPath,
      version: "oam 0.18.0",
      fromBuildTree: false,
    });
  });

  it("fails hard when every oam found is below the floor", () => {
    expect(probeWith("", POSE_AS_OAM, "findOam({ require: true, min: [0, 20, 2] })")).toEqual({
      error: expect.stringMatching(/oam 0\.20\.2 or newer is required.*oam 0\.18\.0/),
    });
  });

  it("skips a stale earlier candidate for a current one later in discovery order", () => {
    // OAM_BIN (first) answers 0.18.0; a later PATH entry answers 0.20.2. The
    // PATH file is never really run: the pose intercepts its --version probe,
    // so an empty placeholder is enough on every platform.
    const pathDir = mkTemp("caddy-mcp-rt-path-");
    const pathOam = join(pathDir, process.platform === "win32" ? "oam.exe" : "oam");
    writeFileSync(pathOam, "");
    const pose = [
      "--import",
      `data:text/javascript,${encodeURIComponent(
        [
          'import poseCp from "node:child_process";',
          'import { syncBuiltinESMExports as poseSync } from "node:module";',
          "const poseReal = poseCp.execFileSync;",
          "poseCp.execFileSync = function (cmd, args, opts) {",
          `  if (cmd === ${JSON.stringify(process.execPath)} && args?.[0] === "--version") return "oam 0.18.0\\n";`,
          `  if (cmd === ${JSON.stringify(pathOam)} && args?.[0] === "--version") return "oam 0.20.2\\n";`,
          "  return poseReal.call(this, cmd, args, opts);",
          "};",
          "poseSync();",
        ].join("\n"),
      )}`,
    ];
    const out = probe(
      `process.env.OAM_BIN = ${JSON.stringify(process.execPath)};
process.env.CADDY_MCP_RUNTIME = "";
process.env.HOME = ${JSON.stringify(mkTemp("caddy-mcp-rt-home-"))};
process.env.USERPROFILE = process.env.HOME;
process.env.LOCALAPPDATA = process.env.HOME;
process.env.PATH = ${JSON.stringify(pathDir)};
process.env.PATHEXT = ".EXE";
let out;
try { out = findOam({ require: true, min: [0, 20, 2] }); } catch (e) { out = { error: String(e?.message ?? e) }; }
process.stdout.write(JSON.stringify(out));`,
      pose,
    );
    expect(out).toEqual({ cmd: pathOam, version: "oam 0.20.2", fromBuildTree: false });
  });

  it("is what the binary build asks for, with the floor read from the launcher", () => {
    const build = readFileSync(join(REPO_ROOT, "scripts", "build-binary-oam.mjs"), "utf-8");
    expect(build).toMatch(/findOam\(\{ require: true, min: readFloor\(repoRoot\) \}\)/);
    expect(build).toMatch(/import \{ readFloor \} from "\.\/check-oam-floor\.mjs";/);
    // And the typecheck does not ask for a floor.
    const typecheck = readFileSync(join(REPO_ROOT, "scripts", "typecheck.mjs"), "utf-8");
    expect(typecheck).toMatch(/findOam\(\)/);
  });
});

/**
 * A wedged oam on PATH must not hang `npm run typecheck` or the binary build:
 * the probe is bounded like the launcher's. Extracted from the real source (as
 * launcher.test.ts does for runtimePlan) rather than timed with a sleeping
 * binary -- a shell-sleep fixture is POSIX-only and would not run on Windows,
 * and a fake that cannot be spawned returns null without exercising the bound.
 */
describe("scripts/runtime.mjs: the oam probe is bounded", () => {
  const SOURCE = readFileSync(RUNTIME, "utf-8");

  it("passes a timeout to the oam --version probe", () => {
    const probeFn = SOURCE.match(/export function findOam\([^)]*\) \{[\s\S]*?\n\}/)?.[0];
    expect(probeFn, "could not extract findOam() from scripts/runtime.mjs").toBeDefined();
    const call = probeFn?.match(/execFileSync\([\s\S]*?\);/)?.[0];
    expect(call, "findOam has no execFileSync call").toBeDefined();
    expect(call).toMatch(/timeout:\s*VERSION_PROBE_TIMEOUT_MS/);
  });

  it("defines that bound as a positive number of milliseconds", () => {
    const m = SOURCE.match(/const VERSION_PROBE_TIMEOUT_MS = ([\d_]+);/);
    expect(m, "VERSION_PROBE_TIMEOUT_MS is not defined").not.toBeNull();
    const ms = Number((m?.[1] ?? "").replace(/_/g, ""));
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(60_000);
  });
});

/**
 * $OAM_INSTALL_DIR is where the installer was told to put oam, and the launcher
 * (bin/caddy-mcp.mjs discoverOamPaths) checks it before the default install
 * locations. findOam must agree, or `npm run typecheck` and the binary build
 * pick a different oam than the one the launcher serves on.
 */
describe("scripts/runtime.mjs: OAM_INSTALL_DIR", () => {
  const exe = process.platform === "win32" ? "oam.exe" : "oam";

  /**
   * A preload posing each placeholder path as oam: `answers` maps the path to
   * the version its --version probe reports. Nothing is really executed.
   */
  function poseAll(answers: Record<string, string>): string[] {
    const lines = Object.entries(answers).map(
      ([p, v]) =>
        `  if (cmd === ${JSON.stringify(p)} && args?.[0] === "--version") return ${JSON.stringify(`oam ${v}\n`)};`,
    );
    return [
      "--import",
      `data:text/javascript,${encodeURIComponent(
        [
          'import poseCp from "node:child_process";',
          'import { syncBuiltinESMExports as poseSync } from "node:module";',
          "const poseReal = poseCp.execFileSync;",
          "poseCp.execFileSync = function (cmd, args, opts) {",
          ...lines,
          "  return poseReal.call(this, cmd, args, opts);",
          "};",
          "poseSync();",
        ].join("\n"),
      )}`,
    ];
  }

  function placeholder(dir: string): string {
    mkdirSync(dir, { recursive: true });
    const p = join(dir, exe);
    writeFileSync(p, "");
    return p;
  }

  /** No OAM_BIN; HOME and LOCALAPPDATA are `home`; PATH is an empty dir. */
  function probeInstall(installDir: string | undefined, home: string, pose: string[]): unknown {
    const setInstall =
      installDir === undefined
        ? "delete process.env.OAM_INSTALL_DIR;"
        : `process.env.OAM_INSTALL_DIR = ${JSON.stringify(installDir)};`;
    return probe(
      `delete process.env.OAM_BIN;
process.env.CADDY_MCP_RUNTIME = "";
${setInstall}
process.env.HOME = ${JSON.stringify(home)};
process.env.USERPROFILE = process.env.HOME;
process.env.LOCALAPPDATA = process.env.HOME;
process.env.PATH = ${JSON.stringify(mkTemp("caddy-mcp-rt-emptypath-"))};
let out;
try { out = findOam(); } catch (e) { out = { error: String(e?.message ?? e) }; }
process.stdout.write(JSON.stringify(out));`,
      pose,
    );
  }

  it("finds an oam that lives only in $OAM_INSTALL_DIR", () => {
    const installDir = mkTemp("caddy-mcp-rt-install-");
    const oam = placeholder(installDir);
    const out = probeInstall(installDir, mkTemp("caddy-mcp-rt-home-"), poseAll({ [oam]: "0.22.0" }));
    expect(out).toEqual({ cmd: oam, version: "oam 0.22.0", fromBuildTree: false });
  });

  it("prefers $OAM_INSTALL_DIR over ~/.oam/bin, as the launcher does", () => {
    const home = mkTemp("caddy-mcp-rt-home-");
    const homeOam = placeholder(join(home, ".oam", "bin"));
    const installDir = mkTemp("caddy-mcp-rt-install-");
    const installOam = placeholder(installDir);
    const out = probeInstall(installDir, home, poseAll({ [homeOam]: "0.21.0", [installOam]: "0.22.0" }));
    expect(out).toEqual({ cmd: installOam, version: "oam 0.22.0", fromBuildTree: false });
  });

  it("uses ~/.oam/bin when $OAM_INSTALL_DIR is unset (guards the case above)", () => {
    const home = mkTemp("caddy-mcp-rt-home-");
    const homeOam = placeholder(join(home, ".oam", "bin"));
    const out = probeInstall(undefined, home, poseAll({ [homeOam]: "0.21.0" }));
    expect(out).toEqual({ cmd: homeOam, version: "oam 0.21.0", fromBuildTree: false });
  });
});

describe("scripts/runtime.mjs: pure helpers", () => {
  type Oam = { cmd: string; version: string; fromBuildTree: boolean };
  let isBuildTreeBinary: (p: string) => boolean;
  let describeRuntime: (oam: Oam | null) => string;

  beforeAll(async () => {
    // A computed specifier keeps tsc from resolving the untyped .mjs.
    const mod = (await import(pathToFileURL(RUNTIME).href)) as {
      isBuildTreeBinary: typeof isBuildTreeBinary;
      describeRuntime: typeof describeRuntime;
    };
    isBuildTreeBinary = mod.isBuildTreeBinary;
    describeRuntime = mod.describeRuntime;
  });

  it("isBuildTreeBinary flags cargo's target/release and target/debug", () => {
    expect(isBuildTreeBinary(join("/src", "oam", "target", "release", "oam"))).toBe(true);
    expect(isBuildTreeBinary(join("/src", "oam", "target", "debug", "oam"))).toBe(true);
  });

  it("isBuildTreeBinary ignores case (Windows paths)", () => {
    expect(isBuildTreeBinary(join("C:", "src", "oam", "Target", "Release", "oam.exe"))).toBe(true);
  });

  it("isBuildTreeBinary does not flag installed copies or look-alike directories", () => {
    expect(isBuildTreeBinary(join("/home", "u", ".oam", "bin", "oam"))).toBe(false);
    expect(isBuildTreeBinary(join("/src", "targets", "release", "oam"))).toBe(false);
    expect(isBuildTreeBinary(join("/src", "target", "releases", "oam"))).toBe(false);
  });

  it("describeRuntime names the Node fallback when no oam was found", () => {
    const line = describeRuntime(null);
    expect(line).toContain(`node ${process.version}`);
    expect(line).toContain("oam not found");
  });

  it("describeRuntime names the oam and the escape hatch, with no warning for an installed copy", () => {
    const line = describeRuntime({ cmd: "/home/u/.oam/bin/oam", version: "oam 0.22.0", fromBuildTree: false });
    expect(line).toContain("runtime: oam 0.22.0 (/home/u/.oam/bin/oam)");
    expect(line).toContain("CADDY_MCP_RUNTIME=node");
    expect(line).not.toContain("WARNING");
  });

  it("describeRuntime warns against timing a build-tree oam", () => {
    const line = describeRuntime({ cmd: "/src/oam/target/release/oam", version: "oam 0.22.0", fromBuildTree: true });
    expect(line).toContain("WARNING");
    expect(line).toMatch(/do NOT\s+take timings/);
  });
});

/**
 * allowStaleOam (scripts/check-oam-floor.mjs) is release.sh's deliberate way past
 * a stale oam floor. It reads like the launcher's opt-ins: trimmed, 1 or true in
 * any case; anything else fails closed and says so.
 */
describe("scripts/check-oam-floor.mjs: allowStaleOam", () => {
  let allowStaleOam: () => boolean;
  const saved = process.env.CADDY_MCP_ALLOW_STALE_OAM;

  beforeAll(async () => {
    // Importing does not run the check: main() runs only when invoked directly.
    const mod = (await import(pathToFileURL(join(REPO_ROOT, "scripts", "check-oam-floor.mjs")).href)) as {
      allowStaleOam: typeof allowStaleOam;
    };
    allowStaleOam = mod.allowStaleOam;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CADDY_MCP_ALLOW_STALE_OAM;
    else process.env.CADDY_MCP_ALLOW_STALE_OAM = saved;
    vi.restoreAllMocks();
  });

  function check(value: string | undefined): { allowed: boolean; logged: string } {
    if (value === undefined) delete process.env.CADDY_MCP_ALLOW_STALE_OAM;
    else process.env.CADDY_MCP_ALLOW_STALE_OAM = value;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const allowed = allowStaleOam();
    const logged = err.mock.calls.map((c) => c.join(" ")).join("\n");
    err.mockRestore();
    return { allowed, logged };
  }

  it.each(["1", "true", "TRUE", "True", " 1 ", "true "])("overrides for %j", (v) => {
    expect(check(v)).toEqual({ allowed: true, logged: "" });
  });

  it("does not override, and stays quiet, when unset or blank", () => {
    expect(check(undefined)).toEqual({ allowed: false, logged: "" });
    expect(check("")).toEqual({ allowed: false, logged: "" });
    expect(check("   ")).toEqual({ allowed: false, logged: "" });
  });

  it.each(["yes", "0", "false", "on", "11"])("fails closed for %j, and says it is not overriding", (v) => {
    const r = check(v);
    expect(r.allowed).toBe(false);
    expect(r.logged).toContain("not overriding");
  });
});
