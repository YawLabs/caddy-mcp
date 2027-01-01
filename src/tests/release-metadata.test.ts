import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Resolve via import.meta.url so this works regardless of process.cwd(). Only
// vitest runs this file, from src/tests/, two levels below the repo root. (It is
// never compiled: tsconfig.build.json excludes src/tests.)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(repoRoot, rel), "utf-8")) as Record<string, unknown>;
}

// The text of one top-level shell function in release.sh, from `name() {` to
// the `}` that closes it in column 0 -- so a test can run the real function in
// bash instead of pattern-matching its source.
function shellFunction(source: string, name: string): string {
  const match = source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m"));
  if (!match) throw new Error(`release.sh no longer defines ${name}()`);
  return match[0];
}

// Run `script` in bash after the named release.sh functions, with `args` as
// "$@" and `env` added to the environment. Returns bash's exit status and
// trimmed stdout. A value whose exact bytes matter goes through `env`: on
// Windows the arguments reach bash through one command line, which Cygwin/MSYS
// bash re-splits, and a trailing CR does not survive that.
function runShell(
  source: string,
  names: string[],
  script: string,
  args: string[] = [],
  env: Record<string, string> = {},
) {
  const defs = names.map((name) => shellFunction(source, name)).join("\n");
  const result = spawnSync("bash", ["-c", `${defs}\n${script}`, "release-test", ...args], {
    encoding: "utf-8",
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: (result.stdout ?? "").trim() };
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
    expect(releaseSh).toMatch(/mcp_login_fail "mcp-publisher login failed/);
    expect(releaseSh).not.toMatch(/\bfail "mcp-publisher login failed/);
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
    expect(releaseSh).toMatch(/^ {2}\[\[ "\$1" =~ \^ghp_\[A-Za-z0-9\]\+\$ \]\]$/m);
    // Re-resolved at step 7 (house rule: re-read at each step boundary).
    const step7 = releaseSh.indexOf('step 7 "Publish to MCP Registry"');
    expect(releaseSh.indexOf("\n  resolve_registry_auth\n", step7), "step 7 does not re-resolve").toBeGreaterThan(
      step7,
    );
    // No gh-token fallback: it yields a refused credential.
    expect(releaseSh).not.toMatch(/=\$\(gh auth token/);
    expect(releaseSh).not.toMatch(/MCP_REGISTRY_TOKEN:=/);
    expect(releaseSh).not.toMatch(/^\s*MCP_REGISTRY_TOKEN=/m);
    // Every login, first and on retry, uses the checked token -- handed over in
    // MCP_GITHUB_TOKEN (mcp-publisher reads it when -token is empty), never on
    // the command line, where it would show in the process list.
    const logins = [...releaseSh.matchAll(/^[^\n]*"\$MP" login github[^\n]*/gm)].map((m) => m[0]);
    expect(logins.length).toBe(2);
    for (const login of logins) {
      expect(login).toMatch(
        /^\s*MCP_GITHUB_TOKEN="\$MCP_REGISTRY_LOGIN_TOKEN" mcp_bounded "\$MP" login github >\/dev\/null \\$/,
      );
      expect(login).not.toMatch(/-token/);
    }
    // No executable line or operator hint passes -token (comments may name the flag).
    const code = releaseSh.split("\n").filter((line) => !line.trimStart().startsWith("#"));
    expect(code.filter((line) => /login github[^\n]*-token/.test(line))).toEqual([]);
  });

  // release.sh's own first login line, run against a stub mcp-publisher that
  // prints its argv and whether the env var reached it: the VAR=value prefix on
  // the mcp_bounded function call must reach the binary and be dropped after.
  it("the login line passes MCP_GITHUB_TOKEN through mcp_bounded and drops it after", () => {
    const loginLine = releaseSh.match(/^\s*([^\n#]*"\$MP" login github[^\n]*?) >\/dev\/null \\$/m)?.[1];
    if (!loginLine) throw new Error("release.sh has no login line");
    const dir = mkdtempSync(join(tmpdir(), "mp-stub-"));
    try {
      const { status, stdout } = runShell(
        releaseSh,
        ["mcp_bounded"],
        [
          'MP="$1"',
          `printf '#!/bin/bash\\necho "argv=$*"\\necho "env=\${MCP_GITHUB_TOKEN:-unset}"\\n' > "$MP"`,
          'chmod +x "$MP"',
          "MCP_TIMEOUT_READY=1 MCP_TIMEOUT_BIN=",
          "unset MCP_GITHUB_TOKEN",
          "MCP_REGISTRY_LOGIN_TOKEN=ghp_stubtoken123",
          loginLine,
          `echo "after=\${MCP_GITHUB_TOKEN:-unset}"`,
        ].join("\n"),
        [join(dir, "mcp-publisher").replace(/\\/g, "/")],
      );
      expect(status).toBe(0);
      expect(stdout.split(/\r?\n/)).toEqual(["argv=login github", "env=ghp_stubtoken123", "after=unset"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The check is behavioural, run in bash: a `ghp_*` glob accepted a bare
  // "ghp_" and a token with a trailing CR (a CRLF line in ~/.bash_profile),
  // which passed pre-flight and then failed the login after npm and the
  // GitHub release had shipped.
  it.each([
    ["a real-shaped classic PAT", `ghp_${"A1b2C3d4E5".repeat(3)}xyzzy0`, 0],
    ["a bare ghp_", "ghp_", 1],
    ["a classic PAT with a trailing CR", `ghp_${"A1b2C3d4E5".repeat(3)}xyzzy0\r`, 1],
    ["a classic PAT with a trailing space", `ghp_${"A1b2C3d4E5".repeat(3)}xyzzy0 `, 1],
    ["a gho_ OAuth token", `gho_${"A1b2C3d4E5".repeat(3)}xyzzy0`, 1],
    ["a fine-grained github_pat_ token", "github_pat_11AAAAAAA0abcdefghijkl_mnopqrstuvwxyz", 1],
    ["an empty value", "", 1],
  ])("registry_token_accepted: %s", (_label, token, expected) => {
    const { status } = runShell(
      releaseSh,
      ["registry_token_accepted"],
      'registry_token_accepted "$RELEASE_TEST_TOKEN"',
      [],
      { RELEASE_TEST_TOKEN: token },
    );
    expect(status).toBe(expected);
  });

  // A resume after the push: origin/main moving past the release commit made
  // HEAD fail to contain it, and pulling moved HEAD off the tag, so the
  // resume could not run at all. With v$VERSION on origin at HEAD, only
  // origin/main containing HEAD is required, and step 4 pushes nothing.
  it("a resume whose tag is already on origin at HEAD needs only origin/main to contain HEAD, and skips the push", () => {
    const body = shellFunction(releaseSh, "assert_up_to_date_with_origin");
    expect(body).toMatch(
      /if release_tag_pushed_at_head; then\n {4}if ! git merge-base --is-ancestor HEAD origin\/main; then/,
    );
    expect(body.indexOf("release_tag_pushed_at_head")).toBeLessThan(
      body.indexOf("git merge-base --is-ancestor origin/main HEAD"),
    );
    const tagCheck = shellFunction(releaseSh, "release_tag_pushed_at_head");
    expect(tagCheck).toMatch(/git ls-remote --tags origin "refs\/tags\/v\$\{VERSION\}"/);
    expect(tagCheck).toMatch(/\[ "\$\(git rev-parse "v\$\{VERSION\}\^\{commit\}"\)" = "\$\(git rev-parse HEAD\)" \]/);
    // Pre-flight runs the check, before step 1.
    const call = releaseSh.indexOf("\nassert_up_to_date_with_origin\n");
    expect(call).toBeGreaterThan(releaseSh.indexOf("assert_up_to_date_with_origin() {"));
    expect(call).toBeLessThan(releaseSh.indexOf('step 1 "Test and lint"'));
    // Step 4 re-reads both conditions and skips the push.
    const step4 = releaseSh.indexOf('step 4 "Push to origin"');
    const skip = releaseSh
      .slice(step4)
      .search(
        /if release_tag_pushed_at_head && git merge-base --is-ancestor HEAD origin\/main; then\n {2}info "[^"]*nothing to push"/,
      );
    expect(skip).toBeGreaterThan(0);
    expect(step4 + skip).toBeLessThan(releaseSh.indexOf("git push origin main --follow-tags", step4));
  });

  // The same check, run in bash against a scratch clone and its bare origin.
  it("release_tag_pushed_at_head is true only for a pushed tag, the same object on origin, naming HEAD", () => {
    const dir = mkdtempSync(join(tmpdir(), "caddy-mcp-resume-"));
    try {
      const script = [
        "set -e",
        'cd "$1"',
        "git init -q --bare origin.git",
        "git init -q -b main work && cd work",
        "git config user.email t@example.com && git config user.name t && git config commit.gpgsign false && git config tag.gpgsign false",
        "git remote add origin ../origin.git",
        "git commit -q --allow-empty -m one",
        "VERSION=1.0.0",
        "git tag -a v1.0.0 -m v1.0.0",
        "release_tag_pushed_at_head && echo pushed-before || echo unpushed",
        "git push -q origin main --follow-tags",
        "release_tag_pushed_at_head && echo pushed || echo unpushed-after",
        "git commit -q --allow-empty -m two",
        "release_tag_pushed_at_head && echo still-at-head || echo moved",
        "git checkout -q --detach v1.0.0",
        "git tag -d v1.0.0 >/dev/null && git tag -a v1.0.0 -m other",
        "release_tag_pushed_at_head && echo same-object || echo other-object",
        "VERSION=2.0.0",
        "release_tag_pushed_at_head && echo has-2 || echo no-2",
      ].join("\n");
      const { status, stdout } = runShell(releaseSh, ["release_tag_pushed_at_head"], script, [dir]);
      expect(status).toBe(0);
      expect(stdout.split(/\r?\n/)).toEqual(["unpushed", "pushed", "moved", "other-object", "no-2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Releases run end-to-end from the workstation; there is no CI mode to hand
  // a publish off to, and none of its dead branches should come back.
  it("has no CI mode: no IS_CI, release.yml hand-off, GITHUB_REF_NAME version or --provenance publish", () => {
    expect(releaseSh).not.toMatch(
      /IS_CI|release\.yml|GITHUB_REF_NAME|NODE_AUTH_TOKEN|--provenance|gh run (list|watch)/,
    );
    expect(releaseSh).not.toMatch(/github actions|oidc/i);
  });

  // The first mcp_bounded call sets the limit up; a flag inherited from the
  // environment must not stand in for that.
  it("sets the time limit up itself, whatever the environment carries", () => {
    expect(releaseSh).toMatch(/^MCP_TIMEOUT_READY=""$/m);
  });

  it("pins mcp-publisher 1.8.23 and verifies its tarball against an embedded hash per platform", () => {
    expect(releaseSh).toMatch(/^ {2}MCP_PUBLISHER_VERSION=1\.8\.23$/m);
    expect(releaseSh).not.toContain("releases/latest");
    expect(releaseSh).toMatch(
      /"https:\/\/github\.com\/modelcontextprotocol\/registry\/releases\/download\/v\$\{MCP_PUBLISHER_VERSION\}\/mcp-publisher_\$\{OS\}_\$\{ARCH\}\.tar\.gz"/,
    );
    // The official v1.8.23 tarball hashes, all six platforms.
    const hashes = Object.fromEntries(
      [...releaseSh.matchAll(/^ {4}([a-z]+_[a-z0-9]+)\) +MP_SHA256=([0-9a-f]+) ;;$/gm)].map((m) => [m[1], m[2]]),
    );
    expect(hashes).toEqual({
      darwin_amd64: "6f322f40c026617fa52d12fc759a180cb39a1b5faa4f6952d214985cb5dbb734",
      darwin_arm64: "8de65360d7f6334132f71418459eed525932f57f664bfaf1b9923b9df35c3a00",
      linux_amd64: "d338561760933e87af6dfce4673b0b9e76d2bb7b954f8d090a9285a77a2d449c",
      linux_arm64: "e51a5525015dafba9ec38a5a2efc624b9a224c0a5f6263332656b6e7ed53edf8",
      windows_amd64: "69addf31645af2fb8f2ca488efb5176237441f4b18e36f4fd55f9520a8980bcc",
      windows_arm64: "fb9ca557dcdcf13936b50f1ad06049c728d26c0682d99ce1ffc186bdcb2bbdd6",
    });
    // An unknown platform fails closed unless MCP_PUBLISHER names a binary.
    expect(releaseSh).toMatch(/^ {4}\*\) MP_SHA256="" ;;$/m);
    expect(releaseSh).toMatch(
      /else\n {4}\[ -n "\$MP_SHA256" \] \|\| fail "No pinned mcp-publisher checksum for \$\{OS\}\/\$\{ARCH\} -- set MCP_PUBLISHER/,
    );
    // A mismatch refuses before anything is extracted.
    const check = releaseSh.indexOf('if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(releaseSh.indexOf('tar xzf "$MP_TMP/mp.tar.gz"'));
    expect(releaseSh).toContain("refusing to install it");
    // Cached or fresh, the binary must report the pinned version.
    expect(releaseSh).toMatch(/\*"mcp-publisher \$\{MCP_PUBLISHER_VERSION\} "\*\) ;;/);
  });

  it("reuses a cached mcp-publisher only at an os/arch path with a sidecar naming the pinned hash", () => {
    expect(releaseSh).toMatch(
      /MP="\$HOME\/\.local\/bin\/mcp-publisher-v\$\{MCP_PUBLISHER_VERSION\}-\$\{OS\}_\$\{ARCH\}"/,
    );
    expect(releaseSh).toMatch(/MP_SIDECAR="\$\{MP\}\.sha256"/);
    expect(releaseSh).toMatch(/\[ "\$\(sed -n 's\/\^tarball=\/\/p' "\$MP_SIDECAR"\)" = "\$MP_SHA256" \]/);
    expect(releaseSh).toMatch(/\[ "\$\(sed -n 's\/\^binary=\/\/p' "\$MP_SIDECAR"\)" = "\$\(mp_sha256 "\$MP"\)" \]/);
    expect(releaseSh).toMatch(
      /printf 'tarball=%s\\nbinary=%s\\n' "\$MP_SHA256" "\$\(mp_sha256 "\$MP"\)" > "\$MP_SIDECAR"/,
    );
    // The sidecar is written only after the tarball hash check.
    expect(releaseSh.indexOf('if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then')).toBeLessThan(
      releaseSh.indexOf('> "$MP_SIDECAR"'),
    );
    // Windows arch comes from the environment: x64 Git Bash on ARM64 says x86_64.
    expect(releaseSh).not.toMatch(/^\s*ARCH=\$\(uname -m/m);
    expect(releaseSh).toMatch(/ARCH=\$\(mcp_publisher_arch "\$OS" "\$\(uname -m\)" "\$\{PROCESSOR_ARCHITEW6432:-\}"/);
  });

  // Args: os, uname -m, PROCESSOR_ARCHITEW6432, PROCESSOR_ARCHITECTURE,
  // PROCESSOR_IDENTIFIER.
  it.each([
    [
      "Git Bash under x64 emulation on ARM64",
      ["windows", "x86_64", "", "AMD64", "ARMv8 (64-bit) Family 8 Model 1"],
      "arm64",
    ],
    ["native ARM64 Windows", ["windows", "x86_64", "", "ARM64", "ARMv8 (64-bit)"], "arm64"],
    ["WOW64 on ARM64", ["windows", "i686", "ARM64", "x86", "ARMv8 (64-bit)"], "arm64"],
    ["x64 Windows", ["windows", "x86_64", "", "AMD64", "Intel64 Family 6 Model 154"], "amd64"],
    ["linux aarch64", ["linux", "aarch64", "", "", ""], "arm64"],
    ["linux x86_64", ["linux", "x86_64", "", "", ""], "amd64"],
    ["darwin arm64", ["darwin", "arm64", "", "", ""], "arm64"],
    ["darwin x86_64", ["darwin", "x86_64", "", "", ""], "amd64"],
  ])("mcp_publisher_arch: %s", (_label, args, expected) => {
    const { status, stdout } = runShell(releaseSh, ["mcp_publisher_arch"], 'mcp_publisher_arch "$@"', args);
    expect(status).toBe(0);
    expect(stdout).toBe(expected);
  });
});

describe("server.json against the MCP Registry's field limits", () => {
  // v0.18.0 of postgres-mcp hit this in production: the registry checks these
  // fields at publish, which runs AFTER npm publish, so a violation leaves the
  // version live on npm with no registry entry until a re-run. release.sh
  // checks the same fields before the version bump; this keeps `npm test`
  // honest about them too. Numbers from the 2025-12-11 schema server.json
  // declares; lengths are CODE POINTS, which is what JSON Schema maxLength
  // counts.
  const pkg = readJson("package.json");
  const server = readJson("server.json");
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  it("has a 1-100 code point description", () => {
    const length = typeof server.description === "string" ? [...server.description].length : -1;
    expect(
      length >= 1 && length <= 100,
      `server.json description is ${length} code points; the registry allows 1-100`,
    ).toBe(true);
  });

  it("has a 1-100 code point title when it declares one", () => {
    if (server.title === undefined) return;
    const length = typeof server.title === "string" ? [...server.title].length : -1;
    expect(length >= 1 && length <= 100, `server.json title is ${length} code points; the registry allows 1-100`).toBe(
      true,
    );
  });

  it("has a registry name in the namespace pattern, 3-200 code points", () => {
    const name = String(server.name);
    const length = [...name].length;
    expect(name, "name must be namespace/server").toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(length, `name is ${length} code points; the registry allows 3-200`).toBeGreaterThanOrEqual(3);
    expect(length, `name is ${length} code points; the registry allows 3-200`).toBeLessThanOrEqual(200);
    expect(server.name, "server.json name must equal package.json mcpName").toBe(pkg.mcpName);
  });

  it("declares the npm package by its package.json name, over stdio", () => {
    const packages = server.packages as Array<{
      identifier?: string;
      registryType?: string;
      transport?: { type?: string };
    }>;
    expect(packages[0]?.registryType).toBe("npm");
    expect(packages[0]?.identifier).toBe(pkg.name);
    expect(packages[0]?.transport?.type).toBe("stdio");
  });

  it("release.sh checks these limits before the version bump", () => {
    const guard = releaseSh.indexOf("REGISTRY_FIELD_ERRS=$(node -e");
    expect(guard, "release.sh: no MCP Registry field-limit guard found").toBeGreaterThan(0);
    const bumpAt = releaseSh.indexOf('npm version "$VERSION" --no-git-tag-version');
    expect(bumpAt, "release.sh: version bump not found").toBeGreaterThan(0);
    expect(guard, "the field-limit guard must run before the version bump").toBeLessThan(bumpAt);
    expect(releaseSh).toMatch(/dLen > 100/);
    expect(releaseSh).toMatch(/tLen > 100/);
    expect(releaseSh).toMatch(/registryType !== "npm"/);
    expect(releaseSh).toMatch(/server\.json violates the MCP Registry schema/);
  });
});
