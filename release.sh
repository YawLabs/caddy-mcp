#!/bin/bash
# =============================================================================
# Release script -- build, tag, publish to npm, create GitHub release.
# =============================================================================
# Usage:
#   ./release.sh <version>     local mode -- bumps, commits, tags, pushes, then
#                              relies on CI (or local npm session) to publish.
#   ./release.sh               CI mode -- derives version from $GITHUB_REF_NAME,
#                              skips commit/tag/push (already done), publishes
#                              via $NODE_AUTH_TOKEN.
#
# If interrupted, re-run with the same version -- each step is idempotent.
# =============================================================================

set -euo pipefail
trap 'echo -e "\n\033[0;31m  x Release failed at line $LINENO (exit code $?)\033[0m"' ERR

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

step() { echo -e "\n${CYAN}=== [$1/$TOTAL_STEPS] $2 ===${NC}"; }
info() { echo -e "${GREEN}  - $1${NC}"; }
warn() { echo -e "${YELLOW}  ! $1${NC}"; }
fail() { echo -e "${RED}  x $1${NC}"; exit 1; }

# --- CHANGELOG promotion (ported from aws-mcp) -----------------------------
# This script never touched CHANGELOG.md. The [Unreleased] heading was promoted
# by hand in a separate "docs: promote [Unreleased] to x.y.z" commit when
# someone remembered, and otherwise not at all -- 2.4.1 and 2.5.0 shipped with
# no entry, on top of the older gaps the note at the top of the file admits to
# -- and step 6 built the GitHub release notes from commit subjects regardless,
# so every release page showed raw subjects even when a hand-written entry
# existed.
#
# Every release now gets a `## [<version>]` entry, and step 6 sources the
# release notes from it:
#   * [Unreleased] has content -> it becomes the version section, and a fresh,
#     empty [Unreleased] heading is left above it for the next change.
#   * [Unreleased] is empty or absent -> a version section is generated from
#     the commit subjects since the previous tag. Raw subjects are less than a
#     hand-written entry, but a version with no entry at all reads as a mistake.
#   * The Keep-a-Changelog link references at the bottom, when the file has
#     them, are moved along: [Unreleased] compares from the new tag, and the
#     version gets its own compare link.

changelog_section() {
  [ -f CHANGELOG.md ] || return 0
  awk -v heading="$1" '
    index($0, "## [" heading "]") == 1 { capture=1; next }
    capture && /^## \[/ { exit }
    capture { print }
  ' CHANGELOG.md
}

# True when a section body carries any non-whitespace content.
changelog_nonempty() { [ -n "$(echo "$1" | tr -d '[:space:]')" ]; }

# Reuse whatever separator this file already puts between version and date.
# The fleet mixes an em-dash and "--"; promoting with a hardcoded one would
# introduce a third style into whichever repos do not use it.
changelog_dash() {
  local d
  d=$(sed -nE 's/^## \[[0-9][^]]*\][[:space:]]+([^[:space:]]+)[[:space:]]+[0-9]{4}-[0-9]{2}-[0-9]{2}.*/\1/p' CHANGELOG.md 2>/dev/null | head -1)
  if [ -n "$d" ]; then printf '%s' "$d"; else printf '%s' '--'; fi
}

# The tag this release is compared against, for both the CHANGELOG entry and
# step 6's fallback release notes: the HIGHEST-VERSIONED vX.Y.Z tag reachable
# from HEAD, other than this release's own (a re-run after tagging must not
# compare the version with itself). Empty on a first release.
#
# One method for both callers -- they used to differ (git describe here, a
# version sort over ALL tags in step 6), so the CHANGELOG and the release page
# could name different previous releases. Why this one:
#   * reachable from HEAD (--merged), so `<prev>..HEAD` is a real ancestry
#     range -- a version sort over every tag can pick one from a branch this
#     release never merged, and the range then lists the wrong commits;
#   * version-sorted rather than git describe's "nearest by topology", so a
#     merge that brings an older tag closer to HEAD than the last release
#     cannot win;
#   * only plain vX.Y.Z tags, the only shape this script ever creates.
prev_release_tag() {
  git tag --merged HEAD --sort=-v:refname --list 'v*' 2>/dev/null \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | grep -vxF "v${VERSION}" | head -1 || true
}

# The body of a generated entry: one bullet per commit subject since the
# previous tag, newest first, with version-bump commits dropped.
changelog_generated_body() {
  local prev=$1 range subjects
  if [ -n "$prev" ]; then range="${prev}..HEAD"; else range="HEAD"; fi
  subjects=$(git log --no-merges --format='%s' "$range" 2>/dev/null \
    | grep -vE '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed 's/^/- /' || true)
  [ -n "$subjects" ] || subjects="- Maintenance release; no changes since ${prev:-the previous release}."
  printf '### Changed\n%s\n' "$subjects"
}

# Keep-a-Changelog link references, when the file uses them: [Unreleased]
# compares from the new tag, and the version gets its own compare link (or a
# tag link on a first release). A version link that already exists is kept.
changelog_update_links() {
  local prev=$1 tmp
  grep -qE '^\[Unreleased\]: .*/compare/.*\.\.\.HEAD' CHANGELOG.md || return 0
  tmp=$(mktemp)
  awk -v ver="$VERSION" -v prev="$prev" -v have_link="$(grep -c "^\[${VERSION}\]: " CHANGELOG.md || true)" '
    !done && /^\[Unreleased\]: .*\/compare\/.*\.\.\.HEAD/ {
      url=$0; sub(/^\[Unreleased\]: /, "", url); sub(/\/compare\/.*$/, "", url)
      print "[Unreleased]: " url "/compare/v" ver "...HEAD"
      if (have_link == 0) {
        if (prev != "") print "[" ver "]: " url "/compare/" prev "...v" ver
        else print "[" ver "]: " url "/releases/tag/v" ver
      }
      done=1; next
    }
    { print }
  ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md link update failed"; }
  mv "$tmp" CHANGELOG.md
}

# Make sure `## [<version>] <dash> <today>` exists: promote [Unreleased] when it
# has content, otherwise generate the section from the commit subjects.
promote_changelog() {
  [ -f CHANGELOG.md ] || return 0
  local prev
  prev=$(prev_release_tag)
  if changelog_nonempty "$(changelog_section "$VERSION")"; then
    info "CHANGELOG.md already has an entry for v${VERSION}"
    changelog_update_links "$prev"
    return 0
  fi
  local today tmp dash heading body
  today=$(date +%F)
  dash=$(changelog_dash)
  heading="## [${VERSION}] ${dash} ${today}"
  tmp=$(mktemp)
  if changelog_nonempty "$(changelog_section "Unreleased")"; then
    # Rewrite only the FIRST [Unreleased] heading: a stray later mention (a link
    # reference, a quoted example) must not become a second, bogus heading.
    awk -v repl="$heading" '
      !promoted && index($0, "## [Unreleased]") == 1 { print "## [Unreleased]"; print ""; print repl; promoted=1; next }
      { print }
    ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md promotion failed"; }
    info "CHANGELOG.md: promoted [Unreleased] -> [${VERSION}] ${dash} ${today}"
  else
    body=$(changelog_generated_body "$prev")
    warn "CHANGELOG.md has no [Unreleased] content -- writing [${VERSION}] from the commit subjects since ${prev:-the first commit}; edit it if they undersell the release"
    # Insert below an empty [Unreleased] heading, else above the first version
    # heading, else at the end of the file.
    awk -v heading="$heading" -v body="$body" '
      !done && index($0, "## [Unreleased]") == 1 { print; print ""; print heading; print ""; print body; done=1; next }
      !done && /^## \[/ { print heading; print ""; print body; print ""; done=1 }
      { print }
      END { if (!done) { print ""; print heading; print ""; print body } }
    ' CHANGELOG.md > "$tmp" || { rm -f "$tmp"; fail "CHANGELOG.md entry generation failed"; }
    info "CHANGELOG.md: added [${VERSION}] ${dash} ${today} from commit subjects"
  fi
  mv "$tmp" CHANGELOG.md
  changelog_update_links "$prev"
}

# Backstop for the promotion above: every release has an entry now, so a
# missing one means promote_changelog did not run or did not land, and the
# release notes in step 6 would silently fall back to commit subjects.
assert_changelog_promoted() {
  [ -f CHANGELOG.md ] || return 0
  changelog_nonempty "$(changelog_section "$VERSION")" && return 0
  fail "CHANGELOG.md has no '## [${VERSION}]' entry -- promote_changelog did not run or did not land."
}

# Release notes for step 6: the version's changelog section, trimmed of the
# blank lines around it; commit subjects only when there is no changelog.
release_notes() {
  local notes
  notes=$(changelog_section "$VERSION" | sed -e '/./,$!d' | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}')
  if changelog_nonempty "$notes"; then
    printf '%s\n' "$notes"
  elif [ -n "${1:-}" ] && [ "$1" != "v${VERSION}" ]; then
    git log --oneline "${1}..v${VERSION}" --no-decorate | sed 's/^[a-f0-9]* /- /'
  else
    printf 'Initial release\n'
  fi
}

# True when npm itself serves ${PKG_NAME}@${VERSION}: a 200 from the
# per-version document, the exact URL the MCP Registry's validator fetches. NOT
# `npm view`: that reads the whole packument, which registry.npmjs.org serves
# from Cloudflare's edge for up to 300 s (Cache-Control: public, max-age=300;
# measured 2026-09-28 still HIT with no-cache request headers), so right after
# a publish it can keep saying the version is absent. The per-version document
# is served uncached (CF-Cache-Status DYNAMIC). The `_` query is belt-and-braces
# against that changing; npm ignores it. Probe-only: any failure reads as "not
# served".
npm_version_live() {
  local code
  if command -v curl >/dev/null 2>&1; then
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 \
      -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
      "https://registry.npmjs.org/${PKG_NAME_URL}/${VERSION}?_=$(date +%s)${RANDOM}" 2>/dev/null || true)
    [ "$code" = "200" ]
  else
    [ "$(npm view "${PKG_NAME}@${VERSION}" version --prefer-online 2>/dev/null || echo "")" = "$VERSION" ]
  fi
}

# SKIP_LINT=1 escape hatch -- wraps `npm`/`pnpm` so lint-related runs are
# no-ops.
#
# THIS SHOULD NOW BE UNNECESSARY, and reaching for it is a signal something
# regressed. `npm run lint` routes through scripts/lint.mjs, which picks a
# biome binary that works on the host -- including Windows ARM64, where some
# biome versions ship a broken arm64 executable, so the wrapper provisions the
# x64 build of the SAME version and runs that under emulation. Verified: `npm
# run lint` exits 0 on that host.
#
# The earlier text here blamed "the MINGW64-ARM64 npm-run-script wrapper" and
# offered `npx biome check src/` direct as a way to verify formatting instead.
# The first was wrong: `npm run` is fine on that host, and so is invoking biome
# directly. When the crash happens it is inside the specific version of
# `@biomejs/cli-win32-arm64/biome.exe` that is installed -- measured on this
# host, 2.5.4 exits 139 while 2.4.16 and 2.5.13 run correctly -- so it is a
# per-version packaging bug, not a property of arm64 and not a property of npm.
# `npx biome` is not a substitute either, though: it runs whichever arm64
# binary is installed, so on an affected version it crashes the same way.
#
# There is also no CI behind this: the repo has no .github/workflows and
# GitHub Actions is disabled on it, so step 1's `npm run lint` is the ONLY
# lint gate. Skipping it means the release is published unlinted, full stop.
#
# So: only set SKIP_LINT=1 if scripts/lint.mjs cannot produce a result at all,
# and treat that as a bug to fix rather than a step to routinely skip.
if [ "${SKIP_LINT:-}" = "1" ]; then
  npm() {
    if [ "$1" = "run" ] && [[ "$2" == lint* ]]; then
      warn "SKIP_LINT=1 -- noop 'npm run $2'"
      return 0
    fi
    command npm "$@"
  }
  pnpm() {
    if [ "$1" = "run" ] && [[ "$2" == lint* ]]; then
      warn "SKIP_LINT=1 -- noop 'pnpm run $2'"
      return 0
    fi
    command pnpm "$@"
  }
fi

TOTAL_STEPS=8

VERSION="${1:-}"
IS_CI="${CI:-false}"

# In CI the version comes from the tag that triggered the workflow.
if [ -z "$VERSION" ]; then
  if [ "$IS_CI" = "true" ] && [ -n "${GITHUB_REF_NAME:-}" ]; then
    VERSION="${GITHUB_REF_NAME#v}"
    info "CI mode -- version $VERSION from tag $GITHUB_REF_NAME"
  else
    echo "Usage: ./release.sh <version>"
    exit 1
  fi
fi

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Invalid version: $VERSION"

echo -e "${CYAN}Pre-flight checks...${NC}"
command -v node >/dev/null || fail "node not installed"
command -v npm >/dev/null  || fail "npm not installed"
# gh is only required outside CI (CI uses GITHUB_TOKEN via gh, but the binary
# may not be on the runner image; the GitHub-release step in CI is gh-only too,
# so still require it there).
command -v gh >/dev/null   || fail "gh CLI not installed"
# jq rewrites server.json in step 2, AFTER `npm version` has dirtied
# package.json. Missing it there would strand the bump, and the re-run the
# header promises would then stop on "Working directory not clean".
command -v jq >/dev/null   || fail "jq not installed"

CURRENT_VERSION=$(node -p "require('./package.json').version")
# Read once: unlike the version, the package name is never written by this
# script, so it cannot change mid-run. Used by every npm read and message below.
PKG_NAME=$(node -p "require('./package.json').name")
[ -n "$PKG_NAME" ] || fail "package.json has no name"
# The registry's per-version URL escapes the scope slash: @yawlabs%2Fpkg.
PKG_NAME_URL="${PKG_NAME/\//%2F}"

# True when this release's push already happened: v$VERSION exists locally
# and on origin, as the same tag object, and names HEAD. Reads git and origin
# on every call, never a cached answer. Called only in conditions (set -e does
# not apply there).
release_tag_pushed_at_head() {
  git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null || return 1
  [ "$(git rev-parse "v${VERSION}^{commit}")" = "$(git rev-parse HEAD)" ] || return 1
  local origin_tag_sha
  origin_tag_sha=$(git ls-remote --tags origin "refs/tags/v${VERSION}" 2>/dev/null | awk '{print $1}' || true)
  [ -n "$origin_tag_sha" ] && [ "$origin_tag_sha" = "$(git rev-parse "refs/tags/v${VERSION}")" ]
}

# HEAD must contain origin/main before anything is committed or tagged:
# otherwise step 4's push is refused as a non-fast-forward AFTER the bump
# commit and tag exist locally, leaving both to unwind before the re-run.
# Fetched fresh on every call (the same `origin` remote step 4 pushes to).
#
# The exception is a resume whose push already happened
# (release_tag_pushed_at_head). Nothing will be pushed then (step 4 skips the
# push), so origin/main moving on past the release commit is harmless -- and
# requiring HEAD to contain it would make the resume impossible, since pulling
# moves HEAD off the tag. That case only requires origin/main to contain HEAD,
# i.e. the release commit really landed on main.
assert_up_to_date_with_origin() {
  git fetch --quiet origin main \
    || fail "git fetch origin main failed -- cannot confirm HEAD contains origin/main. Fix remote access and re-run."
  if release_tag_pushed_at_head; then
    if ! git merge-base --is-ancestor HEAD origin/main; then
      fail "v${VERSION} is on origin at HEAD ($(git rev-parse --short HEAD)), but origin/main ($(git rev-parse --short origin/main)) does not contain that commit -- the release commit never landed on main. Resolve that before re-running."
    fi
    return 0
  fi
  if ! git merge-base --is-ancestor origin/main HEAD; then
    fail "HEAD does not contain origin/main ($(git rev-parse --short origin/main)) -- local main is behind or diverged. Pull/rebase first, then re-run."
  fi
}

if [ "$IS_CI" != "true" ]; then
  [ -z "$(git status --porcelain)" ] || fail "Working directory not clean -- commit or stash changes before releasing"
  # Step 4 pushes `main` and step 5 publishes the working tree: from any other
  # branch the npm package and the pushed tag would carry commits main never
  # got. (CI checks out the tag detached, so this is local-only.)
  CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD)
  [ "$CURRENT_BRANCH" = "main" ] || fail "On branch '$CURRENT_BRANCH' -- releases are cut from main. Check out main and re-run."
  assert_up_to_date_with_origin
  # The CI-mode branches (this one, and the resume check and the hand-off in
  # step 5) are inert in this repo until a
  # .github/workflows/release.yml exists. Kept so release.sh stays in step with
  # the sibling @yawlabs repos it is shared with.
  #
  # If a CI release workflow exists, a missing local npm session is fine --
  # pushing the v* tag in step 4 will trigger CI to publish via NPM_TOKEN,
  # and step 5 here will then see "Already published -- skipping". Only
  # require a local session when there is no CI fallback to defer to.
  if [ ! -f .github/workflows/release.yml ]; then
    npm whoami >/dev/null 2>&1 || fail "npm is not authenticated. The automation token in ~/.npmrc is missing or dead -- replace it with a new automation token from npmjs.com (Access Tokens -> Generate -> Automation). Do NOT run 'npm login --auth-type=web': it overwrites the automation token with a 2FA-bound web session."
  elif ! npm whoami >/dev/null 2>&1; then
    warn "No local npm session, but .github/workflows/release.yml exists -- fine if that workflow publishes on tag push (step 5 hands off to CI when release.yml runs npm publish); if it does not, step 5's local publish will fail."
  fi
fi

# True for the only GitHub token kind that can publish io.github.YawLabs/*:
# a classic personal access token (ghp_). The registry refuses other kinds at
# login with a 401 -- "This type of token is not accepted" -- including the
# gho_ OAuth token `gh auth token` returns after a browser `gh auth login`
# (aws-mcp v2.7.6's step 7 died on exactly that, after npm and the GitHub
# release had shipped). A fine-grained github_pat_ token logs in, but cannot
# be relied on to read org roles, and the interactive `mcp-publisher login
# github` device flow cannot read them at all: its session publishes only
# io.github.<user>/*, and an org namespace gets a 403. So the classic PAT
# with read:org it is. The registry started refusing gho_ on 2026-12-06
# (GHSA-gffq-g4jm-4rph, upstream 37538c7 "Tighten GitHub token validation").
#
# The whole token must be ghp_ plus letters and digits, not just start with
# ghp_: a `ghp_*` glob also accepted a bare "ghp_", and a token carrying a
# trailing CR from a CRLF line in ~/.bash_profile -- both passed pre-flight,
# then failed at the step 7 login, after npm and the GitHub release shipped.
registry_token_accepted() {
  [[ "$1" =~ ^ghp_[A-Za-z0-9]+$ ]]
}

# The mcp-publisher release asset arch: amd64 or arm64. On Windows it comes
# from the environment, not `uname -m`: Git Bash is an x64 build, and under
# x64 emulation on an ARM64 machine it reports x86_64 -- and so do
# PROCESSOR_ARCHITECTURE (AMD64) and PROCESSOR_ARCHITEW6432 (unset), so
# PROCESSOR_IDENTIFIER ("ARMv8 (64-bit) ...") is read too. Args: os uname-m
# PROCESSOR_ARCHITEW6432 PROCESSOR_ARCHITECTURE PROCESSOR_IDENTIFIER.
mcp_publisher_arch() {
  if [ "$1" = "windows" ]; then
    case "${3:-}|${4:-}|${5:-}" in
      ARM64\|* | *\|ARM64\|* | *\|ARMv8* | *\|ARM64*) echo arm64; return ;;
    esac
  fi
  echo "$2" | sed 's/x86_64/amd64/;s/aarch64/arm64/'
}

# ---- MCP Registry credential (step 7) ----
# Checked HERE, in pre-flight, so a credential the registry will refuse stops
# the run before anything ships -- found out at step 7, npm and the GitHub
# release would already be out. Checked again at step 7, which re-reads
# MCP_REGISTRY_TOKEN rather than carrying this call's result over.
#
# The only route this script supports is MCP_REGISTRY_TOKEN set to a classic
# PAT (ghp_) with read:org, owned by a YawLabs org Owner (see
# registry_token_accepted for why nothing else works). There is deliberately
# no `gh auth token` fallback any more: gh's token is a gho_ OAuth token after
# a browser login, which the registry refuses.
# Sets MCP_REGISTRY_LOGIN_TOKEN; MCP_REGISTRY_TOKEN itself is never rewritten.
resolve_registry_auth() {
  MCP_REGISTRY_LOGIN_TOKEN="${MCP_REGISTRY_TOKEN:-}"
  local routes="Publishing io.github.YawLabs/* needs 'mcp-publisher login github --token <classic PAT with the read:org scope>': set MCP_REGISTRY_TOKEN to a classic personal access token (ghp_) with read:org, owned by a YawLabs org Owner. The interactive 'mcp-publisher login github' cannot read org roles, and a gho_ token from 'gh auth token' is refused."
  if [ -z "$MCP_REGISTRY_LOGIN_TOKEN" ]; then
    fail "MCP_REGISTRY_TOKEN is unset. ${routes}"
  fi
  if ! registry_token_accepted "$MCP_REGISTRY_LOGIN_TOKEN"; then
    if [[ "$MCP_REGISTRY_LOGIN_TOKEN" == ghp_* ]]; then
      fail "MCP_REGISTRY_TOKEN starts with ghp_ but is not ghp_ followed only by letters and digits -- empty after the prefix, or carrying whitespace such as a trailing CR from a CRLF line in ~/.bash_profile. ${routes}"
    fi
    local kind="an unrecognized"
    # Only a short lowercase prefix is ever printed -- never the token itself.
    [[ "$MCP_REGISTRY_LOGIN_TOKEN" =~ ^([a-z]{2,4}|github_pat)_ ]] && kind="a ${BASH_REMATCH[1]}_"
    fail "MCP_REGISTRY_TOKEN is ${kind} token, not a classic PAT (ghp_). ${routes}"
  fi
}
if [ -f server.json ]; then
  resolve_registry_auth
  info "MCP Registry: MCP_REGISTRY_TOKEN is a classic PAT"
fi

if [ "$CURRENT_VERSION" = "$VERSION" ]; then
  info "Resuming release v${VERSION}"
else
  info "Current version: $CURRENT_VERSION -> $VERSION"
fi

if [ "$IS_CI" != "true" ] && [ "$CURRENT_VERSION" != "$VERSION" ]; then
  echo -e "\n${YELLOW}About to release v${VERSION}.${NC}"
  if [ -t 0 ]; then
    read -p "Continue? (y/N) " -n 1 -r
    echo
    [[ $REPLY =~ ^[Yy]$ ]] || { echo "Aborted."; exit 0; }
  else
    # Belongs to the `[ -t 0 ]` test, not to the outer one. Previously this sat
    # on the OUTER else, so a resume run (CURRENT_VERSION == VERSION) printed
    # "Non-interactive shell" in an interactive terminal, and the `step 1`
    # header was skipped even though the checks below still ran.
    info "Non-interactive shell -- proceeding without confirmation"
  fi
fi

# Runs on every path, including a resume, so the header always matches the work.
step 1 "Test and lint"
npm run build || fail "Build failed"
npm run lint || fail "Lint failed"
npm run typecheck || fail "Type check failed"
npm test || fail "Tests failed"

# --- oam floor: consistent and current ----------------------------------------
# `npm test` already ran the offline half (src/tests/oam-floor.test.ts: every
# floor claim in the repo agrees with OAM_MIN). This adds the online half: is
# OAM_MIN behind the latest published oam release? The launcher is verified on
# one oam release at a time, so a stale floor means shipping on an oam nobody
# re-verified against. Exits non-zero when the floor is behind;
# CADDY_MCP_ALLOW_STALE_OAM=1 is the deliberate way past it. A machine with no
# network is not a failure -- the check says so and continues.
if [ -f scripts/check-oam-floor.mjs ]; then
  echo ""
  node scripts/check-oam-floor.mjs || fail "oam floor check failed -- see above. Set CADDY_MCP_ALLOW_STALE_OAM=1 to release on the old floor deliberately."
fi

# --- Yaw MCP floor: consistent, and a warning when stale ----------------------
# Drift (YAW_MCP_MIN vs the README claim and any @yawlabs/mcp-compliance
# devDependency) fails the release, and `npm test` already ran that half
# (src/tests/yaw-mcp-floor.test.ts). A newer @yawlabs/mcp on npm is only a
# WARNING -- nothing at runtime reads this floor -- so it prints and the release
# continues. Offline it says so and passes.
echo ""
YAW_FLOOR_OUT=$(node scripts/check-yaw-mcp-floor.mjs 2>&1) || { echo "$YAW_FLOOR_OUT"; fail "Yaw MCP floor drift -- see above."; }
echo "$YAW_FLOOR_OUT"
if echo "$YAW_FLOOR_OUT" | grep -q "WARNING"; then
  warn "Yaw MCP floor is behind the latest @yawlabs/mcp -- continuing"
else
  info "Yaw MCP floor has no drift"
fi

# --- Live-Caddy admin-API semantics gate -------------------------------------
# The tests in src/tests/integration.test.ts are the ONLY thing pinning the
# Caddy contracts this server is built on: PUT at an array index INSERTS (it
# never replaces), PATCH is the verb that replaces an @id in place, a stale
# If-Match yields 412, and Node's fetch needs a matching Origin to clear Caddy's
# admin allowlist. `npm test` skips every one of them unless
# CADDY_MCP_INTEGRATION=1 -- so without this gate, a Caddy release that changed
# any of those contracts ships silently and breaks only for users.
#
# It runs against a SCRATCH Caddy on its own admin port, never whatever the
# developer has running: the suite's beforeEach does `loadConfig({})`, which
# would wipe the config of any Caddy listening on 2019.
#
# SKIP_INTEGRATION=1 bypasses it (mirrors SKIP_LINT above).
if [ "${SKIP_INTEGRATION:-}" = "1" ]; then
  warn "SKIP_INTEGRATION=1 -- live-Caddy admin-API semantics NOT verified for this release"
elif ! command -v caddy >/dev/null 2>&1; then
  fail "caddy is not on PATH -- needed to verify admin-API semantics against a scratch instance. Install Caddy, or re-run with SKIP_INTEGRATION=1 to release without that verification."
else
  INTEGRATION_ADMIN_PORT="${INTEGRATION_ADMIN_PORT:-2999}"
  INTEGRATION_ADMIN_URL="http://localhost:${INTEGRATION_ADMIN_PORT}"
  # Two guards keep the suite off a Caddy this script did not start -- an
  # orphan from an aborted release, or the developer's own -- whose config the
  # suite's `loadConfig({})` would wipe. A plain readiness probe cannot tell:
  # it succeeds on the first HTTP answer from whoever holds the port, and a
  # scratch caddy that lost the bind may not have exited yet when it does.
  #
  # 1. Refuse an occupied port before starting anything. Without -f, curl
  #    exits 0 on ANY HTTP response, error statuses included; only "nothing
  #    listening" fails it.
  if curl -sS -m 2 -o /dev/null "${INTEGRATION_ADMIN_URL}/config/" 2>/dev/null; then
    fail "something already answers on ${INTEGRATION_ADMIN_URL} -- refusing to run the integration suite against a Caddy this script did not start (it would wipe that instance's config). Stop it, or set INTEGRATION_ADMIN_PORT to a free port."
  fi
  # 2. Start ours with a config carrying a one-off @id, and count it up only
  #    when /id/<that id> answers: no other Caddy knows the id, so a process
  #    that grabbed the port in between can never pass for ours.
  CADDY_SCRATCH_ID="caddy-release-$$-${RANDOM}-$(date +%s)"
  CADDY_SCRATCH_LOG="$(mktemp -t caddy-release-XXXXXX.log)"
  CADDY_SCRATCH_CONFIG="$(mktemp -t caddy-release-config-XXXXXX)"
  printf '{"admin":{"listen":"localhost:%s","@id":"%s"}}\n' "$INTEGRATION_ADMIN_PORT" "$CADDY_SCRATCH_ID" >"$CADDY_SCRATCH_CONFIG"
  #    CADDY_ADMIN as well as admin.listen: the suite loads {} before each test,
  #    and a config with no admin block re-binds to the DEFAULT admin address,
  #    which CADDY_ADMIN sets. Without it the instance moves to localhost:2019
  #    after the first test -- possibly onto the developer's own Caddy.
  CADDY_ADMIN="localhost:${INTEGRATION_ADMIN_PORT}" caddy run --config "$CADDY_SCRATCH_CONFIG" >"$CADDY_SCRATCH_LOG" 2>&1 &
  CADDY_SCRATCH_PID=$!
  # Reap the scratch instance on EVERY exit path, including `fail`'s exit 1.
  trap 'kill "$CADDY_SCRATCH_PID" 2>/dev/null || true; rm -f "$CADDY_SCRATCH_CONFIG"' EXIT

  CADDY_SCRATCH_UP=0
  for _ in $(seq 1 40); do
    if curl -fsS -m 2 -o /dev/null "${INTEGRATION_ADMIN_URL}/id/${CADDY_SCRATCH_ID}" 2>/dev/null; then
      CADDY_SCRATCH_UP=1
      break
    fi
    sleep 0.25
  done
  if [ "$CADDY_SCRATCH_UP" != "1" ]; then
    warn "scratch Caddy log: $CADDY_SCRATCH_LOG"
    if ! kill -0 "$CADDY_SCRATCH_PID" 2>/dev/null; then
      fail "scratch Caddy exited -- port ${INTEGRATION_ADMIN_PORT} may already be in use. Refusing to run the integration suite against a Caddy this script did not start (it would wipe that instance's config). Free the port, or set INTEGRATION_ADMIN_PORT to another one."
    fi
    fail "scratch Caddy never answered as itself (/id/${CADDY_SCRATCH_ID}) on ${INTEGRATION_ADMIN_URL}"
  fi
  info "scratch Caddy up on ${INTEGRATION_ADMIN_URL} (pid $CADDY_SCRATCH_PID)"

  CADDY_MCP_INTEGRATION=1 CADDY_ADMIN_URL="$INTEGRATION_ADMIN_URL" \
    npx vitest run src/tests/integration.test.ts \
    || fail "Live-Caddy integration tests failed -- Caddy admin-API semantics have changed"

  kill "$CADDY_SCRATCH_PID" 2>/dev/null || true
  trap - EXIT
  rm -f "$CADDY_SCRATCH_LOG" "$CADDY_SCRATCH_CONFIG"
  info "admin-API semantics verified against $(caddy version 2>/dev/null | head -1)"
fi

info "All checks passed"

step 2 "Bump version to $VERSION"
# Re-read rather than reuse the pre-flight value: step 1 ran the build, the
# tests and the integration suite, and the decision below must rest on what
# package.json says now, not on what it said before all of that.
CURRENT_VERSION=$(node -p "require('./package.json').version")
if [ "$CURRENT_VERSION" = "$VERSION" ]; then
  info "Already at v${VERSION} -- skipping"
else
  npm version "$VERSION" --no-git-tag-version
  info "package.json updated"
fi

# server.json is published to the MCP Registry in step 7 and must match the
# tag's version. This runs UNCONDITIONALLY (not inside the bump else above)
# so a resume run where package.json was bumped in a prior invocation still
# syncs server.json -- otherwise mcp-publisher tries to re-publish the
# previous version and gets 400 "cannot publish duplicate version".
# Idempotent: the inner if skips the write when server.json is already in
# sync, so a clean re-run produces no working-tree dirt.
if [ -f server.json ]; then
  CURRENT_SERVER_VERSION=$(jq -r '.version' server.json 2>/dev/null || echo "")
  if [ "$CURRENT_SERVER_VERSION" != "$VERSION" ]; then
    jq --arg v "$VERSION" '.version = $v | .packages[0].version = $v' server.json > server.tmp
    mv server.tmp server.json
    info "server.json synced to $VERSION"
  fi
fi

# Promote the heading BEFORE the bump commit, so the rewrite is committed
# with the version bump rather than left dirty in the working tree.
promote_changelog
assert_changelog_promoted

step 3 "Commit and tag"
if [ "$IS_CI" = "true" ]; then
  info "CI mode -- commit/tag already exist on the triggering ref, skipping"
else
  BUMP_FILES="package.json package-lock.json"
  [ -f CHANGELOG.md ] && BUMP_FILES="$BUMP_FILES CHANGELOG.md"
  [ -f server.json ] && BUMP_FILES="$BUMP_FILES server.json"
  if [ -n "$(git status --porcelain $BUMP_FILES 2>/dev/null)" ]; then
    git add $BUMP_FILES
    git commit -m "v${VERSION}"
    info "Committed version bump"
  else
    info "Already committed -- skipping"
  fi
  if git tag -l "v${VERSION}" | grep -q "v${VERSION}"; then
    info "Tag v${VERSION} already exists -- skipping"
  else
    # Annotated (-a) so `git push --follow-tags` below picks it up;
    # lightweight tags are ignored by --follow-tags and would silently
    # fail to publish (release commit lands but tag-push is a no-op).
    git tag -a "v${VERSION}" -m "v${VERSION}"
    info "Tag v${VERSION} created"
  fi
fi

step 4 "Push to origin"
if [ "$IS_CI" = "true" ]; then
  info "CI mode -- already pushed (this run was triggered by the push), skipping"
else
  # --follow-tags pushes only annotated tags reachable from the pushed
  # commits, not every local tag. Avoids accidentally publishing dangling
  # experimental tags that happen to be lying around.
  # Tag-drift safety: refuse to push if origin already has a tag at this name
  # pointing to a different commit (rewound tag elsewhere, parallel release race).
  # Without this check, `git push --follow-tags` SILENTLY skips updating the
  # tag on origin (the tag exists, no fast-forward happens). The main push
  # reports success, but origin's tag stays at the old SHA -- and the later
  # `gh release create` step then creates a GitHub release linked to that
  # stale commit while npm carries the new one.
  ORIGIN_TAG_SHA=$(git ls-remote --tags origin "refs/tags/v${VERSION}" 2>/dev/null | awk '{print $1}')
  if [ -n "$ORIGIN_TAG_SHA" ]; then
    LOCAL_TAG_SHA=$(git rev-parse "v${VERSION}")
    if [ "$ORIGIN_TAG_SHA" != "$LOCAL_TAG_SHA" ]; then
      fail "Tag v${VERSION} exists on origin at $ORIGIN_TAG_SHA but local tag points to $LOCAL_TAG_SHA -- resolve the drift before re-running"
    fi
  fi

  # Re-read here, not carried over from the pre-flight check: a resume whose
  # tag and commit are already on origin pushes nothing -- with origin/main
  # moved on past the release commit, `git push origin main` would be refused
  # as a non-fast-forward.
  git fetch --quiet origin main \
    || fail "git fetch origin main failed -- cannot tell whether v${VERSION} still needs pushing. Fix remote access and re-run."
  if release_tag_pushed_at_head && git merge-base --is-ancestor HEAD origin/main; then
    info "v${VERSION} and its commit are already on origin -- nothing to push"
  else
    git push origin main --follow-tags
    info "Pushed commit and tag"
  fi
fi

step 5 "Publish to npm"
# Three publish paths, picked by environment:
#   1. IS_CI=true                    -> WE are CI. Do the publish (NODE_AUTH_TOKEN
#                                       is set; --provenance for sigstore).
#   2. IS_CI=false + release.yml     -> CI will publish on the tag we just pushed.
#      exists with CI publish path      Watch `gh run watch` for that run and
#                                       verify npm serves it. Workstation MUST
#                                       NOT also publish -- stale ~/.npmrc fails
#                                       E404, valid one races CI for the same
#                                       version. CI is authoritative. Detected
#                                       from release.yml itself; no flag.
#   3. IS_CI=false + no CI publish   -> Workstation IS the publisher. Try locally
#      path                             with EOTP retry for fresh WebAuthn sessions.
if npm_version_live; then
  info "Already published to npm -- skipping"
  # Resume-path safety: a prior interrupted run may have published but never
  # observed `gh run watch` to completion. Later CI steps (smoke test, MCP
  # Registry publish, attestation upload) could have failed silently. Look
  # up the most recent Release run for this tag and warn if its conclusion
  # was non-success. Best-effort -- if the tag isn't on origin yet or the
  # run isn't visible, the warn just doesn't fire.
  if [ "$IS_CI" != "true" ] && [ -f ".github/workflows/release.yml" ]; then
    RESUME_TAG_SHA=$(git rev-parse "v${VERSION}^{}" 2>/dev/null || echo "")
    if [ -n "$RESUME_TAG_SHA" ]; then
      RESUME_CONCLUSION=$(gh run list --workflow=Release --event=push --commit="$RESUME_TAG_SHA" --limit=1 --json conclusion --jq '.[0].conclusion' 2>/dev/null || echo "")
      if [ -n "$RESUME_CONCLUSION" ] && [ "$RESUME_CONCLUSION" != "success" ]; then
        warn "Prior CI Release run for v${VERSION} ended with conclusion='$RESUME_CONCLUSION' (not 'success'). A post-publish step (smoke test, MCP Registry publish, attestation) may have failed silently. Inspect: gh run list --workflow=Release --commit=$RESUME_TAG_SHA --limit=3"
      fi
    fi
  fi
elif [ "$IS_CI" = "true" ]; then
  # --provenance requires an OIDC-signing-capable environment (GitHub Actions
  # with id-token: write). Locally the flag aborts the publish with
  # "Automatic provenance generation not supported for provider: null".
  npm publish --access public --provenance
  info "Published ${PKG_NAME}@${VERSION} to npm (with provenance)"
elif [ -f ".github/workflows/release.yml" ] && grep -q "npm publish\|NODE_AUTH_TOKEN" .github/workflows/release.yml; then
  info "CI release.yml fires on v* tag push -- workstation hands off to CI"
  # Verify the tag landed on origin BEFORE looking up the CI run. A local
  # push that succeeded but the remote rejected (protected-tag rule, network
  # blip) would otherwise dead-end in the lookup loop with a misleading
  # "Push may have failed" error 62s later. ls-remote is one round-trip --
  # cheap relative to gh run watch.
  if ! git ls-remote --tags origin "refs/tags/v${VERSION}" 2>/dev/null | grep -q "refs/tags/v${VERSION}$"; then
    fail "Tag v${VERSION} not visible on origin. Step 4's 'git push --follow-tags' may have failed silently (protected-tag rule, network blip), or the tag was deleted between push and now. Re-run step 4."
  fi
  TAG_SHA=$(git rev-parse "v${VERSION}^{}")
  RUN_ID=""
  # Exponential backoff: 2+4+8+16+32 = 62s upper bound on GitHub's
  # tag-push -> actions queue visibility lag. Cheap relative to the CI run
  # itself (~6 min on aws-mcp).
  DELAY=2
  for i in 1 2 3 4 5; do
    RUN_ID=$(gh run list --workflow=Release --event=push --commit="$TAG_SHA" --limit=1 --json databaseId --jq '.[0].databaseId' 2>/dev/null || echo "")
    [ -n "$RUN_ID" ] && break
    sleep $DELAY
    DELAY=$((DELAY * 2))
  done
  if [ -z "$RUN_ID" ]; then
    fail "Could not find Release workflow run for tag v${VERSION} (commit $TAG_SHA) after 62s of polling. The actions queue may be backed up; check 'gh run list --limit 5' and rerun the script to retry."
  fi
  info "Watching CI Release run $RUN_ID"
  gh run watch "$RUN_ID" --exit-status || fail "CI Release run $RUN_ID failed. See 'gh run view $RUN_ID --log-failed'."
  # CI is authoritative on the publish itself -- if `gh run watch` exited 0,
  # the package is live on npm regardless of how long the registry mirror
  # takes to surface it. Verification here is a courtesy check; warn rather
  # than fail when the mirror lags (existing memory: lag can exceed a minute).
  NPM_NOW=""
  for i in $(seq 1 100); do
    if npm_version_live; then NPM_NOW="$VERSION"; break; fi
    sleep 6
  done
  if [ "$NPM_NOW" = "$VERSION" ]; then
    info "Published ${PKG_NAME}@${VERSION} via CI Release run $RUN_ID"
  else
    warn "CI Release run $RUN_ID succeeded but npm still does not serve ${PKG_NAME}@${VERSION} after 600s. Likely registry propagation lag -- verify with 'curl -sSI https://registry.npmjs.org/${PKG_NAME_URL}/${VERSION}' (200 = live) in a minute. Publish is authoritative on CI's exit code."
  fi
else
  # Workstation IS the publisher (no CI fallback). WebAuthn-fresh sessions can
  # EOTP for ~30s; retry only on OTP-class errors. npm's "already published"
  # E403 ends the loop as done (below). Fail fast on everything else so a
  # packaging error doesn't waste 60s spinning.
  ATTEMPT=1
  MAX_ATTEMPTS=3
  NPM_ALREADY_THERE=false
  while true; do
    PUBLISH_LOG=$(mktemp)
    if npm publish --access public 2>&1 | tee "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      break
    fi
    # npm's own word that the version is already there: the E403 "You
    # cannot publish over the previously published versions". Reachable
    # when the skip check above missed a version npm holds -- its read
    # path lagging the write, or this host unable to read it -- which is
    # the state an immediate re-run after a failed later step starts from.
    # Treated as the skip it should have been, not as a token problem.
    if grep -q 'cannot publish over the previously published versions' "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      NPM_ALREADY_THERE=true
      break
    fi
    if ! grep -qE 'EOTP|EAUTH|one-time password|OTP' "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      fail "npm publish failed (non-OTP error -- see output above).

  If the error was E401 or E404, the automation token in ~/.npmrc is dead.
  npm answers an UNAUTHORIZED PUT with 404, not 401, so 'could not be found
  or you do not have permission' here almost always means 'not authorized'
  -- the package is fine. Confirm which it is:

      npm whoami          # E401 => the token is dead

  Fix: mint a NEW automation token (npmjs.com -> Access Tokens -> Generate
  -> Automation), then write these two lines to ~/.npmrc:

      @yawlabs:registry=https://registry.npmjs.org/
      //registry.npmjs.org/:_authToken=npm_YOURTOKEN

  Do NOT run 'npm login --auth-type=web'. It OVERWRITES the automation token
  with a 2FA-bound web session; the next publish then EOTPs on a WebAuthn
  challenge, and any CI sharing that token starts failing too."
    fi
    rm -f "$PUBLISH_LOG"
    if [ $ATTEMPT -ge $MAX_ATTEMPTS ]; then
      fail "npm publish failed after $MAX_ATTEMPTS OTP-class attempts. WebAuthn session may not be propagating."
    fi
    warn "npm publish attempt $ATTEMPT EOTPed -- waiting 30s for WebAuthn session to propagate"
    ATTEMPT=$((ATTEMPT + 1))
    sleep 30
  done
  if [ "$NPM_ALREADY_THERE" = "true" ]; then
    warn "npm already holds ${PKG_NAME}@${VERSION} (its E403 said so) though the pre-publish read did not show it -- treating the publish as done"
  else
    info "Published ${PKG_NAME}@${VERSION} to npm (workstation)"
  fi
fi

step 6 "Create GitHub release"
if gh release view "v${VERSION}" >/dev/null 2>&1; then
  info "GitHub release v${VERSION} already exists -- skipping"
else
  PREV_TAG=$(prev_release_tag)
  NOTES=$(release_notes "$PREV_TAG")
  # --notes-file, not --notes: the body is a whole CHANGELOG section, and
  # passing that as a command-line ARGUMENT exceeds the ~32kB CreateProcess
  # limit on Windows -- `gh: Argument list too long`, exit 126. That killed
  # step 6 of tailscale-mcp's v0.21.0 release AFTER npm had published, and
  # mcp-compliance hit it at 62kB. A file has no such limit anywhere.
  NOTES_FILE=$(mktemp)
  printf '%s\n' "$NOTES" > "$NOTES_FILE"
  gh release create "v${VERSION}" --title "v${VERSION}" --notes-file "$NOTES_FILE"
  rm -f "$NOTES_FILE"
  info "GitHub release created (notes from CHANGELOG.md [${VERSION}])"
fi

# --- npm propagation gate (part of step 7, deliberately not a step of its own) ---
#
# `npm publish` returns as soon as the registry ACCEPTS the tarball, but the
# version is not immediately readable from the CDN-backed read path. The MCP
# Registry validates by READING the package, so a registry publish that runs
# straight after `npm publish` can fail with "version 'X' was not found
# (status: 404)". ssh-mcp v0.15.3 failed exactly that way, and aws-mcp did on
# three consecutive releases (2.2.0, 2.2.1, 2.2.2). Each recovered only by
# waiting and re-running, i.e. the release cost two invocations and a human
# in the loop.
#
# Polling here makes one invocation enough (ported from aws-mcp's release.sh).
# Three deliberate choices:
#
#   * curl (npm_version_live), not `npm view`. `npm view` reads the whole
#     packument, which Cloudflare's edge caches for up to 5 min, so a poll
#     through it can keep reporting the pre-publish answer well after the
#     version is live -- the loop would then outlast the condition it is waiting
#     on.
#   * The EXACT URL the MCP Registry fetches. Its npm validator requests
#     <base>/url.PathEscape(name)/<version>, and Go's PathEscape turns the scope
#     slash into %2F (`@yawlabs%2Fpkg`, the `@` left bare). A literal-slash URL
#     reaches the same origin but can be a different CDN cache entry, so success
#     there would be a proxy rather than evidence about the path that fails.
#     (The helper adds only a cache-busting query, which npm ignores.)
#   * WARN, never fail, on timeout. If propagation is genuinely stuck, letting
#     mcp-publisher run produces its own precise error naming the version and
#     status; a timeout message from this loop would replace that with something
#     strictly less informative. This gate can only make the release faster,
#     never worse than it was before it existed.
if [ "${SKIP_NPM_WAIT:-}" = "1" ]; then
  warn "SKIP_NPM_WAIT=1 -- not waiting for npm to serve v${VERSION}"
elif ! command -v curl >/dev/null 2>&1; then
  warn "curl not found -- skipping the npm propagation wait; step 7 may 404 on a fresh publish"
else
  # 600 s: the @yawlabs/fetch-mcp 0.8.2 release (2026-09-29) spent 295 s of
  # the 300 s this used to be waiting for npm to serve its new version.
  NPM_WAIT_TIMEOUT_S=${NPM_WAIT_TIMEOUT_S:-600}
  NPM_WAITED_S=0
  # 5s: this is a remote read on a minutes-scale wait, so a tighter spin buys
  # nothing. (Under MSYS every `sleep` forks a process -- ~0.1s each -- which is
  # noise at this interval but the reason not to poll sub-second.)
  while [ "$NPM_WAITED_S" -lt "$NPM_WAIT_TIMEOUT_S" ]; do
    if npm_version_live; then
      break
    fi
    sleep 5
    NPM_WAITED_S=$((NPM_WAITED_S + 5))
  done
  if [ "$NPM_WAITED_S" -ge "$NPM_WAIT_TIMEOUT_S" ]; then
    warn "npm still does not serve ${PKG_NAME}@${VERSION} after ${NPM_WAIT_TIMEOUT_S}s -- continuing anyway so the registry step can report the precise error"
  elif [ "$NPM_WAITED_S" -gt 0 ]; then
    info "npm is serving v${VERSION} (waited ${NPM_WAITED_S}s for propagation)"
  else
    info "npm is already serving v${VERSION}"
  fi
fi

# =============================================================================
# Step 7: Publish to the Official MCP Registry
# =============================================================================
# Downstream catalogs (Glama, PulseMCP, mcpservers.org) auto-source from the
# Official MCP Registry; publishing here is what makes the new version visible
# to them. server.json was already bumped in step 2 so the version matches the
# tag.
# mcp_bounded <command...>: run one mcp-publisher call -- a login or a publish
# -- with a time limit, so a registry that never answers cannot hang the
# release. mcp-publisher sends with a bare Go http.Client: Go's default
# transport gives up on a dial after 30 s and on a TLS handshake after 10 s,
# but waits for the answer with no limit at all. The limit here is
# MCP_PUBLISH_TIMEOUT_S seconds (default 90; 0 turns it off), then TERM, then
# KILL MCP_PUBLISH_KILL_AFTER_S seconds later (default 10; at least 1, since
# timeout(1) reads 0 as never), through coreutils timeout(1). --foreground
# keeps mcp-publisher in the terminal's process group, so Ctrl-C still reaches
# it. Git Bash and most glibc distributions ship GNU timeout, Ubuntu 26.04 LTS
# ships uutils' compatible one (its banner also says coreutils), and macOS
# gets it as gtimeout from Homebrew coreutils. BusyBox (Alpine) and Windows'
# own timeout.exe are different programs, which is why the version banner is
# checked. Without a coreutils timeout the call runs unbounded, and a warning
# says so. A call the limit stopped exits 124 -- or 137 when the KILL was
# needed, on newer coreutils such as GNU 9.4 (Git Bash's 8.32 exits 124 even
# then) -- prints a line on stderr saying so, and sets MCP_BOUNDED_STOPPED.
mcp_timeout_setup() {
  MCP_TIMEOUT_READY=1
  MCP_PUBLISH_TIMEOUT_S="${MCP_PUBLISH_TIMEOUT_S:-90}"
  case "$MCP_PUBLISH_TIMEOUT_S" in
    '' | *[!0-9]*)
      warn "MCP_PUBLISH_TIMEOUT_S='${MCP_PUBLISH_TIMEOUT_S}' is not whole seconds -- using 90" >&2
      MCP_PUBLISH_TIMEOUT_S=90
      ;;
  esac
  local kill_after="${MCP_PUBLISH_KILL_AFTER_S:-10}"
  case "$kill_after" in
    '' | *[!0-9]*) kill_after=0 ;;
  esac
  if [ "$kill_after" -eq 0 ]; then
    warn "MCP_PUBLISH_KILL_AFTER_S='${MCP_PUBLISH_KILL_AFTER_S}' is not whole seconds above 0 -- using 10" >&2
    kill_after=10
  fi
  MCP_PUBLISH_KILL_AFTER_S="$kill_after"
  MCP_TIMEOUT_BIN=""
  local t
  for t in timeout gtimeout; do
    command -v "$t" >/dev/null 2>&1 || continue
    case "$("$t" --version 2>/dev/null || true)" in
      *coreutils*)
        MCP_TIMEOUT_BIN="$t"
        break
        ;;
    esac
  done
  if [ -z "$MCP_TIMEOUT_BIN" ]; then
    warn "Neither timeout nor gtimeout on PATH is the coreutils one -- a registry that never answers would hang the MCP Registry step" >&2
  fi
}
mcp_bounded() {
  [ -n "${MCP_TIMEOUT_READY:-}" ] || mcp_timeout_setup
  MCP_BOUNDED_STOPPED=""
  if [ -z "$MCP_TIMEOUT_BIN" ]; then
    "$@"
    return
  fi
  local rc=0
  "$MCP_TIMEOUT_BIN" --foreground -k "$MCP_PUBLISH_KILL_AFTER_S" "$MCP_PUBLISH_TIMEOUT_S" "$@" || rc=$?
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    MCP_BOUNDED_STOPPED=1
    echo "mcp-publisher did not answer within ${MCP_PUBLISH_TIMEOUT_S}s -- stopped it" >&2
  fi
  return "$rc"
}
# mcp_login_fail <message>: fail on a login that did not go through, with
# <message> -- unless the time limit stopped it. That is the registry not
# answering, not a bad credential, and the failure says so instead.
mcp_login_fail() {
  if [ -n "${MCP_BOUNDED_STOPPED:-}" ]; then
    fail "The MCP Registry did not answer the mcp-publisher login within ${MCP_PUBLISH_TIMEOUT_S}s -- npm + GitHub release succeeded, but the MCP Registry step did not. Retry the step (re-run the script) once the registry answers."
  fi
  fail "$1"
}
# The first mcp_bounded call sets the limit up; a value inherited from the
# environment must not stand in for that.
MCP_TIMEOUT_READY=""

step 7 "Publish to MCP Registry"

if [ ! -f server.json ]; then
  info "No server.json -- not an MCP server, skipping registry publish"
else
  # mcp-publisher is PINNED to one release and its tarball is SHA-256 checked
  # against the hashes below before anything is extracted or run. It used to
  # be fetched as the newest upstream release with `curl -sL` and run unverified, so a
  # new upstream CLI (or a swapped asset) reached the release unannounced,
  # holding the registry token. The hashes are embedded here rather than read
  # from the release's checksums file, so a tampered or swapped release asset
  # fails the check instead of being trusted because it came from the same
  # place as its checksum. Pinned at 1.8.23, the version tailscale-mcp
  # released with on 2026-12-08 after 1.8.9's device-flow login hung.
  #
  # The binary is cached at a path naming the version AND the os/arch, so
  # bumping the pin, or a fixed arch detection, downloads the right build
  # instead of silently reusing whatever an older run cached. Beside it,
  # <binary>.sha256 records the tarball hash it was verified against and the
  # binary's own hash; a cached binary is reused only when that sidecar names
  # the pinned tarball hash and the binary still hashes the same. A binary
  # without a sidecar (hand-copied, or cached by an older script) is replaced
  # by a fresh, verified download. A platform with no pinned hash fails closed.
  # MCP_PUBLISHER overrides the path entirely (operator's own binary, no
  # download, no hash check -- but the version check below still runs, and
  # only warns).
  MCP_PUBLISHER_VERSION=1.8.23
  OS_RAW=$(uname -s | tr '[:upper:]' '[:lower:]')
  case "$OS_RAW" in mingw*|msys*|cygwin*) OS=windows ;; *) OS="$OS_RAW" ;; esac
  ARCH=$(mcp_publisher_arch "$OS" "$(uname -m)" "${PROCESSOR_ARCHITEW6432:-}" "${PROCESSOR_ARCHITECTURE:-}" "${PROCESSOR_IDENTIFIER:-}")
  case "${OS}_${ARCH}" in
    darwin_amd64)  MP_SHA256=6f322f40c026617fa52d12fc759a180cb39a1b5faa4f6952d214985cb5dbb734 ;;
    darwin_arm64)  MP_SHA256=8de65360d7f6334132f71418459eed525932f57f664bfaf1b9923b9df35c3a00 ;;
    linux_amd64)   MP_SHA256=d338561760933e87af6dfce4673b0b9e76d2bb7b954f8d090a9285a77a2d449c ;;
    linux_arm64)   MP_SHA256=e51a5525015dafba9ec38a5a2efc624b9a224c0a5f6263332656b6e7ed53edf8 ;;
    windows_amd64) MP_SHA256=69addf31645af2fb8f2ca488efb5176237441f4b18e36f4fd55f9520a8980bcc ;;
    windows_arm64) MP_SHA256=fb9ca557dcdcf13936b50f1ad06049c728d26c0682d99ce1ffc186bdcb2bbdd6 ;;
    *) MP_SHA256="" ;;
  esac
  mp_sha256() { (sha256sum "$1" 2>/dev/null || shasum -a 256 "$1") | awk '{print $1}'; }
  if [ -n "${MCP_PUBLISHER:-}" ]; then
    MP="$MCP_PUBLISHER"
    [ -x "$MP" ] || fail "MCP_PUBLISHER=$MP is not an executable file"
  else
    [ -n "$MP_SHA256" ] || fail "No pinned mcp-publisher checksum for ${OS}/${ARCH} -- set MCP_PUBLISHER to a binary you trust"
    MP="$HOME/.local/bin/mcp-publisher-v${MCP_PUBLISHER_VERSION}-${OS}_${ARCH}"
    MP_SIDECAR="${MP}.sha256"
    if [ -x "$MP" ]; then
      if [ -f "$MP_SIDECAR" ] \
        && [ "$(sed -n 's/^tarball=//p' "$MP_SIDECAR")" = "$MP_SHA256" ] \
        && [ "$(sed -n 's/^binary=//p' "$MP_SIDECAR")" = "$(mp_sha256 "$MP")" ]; then
        info "mcp-publisher v${MCP_PUBLISHER_VERSION} (${OS}/${ARCH}) cached at $MP, hash-verified"
      else
        warn "cached $MP has no matching ${MP_SIDECAR##*/} -- replacing it with a fresh, verified download"
        rm -f "$MP" "$MP_SIDECAR"
      fi
    fi
    if ! [ -x "$MP" ]; then
      info "mcp-publisher v${MCP_PUBLISHER_VERSION} (${OS}/${ARCH}) not cached at $MP -- downloading"
      mkdir -p "$(dirname "$MP")"
      MP_TMP=$(mktemp -d)
      # --fail: an HTTP error must fail here, not save the error page as a tarball.
      curl -fsSL --retry 2 -o "$MP_TMP/mp.tar.gz" \
        "https://github.com/modelcontextprotocol/registry/releases/download/v${MCP_PUBLISHER_VERSION}/mcp-publisher_${OS}_${ARCH}.tar.gz" \
        || { rm -rf "$MP_TMP"; fail "Failed to download mcp-publisher v${MCP_PUBLISHER_VERSION} (${OS}/${ARCH})"; }
      MP_GOT_SHA=$(mp_sha256 "$MP_TMP/mp.tar.gz")
      if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then
        rm -rf "$MP_TMP"
        fail "mcp-publisher v${MCP_PUBLISHER_VERSION} tarball SHA-256 is ${MP_GOT_SHA:-unreadable}, expected ${MP_SHA256} -- refusing to install it"
      fi
      tar xzf "$MP_TMP/mp.tar.gz" -C "$MP_TMP" || { rm -rf "$MP_TMP"; fail "Failed to extract mcp-publisher tarball"; }
      if [ -f "$MP_TMP/mcp-publisher.exe" ]; then
        mv "$MP_TMP/mcp-publisher.exe" "$MP"
      else
        mv "$MP_TMP/mcp-publisher" "$MP"
      fi
      rm -rf "$MP_TMP"
      chmod +x "$MP" 2>/dev/null || true
      # Written only after the tarball hash matched, and last, so a run that
      # dies mid-install leaves no sidecar and the next run re-downloads.
      printf 'tarball=%s\nbinary=%s\n' "$MP_SHA256" "$(mp_sha256 "$MP")" > "$MP_SIDECAR"
    fi
  fi
  # Cached or fresh, the binary must run and report the pinned version: a
  # stale or hand-replaced file at the versioned path fails here rather than
  # publishing with a client the error matching below was not checked against.
  MP_VERSION_OUT=$("$MP" --version 2>&1) || fail "mcp-publisher at $MP does not execute (--version failed) -- remove it and retry"
  case "$MP_VERSION_OUT" in
    *"mcp-publisher ${MCP_PUBLISHER_VERSION} "*) ;;
    *)
      if [ -n "${MCP_PUBLISHER:-}" ]; then
        warn "MCP_PUBLISHER=$MP reports '${MP_VERSION_OUT}', not the pinned ${MCP_PUBLISHER_VERSION} -- using it as asked"
      else
        fail "mcp-publisher at $MP reports '${MP_VERSION_OUT}', not ${MCP_PUBLISHER_VERSION} -- remove it and retry"
      fi
      ;;
  esac

  # OIDC auth (used by the old release.yml) only works inside Actions; locally
  # we use a classic GitHub PAT (ghp_) via `login github -token <PAT>`. At login the registry
  # reads the org roles this token can see, and grants io.github.YawLabs/* only
  # to a YawLabs org Owner (read:org lets it read them; so do repo, user,
  # write:org and admin:org). It enforces the grant only at publish: a token
  # that cannot read the roles still logs in, and the publish gets a 403.
  #
  # MCP_REGISTRY_TOKEN is checked again here, at the step boundary, by the
  # same resolve_registry_auth pre-flight ran: a classic PAT (ghp_) or a stop.
  # There is no `gh auth token` fallback: the registry refuses gh's gho_ token.
  # The token is never echoed or logged here (the login's stdout goes to
  # /dev/null).
  resolve_registry_auth
  mcp_bounded "$MP" login github -token "$MCP_REGISTRY_LOGIN_TOKEN" >/dev/null \
    || mcp_login_fail "mcp-publisher login failed -- its output is above. A 401 there is the registry refusing the token exchange: MCP_REGISTRY_TOKEN is invalid, expired or revoked, though the registry answers 401 when GitHub's own API fails too. A 429, a 5xx or a connection error is the registry or the network. npm + GitHub release succeeded: retry the step (re-run the script) once the cause is fixed."
  # Up to four attempts, 30 s, 60 s, then 90 s apart, and ONLY for the
  # shape waiting cures. The npm gate above reads npm from THIS machine's
  # CDN edge, so it can go green while the MCP Registry's own read still
  # lags (ctxlint v0.27.0 needed the 3rd of 3 retries, ~150 s after the
  # publish). The live registry (v1.8.1; wording from registry PR #1411)
  # answers that lag with "exists, but version '<v>' was not found
  # (status: 404)", and a bad moment on npm's side with "... Likely
  # transient, retry later" (429, 5xx, an inconclusive 404) or "failed to
  # fetch package metadata from NPM" (no status at all). Every other
  # failure -- bad server.json, namespace not owned, auth -- fails the same
  # after any wait, so it stops on the first attempt,
  # the retried cases here and below aside. A duplicate version means an
  # earlier run, or an earlier attempt of this run, already registered it:
  # the state this step wants.
  # The registry's OWN transient answers are retried on the same clock too:
  # HTTP 429, 502, 503 or 504 on the publish call. Cutting @yawlabs/mcp 1.0.17
  # (2026-09-29) met a 504 from the registry's nginx gateway while its search
  # requests were timing out -- the registry was slow, not saying no. A retry
  # is safe even when the timed-out attempt landed: it then meets the
  # duplicate-version branch below.
  # An attempt that gets no answer at all is retried on the same clock:
  # mcp_bounded (above) stops one the registry never answers, and the client
  # reports a connection that drops before or while answering as "error
  # sending request" or "error reading response". The request may have landed
  # then, so a duplicate on the retry means it did. A connection the client
  # reports as never opened -- a dial, DNS, proxy or certificate error, a TLS
  # handshake that timed out, a proxy that refused the tunnel -- is retried as
  # well, but cannot have landed, and neither can an attempt the registry
  # refused with a 429. A handshake the far end cut off reads like any other
  # drop (EOF, a reset), and is treated as one.
  MCP_PUBLISH_LOG=$(mktemp)
  MCP_DONE=false
  MCP_ATTEMPT=1
  MCP_MAX_ATTEMPTS=4
  MCP_GATEWAY_RETRIED=false
  # Already set up by the first login above; repeated here as a no-op so the
  # checks after the pipeline never depend on that login having run: the
  # attempt below runs in a pipeline's subshell, which cannot set it for them.
  [ -n "${MCP_TIMEOUT_READY:-}" ] || mcp_timeout_setup
  while true; do
    # `|| MCP_PUBLISH_RC=$?` rather than `if`: the exit code is what tells an
    # attempt the limit stopped (124, or 137 where the KILL was needed) from
    # the rest, and under pipefail it is the publisher's, not tee's.
    MCP_PUBLISH_RC=0
    mcp_bounded "$MP" publish 2>&1 | tee "$MCP_PUBLISH_LOG" || MCP_PUBLISH_RC=$?
    if [ "$MCP_PUBLISH_RC" -eq 0 ]; then
      MCP_DONE=true
      break
    fi
    if grep -qiE 'duplicate version|already exists' "$MCP_PUBLISH_LOG"; then
      if [ "$MCP_GATEWAY_RETRIED" = "true" ]; then
        info "MCP Registry refused the retry of ${VERSION} as a duplicate: an attempt of this run that got no clear answer landed"
      else
        info "MCP Registry already has ${VERSION} -- nothing to publish"
      fi
      MCP_DONE=true
      break
    fi
    # The registry's own 429/502/503/504 on the publish call, if that is what
    # this attempt got: empty otherwise. `|| true` because no match is the
    # normal case, and the failing grep would then make the assignment fail,
    # which `set -e` turns into the end of the script.
    MCP_GATEWAY_STATUS=$(grep -oE 'server returned status (429|502|503|504)([^0-9]|$)' "$MCP_PUBLISH_LOG" | head -n 1 | grep -oE '[0-9]{3}' || true)
    # No answer at all, if that is what this attempt got: empty otherwise. A
    # proxy that refuses the tunnel leaves only the rest of its status line
    # right after the quoted URL: a reason phrase that starts with a capital
    # (Go's own errors there start lower case, or are EOF), nothing at all, or
    # "unknown status code" when the line stops at the code. Matching it right
    # after the URL keeps bytes a server echoes back inside Go's own quoted
    # error text from passing for one. A refusal of any other shape reads as a
    # drop, which changes only how a later duplicate is reported.
    MCP_NO_ANSWER=""
    MCP_MAY_HAVE_LANDED=false
    if [ -n "${MCP_TIMEOUT_BIN:-}" ] && { [ "$MCP_PUBLISH_RC" -eq 124 ] || [ "$MCP_PUBLISH_RC" -eq 137 ]; }; then
      MCP_NO_ANSWER="did not answer within ${MCP_PUBLISH_TIMEOUT_S}s"
      MCP_MAY_HAVE_LANDED=true
    elif grep -q 'error sending request' "$MCP_PUBLISH_LOG" \
      && grep -qE 'dial tcp|proxyconnect|tls:|x509:|TLS handshake timeout|error sending request: [A-Z][a-z]+ "[^"]*": ( *|unknown status code|[A-Z]([a-z]|[A-Z]+[ a-z(-]).*)$' "$MCP_PUBLISH_LOG"; then
      MCP_NO_ANSWER="could not be reached"
    elif grep -qE 'error sending request|error reading response' "$MCP_PUBLISH_LOG"; then
      MCP_NO_ANSWER="dropped the connection without an answer"
      MCP_MAY_HAVE_LANDED=true
    fi
    # The not-found shape counts only when the validator's own "version '<v>'"
    # names this version. A bare version match is not enough: the registry's
    # publisher after v1.8.1 (the pinned 1.8.23 included) prints "Publishing
    # <name>@<v> to" before any error, so a missing-package 404 would then buy
    # all the waits.
    if ! { { grep -qE 'not found \(status: *[0-9]+\)' "$MCP_PUBLISH_LOG" && grep -qF "version '${VERSION}'" "$MCP_PUBLISH_LOG"; } \
        || grep -qE 'Likely transient, retry later|failed to fetch package metadata from NPM' "$MCP_PUBLISH_LOG" \
        || [ -n "$MCP_GATEWAY_STATUS" ] \
        || [ -n "$MCP_NO_ANSWER" ]; }; then
      break
    fi
    if [ "$MCP_ATTEMPT" -ge "$MCP_MAX_ATTEMPTS" ]; then break; fi
    MCP_WAIT=$((MCP_ATTEMPT * 30))
    if [ -n "$MCP_GATEWAY_STATUS" ]; then
      # A 502-504 can come after the attempt landed; a 429 refused it.
      if [ "$MCP_GATEWAY_STATUS" != 429 ]; then MCP_GATEWAY_RETRIED=true; fi
      warn "MCP Registry answered HTTP ${MCP_GATEWAY_STATUS} itself -- busy or timing out, not a verdict -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    elif [ -n "$MCP_NO_ANSWER" ]; then
      if [ "$MCP_MAY_HAVE_LANDED" = true ]; then MCP_GATEWAY_RETRIED=true; fi
      warn "MCP Registry ${MCP_NO_ANSWER} -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    else
      warn "MCP Registry cannot see ${PKG_NAME}@${VERSION} on npm yet -- waiting ${MCP_WAIT}s, then attempt $((MCP_ATTEMPT + 1)) of ${MCP_MAX_ATTEMPTS}"
    fi
    sleep "$MCP_WAIT"
    # A fresh registry token before every retry: tokens last 5 minutes, and an
    # attempt that meets a timing-out gateway spends the gateway's own timeout
    # before its 504 arrives, so the waits plus four slow attempts can outlast
    # the token the login above issued -- and an expired token is a 401 that
    # fails the step.
    mcp_bounded "$MP" login github -token "$MCP_REGISTRY_LOGIN_TOKEN" >/dev/null \
      || warn "mcp-publisher login refresh failed -- the next attempt may be refused as unauthorized"
    MCP_ATTEMPT=$((MCP_ATTEMPT + 1))
  done
  # The registry decides the namespace grant at login, from the org roles the
  # token can read, but enforces it only at publish: a token that cannot read
  # YawLabs org roles, or whose owner is not a YawLabs org Owner, logs in fine
  # and is refused here with a 403.
  MCP_REFUSED_NAMESPACE=false
  if grep -q 'server returned status 403' "$MCP_PUBLISH_LOG"; then MCP_REFUSED_NAMESPACE=true; fi
  rm -f "$MCP_PUBLISH_LOG"
  if [ "$MCP_DONE" = "true" ]; then
    info "Published to MCP Registry"
  else
    if [ "$MCP_REFUSED_NAMESPACE" = true ]; then
      warn "A 403 on publish is the registry refusing the io.github.YawLabs namespace. It grants that namespace only to a YawLabs org Owner whose token can read org roles: a classic PAT (ghp_) with the read:org scope (repo, user, write:org or admin:org also work). The interactive 'mcp-publisher login github' session cannot read org roles at all. The membership does not have to be public, whatever the registry's own message says."
    fi
    fail "mcp-publisher publish failed -- npm + GitHub release succeeded, but the MCP Registry did not. Retry the step (re-run the script) once the cause is identified."
  fi
fi

step 8 "Verify"
# A successful `npm publish` doesn't guarantee instant registry visibility.
# Poll up to 120 times 5s apart (about 600s of sleeps, plus each read): the
# @yawlabs/fetch-mcp 0.8.2 release (2026-09-29) spent 295 s of its 300 s gate
# waiting for npm to serve its new version, and the npm gate before the MCP
# Registry step only warns when it runs out.
LIVE_VERSION=""
for i in $(seq 1 120); do
  if npm_version_live; then LIVE_VERSION="$VERSION"; break; fi
  if [ "$i" -lt 120 ]; then sleep 5; fi
done
[ "$LIVE_VERSION" = "$VERSION" ] && info "npm: ${PKG_NAME}@${LIVE_VERSION}" || warn "npm: not yet visible (registry propagating)"
GH_TAG=$(gh release view "v${VERSION}" --json tagName --jq '.tagName' 2>/dev/null || echo "")
[ "$GH_TAG" = "v${VERSION}" ] && info "GitHub: ${GH_TAG}" || warn "GitHub release: not found"

# In CI, attestations are attached because we publish with --provenance. A
# missing attestation means the OIDC step regressed; it's a CI-only check.
if [ "$IS_CI" = "true" ]; then
  ATTEST=$(npm view "${PKG_NAME}@${VERSION}" dist.attestations.provenance.predicateType 2>/dev/null || echo "")
  if [ -n "$ATTEST" ]; then
    info "provenance attestation: $ATTEST"
  else
    warn "no provenance attestation found on v${VERSION} (expected in CI publish)"
  fi
fi

echo -e "\n${GREEN}  v${VERSION} released successfully!${NC}"
echo -e "${GREEN}  npm i ${PKG_NAME}@${VERSION}${NC}\n"
