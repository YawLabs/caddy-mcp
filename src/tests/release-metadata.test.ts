import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Resolve via import.meta.url so this works regardless of process.cwd(). Only
// vitest runs this file, from src/tests/, two levels below the repo root. (It is
// never compiled: tsconfig.build.json excludes src/tests.)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(repoRoot, rel), "utf-8")) as Record<string, unknown>;
}

describe("release metadata", () => {
  // server.json is what the Official MCP Registry reads at publish time. It
  // carries the version twice (top-level + packages[].version) and release.sh
  // bumps it separately from package.json. Without this, an edit that updates
  // one but not the other ships a desynced registry entry -- and the failure
  // only surfaces to users, never to the release.
  //
  // Ported from tailscale-mcp, which was the only server that had it. It earned
  // its keep immediately: it caught a version skew during the 0.15.0 release
  // that every other repo would have published silently.
  it("server.json top-level version matches package.json", () => {
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    expect(
      server.version,
      `server.json version (${String(server.version)}) must match package.json version (${String(pkg.version)})`,
    ).toBe(pkg.version);
  });

  it("server.json packages[].version all match package.json", () => {
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    const packages = server.packages as Array<{ version: string; identifier?: string }> | undefined;
    expect(Array.isArray(packages) && packages.length > 0, "server.json must declare at least one package").toBe(true);
    for (const entry of packages ?? []) {
      expect(
        entry.version,
        `server.json packages entry (${entry.identifier ?? "<unnamed>"}) version (${entry.version}) must match package.json version (${String(pkg.version)})`,
      ).toBe(pkg.version);
    }
  });

  it("mcpName in package.json matches server.json name", () => {
    // A different drift mode: the registry keys the package by `name`, the npm
    // consumer reads `mcpName`. Disagreement puts discovery and install on
    // different identifiers.
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    // Both must be present, or the equality below passes vacuously when a
    // refactor drops both fields.
    expect(
      typeof pkg.mcpName === "string" && (pkg.mcpName as string).length > 0,
      "package.json must declare a non-empty `mcpName`",
    ).toBe(true);
    expect(
      typeof server.name === "string" && (server.name as string).length > 0,
      "server.json must declare a non-empty `name`",
    ).toBe(true);
    expect(pkg.mcpName, "package.json mcpName must equal server.json name").toBe(server.name);
  });
});

describe("release.sh MCP Registry calls", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  // mcp-publisher waits for the registry's answer with no limit of its own, so
  // release.sh runs each call to it -- every login and every publish attempt --
  // through mcp_bounded, its time limit. A call added or edited without it
  // would hang the release on a registry that never answers.
  //
  // A known limit: this pins the shape PER LINE. A call split with a trailing
  // `\` continuation -- `mcp_bounded \` on one line, `"$MP" publish` on the
  // next -- puts the `"$MP"` on a line without the wrapper and fails here,
  // which is the safe direction; but `"$MP" \` then `publish` on the next line
  // matches neither filter and slips past unchecked. Keep each call on one line.
  it("runs every mcp-publisher login and publish through mcp_bounded", () => {
    const calls = releaseSh
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#") && /"\$MP" (login|publish)\b/.test(line));
    expect(calls.filter((line) => line.includes('"$MP" login')).length).toBeGreaterThanOrEqual(2);
    expect(calls.filter((line) => line.includes('"$MP" publish')).length).toBeGreaterThanOrEqual(1);
    for (const line of calls) {
      expect(line, "release.sh runs mcp-publisher without its time limit").toMatch(
        /mcp_bounded "\$MP" (login|publish)\b/,
      );
    }
  });

  // A first login the limit stopped is the registry not answering, not a bad
  // token: mcp_login_fail says so, where a bare fail would blame the token.
  it("fails a first login through mcp_login_fail", () => {
    expect(releaseSh).toMatch(/^mcp_login_fail\(\) \{$/m);
    expect(releaseSh).toMatch(/mcp_login_fail "mcp-publisher (OIDC )?login failed/);
    expect(releaseSh).not.toMatch(/\bfail "mcp-publisher (OIDC )?login failed/);
    // The registry decides the namespace grant at login but refuses only at
    // publish, so a login failure that names a token scope blames something
    // that cannot cause it.
    expect(releaseSh).not.toMatch(/mcp_login_fail "[^"]*read:org/);
  });

  // A proxy's refusal is matched right after the quoted URL, so a reason
  // phrase with a colon counts and a server's bytes echoed inside Go's quotes
  // do not; and a publish refused with a 403 gets its note, from a flag taken
  // before the publish log is removed.
  it("matches a proxy's refusal after the URL, and notes a 403 on publish", () => {
    expect(releaseSh).toContain('error sending request: [A-Z][a-z]+ "[^"]*": (');
    expect(releaseSh).toMatch(/MCP_REFUSED_NAMESPACE=true; fi\n\s*rm -f "\$MCP_PUBLISH_LOG"/);
    expect(releaseSh).toContain("A 403 on publish is the registry refusing the io.github.YawLabs namespace");
  });

  // aws-mcp v2.7.6: `gh auth token` gave a gho_ token, the registry answered
  // 401 "This type of token is not accepted" -- after npm and the GitHub
  // release. The interactive device-flow login cannot publish an org namespace
  // (403), so a classic PAT in MCP_REGISTRY_TOKEN is the one supported route.
  it("the MCP Registry token must be a classic PAT, checked in pre-flight and again at step 7", () => {
    const preflight = releaseSh.indexOf("if [ -f server.json ]; then\n  resolve_registry_auth\n");
    expect(preflight, "pre-flight no longer resolves the registry credential").toBeGreaterThanOrEqual(0);
    expect(releaseSh.indexOf("resolve_registry_auth() {"), "called before it is defined").toBeLessThan(preflight);
    expect(preflight, "resolved after step 1").toBeLessThan(releaseSh.indexOf('step 1 "Test and lint"'));
    expect(releaseSh).toMatch(/if ! registry_token_accepted "\$MCP_REGISTRY_LOGIN_TOKEN"; then/);
    expect(releaseSh).toMatch(/^ {4}ghp_\*\) return 0 ;;$/m);
    // Re-resolved at step 7 (house rule: re-read at each step boundary).
    const step7 = releaseSh.indexOf('step 7 "Publish to MCP Registry"');
    expect(releaseSh.indexOf("\n  resolve_registry_auth\n", step7), "step 7 does not re-resolve").toBeGreaterThan(
      step7,
    );
    // No gh-token fallback: it yields a refused credential.
    expect(releaseSh).not.toMatch(/=\$\(gh auth token/);
    expect(releaseSh).not.toMatch(/MCP_REGISTRY_TOKEN:=/);
    expect(releaseSh).not.toMatch(/^\s*MCP_REGISTRY_TOKEN=/m);
    // Every login, first and on retry, uses the checked token.
    const logins = [...releaseSh.matchAll(/"\$MP" login github[^\n]*/g)].map((m) => m[0]);
    expect(logins.length).toBe(2);
    for (const login of logins) expect(login).toMatch(/login github -token "\$MCP_REGISTRY_LOGIN_TOKEN"/);
  });

  // The first mcp_bounded call sets the limit up; a flag inherited from the
  // environment must not stand in for that.
  it("sets the time limit up itself, whatever the environment carries", () => {
    expect(releaseSh).toMatch(/^MCP_TIMEOUT_READY=""$/m);
  });
});
