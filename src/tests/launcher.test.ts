import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, describe, expect, it } from "vitest";
import { DIST_CLI, REPO_ROOT, repoBuiltCliSkipReason } from "./helpers/built-cli.js";

/**
 * Tests for bin/caddy-mcp.mjs -- the published `caddy-mcp` entry point.
 *
 * This is the most user-visible file in the package: every install runs it, and
 * a break here means "the server does not start" for everyone. `npm run lint`
 * covers `bin/` (alongside `src/` and `scripts/`), but lint only reads the
 * file: this suite is the one gate that RUNS it. Before it existed, a 200-line
 * change to the launcher landed with no automated coverage at all.
 *
 * `OAM_BIN` is the seam that makes this testable without installing oam: the
 * launcher uses the override, before any discovery, once it answers
 * `--version` with oam's own banner (`oam x.y.z`) at or above the floor, so a
 * stand-in can play the runtime and behave however a case needs. Most cases
 * use a data file the `--import` preload interprets (see FAKE_OAM_PRELOAD), so
 * they run on Windows too; only the signal cases still need a bash script.
 */
const LAUNCHER = join(REPO_ROOT, "bin", "caddy-mcp.mjs");
const MISSING_OAM = join(REPO_ROOT, "does-not-exist-oam-binary");

const isWin = process.platform === "win32";

/**
 * Every temp dir this file makes, removed in afterAll -- the suite used to
 * leave a handful of `caddy-mcp-launcher-*` / `caddy-mcp-fake-*` dirs in
 * %TEMP% on every run. Same shape as runtime.test.ts.
 */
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
 * Why the cases that run the launcher for real cannot run, or undefined. The
 * launcher's node path imports dist/index.js, so they need a build -- and, as
 * in server.test.ts, one no older than src/: against a stale dist they would
 * exercise old server code. Shared helper, so the two suites gate alike.
 */
const BUILT_CLI_SKIP = repoBuiltCliSkipReason();
if (BUILT_CLI_SKIP) console.warn(`[launcher.test] skipping the built-CLI tests: ${BUILT_CLI_SKIP}`);
const needsBuild = BUILT_CLI_SKIP !== undefined;

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  ms: number;
}

/**
 * Run the launcher to completion. `onStderr` can fire a signal once the child
 * announces itself -- signalling before the child is up would test the wrong
 * thing.
 *
 * An `undefined` value REMOVES a variable. The child's env starts from
 * process.env, and Node's spawn skips keys whose value is undefined, so this is
 * how a case asserts "genuinely unset" instead of inheriting whatever the
 * machine running the suite happens to export.
 *
 * An override replaces the inherited key whatever its case. Windows env names
 * are case-insensitive but a spread of process.env keeps their spelling
 * (`Path`), so a plain `{ ...process.env, PATH }` would hand the child BOTH
 * keys and leave which one wins to the platform.
 *
 * `nodeArgs` go to the Node running the launcher, BEFORE the launcher path --
 * the slot a `--import` preload has to occupy.
 */
function runLauncher(
  args: string[],
  env: Record<string, string | undefined>,
  onStderr?: (chunk: string, child: ReturnType<typeof spawn>) => void,
  nodeArgs: string[] = [],
): Promise<RunResult> {
  const merged: Record<string, string | undefined> = { ...process.env };
  for (const key of Object.keys(env)) {
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === key.toLowerCase()) delete merged[existing];
    }
  }
  Object.assign(merged, env);
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [...nodeArgs, LAUNCHER, ...args], {
      env: merged,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      const s = String(d);
      stderr += s;
      onStderr?.(s, child);
    });
    // "exit", not "close". `close` waits for every writer on the inherited
    // stdio to let go, and the launcher passes stdio:"inherit" to its child --
    // so a grandchild that outlives the child (a shell's `sleep`, say) holds
    // the pipe open and `close` never fires, hanging the test on a launcher
    // that already exited correctly. Drain briefly so trailing output written
    // just before exit is still captured.
    child.on("exit", (code, signal) => {
      const ms = Date.now() - started;
      setTimeout(() => resolve({ code, signal, stdout, stderr, ms }), 150);
    });
  });
}

/**
 * An environment with no oam anywhere discovery looks: HOME, USERPROFILE and
 * LOCALAPPDATA point at a fresh empty directory, so the installed locations are
 * empty, and PATH holds only the directory of the Node running this test. Keeps
 * a real oam on the developer's box out of reach -- discovery now asks every
 * binary it can see, so an OAM_BIN that is passed over no longer shields a case
 * from one. The launcher's own variables are cleared too, and so is
 * CADDY_ADMIN_URL, which sandboxFlags() reads; `extra` wins.
 */
function isolated(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const empty = mkTemp("caddy-mcp-launcher-home-");
  return {
    PATH: dirname(process.execPath),
    HOME: empty,
    USERPROFILE: empty,
    LOCALAPPDATA: empty,
    OAM_BIN: undefined,
    CADDY_MCP_RUNTIME: undefined,
    CADDY_MCP_SANDBOX: undefined,
    CADDY_ADMIN_URL: undefined,
    ...extra,
  };
}

describe.skipIf(needsBuild)("launcher: runtime selection", () => {
  it("CADDY_MCP_RUNTIME=node runs the server in-process and reports the version", async () => {
    const res = await runLauncher(["--version"], { CADDY_MCP_RUNTIME: "node" });
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout.trim()).toMatch(/^caddy-mcp \d+\.\d+\.\d+/);
  }, 30000);

  it("trims CADDY_MCP_RUNTIME, so 'node ' still means node", async () => {
    // cmd.exe's `set CADDY_MCP_RUNTIME=node && ...` exports "node ". Read as
    // `auto`, it would go looking for oam -- and the missing OAM_BIN below would
    // be reported. Read as `node`, discovery never runs.
    const res = await runLauncher(["--version"], isolated({ CADDY_MCP_RUNTIME: "node ", OAM_BIN: MISSING_OAM }));
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout.trim()).toMatch(/^caddy-mcp \d+\.\d+\.\d+/);
    expect(res.stderr).not.toContain("OAM_BIN");
  }, 30000);

  it("auto names an OAM_BIN that points at nothing, then falls back to Node", async () => {
    // A bad override must not be fatal in auto mode, or a stale OAM_BIN in a
    // host config would break every launch. It must not be SILENT either: a
    // typo in OAM_BIN used to mean Node with no hint why.
    const res = await runLauncher(["--version"], isolated({ CADDY_MCP_RUNTIME: "auto", OAM_BIN: MISSING_OAM }));
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout.trim()).toMatch(/^caddy-mcp \d+\.\d+\.\d+/);
    expect(res.stderr).toMatch(/^caddy-mcp: OAM_BIN=.*does not exist; using Node instead\.$/m);
  }, 30000);

  it("CADDY_MCP_RUNTIME=oam fails loudly when no oam binary exists", async () => {
    // The counterpart: explicitly demanding oam is a real misconfiguration, so
    // it must exit non-zero rather than quietly running a different runtime
    // than the operator asked for.
    const res = await runLauncher(["--version"], isolated({ CADDY_MCP_RUNTIME: "oam", OAM_BIN: MISSING_OAM }));
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("no usable oam (0.29.0 or newer) was found");
    expect(res.stderr).toContain("does not exist");
    // The remedy names the cause that was seen: a wrong OAM_BIN, not an install.
    expect(res.stderr).toContain("Point OAM_BIN at an existing oam binary, or unset it.");
    expect(res.stderr).not.toContain("self-update");
    // This diagnostic precedes process.exit and is written synchronously. If
    // that ever regressed to an async write, the exit would truncate it away.
    expect(res.stderr).toContain("CADDY_MCP_RUNTIME=node");
  }, 30000);

  it("notes, once, a sandbox net grant left open by a CADDY_ADMIN_URL with no host", async () => {
    // "localhost:2019" parses with "localhost:" as its scheme and an empty
    // hostname, so the grant stays the bare --allow-net (every host).
    //
    // "Once" needs the path that reads sandboxFlags() TWICE -- the plan, then the
    // spawn argv -- which takes a chosen oam. Cross-platform without a bash
    // fake: the preload makes OAM_BIN (the real Node) answer the version probe
    // as oam 0.29.0, and makes the spawn itself fail, so the launcher falls back
    // and serves in-process.
    const preload = [
      'import childProcess from "node:child_process";',
      'import { syncBuiltinESMExports } from "node:module";',
      "const realExecFileSync = childProcess.execFileSync;",
      "const realSpawn = childProcess.spawn;",
      "childProcess.execFileSync = function (cmd, args, opts) {",
      '  if (cmd === process.env.OAM_BIN && args?.[0] === "--version") return "oam 0.29.0\\n";',
      "  return realExecFileSync.call(this, cmd, args, opts);",
      "};",
      "childProcess.spawn = function (cmd, args, opts) {",
      '  return realSpawn.call(this, cmd + ".does-not-exist", args, opts);',
      "};",
      "syncBuiltinESMExports();",
    ].join("\n");
    const res = await runLauncher(
      ["--version"],
      isolated({ CADDY_MCP_SANDBOX: "1", OAM_BIN: process.execPath, CADDY_ADMIN_URL: "localhost:2019" }),
      undefined,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`],
    );
    // The spawn really was attempted, so sandboxFlags() ran for the argv too.
    expect(res.stderr).toMatch(/^caddy-mcp: failed to launch oam at /m);
    expect(res.code, res.stderr).toBe(0);
    expect(
      res.stderr.match(
        /^caddy-mcp: CADDY_ADMIN_URL="localhost:2019" names no host, so the sandbox grants network access to EVERY host; write it as http:\/\/host:port/gm,
      ),
    ).toHaveLength(1);
  }, 45000);

  it("says nothing about the net grant when CADDY_ADMIN_URL names a host", async () => {
    const res = await runLauncher(
      ["--version"],
      isolated({ CADDY_MCP_SANDBOX: "1", OAM_BIN: MISSING_OAM, CADDY_ADMIN_URL: "http://localhost:2019" }),
    );
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).not.toContain("names no host");
  }, 30000);

  it("says nothing about the sandbox under CADDY_MCP_RUNTIME=node, which has none", async () => {
    // Node mode never spawns oam, so the grant list is never built. It used to
    // be built anyway (for the plan) and warned about a sandbox that could not
    // exist: an open net grant for a schemeless CADDY_ADMIN_URL, or an invalid
    // CADDY_MCP_SANDBOX value.
    for (const sandbox of ["1", "yes"]) {
      const res = await runLauncher(
        ["--version"],
        isolated({ CADDY_MCP_RUNTIME: "node", CADDY_MCP_SANDBOX: sandbox, CADDY_ADMIN_URL: "localhost:2019" }),
      );
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout.trim()).toMatch(/^caddy-mcp \d+\.\d+\.\d+/);
      expect(res.stderr, `CADDY_MCP_SANDBOX=${sandbox}`).not.toContain("names no host");
      expect(res.stderr, `CADDY_MCP_SANDBOX=${sandbox}`).not.toContain("WITHOUT the sandbox");
    }
  }, 45000);

  it("reports a missing dist/index.js on the primary in-process path through the launcher's own reporter", async () => {
    // A copy of the launcher with no dist/ beside it: the in-process import()
    // rejects, and unreported at ESM top level that is a raw ERR_MODULE_NOT_FOUND
    // stack trace instead of one caddy-mcp line.
    const root = mkTemp("caddy-mcp-launcher-nodist-");
    mkdirSync(join(root, "bin"));
    const copy = join(root, "bin", "caddy-mcp.mjs");
    writeFileSync(copy, readFileSync(LAUNCHER));
    const res = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [copy, "--version"], {
        env: { ...process.env, CADDY_MCP_RUNTIME: "node" },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr?.on("data", (d) => {
        stderr += String(d);
      });
      child.on("close", (code) => resolve({ code, stderr }));
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/^caddy-mcp: failed to start the server \(/m);
    expect(res.stderr).not.toMatch(/^\s+at /m);
  }, 30000);

  it("speaks MCP over stdio through the launcher", async () => {
    // The assertion the version cases cannot make: the published entry point
    // yields a working MCP server, not just a version string.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [LAUNCHER],
      env: { ...process.env, CADDY_MCP_RUNTIME: "node" } as Record<string, string>,
    });
    const client = new Client({ name: "launcher-smoke", version: "0.0.0" }, { capabilities: {} });
    try {
      await client.connect(transport);
      expect(client.getServerVersion()?.name).toBe("caddy-mcp");
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  }, 30000);
});

type Plan = "in-process" | "discover" | "handoff-node";
type RuntimePlan = (ctx: { mode: string; hostOam: string | undefined; sandbox: boolean }) => Plan;
type Candidate = { path: string; version: number[] | null };
type PickNewest = (candidates: Candidate[]) => Candidate | null;

/** Pull named declarations out of the launcher source, loudly. */
function extract(patterns: RegExp[]): string {
  const source = readFileSync(LAUNCHER, "utf-8");
  return patterns
    .map((pattern) => {
      const match = source.match(pattern);
      if (!match) throw new Error(`could not extract ${pattern} from bin/caddy-mcp.mjs -- renamed or reformatted?`);
      return match[0];
    })
    .join("\n");
}

const OAM_MIN_DECL = /const OAM_MIN = \[[^\]]*\];/;
const ATLEAST_DECL = /function atLeast\(v, min\) \{[\s\S]*?\n\}/;

/**
 * Evaluate the REAL `runtimePlan` source, together with the declarations it
 * closes over, without importing the launcher.
 *
 * Why not import it: the launcher's module body resolves a runtime at import
 * time and either spawns oam or imports the server, so importing it from a
 * test would launch a server. Making it importable would mean gating that body
 * behind an entry-point check -- a behaviour change to a shipped runtime
 * artifact whose failure mode (the guard reads false under an npm shim, and the
 * launcher silently does nothing) is worse than the gap this closes. This is
 * the same idiom tailscale-mcp's launcher test uses.
 *
 * Extracting the text exercises the shipped logic rather than a copy that can
 * drift, and a failed extraction is a loud assertion, not a silent skip.
 */
function loadRuntimePlan(): RuntimePlan {
  const pieces = extract([
    OAM_MIN_DECL,
    /function parseVersion\(text\) \{[\s\S]*?\n\}/,
    ATLEAST_DECL,
    /function runtimePlan\(\{ mode, hostOam, sandbox \}\) \{[\s\S]*?\n\}/,
  ]);
  return new Function(`${pieces}\nreturn runtimePlan;`)() as RuntimePlan;
}

/** The REAL `pickNewest`, extracted the same way, with the floor it closes over. */
function loadPickNewest(): { pickNewest: PickNewest; floor: number[] } {
  const pieces = extract([OAM_MIN_DECL, ATLEAST_DECL, /function pickNewest\(candidates\) \{[\s\S]*?\n\}/]);
  return new Function(`${pieces}\nreturn { pickNewest, floor: OAM_MIN };`)() as {
    pickNewest: PickNewest;
    floor: number[];
  };
}

// Pure logic over the launcher's source text: no build needed, so no skipIf.
describe("launcher: runtimePlan()", () => {
  const runtimePlan = loadRuntimePlan();

  it("serves in-process when already hosted on an oam at or above the floor", () => {
    // The bug this exists for: a host that launches `oam run bin/caddy-mcp.mjs`
    // got a SECOND oam, because the launcher discovered and spawned one without
    // asking what it was already running on. `auto` and `oam` both have to take
    // the shortcut -- `oam` demands oam, and the host already is one.
    //
    // 0.29.0 pins the floor as inclusive (it IS the supported release), and
    // 0.100.0 pins a numeric compare: it sorts BEFORE 0.29.0 as a string, so a
    // compare over the raw text would treat a newer oam as too old.
    // 0.29.0-dev truncates to [0,29,0] in parseVersion and clears the floor;
    // ssh-mcp ranks prereleases below the floor, these launchers do not.
    for (const mode of ["auto", "oam"]) {
      for (const hostOam of ["0.29.0-dev", "0.29.0", "0.30.0", "0.100.0", "1.0.0", "0.30.0-dev"]) {
        expect(runtimePlan({ mode, hostOam, sandbox: false }), `mode=${mode} hostOam=${hostOam}`).toBe("in-process");
      }
    }
  });

  it("keeps spawning a fresh oam when the sandbox is requested, even on oam", () => {
    // `--permission` is a process-level flag: only a FRESH oam can apply it.
    // Serving in-process here would silently drop the sandbox the user asked
    // for -- a security downgrade that no other symptom would reveal.
    for (const mode of ["auto", "oam"]) {
      for (const hostOam of [undefined, "0.29.0", "1.0.0", "0.28.0", "0.9.0"]) {
        expect(runtimePlan({ mode, hostOam, sandbox: true }), `mode=${mode} hostOam=${hostOam}`).toBe("discover");
      }
    }
  });

  it("never serves in-process on a host oam below the floor", () => {
    // Below the floor the host must not serve. Serving there was the bug: an oam
    // older than 0.9.0 cannot even hand stdio to a child with 'inherit', and
    // anything older than the latest release is not what the server is verified
    // on. "discover" is where it looks for a newer oam, then hands off to Node.
    // 0.24.0, 0.23.1, 0.23.0, 0.22.0, 0.21.x, 0.20.x, 0.19.x, their -dev builds and
    // 0.18.x were the floor or above it once; since the move to 0.29.0 they are below it.
    for (const mode of ["auto", "oam"]) {
      for (const hostOam of [
        // 0.28.x is below the floor; 0.28.1 pins the patch-position compare (a
        // compare that only looked at major/minor would clear the floor).
        "0.28.1",
        "0.28.1-dev",
        "0.28.0",
        "0.28.0-dev",
        "0.27.1",
        "0.27.0",
        "0.26.1",
        "0.26.0",
        "0.25.0",
        "0.24.1",
        "0.24.1-dev",
        "0.24.0",
        "0.24.0-dev",
        "0.23.1",
        "0.23.1-dev",
        "0.23.0",
        "0.23.0-dev",
        "0.22.0",
        "0.21.1",
        "0.21.0",
        "0.21.0-dev",
        "0.20.2",
        "0.20.1",
        "0.20.0",
        "0.20.0-dev",
        "0.19.5",
        "0.19.4",
        "0.19.1",
        "0.19.0",
        "0.19.0-dev",
        "0.18.9",
        "0.18.0",
        "0.17.0",
        "0.15.2",
        "0.9.0",
        "0.8.2",
        "0.0.1",
      ]) {
        expect(runtimePlan({ mode, hostOam, sandbox: false }), `mode=${mode} hostOam=${hostOam}`).toBe("discover");
      }
    }
  });

  it("discovers as before on Node, where process.versions has no oam key", () => {
    // An unreadable value must not count as "new enough" either: that would
    // skip discovery on a host that never proved it is a supported oam.
    for (const mode of ["auto", "oam"]) {
      for (const hostOam of [undefined, "", "dev"]) {
        expect(runtimePlan({ mode, hostOam, sandbox: false }), `mode=${mode} hostOam=${hostOam}`).toBe("discover");
      }
    }
  });

  it("runs CADDY_MCP_RUNTIME=node on Node: in-process on a Node host, handed off from any oam host", () => {
    // The sandbox changes nothing here: node mode ignores it entirely.
    for (const sandbox of [false, true]) {
      expect(runtimePlan({ mode: "node", hostOam: undefined, sandbox }), `sandbox=${sandbox}`).toBe("in-process");
      for (const hostOam of ["0.8.2", "0.29.0", "1.0.0", "dev"]) {
        expect(runtimePlan({ mode: "node", hostOam, sandbox }), `hostOam=${hostOam} sandbox=${sandbox}`).toBe(
          "handoff-node",
        );
      }
    }
  });
});

describe("launcher: parseOptIn()", () => {
  const parseOptIn = new Function(
    `${extract([/function parseOptIn\(raw\) \{[\s\S]*?\n\}/])}\nreturn parseOptIn;`,
  )() as (raw: string | undefined) => "on" | "off" | "invalid";

  it("reads 1 and true, trimmed and in any case, as on", () => {
    // "1 " is what cmd.exe's `set CADDY_MCP_SANDBOX=1 && ...` exports. The strict
    // `=== "1"` this replaced read it -- and "TRUE" -- as OFF, which for the
    // sandbox is fail-open.
    for (const raw of ["1", "1 ", " 1", "true", "TRUE", "True ", "\ttrue\n"]) {
      expect(parseOptIn(raw), JSON.stringify(raw)).toBe("on");
    }
  });

  it("reads unset and empty as off, and anything else as invalid (still off; the caller warns)", () => {
    for (const raw of [undefined, "", "   "]) expect(parseOptIn(raw), JSON.stringify(raw)).toBe("off");
    for (const raw of ["0", "yes", "on", "false", "11", "1 1"]) {
      expect(parseOptIn(raw), JSON.stringify(raw)).toBe("invalid");
    }
  });
});

describe("launcher: pickNewest()", () => {
  const { pickNewest, floor } = loadPickNewest();
  const at = (path: string, version: number[] | null): Candidate => ({ path, version });

  it("pins the floor to the latest oam release", () => {
    expect(floor).toEqual([0, 29, 0]);
  });

  it("takes the newest usable oam, not the first one found", () => {
    // The bug: discovery stopped at the first binary that existed, so an older
    // copy in an earlier location (the installed dir is searched before PATH)
    // hid a newer one later.
    const chosen = pickNewest([at("installed", [0, 29, 0]), at("path-a", [0, 30, 0]), at("path-b", [0, 29, 9])]);
    expect(chosen?.path).toBe("path-a");
  });

  it("compares numerically and keeps search order on a tie", () => {
    // Both above the floor, so the compare itself decides: "0.100.0" sorts
    // before "0.30.0" as text.
    expect(pickNewest([at("a", [0, 30, 0]), at("b", [0, 100, 0])])?.path).toBe("b");
    expect(pickNewest([at("first", [0, 29, 0]), at("second", [0, 29, 0])])?.path).toBe("first");
  });

  it("skips binaries below the floor or with no readable version", () => {
    expect(pickNewest([at("old", [0, 9, 0]), at("broken", null), at("good", [0, 29, 0])])?.path).toBe("good");
    expect(pickNewest([at("old", [0, 28, 0]), at("broken", null)])).toBeNull();
    expect(pickNewest([at("old", [0, 24, 0]), at("broken", null)])).toBeNull();
    expect(pickNewest([])).toBeNull();
  });
});

/**
 * Run the REAL bin under Node posing as oam, by preloading a
 * `process.versions.oam` key, or as plain Node when `hostOam` is undefined.
 *
 * The runtimePlan() cases above prove the decision; these prove the launcher
 * WIRES it -- that the call site actually reads `process.versions.oam` and the
 * sandbox grant list -- which no amount of testing runtimePlan in isolation
 * can. A real oam cannot be assumed on every box this suite runs on, and the
 * preload changes exactly the one fact the launcher branches on.
 *
 * OAM_BIN is pinned to the Node binary running this test, which makes the two
 * outcomes unmistakable without a real oam, and cross-platform where the bash
 * fakes below are not. In-process, `--version` reaches dist/index.js and
 * prints `caddy-mcp <version>` with exit 0. On the discovery path, OAM_BIN is
 * that pinned Node, the preload makes the launcher's `--version` probe of it
 * read "oam 0.29.0" (the real `node --version` has no oam banner and would be
 * passed over, see "launcher: a non-oam OAM_BIN"), and the launcher spawns
 * `node [flags] run <entry>` -- which has no `run` subcommand, prints no
 * version and exits non-zero. A usable OAM_BIN is taken before discovery runs,
 * so a real oam installed on the developer's box is never reached either.
 *
 * Every run also reports, at exit, what the LAUNCHER process's argv[1] ended up
 * as: runInProcess points it at dist/index.js, a handoff leaves it on the
 * launcher. That is the only way to tell "served in-process" from "handed off
 * to a child that printed the same version".
 *
 * CADDY_MCP_RUNTIME, CADDY_MCP_SANDBOX and CADDY_ADMIN_URL are REMOVED before `extraEnv`
 * applies, so a value exported by the developer's shell cannot change what is
 * being asserted.
 *
 * `extraPreload` is appended to the preload module, for a case that has to
 * change something else inside the launcher process before it runs.
 */
function runOnHost(
  hostOam: string | undefined,
  extraEnv: Record<string, string | undefined> = {},
  extraPreload = "",
): Promise<RunResult> {
  const exitMarker = `import { writeSync } from "node:fs"; process.on("exit", () => { try { writeSync(2, "LAUNCHER_ARGV1=" + process.argv[1] + "\\n"); } catch {} });`;
  const posing =
    hostOam === undefined
      ? ""
      : `Object.defineProperty(process.versions, "oam", { value: ${JSON.stringify(hostOam)}, enumerable: true });`;
  // The probe answers like oam only for this Node; every other execFileSync is real.
  const probe = [
    'import poseCp from "node:child_process";',
    'import { syncBuiltinESMExports as poseSync } from "node:module";',
    "const poseReal = poseCp.execFileSync;",
    "poseCp.execFileSync = function (cmd, args, opts) {",
    `  if (cmd === ${JSON.stringify(process.execPath)} && args?.[0] === "--version") return "oam 0.29.0\\n";`,
    "  return poseReal.call(this, cmd, args, opts);",
    "};",
    "poseSync();",
  ].join("\n");
  const preload = [
    "--import",
    `data:text/javascript,${encodeURIComponent(`${exitMarker}${posing}\n${probe}\n${extraPreload}`)}`,
  ];
  return runLauncher(
    ["--version"],
    {
      OAM_BIN: process.execPath,
      CADDY_MCP_RUNTIME: undefined,
      CADDY_MCP_SANDBOX: undefined,
      CADDY_ADMIN_URL: undefined,
      ...extraEnv,
    },
    undefined,
    preload,
  );
}

const IN_PROCESS_MARKER = /LAUNCHER_ARGV1=.*dist[\\/]index\.js/;
const HANDED_OFF_MARKER = /LAUNCHER_ARGV1=.*caddy-mcp\.mjs/;
const servedVersion = (run: RunResult) => run.code === 0 && /^caddy-mcp \d+\.\d+\.\d+/.test(run.stdout.trim());

// The in-process path imports dist/index.js, so it needs a build (and a fresh
// one), like the runtime-selection block above.
describe.skipIf(needsBuild)("launcher: on an oam host", () => {
  // Each case boots one to three Node processes (launcher, the `--version`
  // probe, the spawned child), which outruns the suite's 30s default on a
  // contended Windows box.
  const TIMEOUT_MS = 45000;

  it(
    "control: on plain Node the launcher still discovers and spawns",
    async () => {
      // Without this, the in-process cases below would also pass for a launcher
      // that ALWAYS runs in-process and never uses oam at all.
      const run = await runOnHost(undefined);
      expect(servedVersion(run), `expected a spawn, got ${JSON.stringify(run)}`).toBe(false);
      expect(run.code).not.toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "serves in-process instead of spawning a nested oam",
    async () => {
      const envs: Record<string, string>[] = [{}, { CADDY_MCP_RUNTIME: "oam" }];
      for (const extraEnv of envs) {
        const run = await runOnHost("0.29.0", extraEnv);
        expect(servedVersion(run), `${JSON.stringify(extraEnv)} -> ${JSON.stringify(run)}`).toBe(true);
        expect(run.stderr).toMatch(IN_PROCESS_MARKER);
      }
    },
    TIMEOUT_MS,
  );

  it(
    "still spawns under CADDY_MCP_SANDBOX=1, so --permission is not dropped",
    async () => {
      const run = await runOnHost("0.29.0", { CADDY_MCP_SANDBOX: "1" });
      expect(servedVersion(run), `the sandbox must force a spawn, got ${JSON.stringify(run)}`).toBe(false);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toMatch(HANDED_OFF_MARKER);
      // A spawned child failing, not the launcher diagnosing: every launcher
      // message starts with `caddy-mcp: `.
      expect(run.stderr).not.toMatch(/^caddy-mcp: /m);
    },
    TIMEOUT_MS,
  );

  it(
    "still discovers when the host oam is below the floor",
    async () => {
      // 0.28.0: the release just below the floor.
      const run = await runOnHost("0.28.0");
      expect(servedVersion(run), `a below-floor host must not shortcut, got ${JSON.stringify(run)}`).toBe(false);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toMatch(HANDED_OFF_MARKER);
      expect(run.stderr).not.toMatch(/^caddy-mcp: /m);
    },
    TIMEOUT_MS,
  );
});

/**
 * Nothing usable to spawn. The launcher must still serve -- on the right
 * runtime -- or refuse loudly, and never serve on an oam below the floor.
 */
describe.skipIf(needsBuild)("launcher: with no usable oam", () => {
  const TIMEOUT_MS = 45000;

  it(
    "hands a below-floor oam host off to Node rather than serving on it",
    async () => {
      const run = await runOnHost("0.9.0", isolated({ OAM_BIN: MISSING_OAM }));
      expect(servedVersion(run), JSON.stringify(run)).toBe(true);
      expect(run.stderr).toMatch(
        /this process is oam 0\.9\.0, older than 0\.29\.0, and no newer oam was found; running on .*node/,
      );
      // Served by the child, not in the launcher process.
      expect(run.stderr).toMatch(HANDED_OFF_MARKER);
    },
    TIMEOUT_MS,
  );

  it(
    "refuses to serve on a below-floor oam host when there is no Node either",
    async () => {
      const noNode = mkTemp("caddy-mcp-launcher-nopath-");
      const run = await runOnHost("0.9.0", isolated({ PATH: noNode, OAM_BIN: MISSING_OAM }));
      expect(run.code, JSON.stringify(run)).toBe(1);
      expect(run.stdout.trim(), "nothing may be served").toBe("");
      expect(run.stderr).toMatch(/no Node was found on PATH/);
    },
    TIMEOUT_MS,
  );

  it(
    "names the right remedy when CADDY_MCP_RUNTIME=node finds no Node on a current oam host",
    async () => {
      // The host oam is at the floor, so there is no "older than" reason to
      // lead with and `oam self-update` would fix nothing: the message must
      // still be a sentence, and must point at Node or the variable.
      const noNode = mkTemp("caddy-mcp-launcher-nopath-");
      const run = await runOnHost(
        "0.29.0",
        isolated({ PATH: noNode, CADDY_MCP_RUNTIME: "node", OAM_BIN: MISSING_OAM }),
      );
      expect(run.code, JSON.stringify(run)).toBe(1);
      expect(run.stdout.trim(), "nothing may be served").toBe("");
      expect(run.stderr).toMatch(/^caddy-mcp: CADDY_MCP_RUNTIME=node, but no Node was found on PATH/m);
      expect(run.stderr).toMatch(/Install Node, or unset CADDY_MCP_RUNTIME to serve on this oam \(0\.29\.0\)/);
      expect(run.stderr).not.toContain("caddy-mcp: ,");
      expect(run.stderr).not.toContain("self-update");
    },
    TIMEOUT_MS,
  );

  it(
    "strips oam's permission flags from NODE_OPTIONS before handing off to Node",
    async () => {
      // oam 0.18.0 reads --permission / --allow-* from NODE_OPTIONS and appends
      // its own to every child's, and Node refuses an oam-only flag there
      // outright: `NODE_OPTIONS=--allow-net node` exits 9 before any script
      // runs. Set inside the launcher process (the preload), not in the env the
      // test spawns it with, because the Node running the LAUNCHER here would
      // refuse it the same way. --no-warnings is a Node flag and must survive.
      const run = await runOnHost(
        "0.29.0",
        isolated({ CADDY_MCP_RUNTIME: "node", OAM_BIN: MISSING_OAM }),
        `process.env.NODE_OPTIONS = "--permission --allow-net=localhost:2019 --allow-fs-read=/tmp --no-warnings";`,
      );
      expect(servedVersion(run), JSON.stringify(run)).toBe(true);
      expect(run.stderr).toMatch(HANDED_OFF_MARKER);
      expect(run.stderr).not.toContain("is not allowed in NODE_OPTIONS");
    },
    TIMEOUT_MS,
  );

  it(
    "hands CADDY_MCP_RUNTIME=node off to Node even on a supported oam host, sandbox or not",
    async () => {
      for (const sandbox of [undefined, "1"]) {
        const run = await runOnHost("0.29.0", isolated({ CADDY_MCP_RUNTIME: "node", CADDY_MCP_SANDBOX: sandbox }));
        expect(servedVersion(run), `sandbox=${sandbox} -> ${JSON.stringify(run)}`).toBe(true);
        expect(run.stderr).toMatch(HANDED_OFF_MARKER);
      }
    },
    TIMEOUT_MS,
  );

  it(
    "serves a sandbox miss on a supported oam host in-process, and says where",
    async () => {
      // This repo's one departure from "else Node": the sandbox is the only
      // reason a supported oam host spawns at all, and the host IS a supported
      // oam, so a miss serves on it -- unsandboxed, as the header documents --
      // rather than moving to Node.
      const run = await runOnHost("0.29.0", isolated({ CADDY_MCP_SANDBOX: "1", OAM_BIN: MISSING_OAM }));
      expect(servedVersion(run), JSON.stringify(run)).toBe(true);
      expect(run.stderr).toMatch(IN_PROCESS_MARKER);
      expect(run.stderr).toMatch(
        /^caddy-mcp: OAM_BIN=.*does not exist; serving in this process \(oam 0\.29\.0\) instead\.$/m,
      );
    },
    TIMEOUT_MS,
  );

  it(
    "hands a sandbox miss on a below-floor oam host off to Node, never serving on it",
    async () => {
      const run = await runOnHost("0.9.0", isolated({ CADDY_MCP_SANDBOX: "1", OAM_BIN: MISSING_OAM }));
      expect(servedVersion(run), JSON.stringify(run)).toBe(true);
      expect(run.stderr).toMatch(HANDED_OFF_MARKER);
      expect(run.stderr).toMatch(/does not exist; using Node instead\./);
    },
    TIMEOUT_MS,
  );

  it(
    "refuses a sandbox miss under CADDY_MCP_RUNTIME=oam, even on a supported oam host",
    async () => {
      const run = await runOnHost(
        "0.29.0",
        isolated({ CADDY_MCP_SANDBOX: "1", CADDY_MCP_RUNTIME: "oam", OAM_BIN: MISSING_OAM }),
      );
      expect(run.code, JSON.stringify(run)).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("no usable oam (0.29.0 or newer) was found");
    },
    TIMEOUT_MS,
  );
});

/**
 * An OAM_BIN that runs and prints a version but is not oam (here: the real
 * Node, `v22.x.y`). The probe needs oam's own banner, so it is passed over like
 * an unreadable one instead of clearing the floor and being spawned as
 * `<node> [flags] run dist/index.js`, which dies with MODULE_NOT_FOUND and no
 * fallback because the spawn itself succeeded. Cross-platform: no bash fake.
 */
describe.skipIf(needsBuild)("launcher: a non-oam OAM_BIN", () => {
  it("auto passes it over, says so, and serves on Node", async () => {
    const res = await runLauncher(["--version"], isolated({ OAM_BIN: process.execPath }));
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout.trim()).toMatch(/^caddy-mcp \d+\.\d+\.\d+/);
    expect(res.stderr).toMatch(
      /^caddy-mcp: OAM_BIN=.* could not be run, or did not report a version this launcher understands; using Node instead\.$/m,
    );
    expect(res.stderr).not.toContain("MODULE_NOT_FOUND");
  }, 30000);

  it("CADDY_MCP_RUNTIME=oam refuses it rather than spawning it", async () => {
    const res = await runLauncher(["--version"], isolated({ OAM_BIN: process.execPath, CADDY_MCP_RUNTIME: "oam" }));
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("no usable oam (0.29.0 or newer) was found");
    expect(res.stderr).toContain("Check that it is an executable oam binary for this platform.");
    expect(res.stderr).not.toContain("MODULE_NOT_FOUND");
  }, 30000);

  it("a below-floor oam host hands off to Node rather than spawning it", async () => {
    // The sandbox path spawns even on a supported host; a below-floor host
    // always discovers. Either way the non-oam OAM_BIN must not be the child.
    const run = await runLauncher(["--version"], isolated({ OAM_BIN: process.execPath }), undefined, [
      "--import",
      `data:text/javascript,${encodeURIComponent('Object.defineProperty(process.versions, "oam", { value: "0.9.0", enumerable: true });')}`,
    ]);
    expect(servedVersion(run), JSON.stringify(run)).toBe(true);
    expect(run.stderr).toMatch(/could not be run, or did not report a version this launcher understands/);
    expect(run.stderr).not.toContain("MODULE_NOT_FOUND");
  }, 45000);
});

/**
 * The chosen oam passed its `--version` probe and then could not be spawned
 * (deleted or replaced in between), on an oam host.
 *
 * An oam host pipes stdio and mirrors the child on 'close'. A failed spawn
 * emits 'error' and THEN 'close' with the negative errno, so a close handler
 * that does not wait for 'spawn' exits the launcher in the middle of the
 * fallback 'error' just started, and nothing serves. A Node host listens for
 * 'exit' instead, which a failed spawn never emits -- which is why the Node-host
 * "spawn failure fallback" block below could not catch this.
 *
 * The preload makes the FIRST spawn target a path that does not exist; any
 * later spawn (the Node handoff) runs normally. Cross-platform: no bash fake.
 */
describe.skipIf(needsBuild)("launcher: failed spawn on an oam host", () => {
  const TIMEOUT_MS = 45000;
  const FAIL_FIRST_SPAWN = [
    'import childProcess from "node:child_process";',
    'import { syncBuiltinESMExports } from "node:module";',
    "const realSpawn = childProcess.spawn;",
    "let failed = false;",
    "childProcess.spawn = function (cmd, args, opts) {",
    "  if (failed) return realSpawn.call(this, cmd, args, opts);",
    "  failed = true;",
    '  return realSpawn.call(this, cmd + ".does-not-exist", args, opts);',
    "};",
    "syncBuiltinESMExports();",
  ].join("\n");

  it(
    "still hands a below-floor host off to Node",
    async () => {
      const run = await runOnHost("0.9.0", isolated({ OAM_BIN: process.execPath }), FAIL_FIRST_SPAWN);
      expect(servedVersion(run), `the Node fallback must still serve, got ${JSON.stringify(run)}`).toBe(true);
      expect(run.stderr).toMatch(/^caddy-mcp: failed to launch oam at .*; using Node instead\.$/m);
      expect(run.stderr).toMatch(
        /this process is oam 0\.9\.0, older than 0\.29\.0, and no newer oam was found; running on /,
      );
      expect(run.stderr).toMatch(HANDED_OFF_MARKER);
    },
    TIMEOUT_MS,
  );

  it(
    "still serves a sandbox request in-process on a supported host",
    async () => {
      const run = await runOnHost(
        "0.29.0",
        isolated({ OAM_BIN: process.execPath, CADDY_MCP_SANDBOX: "1" }),
        FAIL_FIRST_SPAWN,
      );
      expect(servedVersion(run), `the in-process fallback must still serve, got ${JSON.stringify(run)}`).toBe(true);
      expect(run.stderr).toMatch(
        /^caddy-mcp: failed to launch oam at .*; serving in this process \(oam 0\.29\.0\) instead\.$/m,
      );
      expect(run.stderr).toMatch(IN_PROCESS_MARKER);
    },
    TIMEOUT_MS,
  );

  it(
    "exits 1 under CADDY_MCP_RUNTIME=oam instead of falling back",
    async () => {
      const run = await runOnHost(
        "0.9.0",
        isolated({ OAM_BIN: process.execPath, CADDY_MCP_RUNTIME: "oam" }),
        FAIL_FIRST_SPAWN,
      );
      expect(run.code, JSON.stringify(run)).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toMatch(/^caddy-mcp: failed to launch oam at /m);
      expect(run.stderr).not.toMatch(/running on /);
    },
    TIMEOUT_MS,
  );
});

/**
 * Stand-in oam binaries, cross-platform.
 *
 * A fake is a small DATA file -- a marker line plus JSON -- and the `--import`
 * preload below plays it inside the launcher process: the launcher's
 * `execFileSync(fake, ["--version"])` returns the file's `banner`, and its
 * `spawn(fake, argv)` writes `CHILD: <label>` and one `ARGV: <arg>` line per
 * argument to stderr and exits 0, standing in for an oam that ran and exited
 * cleanly. Every other execFileSync/spawn is the real one, so the Node handoff
 * and a spawn of a path that no longer exists behave exactly as they would.
 *
 * This replaced bash-script fakes, which kept every block that used them off
 * Windows: Node cannot spawn a .cmd/.bat without `shell: true`, so no script
 * fake could be executed there. Discovery is stat-only (existsSync), so a data
 * file at the exact name discovery looks for (`oam.exe` on Windows) is found
 * like a real binary.
 *
 * `vanish` deletes the file during the version probe: the probe passed, and the
 * spawn that follows hits a path that is gone (ENOENT via 'error').
 *
 * Answering `--version` is MANDATORY for any stand-in: the launcher requires
 * oam's banner at or above OAM_MIN (0.29.0) before it spawns, so a fake that
 * answers unparseably is passed over and the test measures the Node fallback
 * while appearing to exercise the oam path.
 */
interface FakeOam {
  /** What `<fake> --version` prints. */
  banner: string;
  /** Named on stderr (`CHILD: <label>`) when the fake is spawned. */
  label: string;
  /** Delete the file during the version probe, so the spawn that follows fails. */
  vanish?: boolean;
}

const FAKE_OAM_MARK = "caddy-mcp-fake-oam ";

const FAKE_OAM_PRELOAD = [
  'import childProcess from "node:child_process";',
  'import { readFileSync, rmSync, statSync, writeSync } from "node:fs";',
  'import { syncBuiltinESMExports } from "node:module";',
  `const MARK = ${JSON.stringify(FAKE_OAM_MARK)};`,
  "function fakeOf(cmd) {",
  "  try {",
  '    if (typeof cmd !== "string" || statSync(cmd).size > 4096) return null;',
  '    const text = readFileSync(cmd, "utf-8");',
  "    return text.startsWith(MARK) ? JSON.parse(text.slice(MARK.length)) : null;",
  "  } catch {",
  "    return null;",
  "  }",
  "}",
  "const realExecFileSync = childProcess.execFileSync;",
  "const realSpawn = childProcess.spawn;",
  "childProcess.execFileSync = function (cmd, args, opts) {",
  '  const fake = args?.[0] === "--version" ? fakeOf(cmd) : null;',
  "  if (!fake) return realExecFileSync.call(this, cmd, args, opts);",
  "  if (fake.vanish) rmSync(cmd, { force: true });",
  "  return fake.banner;",
  "};",
  "childProcess.spawn = function (cmd, args, opts) {",
  "  const fake = fakeOf(cmd);",
  "  if (!fake) return realSpawn.call(this, cmd, args, opts);",
  '  const lines = ["CHILD: " + fake.label, ...(args ?? []).map((a) => "ARGV: " + a)];',
  '  writeSync(2, lines.join("\\n") + "\\n");',
  "  process.exit(0);",
  "};",
  "syncBuiltinESMExports();",
].join("\n");

/** The executable name discovery looks for on this platform. */
const OAM_EXE = isWin ? "oam.exe" : "oam";

/** Write a stand-in oam into `dir` (a fresh temp dir by default); returns its path. */
function writeFakeOam(fake: FakeOam, dir = mkTemp("caddy-mcp-fake-oam-")): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, OAM_EXE);
  writeFileSync(file, `${FAKE_OAM_MARK}${JSON.stringify(fake)}`, "utf-8");
  return file;
}

/** runLauncher with FAKE_OAM_PRELOAD loaded into the launcher process. */
function runFaked(args: string[], env: Record<string, string | undefined>): Promise<RunResult> {
  return runLauncher(args, env, undefined, [
    "--import",
    `data:text/javascript,${encodeURIComponent(FAKE_OAM_PRELOAD)}`,
  ]);
}

/** The `ARGV: ` lines a spawned fake wrote, in order. */
function spawnedArgv(stderr: string): string[] {
  return stderr
    .split(/\r?\n/)
    .filter((line) => line.startsWith("ARGV: "))
    .map((line) => line.slice("ARGV: ".length));
}

/**
 * The bash stand-in the signal block still needs (it has to stay alive, trap
 * signals and run its own shutdown, which the preload's exit-at-spawn cannot
 * model). It answers the mandatory version probe the same way.
 */
const VERSION_PROBE = ['if [ "$1" = "--version" ]; then echo "oam 0.29.0"; exit 0; fi'];

/** Write an executable bash stand-in into a fresh temp dir; returns its path. */
function writeBashFake(body: string): string {
  const file = join(mkTemp("caddy-mcp-fake-oam-"), "oam");
  writeFileSync(file, body, "utf-8");
  chmodSync(file, 0o755);
  return file;
}

/**
 * Signal forwarding and escalation.
 *
 * POSIX only, deliberately, and the one block the preload fakes cannot move to
 * Windows: there are no POSIX signals there -- `child.kill(sig)` ignores the
 * name and calls TerminateProcess, on the launcher this harness signals as
 * much as on its child. The launcher therefore forwards nothing on Windows and
 * relies on the console delivering Ctrl-C to the whole process group, which
 * this harness cannot drive. The fakes also have to stay alive and trap a
 * signal, so they are still bash scripts.
 */
describe.skipIf(isWin || needsBuild)("launcher: signal handling", () => {
  const GRACEFUL = [
    "#!/bin/bash",
    ...VERSION_PROBE,
    'cleanup() { echo "CHILD: cleanup ran" >&2; exit 0; }',
    "trap cleanup TERM INT",
    'echo "CHILD: up" >&2',
    "while true; do sleep 0.05; done",
    "",
  ].join("\n");

  const WEDGED = [
    "#!/bin/bash",
    ...VERSION_PROBE,
    "trap '' TERM INT",
    'echo "CHILD: up" >&2',
    "while true; do sleep 0.05; done",
    "",
  ].join("\n");

  /** A stand-in oam that either shuts down cleanly on a signal or ignores it. */
  function fakeOam(kind: "graceful" | "wedged"): string {
    return writeBashFake(kind === "graceful" ? GRACEFUL : WEDGED);
  }

  /**
   * Signal the launcher `count` times, starting once the child is up.
   *
   * "Up" is matched against ALL stderr so far, not the latest chunk: a pipe
   * can split "CHILD: up" across two reads. Isolated like every other case,
   * except that PATH stays the real one -- the bash fake needs `sleep`, and
   * OAM_BIN is usable, so discovery (the reason isolated() trims PATH) never
   * runs.
   */
  function runWithSignals(oam: string, count: number) {
    let fired = false;
    let seen = "";
    const env = isolated({ OAM_BIN: oam, CADDY_MCP_RUNTIME: "oam", PATH: process.env.PATH });
    return runLauncher([], env, (chunk, child) => {
      seen += chunk;
      if (fired || !seen.includes("CHILD: up")) return;
      fired = true;
      for (let i = 0; i < count; i++) {
        setTimeout(() => child.kill("SIGINT"), i * 120);
      }
    });
  }

  it("lets a graceful child run its own shutdown", async () => {
    const res = await runWithSignals(fakeOam("graceful"), 1);
    expect(res.stderr).toContain("CHILD: cleanup ran");
    expect(res.code).toBe(0);
    // Must stay well BELOW ESCALATE_AFTER_MS (5s): that is what proves the
    // child's own exit ended this rather than the escalation timer firing.
    expect(res.ms).toBeLessThan(3000);
  }, 30000);

  // SLOW, by design: ~5 s of real time. ESCALATE_AFTER_MS is a constant in
  // the launcher with no override, and this case has to wait out the whole
  // window to prove it was honored.
  it("escalates on a wedged child instead of hanging forever", async () => {
    // The regression this guards: forwarding used to be gated on `child.killed`,
    // which records only that kill() was CALLED, never that the child is gone.
    // A child that ignored the signal left the launcher waiting with no escape
    // hatch -- verified against the pre-fix launcher, which hung indefinitely.
    const res = await runWithSignals(fakeOam("wedged"), 1);
    expect(res.code).toBe(130); // 128 + SIGINT
    expect(res.ms).toBeGreaterThan(4000); // the full 5s grace window was honored
    expect(res.ms).toBeLessThan(12000);
  }, 30000);

  it("does not hard-kill a graceful child when signals repeat", async () => {
    // Escalation is armed by a timer, not by counting signals: a supervisor
    // sends SIGINT then SIGTERM milliseconds apart, and a process-group Ctrl-C
    // delivers its own copy, so a repeat signal is not impatience.
    const res = await runWithSignals(fakeOam("graceful"), 3);
    expect(res.stderr).toContain("CHILD: cleanup ran");
    expect(res.code).toBe(0);
  }, 30000);
});

/**
 * `CADDY_MCP_SANDBOX=1` grant derivation.
 *
 * sandboxFlags() is module-scope inside an executable script, so there is
 * nothing to import: the seam is a stand-in oam (see FAKE_OAM_PRELOAD) that
 * reports the argv it was handed. That argv IS the contract -- every grant
 * fails CLOSED, so a wrong one shows up as a connection error or a feature that
 * quietly does nothing, never as a complaint from the launcher.
 */
describe.skipIf(needsBuild)("launcher: sandbox grants", () => {
  const ECHO_ARGV: FakeOam = { banner: "oam 0.29.0\n", label: "echo" };

  /**
   * The argv the launcher handed oam, in order.
   *
   * CADDY_MCP_RUNTIME=oam so a fake that somehow fails discovery is a loud
   * failure rather than a silent fallback to Node, which would report no flags
   * at all and pass every "did not grant X" assertion for the wrong reason.
   * The two derived variables are cleared first: the suite must not read
   * differently on a machine that exports its own CADDY_ADMIN_URL.
   */
  async function argvFor(env: Record<string, string | undefined>): Promise<string[]> {
    const res = await runFaked(
      [],
      isolated({
        OAM_BIN: writeFakeOam(ECHO_ARGV),
        CADDY_MCP_RUNTIME: "oam",
        CADDY_MCP_SANDBOX: "1",
        CADDY_MCP_SNAPSHOT_DIR: undefined,
        ...env,
      }),
    );
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr, "the fake must have been spawned").toContain("CHILD: echo");
    return spawnedArgv(res.stderr);
  }

  /** The value of a single `--flag=value` grant, or undefined when absent. */
  function grant(argv: string[], flag: string): string | undefined {
    return argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  }

  it("grants the endpoint api.ts actually dials", async () => {
    const argv = await argvFor({});
    // src/api.ts declares DEFAULT_URL = "http://localhost:2019". The grant and
    // the dial are matched as TEXT, so a launcher defaulting to 127.0.0.1 while
    // the server dials localhost denies every request out of the box -- with
    // both files reading correctly on their own.
    expect(grant(argv, "--allow-net")).toBe("localhost:2019");
    // Process-level flags go BEFORE the subcommand, the canonical position.
    // Since oam 0.19.4 (#473) oam also lifts them from right after `run`; after
    // the file they are rejected, and after `--` they reach the script as plain
    // arguments (unsandboxed), so the front is the one safe place.
    expect(argv.indexOf("--permission")).toBe(0);
    expect(argv[argv.indexOf("run") + 1]).toBe(DIST_CLI);
  }, 30000);

  it("takes '1 ' and 'TRUE' as the sandbox opt-in", async () => {
    for (const value of ["1 ", "TRUE"]) {
      const argv = await argvFor({ CADDY_MCP_SANDBOX: value });
      expect(argv.indexOf("--permission"), `CADDY_MCP_SANDBOX=${JSON.stringify(value)}`).toBe(0);
    }
  }, 30000);

  it("warns once and runs unsandboxed on any other value", async () => {
    const res = await runFaked(
      [],
      isolated({
        OAM_BIN: writeFakeOam(ECHO_ARGV),
        CADDY_MCP_RUNTIME: "oam",
        CADDY_MCP_SANDBOX: "yes",
        CADDY_MCP_SNAPSHOT_DIR: undefined,
      }),
    );
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain("CHILD: echo");
    expect(res.stderr).not.toContain("ARGV: --permission");
    expect(res.stderr.match(/CADDY_MCP_SANDBOX="yes" is not 1 or true; running WITHOUT the sandbox/g)).toHaveLength(1);
  }, 30000);

  it("derives the grant from CADDY_ADMIN_URL, host and port", async () => {
    const argv = await argvFor({ CADDY_ADMIN_URL: "http://caddy.internal:9000" });
    // Port-scoped. Since oam 0.18.0 the resource fetch presents is "host:port"
    // and a port-scoped entry admits it, so the grant names exactly the endpoint
    // api.ts dials -- not every port on the host, as the bare host used to.
    expect(grant(argv, "--allow-net")).toBe("caddy.internal:9000");
  }, 30000);

  for (const [url, want] of [
    ["http://caddy.internal", "caddy.internal:80"],
    ["https://caddy.internal", "caddy.internal:443"],
    ["https://caddy.internal:8443", "caddy.internal:8443"],
    // `URL.hostname` keeps the brackets, which is the spelling oam matches:
    // `--allow-net=[::1]:2019` admits fetch to http://[::1]:2019/, and
    // `--allow-net=::1:2019` is refused (measured on 0.18.0).
    ["http://[::1]:2019", "[::1]:2019"],
  ]) {
    it(`fills in the port for ${url}`, async () => {
      const argv = await argvFor({ CADDY_ADMIN_URL: url });
      expect(grant(argv, "--allow-net")).toBe(want);
    }, 30000);
  }

  for (const [label, value] of [
    ["empty", ""],
    ["whitespace-only", "   "],
  ]) {
    it(`treats an ${label} CADDY_ADMIN_URL as unset, not as "grant everything"`, async () => {
      const argv = await argvFor({ CADDY_ADMIN_URL: value });
      expect(grant(argv, "--allow-net")).toBe("localhost:2019");
      // The regression: `??` keeps "" (only null/undefined fall through), the
      // URL parse is skipped, and the BARE --allow-net grants every host on the
      // network -- a sandbox switched on and silently doing nothing. api.ts
      // reads the same variable with `||`, so "" already means "use the
      // default" there; the launcher has to agree.
      expect(argv).not.toContain("--allow-net");
    }, 30000);
  }

  for (const [label, value] of [
    ["URL form", "unix:///var/run/caddy-admin.sock"],
    ["Caddy network-address form", "unix//var/run/caddy-admin.sock"],
    // The MALFORMED spellings matter as much as the tidy two, and for a
    // counter-intuitive reason: each one parses (or throws) into an empty
    // hostname, so a check matching only the well-formed pair would hand these
    // the BARE --allow-net -- the widest possible grant, for input that plainly
    // meant a socket. src/api.ts fails all of them up front in
    // getMalformedUnixUrl, so denying the net category costs nothing.
    ["single slash after unix:", "unix:/run/caddy-admin.sock"],
    ["relative path", "unix://relative.sock"],
    ["bare scheme", "unix://"],
    // getUnixSocketPath is case-SENSITIVE and rejects this, but
    // getMalformedUnixUrl's /^unix[:/]/i accepts it -- so the launcher has to
    // follow the case-insensitive one or uppercase falls through to wide open.
    ["uppercase scheme", "UNIX:///var/run/caddy-admin.sock"],
  ]) {
    it(`emits NO net grant for a unix-socket CADDY_ADMIN_URL (${label})`, async () => {
      const argv = await argvFor({ CADDY_ADMIN_URL: value });
      // The same wide-open shape the empty-string case above guards, reached by
      // a different route: `new URL("unix:///...").hostname` is "" (and the
      // Caddy spelling throws outright), so the host check fell through and left
      // the BARE --allow-net -- every host on the network, handed out for the
      // MOST hardened admin config Caddy recommends.
      //
      // An OMITTED --allow-net is what denies the category (oam reads absent as
      // false, bare as "*"), so assert absence, not a narrower value.
      expect(argv.filter((a) => a.startsWith("--allow-net"))).toEqual([]);
      // The sandbox must still be on -- absence of the flag has to mean "denied",
      // not "we never got as far as building flags".
      expect(argv).toContain("--permission");
    }, 30000);
  }

  it("does not mistake a TCP host merely starting with 'unix' for a socket", async () => {
    // The false positive the unix check has to avoid; src/api.ts guards the same
    // case in getMalformedUnixUrl by matching "unix:" / "unix/" rather than a
    // bare "unix" prefix.
    const argv = await argvFor({ CADDY_ADMIN_URL: "http://unix.example.com:2019" });
    expect(grant(argv, "--allow-net")).toBe("unix.example.com:2019");
  }, 30000);

  it("grants every environment variable the shipped bundle reads", async () => {
    const argv = await argvFor({});
    // Keep in step with `grep -rn process.env src/` outside src/tests.
    expect(grant(argv, "--allow-env")?.split(",")).toEqual([
      "CADDY_ADMIN_URL",
      "CADDY_API_TOKEN",
      "CADDY_LOAD_TIMEOUT",
      "CADDY_MAX_RETRIES",
      "CADDY_MCP_SNAPSHOT_DIR",
      "CADDY_TIMEOUT",
    ]);
    // CADDY_MCP_SNAPSHOT_DIR is the one that was missing. A denied variable is
    // ABSENT from process.env rather than throwing, so src/snapshots.ts read it
    // as "not configured": caddy_revert degraded to memory-only and neither
    // process said anything.
  }, 30000);

  it("leaves the filesystem denied when snapshot persistence is off", async () => {
    const argv = await argvFor({});
    expect(argv.filter((a) => a.startsWith("--allow-fs"))).toEqual([]);
  }, 30000);

  it("grants exactly the snapshot directory when persistence is on", async () => {
    // A path, not a real directory: the grant is derived textually and the
    // launcher never stats it.
    const dir = join(tmpdir(), "caddy-mcp-snapshots");
    const argv = await argvFor({ CADDY_MCP_SNAPSHOT_DIR: dir });
    // Read AND write: snapshots.ts writes each snapshot and reads the directory
    // back to rehydrate the ring on the next start. Granting the variable
    // without the directory only moves the silent failure -- persist() swallows
    // its own I/O errors and falls back to the in-memory ring.
    expect(grant(argv, "--allow-fs-read")).toBe(dir);
    expect(grant(argv, "--allow-fs-write")).toBe(dir);
  }, 30000);

  it("grants a relative snapshot directory as one entry, spelled as given", async () => {
    // oam 0.18.0 resolves a relative grant against the cwd at startup and each
    // path a call passes against the cwd of the moment, so one "./snaps" admits
    // the raw spelling snapshots.ts hands readdirSync/mkdirSync AND the
    // path.join-normalized "snaps/<file>" it reads and writes. It used to be
    // granted twice ("./snaps,snaps"), when grants were string prefixes.
    const argv = await argvFor({ CADDY_MCP_SNAPSHOT_DIR: "./snaps" });
    expect(grant(argv, "--allow-fs-read")).toBe("./snaps");
    expect(grant(argv, "--allow-fs-write")).toBe("./snaps");
  }, 30000);

  it("emits no permission flags at all unless CADDY_MCP_SANDBOX=1", async () => {
    const argv = await argvFor({ CADDY_MCP_SANDBOX: undefined });
    expect(argv[0]).toBe("run");
    expect(argv.some((a) => a === "--permission" || a.startsWith("--allow-"))).toBe(false);
  }, 30000);
});

/**
 * Discovery asks EVERY oam it can see and takes the newest usable one.
 *
 * The pickNewest() unit tests prove the choice; these prove chooseOam WIRES it
 * -- that the installed location and PATH are both probed, and that a passed
 * over OAM_BIN hands on to discovery rather than ending it. HOME is a temp dir
 * holding a fake ~/.oam/bin/oam, and PATH puts a second fake first, ahead of
 * the Node directory.
 *
 * The fakes sit at the exact name discovery looks for (OAM_EXE, so `oam.exe`
 * on Windows, where LOCALAPPDATA -- also the temp HOME -- is searched too).
 */
describe.skipIf(needsBuild)("launcher: discovery", () => {
  /** A stand-in oam reporting `version` that, when run, names itself on stderr. */
  const fake = (version: string, label: string): FakeOam => ({ banner: `oam ${version}\n`, label });

  /** An isolated env with a fake in ~/.oam/bin and another in a PATH dir. */
  function withInstalledAndPath(installed: FakeOam, onPath: FakeOam, extra: Record<string, string | undefined> = {}) {
    const env = isolated(extra);
    const home = env.HOME as string;
    writeFakeOam(installed, join(home, ".oam", "bin"));
    const pathDir = mkTemp("caddy-mcp-fake-path-");
    writeFakeOam(onPath, pathDir);
    return { ...env, PATH: `${pathDir}${delimiter}${env.PATH}` };
  }

  it("spawns the newest usable oam, not the first one found", async () => {
    // The bug: the installed location is searched first, and discovery stopped
    // at the first binary that existed, so a stale installed copy hid a newer
    // one on PATH.
    const env = withInstalledAndPath(fake("0.29.0", "installed"), fake("0.30.0", "path"), {
      CADDY_MCP_RUNTIME: "oam",
    });
    const res = await runFaked([], env);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain("CHILD: path");
    expect(res.stderr).not.toContain("CHILD: installed");
  }, 30000);

  it("finds an oam in OAM_INSTALL_DIR that is on neither PATH nor a default location", async () => {
    // OAM_INSTALL_DIR is the installer's target. An oam installed there and never
    // put on PATH used to be invisible to discovery.
    const installDir = mkTemp("caddy-mcp-install-dir-");
    writeFakeOam(fake("0.29.0", "install-dir"), installDir);
    const res = await runFaked([], isolated({ CADDY_MCP_RUNTIME: "oam", OAM_INSTALL_DIR: installDir }));
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain("CHILD: install-dir");
  }, 30000);

  it("keeps the installed copy on a tie", async () => {
    const env = withInstalledAndPath(fake("0.29.0", "installed"), fake("0.29.0", "path"), {
      CADDY_MCP_RUNTIME: "oam",
    });
    const res = await runFaked([], env);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain("CHILD: installed");
    expect(res.stderr).not.toContain("CHILD: path");
  }, 30000);

  it("passes over a below-floor oam, installed or OAM_BIN, and says so", async () => {
    const env = withInstalledAndPath(fake("0.28.0", "installed"), fake("0.29.0", "path"), {
      OAM_BIN: writeFakeOam(fake("0.8.9", "override")),
    });
    const res = await runFaked([], env);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain("CHILD: path");
    expect(res.stderr).not.toMatch(/CHILD: (installed|override)/);
    // The OAM_BIN note names the binary that was used instead.
    expect(res.stderr).toMatch(
      /^caddy-mcp: OAM_BIN=.* is oam 0\.8\.9, older than 0\.29\.0; using .*oam(\.exe)? \(oam 0\.29\.0\)\.$/m,
    );
  }, 30000);
});

/**
 * The version gate's TWO causes, and the AUTO half of both.
 *
 * An unparseable `--version` and an old one are both passed over, but the
 * launcher deliberately splits their detail: a null version is not "old", and
 * telling that user to `oam self-update` sends them after the one cause it
 * definitely is not. These pin the header's promise that an unusable oam is
 * not an error under auto: the launcher falls back to Node and says so.
 *
 * Isolated, so no real oam can be discovered once the fake is passed over.
 */
describe.skipIf(needsBuild)("launcher: version gate fallback", () => {
  /** An oam that satisfies discovery but is older than the launcher's floor. */
  const TOO_OLD: FakeOam = { banner: "oam 0.8.9\n", label: "too-old" };

  /**
   * An oam that runs cleanly and answers with something the launcher's
   * `(\d+)\.(\d+)\.(\d+)` cannot read, so oamVersion returns null. Stands in for
   * the causes a test cannot construct portably -- wrong arch, a non-oam binary
   * on OAM_BIN, a file deleted between the stat and the probe.
   */
  const UNREADABLE: FakeOam = { banner: "not a version\n", label: "unreadable" };

  it("falls back to Node when the oam it was given is too old", async () => {
    // CADDY_MCP_RUNTIME left unset by isolated(), not set to "auto": auto is the
    // default and the mode every install actually runs in, so the documented
    // fallback has to hold without the variable being present at all.
    const res = await runFaked(["--version"], isolated({ OAM_BIN: writeFakeOam(TOO_OLD) }));
    expect(res.code, res.stderr).toBe(0);
    // Exit 0 alone would also pass on a launcher that started nothing. The
    // version on stdout is what proves the Node fallback actually SERVED.
    expect(res.stdout.trim()).toMatch(/^caddy-mcp \d+\.\d+\.\d+/);
    // Naming the version found is the point of the notice: a silent downgrade is
    // how someone keeps running an oam they meant to update.
    expect(res.stderr).toContain("0.8.9");
    expect(res.stderr).toContain("older than 0.29.0");
    expect(res.stderr).toContain("using Node instead");
  }, 30000);

  it("rejects an oam older than the supported floor under CADDY_MCP_RUNTIME=oam", async () => {
    // The loud counterpart of the case above. The version gate has to tell "too
    // old" apart from "unreadable" -- they have different remedies.
    const res = await runFaked(["--version"], isolated({ CADDY_MCP_RUNTIME: "oam", OAM_BIN: writeFakeOam(TOO_OLD) }));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("is oam 0.8.9, older than 0.29.0");
    // An outdated oam is fixed in place; sending this user to the website
    // would make them reinstall what `oam self-update` does for them.
    expect(res.stderr).toContain("Run `oam self-update` to get oam 0.29.0 or newer.");
    expect(res.stderr).not.toContain("https://oamjs.org");
  }, 30000);

  it("falls back to Node when oam does not report a readable version", async () => {
    const res = await runFaked(
      ["--version"],
      isolated({ CADDY_MCP_RUNTIME: "auto", OAM_BIN: writeFakeOam(UNREADABLE) }),
    );
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout.trim()).toMatch(/^caddy-mcp \d+\.\d+\.\d+/);
    // The other half of the split: this diagnostic must NOT claim a version it
    // never read, because "older than 0.29.0" would send the operator to
    // self-update a binary that never ran.
    expect(res.stderr).toContain("could not be run, or did not report a version");
    expect(res.stderr).not.toContain("older than");
    expect(res.stderr).toContain("using Node instead");
    expect(res.stderr).not.toContain("self-update");
  }, 30000);

  it("names the unreadable binary, not self-update, under CADDY_MCP_RUNTIME=oam", async () => {
    // The loud counterpart of the case above: exit 1, with the detail and the
    // remedy for an unrunnable binary -- not an install, and not self-update.
    const res = await runFaked(
      ["--version"],
      isolated({ CADDY_MCP_RUNTIME: "oam", OAM_BIN: writeFakeOam(UNREADABLE) }),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("could not be run, or did not report a version this launcher understands");
    expect(res.stderr).toContain("Check that it is an executable oam binary for this platform.");
    expect(res.stderr).not.toContain("https://oamjs.org");
    // The regression that would matter: `oam self-update` cannot fix a binary
    // that never ran, so offering it costs the operator the real cause.
    expect(res.stderr).not.toContain("self-update");
  }, 30000);
});

/**
 * Spawn failure AFTER a passing version probe.
 *
 * The window the launcher's own comment names: discovery is stat-only and the
 * probe is a separate process, so an oam can satisfy both and still be
 * unexecutable a moment later. spawn reports that asynchronously via 'error',
 * never as a throw, and auto mode has to degrade to Node -- an escaping 'error'
 * would take the server down for every host whose oam went missing.
 *
 * The fake DELETES ITSELF during the probe, which is one of the causes that
 * comment lists: the launcher's real spawn then hits a path that is gone
 * (ENOENT, reported through 'error'), on every platform alike. Unlike the
 * "failed spawn on an oam host" block, this runs on a plain Node host, which
 * inherits stdio and listens for 'exit'.
 */
describe.skipIf(needsBuild)("launcher: spawn failure fallback", () => {
  /**
   * Answers `--version` with a supported version, then vanishes. "CHILD: up"
   * is never written: it exists so a spawn that unexpectedly SUCCEEDS is
   * visible as a failed assertion rather than passing for the wrong reason.
   */
  const VANISHING: FakeOam = { banner: "oam 0.29.0\n", label: "up", vanish: true };

  it("falls back to Node when a version-passing oam cannot be spawned", async () => {
    const res = await runFaked(
      ["--version"],
      isolated({ CADDY_MCP_RUNTIME: "auto", OAM_BIN: writeFakeOam(VANISHING) }),
    );
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout.trim()).toMatch(/^caddy-mcp \d+\.\d+\.\d+/);
    // Proves the version came from the in-process fallback rather than from an
    // oam that turned out to be runnable after all.
    expect(res.stderr).not.toContain("CHILD: up");
  }, 30000);

  it("fails loudly on an unspawnable oam under CADDY_MCP_RUNTIME=oam", async () => {
    // Same failure, opposite contract: explicitly demanding oam must not quietly
    // run a different runtime than the operator asked for.
    const res = await runFaked(["--version"], isolated({ CADDY_MCP_RUNTIME: "oam", OAM_BIN: writeFakeOam(VANISHING) }));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("failed to launch oam");
    expect(res.stdout).toBe("");
  }, 30000);
});
