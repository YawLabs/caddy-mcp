# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Release tooling only: `release.sh` checks `server.json` against the MCP Registry's schema field limits
  before the version bump** (step 2, before `npm version` dirties the tree and long before the tag
  and publish). The registry validates these at the publish step (step 7), after the irreversible npm
  publish in step 5: a violation left the version live on npm with no registry entry until a re-run,
  which is what postgres-mcp v0.18.0 hit (a 140-code-point description, refused with HTTP 422
  "expected length <= 100"). The check covers the description (1-100 code points) and optional title
  (1-100), the name length and namespace pattern, `name` matching `package.json`'s `mcpName`,
  `registryType` npm, the npm identifier and the stdio transport. `src/tests/release-metadata.test.ts` asserts the same fields on
  every `npm test`.

## [2.9.0] — 2027-01-01

### Added
- **Read-only mode `CADDY_MCP_READONLY=1|true`.** Every mutating tool
  (`caddy_config_set`, `caddy_config_delete`, `caddy_load`, `caddy_reverse_proxy`,
  `caddy_add_route`, `caddy_remove_route`, `caddy_stop`) and every mutating action of
  the mixed tools (`caddy_revert` save/apply, `caddy_config_by_id` set/delete,
  `caddy_tls` set_*/add_tailscale_policy) refuses in-handler before any request or
  snapshot, naming the flag and the allowed read actions. Read tools stay registered
  and work for diagnosis. Any other non-empty value leaves the mode off and warns
  once on stderr. Forwarded by the launcher's sandbox.
- **`caddy_remove_route` snapshots the whole config before removing a route**, so an
  accidental removal is undoable with `caddy_revert { action: "apply", index: 0,
  confirm: true }`. Consecutive removals coalesce into one ring entry holding the
  pre-burst config; a coalescing check against a per-process config-write counter
  keeps a leaf write made in between from being coalesced away.
- **`structuredContent` + `outputSchema`** on `caddy_list_routes` (server, listen,
  routes[] with index/id/group/match/upstreams/handlerTypes/terminal, capped at 500),
  `caddy_pki` (certificates as `{ subject, notAfter }`), `caddy_tls` (per-action
  action/ok, plus configured/policies/issuer fields for status and the ECH object),
  and `caddy_upstreams` (`healthy` per entry, `healthAvailable`).
- **`caddy_revert` action `diff`**: read-only preview of what applying a snapshot
  would change, no confirm needed; a successful `apply` now appends the same
  structural diff summary (new `src/configdiff.ts`).
- **`caddy_reverse_proxy` load-balancing and active health-check parameters**:
  `loadBalancing`, `loadBalancingField`, `retries`, `tryInterval`, `tryDuration`,
  and `healthCheck: { path, interval?, timeout?, status? }`, mapped to Caddy's
  `load_balancing` and `health_checks.active` and written only when given.
- **`caddy_upstreams health: true`** correlates Caddy's
  `caddy_reverse_proxy_upstreams_healthy` metrics gauge into `healthy: true|false|null`
  and a readable health block; a metrics failure degrades without failing the list.
- **Three new workflow prompts**: `diagnose_upstream` (502/503 triage order),
  `add_subdomain`, `migrate_caddyfile`. `rollback_config` now previews with `diff`.

## [2.8.4] — 2026-12-23

### Changed
- **The oam floor is now 0.29.0** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release. 0.29.0 changes no runtime behavior: the v0.28.0..v0.29.0 diff is
  conformance-harness only (`xtask/` -- the #546 watchdog-probe distinction and
  two HTTP/2 GOAWAY cases), with every `crates/` runtime file byte-identical
  between the tags (measured on the local oam checkout), so nothing in the
  launcher calls anything new. Verified on the installed oam 0.29.0
  (`oam --version` -> "oam 0.29.0") hosted as `oam run dist/index.js`: a full
  MCP handshake listing all 18 tools (the handshake is `initialize` +
  `tools/list`; every tool dials the live Caddy admin API, so no `tools/call`
  was made), `oam check .` clean through `npm run typecheck`, and
  `tsc --noEmit` clean. The oam behaviour notes in `src/api.ts` and the
  launcher carry over to 0.29.0 unchanged: its `crates/` runtime is
  byte-identical to 0.28.0's, where a fetch timeout is still `TimeoutError`
  "The operation was aborted due to timeout" with Node's wording, oam's
  `node:http` still ignores a request's `signal` (still not aborted after
  3 s), and oam still sets no undici dispatcher symbol. 0.28.0 and older, dev
  builds included, are now below the floor and passed over: an at-floor host
  is 0.29.0, a just-below host is 0.28.x, and a newer release is 0.30.x.
- **The Yaw MCP floor is now 1.2.13** (`YAW_MCP_MIN` in
  `scripts/check-yaw-mcp-floor.mjs`, and the README's "Tested with" line). 1.2.13
  still pins `@yawlabs/mcp-compliance` `0.21.5` exactly, so
  `YAW_MCP_COMPLIANCE_RANGE` is unchanged and this repo has no such devDependency
  to install. 1.2.13's changes are the gateway's own oam floor moving to 0.29.0
  plus re-measured 0.29.0 notes: nothing in the server-repo contract changes and
  no server-side change was needed.
- **TypeScript** is already `^7.1.2` (installed 7.1.2); nothing in
  `package.json` or the lockfile changed. Re-verified: `npm run lint:fix` no
  changes, `npm run typecheck` (`oam check .`) clean, `npx tsc --noEmit` clean,
  `npm run build` clean, `npm test` 1150 passed / 55 skipped across 15 of 16
  files (the skip is the live-Caddy suite, which needs a Caddy binary).

## [2.8.3] — 2026-12-21

### Changed
- **The oam floor is now 0.28.0** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release. 0.28.0 is runtime and package-manager fixes: `process.execArgv` /
  `process._eval` eval flags, `Hash#update` on detached views, a single read of
  `windowsVerbatimArguments`, layout-memo invalidation on writing `fs.open`, the
  code-cache sweep keeping its newest blob, an O(1) HTTP pool idle reaper,
  `oam update` skipping missing optional peers,
  `oam install` pruning extraneous lockfile entries, and `OAM_TRUST_FILE` reporting
  a missing file as `OAM-PKG0007`; the hostable node-flag tables are byte-identical
  to 0.27.0. Nothing in the launcher calls those surfaces, so no code changed
  beyond the floor, its notes and the fixtures. Verified on the installed oam
  0.28.0 (aarch64-pc-windows-msvc, `oam --version` -> "oam 0.28.0") hosted as
  `oam run dist/index.js`: a full MCP handshake listing all 18 tools (the
  handshake is `initialize` + `tools/list`; every tool dials the live Caddy admin
  API, so no `tools/call` was made), `oam check .` clean through `npm run
  typecheck`, and `tsc --noEmit` clean. The oam behaviour notes in `src/api.ts`
  and the launcher were re-measured on 0.28.0 and hold: a fetch timeout is still
  `TimeoutError` "The operation was aborted due to timeout" with Node's wording,
  oam's `node:http` still ignores a request's `signal` (still not aborted after
  3 s), and oam still sets no undici dispatcher symbol. 0.27.0 and older,
  dev builds included, are now below the floor and passed over: an at-floor host
  is 0.28.0, a just-below host is 0.27.x, and a newer release is 0.29.x.
- **The Yaw MCP floor is now 1.2.12** (`YAW_MCP_MIN` in
  `scripts/check-yaw-mcp-floor.mjs`, and the README's "Tested with" line). 1.2.12
  still pins `@yawlabs/mcp-compliance` `0.21.5` exactly, so
  `YAW_MCP_COMPLIANCE_RANGE` is unchanged and this repo has no such devDependency
  to install. 1.2.12's changes are the `yaw-mcp logs --follow` rotation-gap fix
  and the gateway's own oam floor moving to 0.28.0: nothing in the server-repo
  contract changes and no server-side change was needed.
- **TypeScript** is already `^7.1.2` (installed 7.1.2); nothing in
  `package.json` or the lockfile changed. Re-verified: `npm run lint:fix` 41
  files no fixes, `npm run typecheck` (`oam check .`) clean, `npx tsc --noEmit`
  clean, `npm run build` clean, `npm test` 1150 passed / 55 skipped across 15 of
  16 files (the skip is the live-Caddy suite, which needs a Caddy binary).

## [2.8.2] — 2026-12-20

### Changed
- **The oam floor is now 0.27.0** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release. oam 0.26.0 re-sizes the HTTP/1 `FRESH_GATE` reuse wait to 250 us
  and routes Windows arm64 SHA-1/256/384/512 through ring; 0.27.0 makes
  `process.execArgv` list node flags in argv order and as spelled, adds
  `--pending-deprecation` and `--process-timeout` to the hostable flag tables,
  honors `child.unref()`/`ref()` and `windowsVerbatimArguments` on non-shell
  Windows spawns, starts a POSIX `detached: true` child in a new session
  (`setsid`, so `process.kill(-pid)` reaches its group), gates an unreadable
  trust file as `OAM-PKG0007`, caps the V8 bytecode cache at
  `OAM_CODE_CACHE_MAX_BYTES` (512 MiB), and narrows the proven-origin
  `FRESH_GATE` skip to idempotent methods proved by idle survival. The rest of
  0.27.0 is `oam install` / `add` / `update` lifecycle-script trust
  (`--allow-scripts`, `OAM_TRUST_FILE`, `--strict-scripts`) and perf-only
  hashing/resolver work. None of it changes what this launcher calls (`oam run`,
  `oam compile`, `oam check`), and nothing here uses oam's package commands, so
  no launcher code changed beyond the floor, its notes and the fixtures.
  Verified on the installed oam 0.27.0 (aarch64-pc-windows-msvc,
  `oam --version` -> "oam 0.27.0") hosted as `oam run dist/index.js`: a full MCP
  handshake listing all 18 tools (the handshake is `initialize` + `tools/list`;
  every tool dials the live Caddy admin API, so no `tools/call` was made), and
  `oam check .` clean through `npm run typecheck` with nothing written into the
  working directory. The oam behaviour notes in `src/api.ts` and the launcher
  were re-measured on 0.27.0 and hold: a fetch timeout is still `TimeoutError`
  "The operation was aborted due to timeout" with Node's wording, oam's
  `node:http` still ignores a request's `signal` (still not aborted after 3 s),
  oam still sets no undici dispatcher symbol, a port-scoped `--allow-net` entry
  still admits `fetch` and `node:http` to that port only while a bare host
  admits every port and two `--allow-net` entries still accumulate, flags still
  lift from right after `run` (rejected after the file, a plain argument after
  `--`), the net grant is denied outright when omitted, and `--allow-env` still
  hides an ungranted variable as absent rather than throwing. 0.25.0 and 0.26.x
  are now below the floor and passed over. oam v0.27.0 publishes the same five
  platform assets (still no linux-arm64). The launcher, README, CLAUDE.md,
  `scripts/runtime.mjs`'s banner example and `src/tests/launcher.test.ts` moved
  to the new floor: an at-floor host is 0.27.0, a just-below host is 0.26.x, and
  a newer release is 0.28.x.
- **The Yaw MCP floor is now 1.2.11** (`YAW_MCP_MIN` in
  `scripts/check-yaw-mcp-floor.mjs`, and the README's "Tested with" line). Yaw
  MCP 1.2.11 still pins `@yawlabs/mcp-compliance` `0.21.5` exactly, so
  `YAW_MCP_COMPLIANCE_RANGE` is unchanged; this repo has no such devDependency,
  so nothing to install. 1.2.11's changes are to the gateway's own oam launch
  surface (its oam floor moves to 0.27.0, `--pending-deprecation` and
  `--process-timeout` join the hostable node flags, `--enable-source-maps` is
  reclassified, `--report-on-process-timeout` is refused by oam, and the Windows
  `npx` verbatim rewrite is gated on the host oam version): nothing in the
  server-repo contract changes and no server-side change was needed. The
  1.2.8-1.2.10 tool-policy tiers still read `tools/list` annotations, and all 18
  tools here already carry `readOnlyHint` and `destructiveHint` (8 read-only, 9
  destructive writes, and `caddy_add_route` an additive write with
  `destructiveHint: false`), so none is refused under a `readOnly: true` policy.
- **TypeScript 7.1.2** (was already bumped in `package.json` / the lockfile in
  the working tree; nothing reinstalled). `tsconfig.json` already carried
  `"types": ["node"]`, which TS 7 requires now that it no longer auto-includes
  `@types/node`. `npm run typecheck:tsc` (`tsc --noEmit`) clean, `npm run
  lint:fix` 41 files no fixes, `npm run build` (tsup + `tsc -p
  tsconfig.build.json`) clean, `npm test` 1150 passed / 55 skipped (the skip is
  the live-Caddy integration suite, which needs a Caddy binary) across 15 of 16
  files.

## [2.8.1] — 2026-12-16

### Changed
- **The oam floor is now 0.25.0** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release. Measured on oam 0.25.0: the MCP handshake on a Node host, an oam
  host and under `CADDY_MCP_SANDBOX=1` (all 18 tools listed), `oam check .` clean
  through `npm run typecheck`, the launcher suite on oam 0.25.0, and the live-Caddy
  integration suite (40 tests) against a scratch Caddy v2.11.4. The CLAUDE.md
  startup table was not re-measured. oam 0.25.0 is a package-manager release --
  every change in it is in the package commands (`install`, `add`, `update`, the
  lockfile and `.npmrc` key reporting, `oam_pkg` / registry-client) -- and `oam
  run`, `oam compile`, `oam check` and the sandbox flag tables are unchanged.
  The oam behaviour notes in `src/api.ts` and the launcher were re-measured on
  0.25.0 and hold: a fetch timeout is still a `TimeoutError` with Node's wording,
  oam's `node:http` still ignores a request's `signal`, oam still sets no undici
  dispatcher symbol, and the `--permission` / `--allow-net` / `--allow-env`
  semantics are unchanged. 0.24.0 is now below the floor and passed over.
- The Yaw MCP floor is now 1.2.10 (`YAW_MCP_MIN` in
  `scripts/check-yaw-mcp-floor.mjs`, and the README's "Tested with" line). Yaw MCP
  1.2.10 pins `@yawlabs/mcp-compliance` `0.21.5` exactly (1.1.18 pinned
  `^0.20.4`); this repo has no such devDependency, so only the recorded range
  moved. Nothing in 1.2.0..1.2.10 needs a server-side change here: Yaw MCP 1.2.8
  reads tool annotations for its policy tiers, and all 18 tools already carry
  `readOnlyHint` and `destructiveHint` (8 read-only, 9 destructive writes, and
  `caddy_add_route` an additive write with `destructiveHint: false`), so none is
  refused under a `readOnly: true` policy.

## [2.8.0] — 2026-12-14

### Security
- **The MCP Registry token no longer shows in the process list.** `release.sh`
  hands it to `mcp-publisher login github` in the `MCP_GITHUB_TOKEN` environment
  variable instead of `-token`, on the first login and on every retry refresh.

### Added
- **Tailscale-aware Caddy support.** `caddy_tls` gains `add_tailscale_policy`
  (`subjects`: `*.ts.net` names -> `{ subjects, get_certificate: [{ via: "tailscale" }] }`
  in `apps/tls.automation.policies`; a repeat of the identical policy is a no-op,
  subjects already claimed by another policy are refused). `caddy_status` /
  `caddy_list_servers` append the Tailscale certificate-manager note (not ACME) to
  every TLS-on label of a server with a `*.ts.net` host (and to the
  `structuredContent` `tls` string), note tailnet-interface listeners, and warn
  when a tailnet-facing route's `private_ranges` guard omits `100.64.0.0/10`
  (caddyserver/caddy#5133); the warning names the 0-based route index.
- **`listen` on `caddy_reverse_proxy` / `caddy_add_route`.** When the server does
  not exist, the tool creates it with those listen addresses and the route in one
  strictly-create PUT (never overwrites an existing server).
- **MCP modernization.** Server `instructions` in the handshake; `title` on all
  18 tools; `outputSchema` + `structuredContent` on `caddy_config_get`,
  `caddy_status`, `caddy_list_servers`, `caddy_upstreams`; two resource templates
  (`caddy://config/{+path}`, `caddy://servers/{name}/routes`); three workflow
  prompts (`add_reverse_proxy`, `enable_https`, `rollback_config`).
- All 18 tools migrated from deprecated `server.tool(...)` to `registerTool`.

### Fixed
- **`caddy_config_by_id` set/delete now carry `If-Match`.** The resolve probe's
  ETag never matched the write path's cache key, so the id-based set/delete went
  out unguarded and could silently overwrite a concurrent change. The handler now
  GETs the exact write path first to prime the ETag cache; a wire-level test
  asserts the `DELETE /id/<id>` carries `If-Match`.
- **`caddy_metrics` `max_lines` is capped at 10000** (was unbounded).
- `caddy_pki` description notes that reading the default CA provisions it.

### Changed
- Five tool descriptions trimmed (about 2.3k fewer description characters; the
  `tools/list` payload as a whole grew slightly because every tool now carries a
  `title` and the structured-output tools an `outputSchema`).
- `handlers.test.ts` split into `handlers-{config,routes,tls,operational,io}.test.ts`; new
  `improvements.test.ts` covers the Tailscale/cap additions, and the `server.test.ts`
  wire-level test covers the ETag fix.
- **The oam floor is now 0.24.0** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release. It was re-verified on oam 0.24.0 through the launcher on the built
  server against a throwaway Caddy v2.11.4:
  - MCP initialize, `tools/list` (18 tools) and `tools/call` (`caddy_load`,
    `caddy_list_servers`, `caddy_status`) from a Node host on auto, under
    `CADDY_MCP_RUNTIME=oam` and under `CADDY_MCP_SANDBOX=1`.
  - The same from an oam host, both in-process and through the sandboxed pipe
    handoff.
  - The sandbox with a snapshot directory: `caddy_revert` save, list and apply,
    including rehydration in a second process.
  - The port-scoped, bare, omitted and repeated `--allow-net` grants (an IPv6
    grant matches only bracketed), the repeated `--allow-env` grants, the
    filesystem containment and child-process denial, and the `--permission`
    placement.
  - `oam check .`, and the compiled binary (74.47 MB), including a handshake
    through it.
  - The live-Caddy integration suite (40 tests).

  0.23.1 is now below the floor and passed over. Nothing else in the launcher or
  the server changed: the oam behaviour notes in `src/api.ts` and the launcher
  were re-measured on 0.24.0 and hold (a fetch timeout is still a `TimeoutError`
  with Node's wording, oam's `node:http` still ignores a request's `signal`, oam
  still sets no undici dispatcher symbol, and 0.24.0's oam_pkg landing and
  oam_engine facade refactor do not touch fetch's pool). The CLAUDE.md startup
  table was not re-measured.

## [2.7.0] — 2026-12-08

### Fixed
- **A path with an empty segment no longer turns a write into a silent read.**
  `apps//http/...` (or a `caddy_config_by_id` subpath starting with `/`) made
  Caddy's ServeMux answer 301, and fetch replayed the POST as a bodiless GET, so
  an `append` reported success and appended nothing. Such paths are now refused
  up front, and no admin request ever follows a redirect: any 3xx is an error
  and is never retried.
- **Route tools work on a server with no `routes` key.** `caddy_reverse_proxy`
  and `caddy_add_route` used to fail with "cannot unmarshal object into ...
  RouteList"; they now create the array.
- **A portless `http://` upstream dials port 80**, instead of a dial with no
  port that failed at request time.
- **`caddy_remove_route` by index carries an `If-Match`** and refuses if the
  routes changed between the read and the delete.
- **Whole-config changes refuse when the current config cannot be read first**
  (`caddy_load`, and root `caddy_config_set` / `caddy_config_delete` /
  `caddy_config_by_id`), so the promised snapshot always exists. `caddy_revert`
  apply deliberately still reverts in that case, since the read can fail while
  Caddy restarts its admin listener, and warns that the replaced config was not
  captured.
- **Timed-out loads, reverts and root deletes now say where the admin endpoint
  may have gone**, as root writes already did. A Caddyfile load warns when the
  config it replaced had set `admin.listen`.
- **`caddy_stop` is not retried** unless the first connection was refused, so a
  stop whose answer was lost is no longer reported as a failure.
- **"Cannot connect" errors carry their cause** (`ECONNREFUSED`, `ENOTFOUND`, a
  TLS certificate error).
- **`CADDY_API_TOKEN` is trimmed**; a stray newline used to fail every request.
- **TLS label for a placeholder listen port** (`:{env.HTTPS_PORT}`) now matches
  what Caddy does, and a server with no `listen` reads `listen: none` instead of
  `default` (Caddy's JSON config has no default listener).
- `caddy_metrics`: a filter that matches nothing on an OpenMetrics body says so
  instead of returning `# EOF`.
- `caddy_status` points at `caddy_tls status` when the ACME email is on an
  issuer other than `policies[0].issuers[0]`, and reports a non-object
  `apps/http/servers` as malformed.
- `caddy_adapt` warnings print as `file:line (directive): message`, with no
  `unknown:` label.
- `caddy://config` shows `null` for a Caddy with no config, instead of `{}`.
- Snapshot directory: the newest 10 *valid* snapshots are kept; invalid files no
  longer take slots or get valid snapshots pruned.
- The settle wait after a config change runs after any answered change, not only
  a 2xx.
- The launcher prints no sandbox warnings under `CADDY_MCP_RUNTIME=node`.
- `scripts/runtime.mjs` honours `OAM_INSTALL_DIR`, as the launcher does.

### Added
- `caddy_add_route` takes optional `id` (written as `@id`) and `group`.

### Changed
- Server names, route `@id`s, `caddy_config_by_id` ids and `caddy_pki` CA ids may
  contain dots (`api.v2`), but not be made only of dots.
- `from: "/"` writes a catch-all route with no matcher; it used to match only the
  literal root path.
- A successful `caddy_revert` apply reports the replaced config as snapshot [0]
  and the applied snapshot's new index.
- `caddy_load` skips a snapshot identical to snapshot [0], and refuses a JSON
  object passed with `format: "caddyfile"`.
- `caddy_list_routes` caps long host lists, upstream lists and expressions.
- `caddy://` resources use the SDK's `registerResource`.
- `caddy_config_by_id` documents its Caddy 2.8.0 floor for `set` / `delete`.
- **The oam floor is now 0.23.1** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release. It was re-verified on oam 0.23.1 through the launcher on the built
  server against a throwaway Caddy v2.11.4:
  - MCP initialize, `tools/list` (18 tools) and `tools/call` (`caddy_load`,
    `caddy_list_servers`, `caddy_status`) from a Node host on auto, under
    `CADDY_MCP_RUNTIME=oam` and under `CADDY_MCP_SANDBOX=1`.
  - The same from an oam host, both in-process and through the sandboxed pipe
    handoff.
  - The sandbox with a snapshot directory: `caddy_revert` save, list and apply,
    including rehydration in a second process.
  - The port-scoped, bare, omitted and repeated `--allow-net` grants (an IPv6
    grant matches only bracketed), and the `--permission` placement.
  - `oam check .`, and the compiled binary (73.63 MB), including a handshake
    through it.
  - The live-Caddy integration suite (40 tests).

  0.22.0 and 0.23.0 are now below the floor and passed over. Nothing else in the
  launcher or the server changed: oam 0.23.0's fetch-pool change (oam #510) only
  swaps the timer that waits out the 1 ms connection-reuse window for a
  scheduler yield. oam's `node:http` still ignores a request's `signal`, so the
  unix-socket transport keeps its own deadline timer. oam still sets no undici
  dispatcher symbol, so the settle wait keeps its fixed fallback. A fetch timeout
  is still a `TimeoutError`. The CLAUDE.md startup table was not re-measured.

### Internal
- Tests: launcher sandbox, discovery, version-gate and spawn-failure suites run
  on Windows; temp dirs are cleaned up; the api suite resets its ETag cache and
  no longer sleeps through real retry backoff.
- `release.sh`: one previous-tag lookup, `PKG_NAME` read once, dead
  `DEFER_PUBLISH_TO_CI` removed. Lint covers `tsup.config.ts` and
  `vitest.config.ts`. Shared version helpers in `scripts/lib/versions.mjs`.

## [2.6.5] — 2026-11-29

### Changed
- **The oam floor is now 0.22.0** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release. It was re-verified on oam 0.22.0 through the launcher on the built
  server against a throwaway Caddy v2.11.4:
  - MCP initialize, `tools/list` (18 tools) and `tools/call` (`caddy_load`,
    `caddy_list_servers`, `caddy_status`) from a Node host on auto, under
    `CADDY_MCP_RUNTIME=oam` and under `CADDY_MCP_SANDBOX=1`.
  - The same from an oam host, both in-process and through the sandboxed pipe
    handoff.
  - The sandbox with a snapshot directory: `caddy_revert` save, list and apply,
    including rehydration in a second process.
  - The port-scoped, bare, omitted and repeated `--allow-net` grants, and the
    `--permission` placement.
  - `oam check .`, and the compiled binary (73.58 MB), including a handshake
    through it.
  - The live-Caddy integration suite (39 tests).

  0.21.1 is now below the floor and passed over. Nothing else in the launcher or
  the server changed. oam 0.22.0 moves its Node parity target to v26.13.1, but
  it changes nothing this server works around. oam's `node:http` still ignores a
  request's `signal`, so the unix-socket transport keeps its own deadline timer.
  oam still sets no undici dispatcher symbol, so the settle wait keeps its fixed
  fallback. A fetch timeout is still a `TimeoutError`. The CLAUDE.md startup
  table was not re-measured: the machine was under load during the bump.
- The Yaw MCP floor is now 1.1.18 (`YAW_MCP_MIN` in
  `scripts/check-yaw-mcp-floor.mjs`, and the README's "Tested with" line). Yaw MCP
  1.1.18 still grades with `@yawlabs/mcp-compliance` `^0.20.4`, so that range is
  unchanged.
- Upstream Caddy notes: caddyserver/caddy#7995 (the `order` option leaking into
  later adaptations) and caddyserver/caddy#7267 (`/load` with warnings answering
  400 instead of a false 200) shipped in Caddy 2.11.6. The `caddy_adapt`
  description, the README and the code comments now say they shipped in 2.11.6
  instead of "unreleased" / "milestoned v2.11.5", and the README's `caddy_load`
  entry names the 2.11.6+ 400 shape. The `<= 2.11.4` caveats stay, because they
  are still true for those versions.
- Dev dependencies: `@types/node` ^26.6.11 and `esbuild` ^0.28.2 (also the
  override).

## [2.6.4] — 2026-11-23

### Fixed
- **The settle wait after a config change works again on Node 26.** Node 26.13.1
  bundles undici 8.12.4, which moved the real connection pool to
  `Symbol.for("undici.globalDispatcher.2")`. The `.1` slot now holds a wrapper
  that never emits connect/disconnect, so the hook counted no sockets and the
  wait silently did nothing. The client now hooks `.2` first and falls back to
  `.1` on older Node.
- `caddy_tls` set actions no longer send a second full-reload write after a
  PATCH that timed out with its outcome unknown. That result is now reported as is.
- A write through `/id/<a>` now drops every cached `/id/` ETag. Before, a cached
  `/id/srv` ETag survived a write to a route inside srv, and the next `/id/srv`
  write sent a stale `If-Match` and got a spurious 412. A PATCH/PUT response
  ETag is now cached only when Caddy could parse it back, like a GET's.
- `CADDY_ADMIN_URL` is trimmed, and its `unix` scheme matches case-insensitively.
  A value with no http(s) scheme (`localhost:2019`, Caddy's own `CADDY_ADMIN`
  form, or `127.0.0.1:2019`, `:2019`, `[::1]:2019`) is refused up front, without
  retrying, instead of surfacing as "Cannot connect ... at null" or a retried
  parse error.
- `CADDY_TIMEOUT` / `CADDY_LOAD_TIMEOUT` accept only a plain decimal integer and
  are clamped to 2147483647. Above that, Node fired the timer after about 1 ms,
  and 1e12 threw.
- Timeout classification:
  - A unix-socket response dropped mid-body is no longer reported as a timeout.
  - undici's own headers timeout (`UND_ERR_HEADERS_TIMEOUT`, 300 s) now counts
    as one. Before, a long `CADDY_LOAD_TIMEOUT` saw it as "Cannot connect" and
    replayed `/load`.
- `caddy_reverse_proxy` and `caddy_add_route`:
  - An upstream scheme matches case-insensitively, so `HTTPS://` gets the TLS
    transport.
  - An `http(s)://` upstream with a path, query or fragment is refused instead
    of being written as a malformed dial.
- `caddy_remove_route` by index on a missing server says the server does not
  exist instead of returning Caddy's raw traversal error.
- `caddy_list_routes` shows numeric `@id`s, which Caddy resolves like string ones.
- `caddy_config_set` refuses an omitted `value` instead of sending a bodiless
  write.
- `caddy_load` (JSON) and `caddy_revert` apply say where the admin endpoint went,
  as a root `caddy_config_set` does.
- `caddy_metrics` says when a filter matched nothing or the body was empty,
  instead of a bare `OK`. A non-text body is rendered as JSON in the tool and in
  `caddy://metrics`, instead of `[object Object]`.
- `caddy://servers` returns `{}` on a Caddy with no http app instead of an error,
  and its description says it is the raw servers config.
- `caddy_tls` is annotated `destructiveHint: true`: its set actions overwrite
  existing values. Its description now says the PATCH-first path does not check
  the issuer module.
- Launcher:
  - `CADDY_MCP_RUNTIME=node` on a current oam with no Node prints a well-formed
    message with the right remedy.
  - A missing `dist/index.js` on the in-process path is reported instead of
    dumping a raw stack.
  - A host-less `CADDY_ADMIN_URL` under the sandbox warns that the network grant
    is open.

### Changed
- **The oam floor is now 0.21.1** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release. It was re-verified through the launcher on the built server against
  a throwaway Caddy v2.11.4:
  - MCP initialize, `tools/list` (18 tools) and `tools/call` (`caddy_load`,
    `caddy_list_servers`, `caddy_status`) from a Node host on auto, under
    `CADDY_MCP_RUNTIME=oam` and under `CADDY_MCP_SANDBOX=1`.
  - The same from an oam host, both in-process and through the sandboxed pipe
    handoff.
  - The sandbox with a snapshot directory: `caddy_revert` save, list and apply,
    including rehydration in a second process.
  - The port-scoped, bare, omitted and repeated `--allow-net` grants, and the
    `--permission` placement.
  - `oam check .` and the compiled binary.

  0.20.2 and 0.21.0 are now below the floor and passed over. Nothing else in the
  launcher or the server changed. oam 0.21.0 and 0.21.1 change nothing this server
  uses. oam still ignores `signal` in `node:http`, so the unix-socket transport
  keeps its own deadline timer, and it still sets no undici dispatcher symbol, so
  the settle wait keeps its fixed fallback. The CLAUDE.md startup table is
  re-measured: the compiled binary is now 71.31 MB and starts in about 440 ms,
  slower than Node 26's ~300 ms.
- Release tooling:
  - `release.sh` refuses to run off `main`, pre-flights `jq`, and re-reads
    `package.json` before the version bump.
  - The integration gate refuses an occupied scratch port and confirms the
    instance that answers is its own.
  - `npm run build:binary:oam` requires an oam at or above `OAM_MIN`.
  - `scripts/stage-release-asset.mjs` refuses a binary whose `--version` does not
    match `package.json`.
  - `scripts/update-manifests.mjs --push` pulls before writing, skips an
    unchanged commit so a re-run reaches both repos, and refuses a missing repo
    root.
  - `scripts/check-oam-floor.mjs` catches all three floor claims in CLAUDE.md.
- Tests:
  - The unit suites pin `CADDY_ADMIN_URL` and `CADDY_MCP_SNAPSHOT_DIR`, so an
    exported value no longer sends them to a live Caddy or a real snapshot
    directory.
  - The integration suite loads the target's original config back when it
    finishes.
  - The built-CLI tests skip when `dist/` is older than `src/`.
  - Mock implementations no longer leak between handler tests.

- The release pre-flight checks the Yaw MCP floor: `scripts/check-yaw-mcp-floor.mjs`
  (`npm run check:yaw-mcp-floor`) fails on drift between `YAW_MCP_MIN` 1.1.13 and the
  README's "Yaw MCP 1.1.13 or newer" (and, if one is ever added, a
  `@yawlabs/mcp-compliance` devDependency off `^0.20.4`, the range Yaw MCP 1.1.13
  pins), and warns without failing when a newer @yawlabs/mcp is published. Release
  tooling and docs only.

## [2.6.3] — 2026-11-15

### Changed
- **The oam floor is now 0.20.2** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release, re-verified through the launcher on the built server against a
  throwaway Caddy v2.11.4: MCP initialize, `tools/list` and `tools/call`
  (`caddy_load`, `caddy_list_servers`, `caddy_status`) on auto, under
  `CADDY_MCP_RUNTIME=oam`, under `CADDY_MCP_SANDBOX=1` from both a Node and an
  oam host (on the default `localhost:2019` grant), and under the sandbox with
  a snapshot directory (`caddy_revert` save and list), plus the port-scoped,
  bare, omitted and repeated `--allow-net` grants and the `--permission`
  placement. 0.19.5, 0.20.0 and 0.20.1 are now below the floor and passed over.
  Nothing else in the launcher or the server changed: oam 0.20.0 to 0.20.2
  fix areas this server does not use (RSA / Diffie-Hellman, N-API, `cluster`,
  heap caps, `os.networkInterfaces`), and the repo carried no workaround for
  them. The launcher's two spawns already pass `windowsHide: true`. oam's
  `node:http` still ignores `signal` on 0.20.2 (re-measured), so the
  unix-socket transport keeps its own deadline timer.

## [2.6.2] — 2026-11-11

### Changed
- **The oam floor is now 0.19.5** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release, re-verified through the launcher on the built server against a
  throwaway Caddy: MCP initialize, `tools/list` and `tools/call`
  (`caddy_list_servers`, `caddy_load`, `caddy_status`) on auto, under
  `CADDY_MCP_SANDBOX=1` from both a Node and an oam host (including the default
  `localhost:2019` grant), and under the sandbox with a snapshot directory
  (`caddy_revert` list and apply), plus the port-scoped, bare and repeated
  `--allow-net` grants. 0.19.1 through 0.19.4 are now below the floor and
  passed over. The sandbox flags still go before `run`. oam 0.19.4 (#473) also
  honours a flag right after `run` (measured on 0.19.5), so the launcher's note
  no longer says it is rejected.

### Security
- **Dependency updates clear every open Dependabot alert and `npm audit`.**
  Runtime: `zod` 4.6.7 (memory exhaustion on oversized constrained
  collections), `body-parser` 2.4.0 (DoS via trailing bytes after a compressed
  body), `@hono/node-server` 2.1.7 and `hono` 4.13.18 (`serveStatic` double
  path decode), `fast-uri` 3.1.9 (four normalization / scheme / host
  advisories), `ip-address` 10.7.6 (quadratic zone-id match) and `qs` 6.17.1
  (`stringify` DoS). `@modelcontextprotocol/sdk` moves to 1.32.2, the release
  that accepts `@hono/node-server` 2.x. The server uses stdio only and never
  reaches the HTTP paths these live on, but they ship in the install tree.
  Dev only: `vitest` 4.1.12 (`@vitest/mocker` mock-registration injection) and
  `vite` 8.3.8 (`server.fs` bypasses and `launch-editor` advisories).

## [2.6.1] — 2026-10-30

### Changed
- **The oam floor is now 0.19.1** (`OAM_MIN` in `bin/caddy-mcp.mjs`), the latest
  oam release, re-verified through the launcher on the published build: MCP
  initialize, `tools/list` and `tools/call` under `CADDY_MCP_SANDBOX=1` with a
  snapshot directory, plus the port-scoped `--allow-net` grant. 0.19.0, its
  `-dev` builds and 0.18.x are now below the floor and passed over.
- **Persisted snapshots are owner-only.** With `CADDY_MCP_SNAPSHOT_DIR` set, a
  directory the server creates is `0700` and each snapshot file `0600` (POSIX;
  Windows ignores the mode). Snapshots can carry ACME EAB keys and upstream
  credentials, and were written with the default umask.

### Fixed
- **`CADDY_MCP_SANDBOX` accepts `1` or `true` in any case, trimmed.** It used to
  be an exact `=== "1"`, so cmd.exe's `set CADDY_MCP_SANDBOX=1 && ...` (which
  exports `"1 "`) or `true` ran WITHOUT the sandbox and said nothing. Any other
  non-empty value still leaves it off, now with one stderr warning.
  `CADDY_MCP_RUNTIME` is trimmed too, in the launcher and in
  `scripts/runtime.mjs`, so `"node "` means `node`.
- **`CADDY_MAX_RETRIES` is parsed strictly**: trimmed, digits only, else the
  default of 2. `""` used to mean 0 retries, and `0x2` or `1e1` were read as
  numbers.
- **`scripts/check-oam-floor.mjs` runs from a junctioned or symlinked
  checkout.** Its main-module test compared `process.argv[1]` (as typed) with
  the module URL (which Node realpaths), so through a link the check never ran
  and the script exited 0 in silence. Both sides are realpath'd now.
  `CADDY_MCP_ALLOW_STALE_OAM` takes `1` or `true` (any case, trimmed) and says so
  when given anything else.
- **The `caddy-mcp` launcher accepts a binary as oam only when its `--version`
  output carries oam's own `oam x.y.z` banner.** Any `x.y.z` used to count, so an
  `OAM_BIN` (or an `oam.exe` on disk) that was really another program -- node
  prints `v22.x.y` -- cleared the 0.18.0 floor and was spawned as
  `<it> run dist/index.js`, which died with no Node fallback because the spawn
  itself succeeded. It is now passed over like an unreadable binary: auto mode
  says so and serves on Node, `CADDY_MCP_RUNTIME=oam` refuses it.
  `process.versions.oam` (only oam sets it) needs no banner.
- **`npm run typecheck` and `npm run build:binary:oam` apply the same banner
  test** (`OAM_BIN` pointing at node falls back to tsc, and is no oam for the
  binary build), bound each `oam --version` probe at 5 s so a wedged binary
  cannot hang them, and read `CADDY_MCP_RUNTIME` case-insensitively like the
  launcher (`=NODE` forces tsc).

### Removed
- *Late note: this entry originally omitted it.* **The Node SEA binary carrier
  is gone** (commit 41492a4). `scripts/build-binary.mjs`, `sea-config.json` and
  the `postject` devDependency were deleted; the single-file release binaries
  are built only by `oam compile`, through `npm run build:binary:oam`
  (`scripts/build-binary-oam.mjs`), and a missing oam is a hard error rather
  than a fallback to another carrier. Entries before this one that describe
  `scripts/build-binary.mjs` or a Node SEA binary (2.5.9's SDK note, for one)
  describe the carrier as it was then.

## [2.6.0] — 2026-10-09

### Changed
- **`CADDY_MCP_SANDBOX=1` now grants the admin endpoint's host AND port**
  (`--allow-net=localhost:2019` by default; the scheme's port when the URL names
  none, an IPv6 literal as `[::1]:2019`) instead of every port on that host.
  oam 0.18.0, the floor, admits `fetch` through a port-scoped grant; up to
  0.17.1 it did not, which is why the grant used to be the bare host.
- **The sandbox's snapshot-directory grant is a single entry**, spelled as
  `CADDY_MCP_SNAPSHOT_DIR` gives it. oam 0.18.0 resolves relative grants and
  paths against the cwd and matches by path containment, so the second,
  normalized spelling (`./snaps,snaps`) is no longer needed.
- **Under oam, a config change now waits 250 ms for Caddy's admin restart**
  before it reports success. The event-driven wait used on Node cannot see oam's
  connection pool, so under oam it did not run at all, and back-to-back changes
  against Caddy 2.11.4 on Windows hit a reset and then wedged Caddy's admin
  endpoint until it was restarted. Node is unchanged.
- **`CADDY_MCP_RUNTIME=oam` failures name the fix for what was found**:
  `oam self-update` for an outdated oam, "check that it is an executable oam
  binary" for one that would not run, a corrected `OAM_BIN` for one that does not
  exist, and the install link only when no oam was found at all (and not on a
  Linux architecture oam publishes no build for).

### Fixed
- **A handoff from an oam host no longer passes oam's permission flags to the
  child.** The launcher strips `--permission` / `--allow-*` from `NODE_OPTIONS`
  before it spawns Node or a fresh oam. Node exits 9 on `--allow-net` in
  `NODE_OPTIONS`, so a `CADDY_MCP_RUNTIME=node` handoff from such a host failed
  before the server loaded.
- **The launcher finds an oam installed to `OAM_INSTALL_DIR`** when it is on
  neither `PATH` nor a default install location.

### Documentation
- README gains a Runtime section: `CADDY_MCP_RUNTIME`, `CADDY_MCP_SANDBOX`,
  `OAM_BIN`, the oam 0.18.0 floor, `oam self-update`, and
  `yaw-mcp set <namespace> runtime=node` to run this server on Node under Yaw MCP.
- Corrected stale oam notes in CLAUDE.md and the launcher: oam ships signed
  releases, the discovery order, and the unix-socket note (oam 0.18.0 added Unix
  domain sockets; a unix-socket admin endpoint stays denied under the sandbox
  until that is verified on Linux/macOS).

### Internal
- `scripts/check-oam-floor.mjs` (ported from aws-mcp, `npm run check:oam-floor`):
  fails on any floor claim that disagrees with `OAM_MIN`, offline on every
  `npm test`, and on a floor behind the latest oam release from `release.sh`
  (`CADDY_MCP_ALLOW_STALE_OAM=1` to release on it deliberately).

## [2.5.10] — 2026-10-07

### Fixed
- `scripts/update-manifests.mjs` now also runs the formula's `url`, `sha256` and
  command-name strings through `rubyString()`. 2.5.9 escaped only the
  package.json values, but a `url` carries the `--version` argument (through the
  release tag) and a `sha256` is the text of a downloaded `.sha256` sidecar, so
  either could still put a raw `"` or `#{...}` into the formula. The class name,
  a Ruby constant that cannot be escaped, must now be a plain CamelCase word.
  Release tooling only; the server itself is unchanged.

## [2.5.9] — 2026-10-06

### Security
- **The MCP SDK moves from 1.30.0 to 1.32.1** (GHSA-6qxp-vccf-f47h, high: the
  SDK's OAuth client could send credentials to an authorization server chosen by
  the MCP server; this server does not import that client, but the SDK version
  it runs on changes). The SDK is a runtime dependency that npm installs beside
  `dist`, and `scripts/build-binary.mjs` bundles it into the single-file release
  binaries, so the dependency floor is now `^1.32.1`. Its `fast-uri`, loaded
  through ajv and bundled into those binaries, moves from 3.1.7 to 3.1.8
  (GHSA-hrr3-gc8f-f4qj, moderate: inconsistent host case normalization via
  percent-encoded octets). Installed with the SDK but never loaded by this server
  (express and express-rate-limit are not imported, and neither package is in the
  binary bundle): `proxy-addr` 2.0.7 -> 2.0.8 (GHSA-jqcg-44mw-7w3h, critical: IP
  spoofing via an IPv4-mapped IPv6 trust subnet) and `ip-address` 10.7.0 -> 10.7.3
  (GHSA-j6r3-76f7-8jcv and GHSA-h3mg-xc3c-68pw, moderate: cross-family subnet
  checks and an unbounded parse diagnostic). Development-scope only:
  `source-map-js` 1.2.1 -> 1.2.2 (GHSA-68fv-2mgg-jv7q, high: event-loop denial of
  service through indexed source-map section offsets), reached through tsup and
  postcss. The `overrides` floors for `ip-address` and `fast-uri` move to the
  patched versions, and a new `proxy-addr` floor of `^2.0.8` is added. `npm audit`
  reports 0 vulnerabilities.

### Changed
- **The oam floor moves from 0.15.2 to 0.18.0, so the `caddy-mcp` launcher no
  longer runs the server on an older oam.** This server is verified on one oam
  release at a time, and the floor keeps the launcher off anything older than that
  release. 0.18.0 is verified on the published aarch64-pc-windows-msvc binary,
  checksum matched against the release SHA256SUMS, through the launcher with
  `OAM_BIN` pointing at it and `PATH` holding only Node: a full MCP handshake
  listing all 18 tools (the same 18 as on Node), `caddy_list_servers` against a
  stand-in admin endpoint answering byte-for-byte as it does on Node, and the
  server process confirmed as that binary (`oam run .../dist/index.js` as the
  launcher's child; `process.versions.oam` reads 0.18.0). The opt-in sandbox was
  re-measured on it: with `CADDY_MCP_SANDBOX=1 CADDY_MCP_RUNTIME=oam` the launcher
  spawns `oam --permission --allow-net=127.0.0.1 --allow-env=... run`, and the
  tools answer as they do on Node; launched as `oam run bin/caddy-mcp.mjs`, the
  piped sandbox spawn from the oam host completes the handshake too, and without
  the sandbox that host serves in-process. The net grant behaves as the launcher
  assumes (`--allow-net=127.0.0.1` admits 127.0.0.1 and refuses `localhost`, a
  bare `--allow-net` admits it, an omitted one refuses it with
  `ERR_ACCESS_DENIED`), and oam's `node:http` still ignores `signal` (not aborted
  after 3 s), so the unix-socket transport's explicit deadline timer stays. oam's
  fetch now words an `AbortSignal.timeout` rejection as Node does; timeouts were
  already recognised by the error's name, so nothing changes there. **If the
  launcher finds only an oam from 0.15.2 to 0.17.x, it now falls back to Node
  under the default `CADDY_MCP_RUNTIME=auto`, and exits with an error under
  `CADDY_MCP_RUNTIME=oam`** -- it says so on stderr, naming the version it found
  and the floor (measured with oam 0.17.0: `is oam 0.17.0, older than 0.18.0;
  using Node instead.`). On Node every tool answers the same; what is lost is
  `CADDY_MCP_SANDBOX=1`, which needs a fresh oam at the floor, so under `auto` the
  server then runs without `--permission`, and under `CADDY_MCP_RUNTIME=oam` it
  does not start. A client that runs `oam run /path/to/caddy-mcp/dist/index.js`
  directly bypasses the launcher and keeps the oam it names. Run
  `oam self-update`, or set `CADDY_MCP_RUNTIME=node` to make the choice explicit.
- `release.sh` runs every mcp-publisher call to the MCP Registry, each login and
  each publish attempt, under coreutils `timeout` (`MCP_PUBLISH_TIMEOUT_S`,
  default 90 s) where one (or Homebrew's `gtimeout`) is on PATH -- without one
  the call runs unbounded, and a warning says so -- because mcp-publisher waits
  for the registry's answer with no limit of its own and a registry that never
  answered would have hung the release. A publish attempt that gets no answer is
  retried on the same 30, 60 and 90 s clock as the registry's own 429-504: one
  the limit stopped, which used to hang the step, and one whose connection
  failed or dropped (the client's `error sending request` or
  `error reading response`), which used to fail it at once. A login the limit
  stopped says the registry did not answer; one that failed any other way says
  how to read mcp-publisher's output (a 401 is the registry refusing the token
  exchange; a 429, a 5xx or a connection error is the registry or the network)
  instead of naming token scopes, which never fail a login: the registry reads
  the org role at login and refuses only at publish. A publish refused with a
  403 says what the io.github.YawLabs namespace takes: a YawLabs org Owner whose
  token can read org roles. Release tooling only; the server itself is
  unchanged.

### Fixed
- `scripts/update-manifests.mjs` escapes every package.json value it writes into
  a Ruby double-quoted string in the Homebrew formula (`desc`, `homepage`,
  `version`, `license`) with an exported `rubyString()`: backslash first, then
  `"`, `#` where it starts an interpolation (`#{`, `#@`, `#$`; a plain `#` such as
  "issue #12" stays), and CR / LF. The old escaper handled only `"`, so a
  backslash or `#{...}` in the description reached the formula raw and a
  multi-line description could break out of the one-line `desc` stanza (CodeQL
  js/incomplete-sanitization, code-scanning alert #1). The formula is built by an
  exported `renderFormula()`, and the script body moved into `main()`, which runs
  only when the file is executed directly -- compared by real path, so a junction
  or symlink still reaches it. `src/tests/update-manifests.test.ts` round-trips
  hostile strings through a Ruby double-quoted literal reader. For the real
  package.json both generated files are byte-identical to the old script's.
  Release tooling only; the server itself is unchanged.

## [2.5.8] — 2026-09-29

### Changed
- **`caddy_reverse_proxy` is now annotated `destructiveHint: true`.** With an `id`, it
  replaces an existing route under that `@id` wholesale by a `PATCH`, including a subroute
  holding a whole site's nested routes, which is not the "only additive updates" MCP
  reserves `destructiveHint: false` for. A host gates on the hint before it can see
  whether a call carries an `id`, so the hint now covers the worst case, as it does for
  `caddy_config_set` and `caddy_config_by_id`. Hosts that auto-approve non-destructive
  tools will now ask before running it. Calls without an `id` still only append.
- `release.sh` waits up to 600 s, not 300, for npm to serve a new version before
  the MCP Registry step, and polls npm up to 120 times 5 s apart in its final
  check, not five times. On 2026-09-29 the @yawlabs/fetch-mcp 0.8.2 release
  spent 295 s of its 300 s gate waiting for npm to serve the new version.
  Release tooling only; the server itself is unchanged.

## [2.5.7] — 2026-09-29

### Changed
- `release.sh` reads npm's per-version document
  (`registry.npmjs.org/@yawlabs%2Fcaddy-mcp/<version>`) for every "is this
  version on npm?" check instead of `npm view`, whose whole-package document
  Cloudflare's edge caches for up to 5 minutes. A re-run straight after a
  failed later step could read it stale, publish again, and die on npm's E403
  "cannot publish over the previously published versions"; that E403 now
  counts as already published. The MCP Registry publish now gets up to four
  attempts, 30, 60, then 90 s apart, but only while the registry answers that it
  cannot see the version yet or that npm was transiently unavailable, or answers
  HTTP 429, 502, 503 or 504 itself, with a fresh registry login before each
  retry; a duplicate version counts as done, and every other error still fails
  at once.

### Documentation
- **The README's Add to Yaw MCP button now sits directly under the title, and
  the follow badge links to @YawLabs.** The one-click install button and its
  one-line caption moved up from further down the page, so they are the first
  thing under the name on npm and GitHub, and the X badge at the bottom points
  at [@YawLabs](https://x.com/YawLabs) instead of @TokenLimitNews. npm shows the
  README from the published package, which is why it takes a release to carry
  this there; the package's code is unchanged from 2.5.6.

## [2.5.6] — 2026-09-25

### Security
- **`caddy_config_by_id` no longer replaces or unloads the entire config, or reaches other
  admin endpoints, ungated.** Fixes [#60](https://github.com/YawLabs/caddy-mcp/issues/60),
  the sibling of
  [GHSA-6859-g3p8-jc93](https://github.com/YawLabs/caddy-mcp/security/advisories/GHSA-6859-g3p8-jc93).
  Where `/id/<id>` goes is decided by Caddy's own index, and an id can resolve to the
  config root: a top-level `"@id"`, string or number (Caddy keys a number by its Go `%v`
  string), or a nested `@id` under keys whose `..` Caddy's `path.Join` collapses
  (`caddy.go:311` at v2.11.4). There, `PATCH` and `POST` replace the whole config, `PUT`
  answers 409 and `DELETE` unloads it, the `admin` block included. An id can also collapse
  *outside* the config tree, to `/` or `/load`, where `/id/<id>/load` is a whole-config
  load and `/id/<id>/stop` would stop Caddy. All verified against Caddy 2.11.4. `set` had
  no `confirm` gate, and neither action took a snapshot or said where the admin endpoint
  went. Every `set` and `delete` now asks Caddy where the id resolves first, via `GET
  /id/<id>/@id`, whose ETag carries the resolved path. An id that does not resolve inside
  the config tree is refused with nothing sent, and that includes an unknown id, with
  Caddy's own error passed through. An id that resolves to the root, with a subpath that
  stays at it (empty, slashes only, or a lone `...`), takes the branch a root
  `caddy_config_set` or `caddy_config_delete` does: refused without `confirm=true`, then
  read, sent to the canonical `/config/` so it carries `If-Match`, snapshotted (trigger
  `caddy_config_by_id`), and reported with the same admin-endpoint note. Everything else
  is the ordinary `/id` request it was, after one small read. The root branches of the
  three tools are now one shared implementation. Resolution reads the ETag, which Caddy
  sends as a header only from 2.8.0 on (2.5.2 through 2.7.x send it as an HTTP trailer
  this client cannot read, and earlier versions send none), so on Caddy before 2.8.0 every
  `set` and `delete` is refused, with a message that says the ETag was missing and names
  every cause of that. The README's Requirements section now says so, and corrects its
  claim that the `If-Match` guard works from 2.5.2: for the same reason it is inactive
  before 2.8.0.

## [2.5.5] — 2026-09-25

### Security
- **`caddy_config_set` no longer replaces the entire config without a gate, a snapshot, or
  a word.** Reported by [@gargarnav](https://github.com/gargarnav) in
  [GHSA-6859-g3p8-jc93](https://github.com/YawLabs/caddy-mcp/security/advisories/GHSA-6859-g3p8-jc93).
  A path that addresses the config root — `''`, `'/'`, `'config'`, `'/config/'`, a
  slash-only variant — normalizes to `PATCH /config/` (mode `overwrite`, the default) or
  `POST /config/` (`append`), and Caddy treats either as "set the whole config to the body
  and run it": the same full replace as `POST /load` (`admin.go:1279` and `:1296`,
  `caddy.go:136` at v2.11.4), minus everything `caddy_load` puts in front of it. Every
  app, server and route not in `value` was discarded, and so was the `admin` block unless
  `value` carried one — after which Caddy re-binds its admin endpoint to the new config's
  `admin.listen` or to `DefaultAdminListen` (`localhost:2019`, or `$CADDY_ADMIN`), so a
  `CADDY_ADMIN_URL` pointing at the old address reached nothing, and there was no snapshot
  to fall back on. The tool had no `confirm` parameter, was annotated `destructiveHint:
  false` (the value MCP reserves for tools that make *only additive* updates, and the one
  hosts auto-approve on), and its description called `overwrite` "safe and idempotent".
  Verified against Caddy 2.11.4 three ways: the admin API directly, the exported api
  functions, and the tool handler; `PATCH /config/` with a value lacking an `admin` block
  replaced every server and moved the admin endpoint to the default address. A root write
  now takes the same branch a root `caddy_config_delete` does: it is refused without
  `confirm=true`, with a refusal that names the whole-config replace, the admin-endpoint
  move and `caddy_load` as the deliberate way to do this; with `confirm` it reads the
  config first (which also refreshes the `/config/` ETag, so the write carries `If-Match`
  and either replaces exactly what was snapshotted or answers 412), sends the canonical
  `/config/` whatever spelling the caller used, and snapshots the prior config (trigger
  `caddy_config_set`) on success or on a deadline that fired, since Caddy goes on applying
  a change after the client hangs up. The success message reports the snapshot and,
  because this branch holds both the replaced config and its replacement, says when
  `admin.listen` differs between them in either direction (dropping it, moving it, or
  adding one where there was none) and when the new config sets `admin.disabled`, which
  leaves no admin endpoint at all; a write whose deadline fired carries the same note,
  prefixed "if the write applied", whether or not a snapshot was kept; and when the
  replaced config could not be read, the note says the endpoint may have moved rather than
  saying nothing (the root branch of `caddy_config_delete` gets the same note for an
  unreadable unloaded config) — hedged, since `$CADDY_ADMIN` and a `{env.X}` listen
  resolve inside Caddy. The tool is now `destructiveHint: true`: its default mode replaces
  whatever subtree the path names and `append` replaces any non-array key, while MCP
  reserves `false` for tools whose every call is additive (appending to an array, or
  strictly creating a key), and the description and README say all of the above before the
  fact. `insert` (PUT) at the root is gated the same way for consistency even though Caddy
  answers it with 409 on every instance whose `config` key exists — which is every
  instance, including one started with no config, except one root-deleted since it
  started; on that one `overwrite` is the reverse and answers 404, which the description
  and the refusal now say. Leaf writes are unchanged: no confirm, no pre-read, no
  snapshot.
- **`caddy_config_set` and `caddy_config_delete` now treat a lone trailing `...` segment
  as the config root.** Caddy strips a trailing `...` (its bulk-append spelling) *before*
  it switches on the method (`admin.go:1196-1199`), for every method, so `/config/...` is
  `/config/` — while the root predicate here tested for an all-slashes remainder and
  called `'...'`, `'/...'`, `'config/...'` and `'/config/.../'` leaves.
  `caddy_config_delete` with any of those and `confirm=true` unloaded the entire config
  through its leaf branch: no snapshot, no admin-endpoint warning, no `If-Match`. Verified
  live: `PATCH` and `POST /config/...` with an object body replaced the whole config and
  `DELETE /config/...` unloaded it. The predicate now lives in `api.ts` as
  `isRootConfigPath`, sharing `normalizePath` with the request functions instead of
  carrying a copy of its regex that had to be kept in step by hand — and it was not. Only
  one trailing `...` is stripped by Caddy, so `'.../...'` stays a leaf (it writes a key
  literally named `...`), as does a `...` under a real array, which is how bulk append
  still works.
- **A `.` path segment is refused, like `..`.** The WHATWG URL parser behind `fetch`
  collapses dot segments before the request leaves, so `'apps/.'` was sent as
  `/config/apps/` and `'.'` on its own as `/config/` — the root, past any root check a
  tool ran on the spelling it was handed (verified: `PATCH /config/.` replaced the whole
  config). Over a unix socket the path went out verbatim and Go's `ServeMux` answered with
  a redirect `node:http` does not follow. Neither is a key, so `rejectTraversal` now
  refuses the segment up front with the same error `..` gets; a key merely *containing* a
  dot is unaffected.

## [2.5.4] — 2026-09-19

### Fixed
- **`caddy_config_delete` no longer unloads the entire config without a word or a
  snapshot.** An empty path — `''`, `'/'`, `'config'`, `'/config/'` or a slash-only
  variant of those — normalizes to `DELETE /config/`, Caddy's documented "unload the
  entire current configuration": every app and server goes, and so does the `admin`
  block, after which Caddy re-binds its admin endpoint to `DefaultAdminListen`
  (`localhost:2019`, or `$CADDY_ADMIN` in Caddy's environment) — a move only for an
  instance that was not already there. The refusal read `Refusing to delete ""` and named neither
  consequence, nothing was snapshotted, and the success was a bare `OK`. Verified
  against Caddy 2.11.4: on an instance whose config set `admin.listen`, the configured
  port closed and the admin API answered on the default address instead, leaving
  caddy-mcp — and `caddy_revert` with it — unable to reach Caddy at all. The warning
  now lives in the tool description, so every caller sees it and not only one that
  forgot `confirm`, and the refusal says the same. A root delete now auto-snapshots the
  prior config first (trigger `caddy_config_delete`), on `caddy_load`'s pattern: the
  read also refreshes the `/config/` ETag, so the `DELETE` carries `If-Match` and the
  snapshot is exactly what was unloaded, or Caddy answers 412 and nothing is captured.
  A delete whose deadline fired keeps the snapshot, as `caddy_load` does, since Caddy
  goes on applying a config change after the client hangs up. No other path is
  snapshotted — one snapshot per route removal would evict the `caddy_load` rollback
  targets the 10-deep ring exists for — and `caddy_revert`'s description now names both
  sources of an auto-captured snapshot. Two details of that branch: the success message
  warns about the admin endpoint only when the unloaded config supplied an
  `admin.listen`, not on the mere presence of an `admin` key, because Caddy substitutes
  `DefaultAdminListen` for an absent or empty `Listen` on both sides of the delete
  (`admin.go:411` and `:1391-1398` before it, `:398-402` after) — so the near-universal
  `{"admin":{"config":{"persist":false}}}`, and a block carrying only `origins` /
  `enforce_origin` / `identity` / `remote`, re-bind to the address they were already on
  and nothing moves; and the wording is hedged rather than asserting a move, since
  `$CADDY_ADMIN` lives in Caddy's environment and a `listen` of `{env.X}` can expand to
  empty (the Replacer runs before the empty test), so this client cannot tell a
  non-default address from the default one. The `DELETE` is also always sent as the
  canonical `/config/`, whatever spelling the caller used: `'//'` would otherwise be
  encoded to `/config//`, which is not the key the preceding read cached its `ETag`
  under, so the unload would go out with no `If-Match` and no 412 to protect it.
- **A config key containing whitespace no longer poisons the ETag cache, so writes to
  it work again.** Caddy builds its `ETag` from the *decoded* config path
  (`"<path> <hash>"`) but parses an `If-Match` back by splitting on whitespace and
  demanding exactly two fields, so a key such as a server named `a b` produced an ETag
  Caddy itself rejects: HTTP 400 `malformed If-Match header` on every write to that
  path, or — when the key's last segment *ends* in whitespace — HTTP 412 measured
  against a different, shorter key. Re-reading cached the same unusable value, so
  "re-read the config and retry" never recovered. Concretely: `caddy_reverse_proxy`
  with an `id` failed on every call for a route living under a whitespace-named server,
  and `caddy_config_set` failed after any `caddy_config_get` on such a path. caddy-mcp
  now declines to cache an ETag it could not echo back, and writes to such a path go
  out with no `If-Match` — the only spelling Caddy's format allows. Verified against
  Caddy 2.11.4: `GET /config/apps/http/servers/a%20b/routes` answers
  `Etag: "/config/apps/http/servers/a b/routes 3dcae0d8b3ae53c0"`; 2.5.3 failed every
  write to that path with 400, and a `logging/logs/foo ` key with 412, both of them
  again after a re-read, and the same sequences now answer 200. Optimistic concurrency
  is unchanged everywhere else — a stale ETag on an ordinary key still produces the
  412, checked live in the same run.
- **The no-replay guards now cover the trailing `/...` spelling too.** Caddy strips a
  trailing `...` segment for *every* method, not just the `POST` bulk-append it is
  documented for, so `.../routes/0/...` addresses the same array position as
  `.../routes/0`, and `PUT /id/<id>/...` is the same insert as the bare id. Both
  spellings walked past the array-index and bare-`/id` carve-outs 2.5.3 added, so a
  lost response or a proxy 502/503/504 could remove or insert more than once. Verified
  against Caddy 2.11.4: `DELETE .../policies/0/...` sent twice answered 200 both times
  and removed two policies. A path ending in `/...` with no array index in front of it
  is a different request — a `PUT` there addresses no index and answered 409 `key
  already exists` in the same run — and is still retried.
- **`caddy_status` and `caddy_list_servers` report the TLS state Caddy will actually
  use.** The label came from testing each listen string for `:443`, which mislabeled
  every server whose TLS comes from a host matcher on some other port: an ordinary
  `example.com:8443` site, or a socket-activated `fd/N` / `fdgram/N` listener (Caddy
  2.9.0+, which parses to port 0), read `TLS: off (HTTP only)` while it was serving
  TLS 1.3 and answering plain HTTP with 400. The label now replays Caddy's own
  automatic-HTTPS rule (`autohttps.go`, plus `app.go:535` for the per-socket decision)
  over the stored config, which is the only way to see it from outside: Caddy adds
  those connection policies in memory while provisioning, so they never appear in
  `GET /config`. `caddy_status` feeds it the app's real `apps.http.http_port` /
  `https_port`; `caddy_list_servers` still assumes 80/443, because it reads only
  `apps/http/servers`, so prefer `caddy_status` on an instance with custom ports. A
  listen address like `:443/h3` is no longer read as port 443 either: Caddy parses the
  text before the first `/` as the network, so that string is network `:443` with no
  port — a config Caddy refuses to bind (verified against 2.11.4: HTTP 400 `listening
  on :443/h3:0: listen :443: unknown network :443`). Protocols live in the server's
  `listen_protocols` array, never as a suffix on the address.

### Changed
- **Behavior change: the `TLS:` line in `caddy_status` and `caddy_list_servers` can
  read differently for a server you did not touch.** That is the visible half of the
  fix above: a server that used to read `TLS: off (HTTP only)` may now read `auto
  (HTTPS: host matchers on a non-HTTP port)`, `mixed (TLS on non-HTTP listeners only)`
  or `off (no host matchers)`. The full vocabulary is `enabled`, `enabled (no listener
  gets TLS: all are on the HTTP port)`, `auto (HTTPS)`, `auto (HTTPS: host matchers on
  a non-HTTP port)`, `mixed (TLS on non-HTTP listeners only)`, `off (HTTP only)`,
  `off (no host matchers)`, `off (automatic HTTPS disabled)` and
  `off (empty tls_connection_policies)`. A second reading also changes: a server whose
  every listener is the HTTP port now reads `enabled (no listener gets TLS: all are on
  the HTTP port)` rather than a flat `enabled`, because `app.go:535` decides TLS per
  socket — `len(TLSConnPolicies) > 0 && port != app.httpPort()` — so `listen: [":80"]`
  with connection policies written out is served as plain HTTP on every socket, and a
  range that straddles the HTTP port (`:80-443`) is `mixed` rather than `enabled` for
  the same reason. One reading is reversed outright:
  `"tls_connection_policies": []` now reads as TLS **off**, not as an absent key — 2.5.2
  and 2.5.3 had it backwards. Caddy compares that slice against `nil`, and JSON `[]`
  unmarshals to a non-nil empty slice, so an empty array *blocks* the policy Caddy
  would otherwise add. Verified against Caddy 2.11.4: such a server, with a host
  matcher and a non-443 port, served plain HTTP 200, failed the TLS handshake, and
  logged "HTTP/2 skipped because it requires TLS".
- **`caddy_upstreams` and the `caddy://upstreams` resource now describe what Caddy
  2.11.2+ actually returns.** It is not the configured upstream list: dynamic upstreams
  stay listed about 1 h (up to ~65 min) after the dynamic source last returned them, so
  an address can outlive the config that referenced it — even an empty config still
  reports one — and a backend with requests in flight can appear twice when its
  resolved address differs from the entry's dial text (`tcp/`, `unix//`, placeholder
  and dynamic dials). The extra copy always shows `fails 0` and repeats `num_requests`,
  so `num_requests` must not be summed across entries. The data is unchanged: still
  Caddy's array verbatim, deliberately not de-duplicated, because the duplicate pair
  carries two different address strings and two independent fail counters.
- **`caddy_tls` now says the ACME profile is experimental, and what an unknown name
  actually does.** `profile` is marked "EXPERIMENTAL: Subject to change" on Caddy's
  ACME issuer at 2.10.0, 2.11.4 and master alike, and the tool never said so. Caddy
  also passes the name to certmagic without checking it, so the load returns 200 and
  the tool reported "ACME profile set to: shortlived" whether or not the CA offers that
  profile; the failure shows up only later, in Caddy's logs, as acmez refuses the order
  client-side. Verified live on 2.11.4 against a CA advertising no profiles: HTTP 200,
  then `could not get certificate from issuer … ACME server does not advertise support
  for profiles` at issuance. The parameter text now names both outcomes — Caddy falls
  through to the policy's next issuer, which issues *without* the profile, or, when it
  is the policy's only issuer (the shape this tool creates), keeps retrying and issues
  nothing. No validation was added: checking a name means fetching the CA directory,
  which is outbound I/O this tool does not do.
- **`caddy_adapt` now warns that a Caddyfile `order` global option is not preview-only
  on Caddy 2.11.4 and earlier.** `directiveOrder` is process-wide and shares its backing
  array with the defaults, and `parseOptOrder` removes the named directive in place
  *before* it validates the target — so a valid `order` line leaks into every later
  Caddyfile adaptation in that Caddy process, and a failing one drops that directive
  from the order until another `order` line re-places it or Caddy restarts. Reproduced
  on 2.11.4 through caddy-mcp's own `/adapt` call: one HTTP 400 from `order header
  before not_a_directive` was enough to make a plain Caddyfile using `header` fail with
  "directive 'header' is not an ordered HTTP handler", and `POST /load` with
  `text/caddyfile` then failed identically. Concurrency is sufficient but not necessary
  (32 overlapping adapts corrupted the order; 8 did not). Fixed upstream in
  [caddyserver/caddy#7995](https://github.com/caddyserver/caddy/pull/7995), milestoned
  2.11.5 and unreleased; the caveat can be dropped once 2.11.5 is the supported floor.
  `/adapt` is deliberately not serialized — that would address only the rarest of the
  three failure modes, and only for this client's own calls.
- README: the Requirements section now names a recommended Caddy floor of 2.11.3
  (latest 2.11.x preferred; still verified against 2.11.4) and why — Caddy 2.11.2 and
  earlier log every admin request's headers at INFO, so an `Authorization` header that
  reaches the admin listener is written to Caddy's log in clear, and Caddy 2.11.1 and
  earlier accept a duplicate `@id` silently. The `CADDY_API_TOKEN` row says what the
  token is actually for: Caddy's admin API has no token auth of its own and ignores the
  header, so it matters only to an authenticating proxy in front of the endpoint. The
  `CADDY_ADMIN_URL` row no longer offers "an https URL for remote admin": Caddy's
  native `admin.remote` listener (default `:2021`) requires a TLS client certificate,
  which caddy-mcp does not present. Troubleshooting gains the Host/Origin requirements
  for an SSH tunnel or a proxy, a 401/403 entry that lists every cause instead of
  blaming a missing bearer token, and an entry for "directive 'X' is not an ordered
  HTTP handler". The coverage claim reads "every endpoint in Caddy's admin API
  reference", with Caddy's Go debug endpoints (`/debug/pprof/*`, `/debug/vars`) named
  as the deliberate exclusion and `caddy_metrics` pointed at for the leak-trend case
  they are usually wanted for. `caddy_config_set` documents the `/...` bulk-append
  path spelling, `caddy_config_delete` and `caddy_revert` document the root-delete
  snapshot, and `caddy_load`'s `format` is spelled out as `json` or `caddyfile` only.

## [2.5.3] — 2026-09-19

### Fixed
- **`caddy_remove_route` by index can no longer remove more than one route.** A
  `DELETE` at an array index was retried like any other `DELETE` when no response
  arrived, but Caddy removes an element by re-packing the array, so a replay removed
  whatever had slid into that index — and replays of a change Caddy was still
  applying queued on its config lock and each ran against the re-packed array, so
  one call could remove up to 1 + `CADDY_MAX_RETRIES` routes (3 by default, 6 at the
  cap) and still report a failure. Nothing guarded it: `caddy_remove_route` reads
  `.../routes` and deletes `.../routes/<n>`, so no cached ETag matched the path and no
  `If-Match` went with the replay. Reproduced against Caddy 2.11.4 with another
  reload holding the config lock for 4 s and a 1 s deadline: 2.5.2 sent
  `DELETE .../routes/0` three times and routes r0, r1 and r2 were all gone, under a
  "Request timed out" error; Caddy now receives it once and only r0 goes. A `DELETE`
  at an array index is now held to the rule a `PUT` there already was — never
  replayed after a lost response or a gateway status — which also covers
  `caddy_config_delete` on a path ending in an index and a `caddy_config_by_id`
  delete with an index subpath; and a config change whose deadline fired is never
  replayed at all (see Changed). A refused connection is still retried for every
  method, since nothing was sent. The index match now also catches a path with
  trailing slashes, which Caddy trims (`DELETE .../routes/0/` removes element 0 on
  2.11.4) and which walked straight past both the `DELETE` and the `PUT` carve-out.
- **`caddy_load` no longer reports a failed Caddyfile load as a success.** Caddy
  2.11.4 writes the config adapter's warnings to the response before it runs the
  load, which fixes the status at 200; if the load then fails, its error object is
  appended after the warnings — `[..warnings..]{"error":"..."}` — and the previous
  config keeps running
  ([caddyserver/caddy#7246](https://github.com/caddyserver/caddy/issues/7246)). The
  adapter warns about any Caddyfile `caddy fmt` would change — a space-indented one,
  for instance — so this is the common shape of a failed load, not a corner. 2.5.2
  printed that body as the result with no error flag, saved a "pre-load" snapshot of
  a config that had not been replaced, and cleared the ETag cache. The tool now
  returns an error that starts with Caddy's `{"error":...}` object verbatim, says
  Caddy answered HTTP 200 but the body carries a load error, and lists the warnings;
  no snapshot is saved, the ETag cache is kept and nothing is retried, exactly as for
  the 400 Caddy sends for the same failure when there are no warnings. Reproduced
  against Caddy 2.11.4 with a space-indented Caddyfile whose `tls` directive names a
  certificate file that does not exist; a live integration test now loads it.
- **`caddy_tls ech_status` read the wrong key, so it always said "not
  configured".** It read `apps/tls/ech`; the TLS app's JSON key is
  `encrypted_client_hello`, and `ech` is only the Caddyfile global option. Caddy
  answers a GET of an unknown final key with 200 `null`, so the wrong path failed
  silently even with ECH on, and the not-configured hint told operators to load
  `apps.tls.ech`, which Caddy rejects with 400 `json: unknown field "ech"`. Verified
  against Caddy 2.11.4 with ECH on: `apps/tls/ech` reads 200 `null`, and
  `apps/tls/encrypted_client_hello` reads the ECH config. The action now reads the
  right key, and a live integration test pins it. It reports "not configured" for a
  200 `null` and for a 400 `invalid traversal path` (no `apps/tls`, no `apps` key, or
  no config at all — previously a raw Go error), and its hint names
  `apps.tls.encrypted_client_hello`. A 404 is no longer read as "not configured":
  Caddy does not answer a config GET with 404, so one comes from some other layer
  and is now surfaced as an error. The 2.3.0 entry below records the wrong path as
  it shipped; this entry is the correction.
- **`caddy_tls set_email` / `set_acme_ca` / `set_acme_profile` work on a fresh
  instance.** The tool said they did, but on a null config (`caddy run` with no
  config), a config of `{}`, or any config without an `apps` key they failed with two
  raw Go errors. The fallback expected its GET of `apps/tls` to answer 404; Caddy
  answers 400 `invalid traversal path` when a parent is missing, and the `POST` the
  fallback would then have sent cannot create `apps/tls` without an `apps` parent
  either (500, the same error). The fallback now treats a traversal failure as "not
  set" and creates `apps/tls` with `PUT`, which creates missing parents and is
  strictly-create. Verified against Caddy 2.11.4 from both `{}` and a null config,
  where live tests now run all three actions. Two visible differences: the fallback
  line of an error reads `PUT fallback:` instead of `POST fallback:`, and if
  `apps/tls` appears between the read and the write, the call now fails with Caddy's
  409 `key already exists: tls` verbatim plus a hint naming both ways that can happen
  (another writer, or an earlier attempt of the same write that landed and lost its
  response). Nothing is overwritten, and re-running merges; a `POST` there would have
  replaced the whole TLS config with a one-issuer stub. A 404 from the read no longer
  counts as "not set": Caddy never answers a config GET with 404, so one comes from
  some other layer (a proxy, a wrong `CADDY_ADMIN_URL`) and says nothing about
  `apps/tls`. The fallback now shows that 404 verbatim, as `GET apps/tls fallback:`,
  next to the `PATCH` error and writes nothing. It used to go on to create `apps/tls`,
  so where `apps/tls` did exist it got a 409 whose hint named two causes that were
  both false, and every re-run hit the same 404 and the same 409.
- **`caddy_tls status` on an instance with no TLS config says so.** It returned a
  raw `invalid traversal path` error when there was no `apps` key or no config, and
  the bare word `null` when `apps` existed without `tls`. It now answers "No TLS
  config is set on this instance (apps/tls is not set), so Caddy's TLS defaults
  apply." and names the actions that create it. Any other read failure is still an
  error.
- **The "server does not exist" advice names the mode that works.**
  `caddy_reverse_proxy`, `caddy_add_route` and `caddy_list_routes` now say
  `caddy_config_set { path: "apps/http/servers/<srv>", mode: "insert", value: {
  "listen": [":443"], "routes": [] } }`. They said `mode: "append"`, and that on an
  instance with no config at all `caddy_config_set` "cannot create the apps/http
  tree", which sent operators to `caddy_load` — a confirm-gated replace of the whole
  config — for a one-key write. Both were wrong. Verified against Caddy 2.11.4 on an
  instance with no config: `POST` answers 500 `invalid traversal path at:
  config/apps`, `PUT` answers 200 and creates the parents, the same `PUT` again
  answers 409, and a `POST` over an existing server replaces it, routes and all. The
  live test now follows the recipe through `caddy_config_set`. The
  `caddy_list_routes` error for a server that is "not configured, or its config is
  null" names `mode: "insert"` too. It explains that a 409 from that insert means only
  that the key exists now: it may hold a null config, or it may have been created after
  the read, by another writer or by an earlier attempt of the same write whose response
  was lost. So it says to re-read the key with `caddy_config_get` first, and to use
  `mode: "overwrite"` only if the key still reads null, because overwrite replaces the
  whole server, routes included. Verified against Caddy 2.11.4: a server another
  client created after the null read made the insert fail with 409 `key already
  exists`, and the re-read showed that server with its route. This supersedes the
  recipe the 2.4.0 entry below describes.
- **A `caddy_config_by_id` `set` with `mode: "insert"` and no subpath can no longer
  insert a route twice.** It sends `PUT /id/<id>`, which was retried after a reset or a
  gateway status like any `PUT` to a key. Caddy expands the id to the path it indexes,
  and for a route that path ends in an array index, so the `PUT` inserts the value just
  before that element. Caddy then rebuilds its id index, so a replay resolved the id
  to the element's new position and inserted a second copy (a value with no `@id` is
  accepted twice), up to 1 + `CADDY_MAX_RETRIES` copies. Verified against Caddy
  2.11.4: the same `PUT /id/<route id>` sent twice answered 200 both times and left
  two copies in front of the route. A bare `PUT /id/<id>` is now
  treated like a `PUT` at an array index: never replayed after a lost response or a
  gateway status, though still retried when the connection was refused. An id that
  names a server loses nothing, since a `PUT` there answers 409 anyway.

### Changed
- **Behavior change: only 502, 503 and 504 are retried, not every 5xx.** Caddy's
  admin API never sends a gateway status itself, so one can only come from a proxy
  in front of it — the case the retry exists for. What Caddy sends is 500, and its
  500s are deterministic rejections: `loading new config: ...` (the new config failed
  validation or provisioning), an undecodable body, `array index out of bounds`,
  `invalid traversal path`. None of them changes the config, so a replay got the same
  500, and each one cost another ERROR line in Caddy's log. A load that failed while
  provisioning the apps (an unknown handler, say) had also restarted Caddy's admin
  endpoint, so each replay of that one restarted it again. The others are refused
  before any load runs and restart nothing. Measured against Caddy 2.11.4: a `PATCH`
  naming an unknown handler went out 3 times at the default `CADDY_MAX_RETRIES`
  (3 ERROR lines, 3 admin restarts) and now goes out once, with Caddy's body
  unchanged; the traversal, index, undecodable-body and unknown-field 500s left the
  admin endpoint running. The cheap kind was also the ordinary path for `caddy_tls
  set_*` on an instance with no `apps/tls`, whose first `PATCH` fails with a 500
  `invalid traversal path` by design: each call spent two wasted round trips and two
  ERROR lines on replays before it got to the write. What an operator sees: a proxy that
  answers 500, 501 or any 5xx other than 502/503/504 during an outage is no longer
  retried. 4xx, including 412, still never is.
- **Behavior change: every config write now runs on `CADDY_LOAD_TIMEOUT`, not
  `CADDY_TIMEOUT` (default 10 s), and `CADDY_LOAD_TIMEOUT` now defaults to 55 s, not
  60 s.** That is every `POST`, `PUT`, `PATCH`
  and `DELETE` under `/config/` and `/id/`, alongside `POST /load`, which already
  did. Inside Caddy each of them is the same synchronous full reload — it takes the
  config lock, provisions and starts the whole new config and stops the old one
  before it answers — so a reload `/load` would have waited out was reported as a
  timeout on a write. One documented way there is `apps.http.shutdown_delay`, which
  Caddy sleeps through inside the reload whenever a change closes a listener
  (deleting a server, editing `listen`); a change waiting on the config lock behind
  another reloader is another. Reproduced against Caddy 2.11.4 with `shutdown_delay:
  4s` and `CADDY_TIMEOUT=2000`: deleting a server took 4.0 s and applied, and 2.5.2
  timed out, replayed, and reported `404 key does not exist` for its own successful
  delete; the same call now answers 200. What an operator sees: `CADDY_TIMEOUT` now
  covers only requests that change nothing — GETs, `/adapt`, `/stop`, PKI, upstreams
  and metrics — so a value set to lengthen or shorten config writes has to move to
  `CADDY_LOAD_TIMEOUT`; and a write that gets no answer now waits up to 55 s by
  default before it fails, where it used to give up after 10 s per attempt. The
  default is below 60 s because the MCP SDK's client abandons a tool call after 60 s
  unless the host sets its own timeout, and its timer starts first. With a 60 s
  deadline the client always gave up first, so the outcome-unknown error described
  below was never delivered. We reproduced this with an MCP SDK client on its default
  options, pointed at a stand-in admin endpoint that never answered: the client threw
  `MCP error -32001: Request timed out` at 60.01 s, and caddy-mcp's deadline fired at
  60.07 s. The same goes for `POST /load`, which had 60 s on its own before. Keep
  `CADDY_LOAD_TIMEOUT` below your MCP client's request timeout. `caddy_load`'s tool
  description no longer says it has "a 60-second timeout to allow for TLS
  provisioning": ACME issuance runs in the background and does not hold up a reload.
- **Behavior change: a config change whose timeout fires is never retried, and the
  error says the outcome is unknown.** Before, a timed-out `PATCH`, `DELETE`, `PUT` to
  a key or `POST /load` was replayed up to `CADDY_MAX_RETRIES` times — three 60 s
  attempts for a `/load` at the defaults. Caddy does not cancel a change when the
  client hangs up, so a replay does not race the first request: it queues behind it
  and then runs against the config the first request already changed. That is where
  the false 404 above came from, and it could as easily produce a false 412 (when an
  `If-Match` was cached) or remove a second route at an array index. The error now
  reads `Request timed out after Nms -- the outcome is unknown: Caddy may still be
  applying this change.`, explains why, and ends by saying to re-read the config
  before retrying and, if reloads on the instance legitimately take that long, to
  raise `CADDY_LOAD_TIMEOUT` while keeping it below the MCP client's request timeout;
  it names no cause. The ETag cached for the path is kept, so a re-issued write still
  sends `If-Match` and gets Caddy's 412 if the first attempt changed that value. GETs,
  `/adapt`, `/stop`, PKI, upstreams and metrics still retry after a timeout and keep
  the bare `Request timed out after Nms`.
- **Timeouts are recognised by the error's name, so the rule above holds on oam
  too.** A timeout was recognised by the words "abort" or "timeout" in the error
  message. oam's fetch says `The operation timed out`, which has neither. oam is the
  runtime `bin/caddy-mcp.mjs` picks when oam 0.15.2 or newer is installed, so there a
  timed-out write was still replayed and came back with that bare runtime message. A
  timeout is now recognised by the error's name (`TimeoutError` or `AbortError`,
  anywhere in its cause chain), with the text match kept as a fallback. We ran the
  bundled client against a stand-in endpoint that never answered, with a 300 ms
  budget. Under oam 0.16.2, a `PATCH`, a `DELETE` of a key, a bare `PUT /id/<id>` and a
  `POST /load` each reached the endpoint once and came back with the outcome-unknown
  error, as they do under Node 22. Over a unix socket, the deadline is now an explicit
  timer that destroys the request. It used to be node:http's `signal` option, which
  oam ignores.
- **`caddy_load` and `caddy_revert` keep their snapshot when the outcome is
  unknown.** Both saved it only when the load succeeded. With no replay after a
  timeout (see above), a timed-out load that went on to apply dropped the config it
  replaced, and `caddy_revert` had nothing to restore. In 2.5.2 a replay covered this
  whenever the reload finished inside the retry window: Caddy answers an identical load
  200 once the first one finishes, and that 200 saved the snapshot. The api layer now flags a config change whose deadline
  fired (`outcomeUnknown` on the response), and in that case both tools keep the
  config they read before the load. The error says it was kept as snapshot `[0]`. For
  a revert, keeping it moves every older snapshot down one index, so the error also
  gives the new index of the snapshot being applied, or says it has dropped out of the
  10-deep ring. Other failures still keep nothing.
- **`caddy_load` prints Caddyfile adapter warnings readably.** A load that applied
  with warnings used to print Caddy's raw JSON array. It now prints `OK`, then
  `Adapter warnings (N):` and one line per warning in the form Caddy's own
  `Warning.String()` uses, e.g. `- Caddyfile:2: Caddyfile input is not formatted;
  run 'caddy fmt --overwrite' to fix inconsistencies`; a warning of any other shape
  is printed as its JSON rather than trimmed. A failed load carries the same block
  after its error. The response shapes
  [caddyserver/caddy#7267](https://github.com/caddyserver/caddy/pull/7267)
  introduces (open, milestoned v2.11.5; read from its diff, not run) are handled
  too: a 400 `{"error","warnings"}` comes through verbatim, and a 200
  `{"warnings":[..]}` is read like the 2.11.4 array.
- **`caddy_config_set` and `caddy_config_by_id` describe `append` and `insert` the
  way Caddy behaves.** `append` (`POST`) appends to an array, but on a non-array key
  it replaces whatever is there, and it cannot create missing parent objects; the
  old text said it "creates keys". `insert` (`PUT`) inserts at an array index, or
  strictly creates an object key together with any missing parents and answers 409
  if the key exists — the safe way to create a server or app, including on an
  instance with no config; the old text mentioned array indexes only.
  `caddy_config_by_id` now spells out what the two do with no subpath: on a route,
  `POST` adds a new element at the end of the array and `PUT` inserts one before it
  (both rejected with `duplicate ID` if the value carries the same `@id`); on a
  server, `POST` replaces it wholesale and `PUT` answers 409. Each of those was
  checked against Caddy 2.11.4.
- README: the `CADDY_MAX_RETRIES`, `CADDY_TIMEOUT` and `CADDY_LOAD_TIMEOUT` rows,
  and the `caddy_config_set`, `caddy_load` and `caddy_tls` entries, match the
  above; `caddy_tls` now lists `set_acme_profile` and `ech_status`, which it had
  omitted since 2.3.0.

## [2.5.2] — 2026-09-14

### Changed
- **`@modelcontextprotocol/sdk` moves from `^1.29.0` to `^1.30.0`, and
  `npm audit` is clean again (11 findings, 5 high, before).** The SDK is a runtime
  dependency, so the new floor reaches everyone who installs this package; the
  `overrides` floors, each raised to its advisories' first patched version,
  shape only this repo's own tree. The SDK's transitive `fast-uri` 3.1.2 →
  3.1.7, `hono` 4.12.26 → 4.13.7, `@hono/node-server` 1.19.13 → 1.19.17,
  `ip-address` 10.2.0 → 10.7.0 (with `express-rate-limit` 8.3.2 → 8.7.0), `qs`
  6.15.2 → 6.16.0 and `body-parser` 2.2.2 → 2.3.0 all clear their advisories,
  as do the dev-only `vitest` 4.1.10 → 4.1.11, `postcss` 8.5.10 → 8.5.28 and
  `nanoid` 3.3.11 → 3.3.19. The published `dist/` bundles none of these —
  tsup leaves the SDK external — so no copy of `fast-uri` 3.1.2 shipped inside
  this package; installs resolve the SDK's tree themselves.

## [2.5.1] — 2026-09-14

### Fixed
- **A tool call right after a config change no longer fails with "Cannot
  connect to Caddy admin API … is Caddy running?" while Caddy is fine.** Caddy
  restarts its admin endpoint after every config load and closes the pooled
  keep-alive connections; the next request could be written to a socket Caddy
  had just closed. On Caddy 2.11.4 that hit 10 of 25 runs of the live suite
  (157 failed requests in 15 runs, every one on a reused socket). After a
  successful config change the client now waits — event-driven, capped at
  250 ms — until no pooled socket to the admin origin remains, so the next
  request opens a fresh connection; 50 of 50 runs pass with the change. A
  refused connection is now retried for every method, including `POST` and
  array-index `PUT`, because a refused connect proves nothing was sent; a reset
  is still never replayed for a `POST`, which appends and would duplicate a
  route. `Connection: close` on every request was measured and rejected: on
  Windows it can leave Caddy's admin endpoint permanently refusing connections
  (2 wedges in about 1,400 restarts, none with keep-alive).

### Changed
- npm and MCP Registry listing metadata: bugs URL, core keywords, and
  server.json title/repository/websiteUrl
- `release.sh` writes a `## [x.y.z]` changelog entry for every release —
  promoting `[Unreleased]` when it has content, otherwise generating one from
  the commit subjects since the previous tag — and takes the GitHub release
  notes from that entry instead of from `git log` subjects. Before this, the
  script never touched this file: promotion was a separate hand-written
  commit when someone remembered, and otherwise the version got no entry at
  all (2.5.0 below is backfilled, and 2.4.1 plus the twelve older versions
  that had none have since been backfilled too), and every GitHub release page
  showed raw commit subjects even when an entry existed. Keep-a-Changelog compare links are
  moved along too, should this file ever gain them.

## [2.5.0] — 2026-09-13

Release tooling and documentation only; no change to the published package's
behavior.

### Changed
- `release.sh` waits for npm to actually serve a freshly published version
  before the MCP Registry step. `npm publish` returns as soon as the registry
  accepts the tarball, but the version is not yet readable from npm's
  CDN-backed read path, and the MCP Registry validates a submission by reading
  it — so a registry publish straight after `npm publish` could fail with
  `version 'x.y.z' was not found (status: 404)` and the release needed a second
  run (ssh-mcp and aws-mcp both hit this). The wait polls the exact URL the
  registry's validator fetches, `registry.npmjs.org/@yawlabs%2Fcaddy-mcp/<version>`,
  with `curl` rather than `npm view`, whose 5-minute metadata cache can keep
  reporting the pre-publish answer, and it warns rather than fails at its 300s
  cap so `mcp-publisher` still gets to report its own precise error.
  `SKIP_NPM_WAIT=1` bypasses the wait and `NPM_WAIT_TIMEOUT_S` retunes it (#51).
- README: the X follow badge moved from the top of the page to the bottom, so
  the description leads on npm and GitHub (#52).

## [2.4.4] — 2026-09-13

### Fixed
- **The launcher always uses the newest oam, and the minimum is now the latest
  release, 0.15.2.** It used to take the FIRST oam binary it found and only then
  check its version, so a stale copy in an earlier location hid a current one:
  with oam 0.9.0 in `~/.oam/bin` and 0.15.2 on `PATH`, it ran 0.9.0. Every oam
  binary it can see is now asked for its version, and the newest at or above
  0.15.2 wins; on a tie the installed copy still wins.
- **An oam host older than the floor no longer serves the server itself.** When a
  client ran `oam run bin/caddy-mcp.mjs` with an old oam and no usable one was
  found, the server ran on that old oam. When one WAS found, the handoff inherited
  stdio, which an oam before 0.9.0 does not honor, so the MCP handshake never
  answered. An old host now hands off with piped stdio to the newest usable oam,
  or to Node on `PATH`, or exits with an error when there is neither.
  `CADDY_MCP_SANDBOX=1` on a supported oam host still spawns a fresh oam for
  `--permission`, now with piped stdio too; if none is usable under `auto` it
  still serves in the host process without the sandbox, as before.
- **A bad `OAM_BIN` is reported instead of ending discovery.** A path that does
  not exist, an oam below the floor, or a binary that will not run is named on
  stderr, and discovery carries on instead of dropping straight to Node.
- **`CADDY_MCP_RUNTIME=node` now always means Node.** Launched under `oam run`, it
  hands off to Node on `PATH` rather than staying on oam.
- Each `oam --version` probe is bounded at 5s, so a wedged binary on `PATH`
  cannot hang the launch. A spawn that fails under `auto` now says so on stderr
  before falling back.

## [2.4.3] — 2026-09-13

No functional changes. Republishes 2.4.2 under a new version.

## [2.4.2] — 2026-09-12

### Fixed
- **The launcher no longer boots a second oam when it is already running on one.**
  A host that resolves this package's `bin` and launches `oam run bin/caddy-mcp.mjs`
  — Yaw MCP does, and so does oam's sidecar regression matrix — got a nested oam:
  the launcher discovered and spawned one without asking what it was already
  running on, so one server cost two runtime boots (measured on Windows as
  `oam.exe` → `oam.exe` + `conhost.exe`). When `process.versions.oam` clears the
  same 0.9.0 floor a discovered binary must, the server is now imported into the
  host process. A host oam below the floor keeps the discovery path, and so does
  `CADDY_MCP_SANDBOX=1`, because `--permission` only applies to a fresh oam. That
  is a request for a spawn, not a guarantee: if no oam can be launched,
  `CADDY_MCP_RUNTIME=auto` still falls back in-process without `--permission`, as
  it always has — set `CADDY_MCP_RUNTIME=oam` alongside the sandbox to make that
  a hard failure instead.

## [2.4.1] — 2026-09-11

Repository tooling, npm listing metadata and documentation only; no change to
the server's behavior.

### Changed
- **`npm run lint` is a trustworthy gate on Windows ARM64.** Some
  `@biomejs/cli-win32-arm64` builds crash on every check-shaped run — measured
  on a win32-arm64 host, 2.5.4 exits 139 (while answering `--version` fine)
  where 2.4.16 and 2.5.13 run correctly — and this repo has no CI to catch what
  a crashed local lint let through. `lint` and `lint:fix` now route through
  `scripts/lint.mjs`: when the host's native biome binary is unusable it
  provisions the x64 build of the same version into a gitignored cache and
  runs that under emulation, otherwise it is a passthrough, and the exit code
  is biome's own. The version is read from `package-lock.json` (falling back
  to the installed package), not from `biome.json`'s `$schema` — that pins
  what the config validates against, not what the repo installs, and in most
  sibling repos the lockfile is newer; on tailscale-mcp linting with the schema
  version turned a release-blocking crash into a false pass. `release.sh`'s
  `SKIP_LINT` comment no longer blames the npm wrapper or claims CI catches
  lint regressions: there is no CI, so the hatch means publishing unlinted
  (#45).
- **npm listing metadata.** The package description leads with the noun people
  search for and every claim in it is README-backed, the keyword list grew
  from 8 to 18 terms, and `homepage` points at the server's page on yaw.sh
  instead of the GitHub repo. Visible on npmjs.com from this version (#46).
- README: a "Follow on X" badge in the top badge row (#42).

## [2.4.0] — 2026-08-31

### Fixed
- **The first-run path works.** On an instance with no config, Caddy has no `apps`
  key, so config reads fail the path walk instead of returning empty:
  `caddy_list_servers` answered a fresh instance with
  `{"error":"invalid traversal path at: config/apps/http"}` — a Go internal error
  from the tool whose entire job is to say what exists. It now reports `No HTTP
  servers configured`, matching `caddy_status` on the same state, and
  `caddy_list_routes` returns the create-it recipe. A traversal failure is
  decisive — no parent chain means no server — so asserting non-existence is honest
  here, unlike the ambiguous null body, which keeps its both-causes wording.
- **The "server does not exist" advice now works if you follow it.** It said to
  create the server with `{ "listen": [":443"] }`, which omits two things the
  follower needs: `mode: "append"`, because the default `overwrite` is a PATCH that
  fails with `key does not exist`; and `"routes": []`, because a POST creates a
  missing `routes` key as an *object*, so the very next call died with
  `cannot unmarshal object into ... RouteList`. A live test now follows the advice
  verbatim and adds a route to what it produces.
- **`serverNotFoundError` was unreachable from all three of its call sites.**
  `isParentMissing` matched only `404` / `key does not exist`, but a POST under a
  missing server answers HTTP 500 `invalid traversal path` — a shape no mocked
  fixture had ever produced — so the raw Go error reached the caller instead of the
  recipe. Both markers are matched now.
- **`caddy_config_delete` no longer advertises itself as idempotent.** Its own
  documented example path ends in an array index, and Caddy re-packs the array
  after a delete, so a repeat removes a different route. `caddy_remove_route`
  already carried this correction for the byte-identical underlying request.
- **Config paths are percent-encoded per segment.** A `#` or `?` in a config key
  truncated the request URL, because both are URL syntax rather than path text:
  `caddy_config_delete { path: "apps/http/servers/prod#1" }` sent
  `/config/apps/http/servers/prod` and deleted the PARENT server, reporting HTTP
  200 success. Reproduced against Caddy 2.11.4 and fixed by encoding each segment
  (so `/` keeps its separator meaning) — the raw path deleted `prod`, the encoded
  path deletes exactly `prod#1`. Traversal rejection still runs on the decoded
  form, so a literal `..` is still refused and a supplied `%2e%2e` is escaped
  rather than decoded into one.
- **`caddy_list_routes` reported an unknown server as an empty one.** Caddy answers
  a server name it does not know with HTTP 200 and a body of literal `null`, not a
  404, so the failure guard never fired and the null collapsed into an empty
  config: a mistyped name rendered as `no routes configured` with no error flag,
  telling an operator a live-looking server was empty and inviting them to
  overwrite it. It now errors, naming both possible causes — an absent key and a
  key whose value is `null` are byte-identical on the wire, and both are reachable.
- **`caddy_remove_route` could delete a non-route object by `@id`.** `@id`s are
  config-global in Caddy, so a removal targeting an id shared by a TLS issuer or a
  server block deleted that object instead. It now reads the object first and
  refuses anything without a top-level `handle` array, matching the guard
  `caddy_reverse_proxy` already applied on the write path.
- **`https://` upstreams are no longer silently downgraded to plaintext.** The
  scheme was stripped, so `to: ["https://backend"]` dialed port 80 in the clear.
- **`caddy_tls` refuses to write ACME fields onto a non-ACME issuer.** A config
  whose first issuer is `internal` (Caddy's local CA — an ordinary setup) accepted
  `email`/`profile` keys it has no use for, and `set_acme_ca` would silently
  repoint that issuer's own `ca` field at an ACME directory URL.
- **`CADDY_MCP_SANDBOX=1` denied every request.** Three separate faults: the
  launcher's default endpoint did not match the one `src/api.ts` dials; the grant
  pinned a port, which the `fetch` permission check never matches; and
  `CADDY_MCP_SNAPSHOT_DIR` was absent from the environment allowlist, so snapshot
  persistence degraded to memory-only with no diagnostic. A unix-socket admin URL
  additionally produced a BARE `--allow-net`, granting the whole network for the
  most hardened admin configuration Caddy recommends; it now emits no net grant at
  all, which is what denies the category.
- **An empty `tls_connection_policies` array no longer reports `TLS: enabled`.** It
  configures nothing, so it now reads the same as an absent key.
- **Resource reads no longer render `Error: undefined`** when a failure carries no
  error text; they fall back to the status code the way tool results already did.

### Changed
- **`caddy_revert apply` says so when no roll-forward snapshot was captured.** If
  the pre-revert read fails — which happens for an ordinary reason, since Caddy
  restarts its admin listener on every `/load` — the revert still succeeds, but the
  config it replaced went unrecorded and the revert cannot itself be undone. That
  now appears in the result instead of a bare success message.
- **Corrected two MCP tool hints.** `caddy_config_by_id` declares
  `destructiveHint: true` (it has a `delete` action), and `caddy_remove_route`
  declares `idempotentHint: false` (true for `@id`, false for index removal, where
  Caddy re-packs the array so a repeated index removes a different route).
- **`caddy_reverse_proxy` rejects an empty `to` array and blank upstream entries**
  rather than writing a proxy with no upstreams or a `dial` of `""`.

### Added
- **Roughly 60 tests**, covering the fixes above plus the branches a coverage pass
  found unpinned: the `caddy_list_routes` formatter arms (a null matcher, a
  `dial`-less upstream, `file_server`, and the `rewrite`/`authentication`/`error`
  placeholders — all of which already handled these shapes correctly, but had no
  test saying so, and each sits one careless edit away from throwing on a config
  Caddy accepts), the launcher's version-gate and spawn-failure fallbacks, and the
  empty-body error branch in `src/api.ts`. Four run against a live Caddy, where the
  mocked suite cannot see what the admin API actually returns.
- **`esbuild` is declared in `devDependencies`.** `scripts/build-binary.mjs`
  imports it directly but it resolved only as a transitive install.

## [2.3.2] — 2026-08-23

### Changed
- **The launcher's shutdown grace window is 5 seconds, up from 2.** The timer only
  ever elapses when the child has NOT exited on its own, and what follows is a hard
  kill (`SIGKILL`, or `TerminateProcess` on Windows) of a server that may be
  mid-shutdown -- flushing a large config, finishing a TLS provision. Waiting too
  long costs a few extra seconds on an already-wedged child; waiting too little
  truncates a legitimate shutdown, which is the failure this timer exists to avoid
  causing. A graceful child is unaffected: it still exits on its own in
  milliseconds, well inside either window.

## [2.3.1] — 2026-08-23

### Added
- **Tests for `bin/caddy-mcp.mjs`**, the published entry point. It sat outside both
  existing gates -- `npm run lint` scopes to `src/`, and nothing exercised `bin/` --
  so the launcher rewrite landed with no automated coverage despite being the file
  every install runs. Covers runtime selection (`node` / `auto` fallback / explicit
  `oam` failing loudly), an MCP handshake through the launcher, the oam version
  floor, and the signal behavior: a graceful child runs its own shutdown, a wedged
  child is escalated rather than hung on, and repeat signals do not hard-kill a
  child that is already exiting.

  Signal cases are POSIX-gated -- Windows has no POSIX signals, which is why the
  launcher forwards nothing there. A stand-in `oam` supplied via `OAM_BIN` makes
  this testable without installing the runtime; it must answer `--version` with a
  version at or above the floor, because the launcher's probe is a synchronous
  `execFileSync` and an unparseable answer silently downgrades it to the Node path.

### Changed
- **The minimum oam version is now actually enforced.** `oamVersion()` and `atLeast()` were defined but never called, so `OAM_MIN` was dead code and any oam on the box was spawned regardless of version — including the pre-0.9.0 releases the floor exists to exclude, where `child_process.execFile` ran its arguments through a shell, `exec` accepted `timeout` and ignored it, and `stdio: 'inherit'` behaved as `'pipe'`. This launcher shells out on its main paths, so those were reachable bugs. An oam below the floor is now refused under `CADDY_MCP_RUNTIME=oam` and bypassed for Node under `auto`, in both cases saying which version it found.

### Fixed
- **The launcher no longer dies with a raw stack trace when `spawn` fails.** Node throws synchronously rather than emitting `error` for some unexecutable targets — notably a `.cmd`/`.bat` on Windows — and the `error` listener is registered *after* the `spawn` call, so it could never observe that throw. Both failure modes now route through one handler.
- **Windows `PATH` discovery accepts `oam.exe` only**, instead of walking every `PATHEXT` entry and returning an `oam.cmd` Node cannot execute. A skipped shim is still **named** in the diagnostic, so an npm-style install no longer reports as "no oam binary was found".
- **A failing in-process fallback no longer escapes as an unhandled rejection.** `void runInProcess()` discarded the promise, replacing the launcher's own diagnostic with a raw stack trace.
- **Diagnostics that precede `process.exit` are written synchronously.** stderr is async for TTYs and pipes on Windows, so the exit could truncate them. They route through one helper that also handles short writes and macOS `EAGAIN` on a non-blocking piped stderr.
- Removed a literal backspace byte (`U+0008`) from the runtime-discovery comment, which
  had eaten `%LOCALAPPDATA%\oam\bin` down to `%LOCALAPPDATA%oam<BS>in` in the rendered
  source. (An earlier version of this entry said the byte made git treat the file as
  binary; that is wrong -- git's binary heuristic keys on a NUL byte, and the file has
  none. The diff was always reviewable as text.)
- **Windows: the launcher no longer hard-kills the server on the first Ctrl-C.** There are no POSIX signals on Windows — `child.kill(sig)` ignores the name and calls `TerminateProcess`, an immediate hard kill (verified: a child with a `SIGTERM` handler never runs it and dies with `code=null`). The launcher forwarded anyway, on the stated assumption that this was a "no-op on Windows", so it aborted the graceful shutdown the console's own Ctrl-C had just started and skipped the server's `process.on("exit")` cleanup. The console already delivers the event to the whole process group, so on Windows the launcher now forwards nothing.
- **A wedged server no longer leaves the launcher hanging.** Forwarding was gated on `child.killed`, which records only that `kill()` was *called* — never that the child is gone — so every signal after the first was swallowed and there was no escape hatch. Escalation is now armed by a timer on the first signal: one press is enough, and a child still alive after a 2s grace window is killed. Using a timer rather than counting signals also stops the ordinary supervisor sequence (`SIGINT` then `SIGTERM` milliseconds apart) from being misread as impatience.

## [2.3.0] — 2026-08-23

### Added

- **Unix socket admin endpoints.** `CADDY_ADMIN_URL` now accepts `unix:///var/run/caddy-admin.sock`
  (and Caddy's own `unix//var/run/caddy-admin.sock` spelling), routing requests through
  `node:http` with `socketPath` instead of the global `fetch`, which cannot dial a unix
  socket at all. Moving the admin API onto a unix socket is Caddy's own hardening
  recommendation, and those instances were previously unreachable. The unix path sends
  **no** `Origin` header — the exact opposite of the TCP path: Caddy builds no default
  origin allowlist for a unix/fd admin listener and only runs its origin check when
  `Origin` or `Sec-Fetch-Mode` is present, so sending one opts into a check against an
  empty allowlist and always 403s.
- **`caddy_tls` action `set_acme_profile`.** Sets the ACME issuer's `profile` field
  (Caddy 2.10+). Let's Encrypt uses it to issue 6-day short-lived certificates under
  the `shortlived` profile. Valid names are defined by the CA, so the value passes
  through unvalidated.
- **`caddy_tls` action `ech_status`.** Reads the Encrypted ClientHello config at
  `apps/tls/ech` (Caddy 2.10+). Read-only: enabling ECH needs a DNS provider credential
  and a publication policy, which belong in a full config applied via `caddy_load`.
  ECH is rarely enabled, so an absent config reports "not configured" as the answer
  rather than surfacing Caddy's raw 404 as a read error.
- **Optional snapshot persistence.** `CADDY_MCP_SNAPSHOT_DIR` writes each `caddy_revert`
  snapshot to disk and rehydrates the ring on first access, so a rollback target survives
  a server restart. Unset keeps the previous memory-only behavior. Opt-in because
  snapshots are full Caddy configs and can carry secrets. Corrupt files are skipped rather
  than taking out the ring, and any write failure degrades to in-memory.

### Changed

- `release.sh` now runs the 9 live-Caddy integration tests as part of its check step,
  against a **scratch** Caddy started on its own admin port (the suite's `beforeEach`
  does `loadConfig({})`, which would wipe the config of whatever is listening on 2019).
  Those tests are the only thing pinning the Caddy admin-API contracts this server is
  built on — PUT-at-an-array-index inserts, PATCH replaces an `@id` in place, stale
  `If-Match` yields 412 — and `npm test` skips every one of them unless
  `CADDY_MCP_INTEGRATION=1`, so a Caddy release that changed any of them would previously
  have shipped silently. `SKIP_INTEGRATION=1` bypasses, mirroring `SKIP_LINT`.
- The three `caddy_tls` set actions share one `setIssuerField` helper instead of three
  hand-copied PATCH-then-fallback blocks, so the clobber-safety semantics cannot drift
  between them.

### Fixed

- **String values were sent as raw request bodies on every config write.** A config
  write's body is a JSON *value*, so a string has to be JSON-encoded; caddy-mcp sent it
  bare and Caddy answered `500 {"error":"decoding request body: invalid character 'x'
  looking for beginning of value, at offset 1"}`. This broke `caddy_tls set_email` /
  `set_acme_ca` / `set_acme_profile`, and `caddy_config_set` / `caddy_config_by_id`
  whenever the value was a string. `POST /load` and `POST /adapt` still send a raw
  document (a Caddyfile must not be JSON-encoded), so the raw passthrough is now opt-in
  per call site instead of applying to every string body.
- **`caddy_tls`'s clobber-safe fallback used `PUT`, which could never succeed.** Caddy's
  `PUT` on a non-array key is strictly-create and returns `409 "key already exists: tls"`
  whenever `apps/tls` is present -- exactly the condition the fallback runs under. It now
  uses `PATCH`, which requires the key to exist. Together with the encoding bug above,
  `caddy_tls` write actions only ever succeeded against an instance that had no
  `apps/tls` block at all.

  Both were invisible to the unit tests, which mock the api module and so never see Caddy
  reject a verb or a body. The live-Caddy integration suite now pins both, and it runs in
  `release.sh`.
- A `CADDY_ADMIN_URL` that plainly means "unix socket" but does not parse as one --
  `unix:/run/caddy.sock` (a single slash) or `unix://relative.sock` -- used to fall
  through to the TCP path and report `Cannot connect to Caddy admin API at null`,
  naming neither the socket nor the mistake. It now fails immediately with the two
  accepted spellings, and without burning the retry budget on what is a static
  configuration error.
- README reported "230 unit tests; +8 live-Caddy integration tests"; the actual counts
  are 313 and 9.
- Documented that since Caddy 2.11.1, `SIGUSR1` reloads from the Caddyfile **only** if
  the config has never been changed through the admin API — so the first write from
  caddy-mcp makes `systemctl reload caddy` a silent no-op.

## [2.2.0] — 2026-08-08

### Added
- **Opt-in `--permission` sandbox.** `CADDY_MCP_SANDBOX=1` runs the server
  under oam's permission model (oam 0.9.0+). The net grant is derived from
  `CADDY_ADMIN_URL` (default `http://127.0.0.1:2019`) with host and port both
  pinned, the environment allowlist is derived from what the shipped bundle
  actually reads rather than hand-written, and filesystem and child-process
  access stay denied — this server drives Caddy entirely over its admin HTTP
  API and never shells out to the `caddy` binary. Opt-in rather than default
  because a wrong grant does not fail loudly: oam denies a non-granted
  environment variable by making it absent from `process.env` rather than
  throwing, so an under-granted secret reads as "unauthenticated" rather than
  "denied". (2.4.0 later found three faults that made the sandbox deny every
  request; see that entry.)
- **Tests that `server.json` and `package.json` agree.** `server.json` is what
  the Official MCP Registry reads at publish time; it carries the version twice
  (top-level and `packages[].version`) and `release.sh` bumps it separately
  from `package.json`, so an edit that updates one and not the other ships a
  desynced registry entry — visible to users, invisible to the release. Three
  assertions now pin top-level version parity, per-package version parity, and
  `mcpName` equal to `server.json`'s `name` (the registry keys on `name` while
  npm consumers read `mcpName`, so disagreement puts discovery and install on
  different identifiers). tailscale-mcp was the only server with this check,
  and it caught a real skew during a release there (#28).

### Changed
- **The launcher requires oam 0.9.0.** It probes `oam --version`; below the
  floor `CADDY_MCP_RUNTIME=auto` falls back to Node with a note on stderr and
  `CADDY_MCP_RUNTIME=oam` is a hard error. Older oam ran
  `child_process.execFile` arguments through a shell, accepted an `exec`
  timeout and ignored it, truncated `spawnSync` at `maxBuffer` while reporting
  success, and treated `stdio` `inherit`/`ignore` as `pipe`. (2.3.1 found that
  the version check was defined but never called, so the floor was not
  actually enforced until then; see that entry.)

## [2.1.0] — 2026-08-07

### Added
- Runtime launcher at `bin/caddy-mcp.mjs`: the published `caddy-mcp` command now prefers the [oam](https://oamjs.org) runtime and falls back to Node. `CADDY_MCP_RUNTIME` selects (`auto` / `oam` / `node`) and `OAM_BIN` overrides discovery. Both paths were verified against the full MCP surface — handshake and all 18 tools — and behave identically. Unlike npmjs-mcp this server is not a zero-dependency bundle; oam resolves `@modelcontextprotocol/sdk` and `zod` from `node_modules` without complaint.

### Changed
- `bin` points at the launcher rather than `dist/index.js`. The fallback does **not** re-exec Node — npm has already started Node to run the launcher, so it is an in-process `import()` with no extra spawn for users without oam.
- `.gitignore` excludes `bin/*` rather than `bin/`, so the launcher can be re-included with a negation. A directory-level exclusion cannot be undone by a negation for a file inside it — that trap shipped a broken `bin` in postgres-mcp, where the launcher was untracked and absent from every fresh clone.
- `scripts/build-binary.mjs` pins the CLI source entry instead of deriving it from `bin`'s value. The old derivation would have produced `bin/caddy-mcp.ts` the moment `bin` moved to the launcher — the exact breakage postgres-mcp shipped in 0.9.0. Deriving from `main` is not the fix either, since `main` is the library export (`./dist/server.js`) while the binary needs the CLI entry.

### Fixed
- Corrected the benchmark note claiming `oam run` is slower than Node (853 vs 701 ms) and "deliberately not used". That measurement timed an oam binary inside `target/release` while a concurrent `cargo build` was replacing it. Re-measured against an installed oam, interleaved, n=12 medians: node 213 ms, oam 184 ms — **0.86x**. oam is ahead even here, where `dist/` resolves its dependencies from `node_modules`; on a zero-dependency bundle the gap is wider (npmjs-mcp: 167 → 112 ms, 0.67x).
- `findOam()` prefers an installed oam (`~/.oam/bin`, `%LOCALAPPDATA%\oam\bin`) over a `target/` binary on PATH, resolves PATH hits to absolute paths, and flags `fromBuildTree` so timing-sensitive callers can warn. `$OAM_BIN` still wins outright — it is an instruction, not a hint.

## [2.0.0] — 2026-08-07

### Changed

- **BREAKING: `caddy_load` now requires `confirm=true`.** It replaces the
  entire running configuration, discarding every server and route absent from
  the supplied config, and was the only destructive tool without a
  confirmation gate. Callers that omit `confirm` now receive a refusal instead
  of a load. The prior config is still snapshotted first and is restorable via
  `caddy_revert`.

### Fixed

- **The admin API rejected every request against a stock Caddy.** Node's global
  `fetch` always sends `Sec-Fetch-Mode: cors`, which Caddy reads as a
  browser-initiated cross-origin request; it then enforces its admin origin
  allowlist, and with no `Origin` header the computed origin is `''`, which is
  never allowed. Every tool returned
  `{"error":"client is not allowed to access from origin ''"}`. Requests now
  send an `Origin` matching `CADDY_ADMIN_URL`. `curl` and `node:http` send no
  `Sec-Fetch-Mode` and were always allowed, which is why manual testing never
  surfaced this. Verified against Caddy 2.11.4.
- **`caddy_reverse_proxy` with an `id` duplicated the route instead of
  replacing it.** `/id/<id>` resolves to a position in the routes array, where
  `PUT` *inserts*; the second call appended a route carrying the same `@id` and
  Caddy rejected the whole config with `indexing config: duplicate ID`. The
  documented "repeat calls REPLACE in place (idempotent)" behavior now actually
  holds, via `PATCH`.
- **Transient-failure retries could duplicate an array element.** `PUT` at a
  path ending in an array index is no longer retried, matching the existing
  carve-out for non-idempotent `POST`.
- **The root `/config/` ETag entry was never invalidated** by a descendant
  write, so a later write to the config root sent a stale `If-Match` and
  surfaced a spurious `HTTP 412`. The ancestor check built `/config//`, which
  matched nothing.
- **A bracket-less IPv6 host in `from` was mangled** — `::1` became `:` because
  the final address group was treated as a port.
- **`caddy_status` and `caddy_list_servers` threw** on a malformed server entry
  (`null`, a string, an array) instead of rendering it.
- **A whitespace-only or scheme-only `from`** produced a route whose host
  matcher could never fire; it is now refused, and surrounding whitespace is
  trimmed rather than baked into the matcher.
- **`caddy_metrics`' description contradicted its behavior**, claiming filter
  mode drops the `# EOF` marker when the marker is always preserved.
- **`npm run build` failed.** tsup's bundled `rollup-plugin-dts` is built
  against TypeScript 5.x and crashes on TypeScript 7 while emitting
  declarations, which broke `prepublishOnly` and the release script.
  Declarations now come from `tsc -p tsconfig.build.json`.

### Added

- **Optional [oam](https://oamjs.org) toolchain support.** `npm run typecheck`
  uses `oam check` (tsgo, TypeScript 7 native) when oam is available and falls
  back to `tsc --noEmit` otherwise — 832 ms vs 8449 ms on windows-arm64, same
  `tsconfig.json`, same files. `node scripts/build-binary.mjs` can build an
  oam-carrier binary with `CADDY_MCP_RUNTIME=oam` (57.53 MB / 529 ms startup,
  against the Node SEA carrier's 75.22 MB / 808 ms), embedding the identical
  esbuild bundle.

  The binary's **default carrier remains Node SEA** so a given git tag produces
  the same artifact on every build host; oam there is opt-in, and requesting it
  without a working oam is an error rather than a silent downgrade. oam is not
  an npm dependency — a Node-only checkout builds, type-checks, and tests
  exactly as before. The published npm package and its `bin` entry still run on
  Node; `oam run` on loose source is slower than Node and is not used.
- `caddy_list_routes` output is now bounded: the summary caps at 500 routes and
  the raw JSON block at 20000 characters, truncated on whole-route boundaries
  so the block always parses. Both report how many routes were omitted.
- Live-Caddy integration coverage for the `@id` round-trip, `PUT`-inserts-at-an-
  array-index semantics, and the ETag 412 path. Run with
  `CADDY_MCP_INTEGRATION=1` against a running Caddy.

## [1.3.1] — 2026-06-11

### Added

- **Standalone single-file binaries.** Every release now builds a Node SEA
  binary natively on each supported platform — linux-x64, win32-x64,
  win32-arm64, darwin-arm64 and darwin-x64 — and attaches it to the GitHub
  Release with a `.sha256` sidecar, so the server can run without a Node
  install. Distribution is through the Scoop bucket (`scoop-yaw`) and the
  Homebrew tap (`homebrew-yaw`), whose package-manager fetch sets no
  quarantine or Mark-of-the-Web, so the unsigned (macOS: ad-hoc signed)
  binaries run without Gatekeeper or SmartScreen friction;
  `scripts/update-manifests.mjs` regenerates both manifests from the release's
  hashes. Adopted from the shared `@yawlabs` binary pipeline, with everything
  repo-specific derived from `package.json`.
- **`caddy-mcp --version` (or `-V`)** prints the version and exits before the
  stdio server starts, so the packaged binary and the CI smoke test can probe
  it.

### Changed

- The version is substituted at build time in the single-binary bundle, and
  read from `package.json` via `createRequire` only when unbundled. The SEA
  bundle is CJS, where `import.meta.url` is empty, so the previous load-time
  `createRequire(import.meta.url)` would have crashed the binary with
  `ERR_INVALID_ARG_VALUE`. Behavior on Node is unchanged.

## [1.3.0] — 2026-06-07

### Changed

- **`caddy_config_delete` and `caddy_config_by_id`'s `delete` action now
  require `confirm=true`.** Deleting a parent path removes every descendant —
  deleting `apps/http/servers/srv0` takes the server and all of its routes —
  and these were the two destructive tools without a confirmation gate.
  Callers that omit `confirm` now get a refusal naming the target instead of a
  delete (#8).
- Empty-body `401`/`403` errors hint `-- check CADDY_API_TOKEN` instead of a
  bare `HTTP 401`; Caddy behind an auth proxy answers with no body, and the
  bare code gave nothing to act on (#8).
- `caddy_remove_route` by index distinguishes a missing `routes` key
  (`no routes configured`, matching `caddy_list_routes`) from a malformed
  non-array value (#8).
- The "server does not exist" error names the tool that hit it, and the
  metrics truncation footer reports `max_lines` so callers know the knob
  exists (#8).
- Bumped the `hono` override to `^4.12.21` (resolving 4.12.23) and added a
  `qs` override at `^6.15.2`, regenerating the lockfile to clear five medium
  Dependabot alerts in the MCP SDK's transitive tree: Set-Cookie injection via
  the cookie helper, `app.mount()` undecoded-prefix routing, an IPv6 deny-rule
  bypass, the JWT middleware accepting any auth scheme, and a `qs.stringify`
  DoS on null/undefined entries in comma-format arrays. Dependabot's own
  lockfile-only updates failed because they left the `overrides` block
  inconsistent; bumping the floor and regenerating the lockfile together is
  the working fix. These overrides scope to this repo's own dependency tree;
  published consumers resolve their own from the two direct deps (#9).

### Added

- **`CADDY_TIMEOUT`** sets the timeout in ms for every admin API request other
  than `/load` (which keeps `CADDY_LOAD_TIMEOUT`). The default is unchanged at
  10s, with the same floor-then-bounds validation, so `0.5` cannot become an
  instant-abort timeout (#8).
- Ten tests for the new branches: the `CADDY_TIMEOUT` matrix including `/load`
  isolation, the empty-body token hint, and missing-vs-malformed routes (#8).

### Fixed

- `caddy://config` and `caddy://upstreams` resource reads no longer emit
  `text: undefined` on an empty body, matching the guard `caddy://servers`
  already had (#8).

## [1.2.9] — 2026-06-02

Release tooling and README only; no change to the published package's
behavior.

### Fixed

- **The README's "Add to Yaw MCP" badge is clickable again.** GitHub's Markdown
  sanitizer strips `<a href>` values whose scheme is not on its allowlist, so a
  badge linking straight to `yaw://install` rendered the image but dropped the
  link — the click did nothing. It now points at `https://yaw.sh/mcp/install`,
  which forwards the verbatim query to the `yaw://` install handler the app
  registers.
- **`release.sh` refuses to push when origin's tag has drifted from local.**
  Before pushing the bump commit and tag it queries origin for the same tag
  name and compares SHAs; if origin already has the tag at a different commit
  (rewound elsewhere, or a parallel release race) it fails with a clear message
  instead of continuing. `git push --follow-tags` silently skips a tag that
  already exists on the remote, so without the guard the main push would
  succeed, origin's tag would stay on the old SHA, and `gh release create`
  would publish a GitHub release linked to that stale commit while npm carried
  the new one. A follow-up compares tag-object SHAs on both sides, so a resume
  run of the same release no longer false-aborts against its own tag, and the
  comment describing the hazard was corrected to match the real failure mode.
- `SKIP_LINT=1` escape hatch in `release.sh` for hosts where the lint runner is
  broken: `npm`/`pnpm` `lint*` subcommands become no-ops for that run. Meant
  for the MINGW64-ARM64 case at the time, and only for a broken runner, not
  routine use.

## [1.2.8] — 2026-05-28

Release tooling and README only; no change to the published package's
behavior.

### Changed

- **Releases run end-to-end from the workstation; GitHub Actions is out of the
  release path.** The MCP Registry publish (`server.json` sync,
  `mcp-publisher` install, login, publish) moved from `release.yml` into
  `release.sh` as its own step between the GitHub release and verification,
  authenticating with `MCP_REGISTRY_TOKEN` — or, when that is unset, the
  `gh auth token` session, whose `admin:org` scope covers the `read:org` claim
  the `io.github.YawLabs/*` namespace needs. `release.yml`, `ci.yml`,
  `deprecate.yml` and the `.github/workflows` directory are deleted. Along the
  way `release.sh` keeps `server.json`'s version in sync with `package.json` on
  every invocation, not only on the bump branch: a resume run that skipped the
  bump used to leave `server.json` on the previous version, and the registry
  publish then failed with "cannot publish duplicate version".
- Before that removal, `release.sh` learned to hand off to CI instead of racing
  it: when a `v*` tag push triggers a CI publish, the workstation watches that
  run and verifies with `npm view` rather than also publishing itself, which
  had produced E409 "cannot publish over previously published" on a lost race
  and E404 on a stale `~/.npmrc` session. A review pass then tightened the
  handoff — the CI-detection grep no longer matches any workflow that merely
  runs `release.sh`, the run-id lookup backs off exponentially, npm
  propagation verification runs up to 60s and warns rather than fails, the tag
  is verified on origin before the run lookup, and a resume warns if the most
  recent Release run for the tag did not succeed. Superseded within this same
  version by the workstation-only flow above.
- `release.sh`'s "Continue?" prompt is gated on stdin being a TTY, so headless
  invocations proceed (with an info line) instead of aborting under
  `set -euo pipefail`; and `npm pkg fix` normalized the `bin` path to
  `dist/index.js`, silencing the "script name ... was invalid and removed"
  warning npm printed on every publish.
- README: the install badge is an "Add to Yaw MCP" `yaw://install` deep link
  that fires Yaw Terminal's local protocol handler (which shows a confirmation
  dialog with the verbatim command, args, env keys and source before writing
  `~/.yaw-mcp/config.json`), replacing the mcp.hosting cloud-account badge; and
  the `npx` spawn is pinned to `@latest`, so each MCP session re-resolves
  against the registry and picks up the newest published version instead of
  whatever sits in the npx metadata cache.

## [1.2.7] — 2026-05-19

### Fixed

- **Prefix-aware ETag cache invalidation.** A successful write at path `P` now
  also drops cached ETags for ancestors of `P` (e.g. a write to
  `apps/http/servers/srv0/routes` invalidates a cached
  `apps/http/servers/srv0`), descendants of `P`, and the cross-namespace
  entries (a `/id/<id>` write invalidates every `/config/...` entry, and a
  `/config/...` write invalidates every `/id/<id>` entry). Previously
  invalidation was path-exact, so a sequence of "GET parent / write child /
  write parent" sent a stale `If-Match` on the parent write and surfaced a
  spurious `HTTP 412 Precondition Failed` to the caller.
- **Resource error responses now report `text/plain`.** When the admin API
  call backing `caddy://config`, `caddy://upstreams`, or `caddy://servers`
  fails, the body is `Error: ...` text but `mimeType` was still
  `application/json` -- a strict client doing `JSON.parse` on the body
  would crash. `caddy://metrics` already handled this correctly.

## [1.2.6] — 2026-05-16

### Fixed

- **Revert the `caddy_reverse_proxy` @id PUT "parent-missing -> server-not-found"
  translation introduced in 1.2.5.** A 404 on `PUT /id/<id>` is far more often
  caused by a concurrent `caddy_remove_route` deleting the @id between the GET
  and PUT than by the parent server being torn down; the friendly message
  mislabelled the routine race. PUT failures now surface verbatim again, as
  they did pre-1.2.5.

## [1.2.5] — 2026-05-16

### Fixed

- **`caddy_status` no longer misclassifies non-443 ports as HTTPS-auto.** A
  naive `:443` substring match also fired for neighbors like `:4430` /
  `:4431`. Replaced with a boundary-aware regex that still recognizes
  `:443/h3` (QUIC protocol annotation) and bound addresses like
  `127.0.0.1:443`.
- **`caddy_reverse_proxy` with `@id`: friendlier error when the parent
  server is torn down between the GET and PUT.** The narrow TOCTOU now
  surfaces the standard "server does not exist" message rather than the raw
  `key does not exist` body. **(Reverted in 1.2.6 -- it mislabelled the
  more common "@id was deleted" race.)**

### Changed

- **`CADDY_MAX_RETRIES` clamp is now visible.** Values above the hard cap
  (5) log a one-time stderr notice so a `CADDY_MAX_RETRIES=1000` setter
  doesn't silently get 5.
- **Dropped a stale doc claim** on `cleanUpstreamAddr` -- the helper strips
  scheme and trailing slashes, it does not validate host:port.

## [1.2.4] — 2026-05-15

### Added

- **Published to the Official MCP Registry.** Each release is now submitted to
  registry.modelcontextprotocol.io as `io.github.YawLabs/caddy-mcp`: a
  `server.json` describes the server and its npm package, `package.json`
  carries the matching `mcpName`, and the release workflow publishes it with
  OIDC — the `id-token: write` permission already granted for npm provenance
  covers the registry too, so there is no registry secret to manage. This
  version exists to exercise that step end to end.

### Changed

- README documents the 1.2.3 behavior: `CADDY_MAX_RETRIES` notes that POSTs to
  `/config/*` and `/id/*` skip retry, `caddy://metrics` notes its 500-line
  cap, and the test count is 182.

## [1.2.3] — 2026-05-15

### Fixed

- **Non-idempotent POSTs are no longer retried.** The retry policy is split by
  method and path: a POST to `/config/*` or `/id/*` appends or creates, so
  retrying a request whose first attempt may have landed could duplicate a
  route or 409 a half-applied create. POSTs to `/load`, `/adapt` and `/stop`
  still retry under the normal transient-failure rules.
- **`caddy_reverse_proxy` strips an explicit `:port` from the `from` host.**
  Caddy host matchers compare against the `Host` header with the port
  removed, so `example.com:8080` produced a matcher that never fired. The IPv6
  bracket form is handled and a non-numeric suffix is left alone.
- **`caddy://metrics` is capped.** The resource dumped the unbounded metrics
  body; it now goes through the same controls as `caddy_metrics` (500 lines by
  default). When truncation drops the `# EOF` marker in the tail, the marker
  is re-emitted so the output stays a well-formed Prometheus exposition.
- **`caddy_load` snapshots the prior config only after the load succeeds**,
  mirroring `caddy_revert apply`: a failed load changed nothing server-side,
  so pushing a snapshot for it only consumed a slot in the 10-deep ring and
  shifted the earlier rollback targets one position deeper.
- `caddy_adapt`'s adapter-name check is case-sensitive: Caddy registers
  adapters in lowercase, so `Caddyfile` is rejected up front rather than sent
  on to fail.
- README's "Add to mcp.hosting" install link dropped the sensitive env
  parameter the `/install` parser rejects.

### Added

- `deprecate.yml`: a `workflow_dispatch` workflow that runs `npm deprecate`
  from CI with the org `NPM_TOKEN`, so deprecating a version range needs no
  local WebAuthn session; its verify step retries the public-registry view to
  outlast CDN propagation lag.

## [1.2.2] — 2026-05-13

Documentation only; no change to the published package's behavior.

### Changed

- `caddy_adapt`'s description and the README say it accepts any adapter module
  Caddy was built with — `caddyfile` (built in), `nginx` via
  caddy-nginx-adapter, `yaml` via caddy-yaml — instead of implying Caddyfile
  plus a vague "or other config format". Users porting from nginx or yaml did
  not know one tool already covered it.

## [1.2.1] — 2026-05-13

### Changed

- Bumped the `hono` override to `^4.12.18` and added a `fast-uri` override at
  `^3.1.2`, regenerating the lockfile to clear seven Dependabot alerts (two
  high in `fast-uri`, five medium/low in `hono`). Both are transitive — `hono`
  via the MCP SDK and `@hono/node-server`, `fast-uri` via `ajv` — and the
  existing `hono` override allowed the patch range while the lockfile stayed
  pinned to 4.12.14. Runtime impact for this server is nil: the stdio
  transport does not expose the affected surface.
- README documents `CADDY_LOAD_TIMEOUT` in the environment-variable table. It
  shipped in 1.2.0 but was missing there, so users hitting ACME-heavy `/load`
  timeouts would not have found the escape hatch.

## [1.2.0] — 2026-05-13

### Added

- **`CADDY_LOAD_TIMEOUT`** overrides the `/load` timeout (default 60s) for
  ACME-heavy bring-ups, where provisioning many certificates can exceed the
  default. The value is floored before it is bounds-checked, so
  `CADDY_LOAD_TIMEOUT=0.5` falls back to the default instead of slipping past
  the `n > 0` check as a 0ms instant-abort timeout.
- Live-Caddy integration test for the `@id` contract `caddy_reverse_proxy`
  depends on — a POST with `@id` embedded registers it, `GET /id/<unknown>` is
  non-OK, `PUT /id/<known>` replaces in place — so a Caddy version that changes
  `@id` semantics is caught.
- `.github/workflows/ci.yml`: lint, typecheck, build and test on Node 20 and
  22 for every push to `main` and every PR. The build step is deliberate:
  vitest runs from source and never exercises tsup, so an explicit build
  catches bundler errors at PR time rather than release time.
- README covers the 1.1.0 tool surface: `caddy_reverse_proxy`'s `id` parameter,
  `caddy_metrics`' `filter` and `max_lines`, and `caddy_tls`'s deep-merge and
  refuse-on-shape behavior, with two new examples.

### Fixed

- **`caddy_revert apply` defers its pre-revert snapshot until `/load`
  succeeds**, so a failed revert no longer shifts `apply 0` onto the failed
  attempt's pre-state.
- **`caddy_load` and `caddy_revert save` only snapshot non-null object
  bodies.** Empty strings, arrays and primitives cannot be replayed through
  `/load`; `save` now reports an empty or non-JSON-object body rather than the
  misleading "no config loaded".
- **`caddy_metrics` filter mode preserves `# EOF`**, including on CRLF input
  and with trailing whitespace, so strict Prometheus parsers do not break on
  filtered output.
- `caddy_status` reads the ACME email strictly from
  `policies[0].issuers[0].email`, the field `caddy_tls set_email` writes, so
  the two agree.

### Changed

- **Publishing moved to CI on tag push.** The local-only path required an
  active npm WebAuthn session in `~/.npmrc`, which expires silently and
  produces a misleading 404 on publish; `release.yml` now fires on `v*` tags
  and publishes with the org `NPM_TOKEN`, with `workflow_dispatch` as an
  escape hatch, and `release.sh` learned a CI mode that derives the version
  from the tag and gates `--provenance` on CI, where OIDC signing is
  available. Tags are annotated so `git push --follow-tags` actually pushes
  them (lightweight tags are silently skipped), `--follow-tags` replaces
  `--tags` so stale local tags do not ride along, the npm idempotency check
  pins the exact version instead of asking for `latest`, and the workflow's
  concurrency group is a literal `release-npm` rather than a per-tag key that
  serialized nothing.
- Pinned `ip-address` to `>=10.1.1` (transitive via the MCP SDK and
  `express-rate-limit`) to clear GHSA-v2v4-37r5-5v8g; the advisory is XSS in
  `Address6`'s HTML-emitting methods and this server emits no HTML, so the
  functional impact is nil.

## [1.1.0] — 2026-05-06

### Added

- **`caddy_reverse_proxy` takes an optional `id`** for stable `@id`-keyed
  routes. It reads first: when the `@id` resolves to a route it replaces in
  place, when it resolves to something that is not a route it refuses rather
  than clobbering it, and on first create it registers via POST. (2.0.0 later
  found the in-place replace used `PUT`, which inserts at an array position,
  and moved it to `PATCH`; see that entry.)
- **`caddy_metrics` takes `filter`** (a metric-name substring) **and
  `max_lines`** (default 500) to bound the output; `HELP`/`TYPE` lines for the
  retained metrics are preserved.

### Fixed

- **`caddy_tls`'s PATCH fallback no longer clobbers an existing `apps/tls`.**
  It deep-merges into the issuer path and writes the result back, preserving
  siblings such as `on_demand`, `certificate_authorities` and additional
  policies, and refuses with a shape-specific error when the structure is not
  what it expects.
- The ETag cache is refreshed per method on writes — `PATCH`/`PUT` refresh the
  entry, `POST`/`DELETE` invalidate it — and path-traversal rejection is
  extended to `caddy_config_by_id`'s `id` and the `ca` argument of the PKI
  reads.
- A bare trailing slash in `from` is dropped: `example.com/` is a host-only
  matcher now, where before the `/` path matched only the literal root.

### Changed

- Releases run through `release.sh` alone — bump, commit, tag, push,
  `npm publish --provenance`, `gh release create` — with the GitHub Actions
  workflows removed; the README's CI and release badges went with them.
  (Reinstated in 1.2.0.)
- Pinned `postcss` to `>=8.5.10` (transitive via tsup and vitest) to clear a
  moderate XSS advisory; `npm audit` reports 0 vulnerabilities.

## [1.0.1] — 2026-04-24

### Security

- **Reject `..` segments in config paths.** `caddy_config_get/set/delete` and
  `caddy_config_by_id` (subpath) now return an error on paths containing `..`
  segments, so config-scoped tools can't reach sibling admin endpoints like
  `/load` or `/stop`.

### Fixed

- **`caddy_remove_route` no longer claims ETag protection it doesn't provide.**
  The index-based branch reads the parent routes array and deletes a child path;
  the ETag cache keys didn't match, so `If-Match` was never sent. Tool
  description and inline comment corrected — prefer `@id`-based removal for
  concurrent-edit safety.
- **`caddy_revert action="save"` guards against `undefined` data**, matching
  `caddy_load` and the `apply` branch. Avoids a later `JSON.stringify`
  exception on listing.

### Changed

- **Build target bumped from node18 to node20** to match `engines.node >=20`.

## [1.0.0] — 2026-04-20

First stable release. API surface is now frozen under semver.

### Added

- **Retry/backoff in the admin client** — transient network errors and 5xx responses
  retry with exponential backoff (base 100ms, capped at 2s per retry) plus jitter.
  Configurable via `CADDY_MAX_RETRIES` (default: 2, hard cap: 5). 4xx and 412 never
  retry.
- **`caddy_revert` tool** — config snapshots for rollback. Snapshots are auto-captured
  before every `caddy_load` and kept in-memory (last 10). Actions: `list`, `save`,
  `apply` (confirm-gated).
- **Live-Caddy integration tests in CI** — new `integration` job spins up a real Caddy
  binary, exercises the full admin API surface (load, adapt, route CRUD, ETag 412,
  `@id` paths).
- **CHANGELOG.md**.

### Changed

- Tighter types in `operational.ts` and `adapt.ts` — replaced residual `any` usage
  with typed shapes and runtime narrowing.
- Tool count: 18 (was 17).

### Fixed

- Test drift: `expectedTools` list was missing `caddy_remove_route`; one
  resource-count assertion described "2" while asserting 4.

## [0.3.1] — 2026-04-18

### Fixed

- `hono` / `@hono/node-server` overrides pinned to resolve MCP SDK transitive
  peer-dep warnings.
- `engines.node` bumped to `>=20` to match the MCP SDK's minimum.

## [0.3.0] — 2026-04-16

### Added

- `caddy_remove_route` tool — remove a route by `@id` (preferred) or by array index.
  Confirm-gated.
- Two additional MCP resources: `caddy://servers`, `caddy://metrics`.
- Full README rewrite.

## [0.2.0] — 2026-04-10

### Added

- Input hardening: regex validation + length caps on adapter names, `@id`, server
  names, and CA ids. Blocks CRLF header injection and ReDoS.
- Defensive parsing in `caddy_list_routes` — never crashes on malformed config
  (null routes, non-array matchers/handlers, wrong types).
- `overwrite` as the default mode for `caddy_config_set` (was `append`) — idempotent
  by default.
- Fallback error surfacing for TLS writes — when PATCH fails and POST fallback
  also fails, both error bodies are returned.
- `append` and `insert` modes on `caddy_config_by_id`.
- ETag concurrency control extended to `/id/` paths.
- Credential scrubbing in connect-failed errors — only the origin is shown, not
  path or query.

## [0.1.1] — 2026-04-10

### Added

- **Three new tools (13 → 16):** `caddy_config_by_id` (get/set/delete through
  Caddy's `/id/<id>` endpoint), `caddy_list_servers` (server names, listen
  addresses and route counts) and `caddy_metrics` (Prometheus metrics from
  `/metrics`).
- **ETag-based optimistic concurrency on config writes**, on `/id/` paths as
  well as `/config/` paths, so a write on a stale read fails with 412 rather
  than clobbering a concurrent change.
- `caddy_load` accepts a Caddyfile via the `text/caddyfile` content type, with
  a 60s timeout for certificate provisioning; `caddy_config_set`'s modes are
  `append`, `overwrite` and `insert`, the last a new `PUT` mode for array
  positions.
- Regex input validation on the `server`, `ca` and `id` parameters.

### Fixed

- `normalizePath` no longer corrupts paths that start with `config`.
- `caddy_tls` falls back to `POST` when `PATCH` fails on a fresh Caddy
  instance that has no `apps/tls` yet.
- No `Content-Type` header is sent on bodyless `GET`/`DELETE` requests.
- `from` has its `http://`/`https://` scheme stripped before parsing, and
  upstream addresses are stripped of schemes and trailing slashes.
- Removed a duplicate entry-point auto-start in `server.ts`.
- An actionable error when the target server does not exist, instead of
  Caddy's raw body.

### Changed

- `caddy_list_routes` shows `@id`, `group`, and more matcher and handler
  detail; `caddy_adapt` separates warnings from the adapted JSON;
  `caddy_status` distinguishes enabled, automatic and HTTP-only TLS; an empty
  response renders as `OK` instead of a blank result.
- Dependencies moved to their latest majors — zod 3 → 4, TypeScript 5 → 6,
  Biome 1 → 2, vitest 3 → 4 — and the README lists the three tools it was
  missing with the corrected count.
- Tests: 23 → 67, with behavioral tests for every tool handler.

## [0.1.0] — Initial release

- 13 MCP tools covering the Caddy admin API: config get/set/delete/load, reverse
  proxy, add route, list routes, adapt, TLS, status, upstreams, PKI, metrics, stop.
- stdio transport, MCP tool annotations (`readOnlyHint`, `destructiveHint`,
  `idempotentHint`).

[Unreleased]: https://github.com/YawLabs/caddy-mcp/compare/v2.9.0...HEAD
[2.9.0]: https://github.com/YawLabs/caddy-mcp/compare/v2.8.4...v2.9.0
[2.8.4]: https://github.com/YawLabs/caddy-mcp/compare/v2.8.3...v2.8.4
[2.8.3]: https://github.com/YawLabs/caddy-mcp/compare/v2.8.2...v2.8.3
[2.8.2]: https://github.com/YawLabs/caddy-mcp/compare/v2.8.1...v2.8.2
[2.8.1]: https://github.com/YawLabs/caddy-mcp/compare/v2.8.0...v2.8.1
[2.8.0]: https://github.com/YawLabs/caddy-mcp/compare/v2.7.0...v2.8.0
[2.7.0]: https://github.com/YawLabs/caddy-mcp/compare/v2.6.5...v2.7.0
[2.6.5]: https://github.com/YawLabs/caddy-mcp/compare/v2.6.4...v2.6.5
[2.6.4]: https://github.com/YawLabs/caddy-mcp/compare/v2.6.3...v2.6.4
[2.6.3]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.6.3
[2.6.2]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.6.2
[2.6.1]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.6.1
[2.6.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.6.0
[2.5.10]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.10
[2.5.9]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.9
[2.5.8]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.8
[2.5.7]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.7
[2.5.6]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.6
[2.5.5]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.5
[2.5.4]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.4
[2.5.3]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.3
[2.5.2]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.2
[2.5.1]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.1
[2.5.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.5.0
[2.4.4]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.4.4
[2.4.3]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.4.3
[2.4.2]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.4.2
[2.4.1]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.4.1
[2.4.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.4.0
[2.3.2]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.3.2
[2.3.1]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.3.1
[2.3.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.3.0
[2.2.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.2.0
[2.1.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.1.0
[2.0.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v2.0.0
[1.3.1]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.3.1
[1.3.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.3.0
[1.2.9]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.2.9
[1.2.8]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.2.8
[1.2.7]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.2.7
[1.2.6]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.2.6
[1.2.5]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.2.5
[1.2.4]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.2.4
[1.2.3]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.2.3
[1.2.2]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.2.2
[1.2.1]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.2.1
[1.2.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.2.0
[1.1.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.1.0
[1.0.1]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.0.1
[1.0.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v1.0.0
[0.3.1]: https://github.com/YawLabs/caddy-mcp/releases/tag/v0.3.1
[0.3.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v0.3.0
[0.2.0]: https://github.com/YawLabs/caddy-mcp/releases/tag/v0.2.0
[0.1.1]: https://github.com/YawLabs/caddy-mcp/releases/tag/v0.1.1
[0.1.0]: https://github.com/YawLabs/caddy-mcp/commit/236a273e5b660415816d483f217fe9ef8b379975
