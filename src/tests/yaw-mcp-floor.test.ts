import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Tests for scripts/check-yaw-mcp-floor.mjs, the drift half (offline). Like
 * src/tests/oam-floor.test.ts, the checker is exercised as a subprocess, the way
 * release.sh runs it, so exit codes and output are what is asserted; only its
 * exported constants are imported (below).
 */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHECKER = join(REPO_ROOT, "scripts", "check-yaw-mcp-floor.mjs");

// The floor itself comes from the script, so bumping YAW_MCP_MIN does not also
// mean hunting its value down in these fixtures. Importing is safe: the script
// runs main() only when invoked directly.
let YAW_MCP_MIN: string;
let YAW_MCP_COMPLIANCE_RANGE: string;
beforeAll(async () => {
  // A computed specifier keeps tsc from resolving the untyped .mjs.
  const mod = (await import(pathToFileURL(CHECKER).href)) as {
    YAW_MCP_MIN: string;
    YAW_MCP_COMPLIANCE_RANGE: string;
  };
  YAW_MCP_MIN = mod.YAW_MCP_MIN;
  YAW_MCP_COMPLIANCE_RANGE = mod.YAW_MCP_COMPLIANCE_RANGE;
});

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A synthetic repo carrying only the files the checker reads. */
function fixture(files: { compliance?: string; readme?: string; claudeMd?: string }): string {
  const root = mkdtempSync(join(tmpdir(), "caddy-mcp-yaw-floor-"));
  dirs.push(root);
  const devDependencies = files.compliance === undefined ? {} : { "@yawlabs/mcp-compliance": files.compliance };
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", devDependencies }));
  if (files.readme !== undefined) writeFileSync(join(root, "README.md"), files.readme);
  if (files.claudeMd !== undefined) writeFileSync(join(root, "CLAUDE.md"), files.claudeMd);
  return root;
}

/** Offline on purpose: these cases are about drift, not the registry. */
function runChecker(root: string): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [CHECKER, "--offline", "--root", root], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("the Yaw MCP floor is consistent across this repo", () => {
  it("the real repo agrees with itself", () => {
    const r = runChecker(REPO_ROOT);
    expect(r.code, `check-yaw-mcp-floor reported drift in this repo:\n${r.out}`).toBe(0);
    expect(r.out).toMatch(/no drift/);
  });
});

describe("check-yaw-mcp-floor catches drift", () => {
  it("passes a tree with the pinned range and a current claim", () => {
    const r = runChecker(
      fixture({ compliance: YAW_MCP_COMPLIANCE_RANGE, readme: `Tested with Yaw MCP ${YAW_MCP_MIN} or newer.\n` }),
    );
    expect(r.code, r.out).toBe(0);
  });

  it("flags a @yawlabs/mcp-compliance devDependency on another range", () => {
    const r = runChecker(fixture({ compliance: "^0.19.0" }));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/DRIFT: package\.json pins @yawlabs\/mcp-compliance \^0\.19\.0/);
  });

  it("does not require the devDependency at all", () => {
    const r = runChecker(fixture({ readme: `Tested with Yaw MCP ${YAW_MCP_MIN} or newer.\n` }));
    expect(r.code, r.out).toBe(0);
  });

  it("flags a README claim naming the previous floor, with file and line", () => {
    const r = runChecker(fixture({ readme: "# x\n\nTested with Yaw MCP 1.1.17 or newer.\n" }));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/README\.md:3 +says 1\.1\.17/);
  });

  it("flags a stale yaw-mcp claim in CLAUDE.md", () => {
    const r = runChecker(fixture({ claudeMd: "Needs yaw-mcp 1.0.17 or newer.\n" }));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/CLAUDE\.md:1 +says 1\.0\.17/);
  });

  it("does NOT flag historical mentions of older releases", () => {
    const r = runChecker(
      fixture({
        readme:
          "Cutting @yawlabs/mcp 1.0.17 moved the grader.\n" +
          "0.20.2 is the one Yaw MCP 1.1.12 requires.\n" +
          "Yaw MCP keeps the first 100,000 bytes by default.\n" +
          "yaw-mcp set caddy runtime=node\n",
      }),
    );
    expect(r.code, r.out).toBe(0);
  });
});
