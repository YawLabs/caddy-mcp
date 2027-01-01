# caddy-mcp

MCP server for managing Caddy web servers via the admin API. 18 tools across config management, route operations, TLS, and server operations.

## Architecture

- `src/index.ts` — CLI entry point. Starts stdio MCP server.
- `src/server.ts` — Creates McpServer, registers all tools and resources. Exports `createCaddyServer()` and `startServer()`.
- `src/api.ts` — Caddy admin API client (fetch wrapper). All tools call through this. Also owns the retry policy (`shouldRetry`: only a missing response or a 502/503/504 retries; only idempotent method/path pairs retry, unless the connection was refused; a config change whose timeout fired never retries), the per-request timeout budget (`getTimeoutFor`), and the ETag `If-Match` cache used for optimistic concurrency. The cache refuses to store an ETag Caddy could not parse back as an `If-Match` (`isEchoableEtag`, a mirror of Caddy's own quote-and-two-fields parse), which is what a config key containing whitespace produces. No admin request is ever redirected: `sendViaFetch` uses `redirect: "manual"` (node:http never follows one), and any 3xx is reported as a failure and never retried, because fetch would replay a redirected POST as a bodiless GET and report the append as a success. The redirect that does happen is Go's ServeMux cleaning a path with an empty segment, so `rejectTraversal` refuses an interior `//` up front (the root spellings `isRootConfigPath` accepts still pass). The settle wait after a config change runs after any answered change, not only a 2xx, and not after a redirect. `/stop` is not retried unless its first connection was refused. `getBaseUrl()` is the one resolved admin URL; tools display it rather than reading the env var. A test-only `__testing` export resets the ETag cache and scales retry and settle delays.
- `src/format.ts` — Converts API responses to MCP tool result format.
- `src/readonly.ts` — `CADDY_MCP_READONLY` read-only mode: `isReadOnly()`, the two refusal builders used by every mutating handler in `src/tools/*.ts`, and `warnIfInvalidReadOnlyFlag` (called once by `createCaddyServer`).
- `src/configdiff.ts` — pure structural diff for `caddy_revert` `diff` / apply summary.
- `src/configwrites.ts` — per-process count of config writes that reached Caddy; `api.ts` increments it, `caddy_remove_route` uses it to coalesce removals only when nothing else wrote in between.
- `src/snapshots.ts` — Ring of the last 10 config snapshots (module-level, per-process). Backs `caddy_revert`; auto-captured before `caddy_load`, before a `caddy_config_delete`, `caddy_config_set` or `caddy_config_by_id` at the config root, and before `caddy_remove_route` (coalesced: consecutive removals share one ring entry holding the pre-burst config). `caddy_revert` also has a read-only `diff` action (calls only `configGet`; `src/configdiff.ts`), and a successful `apply` appends its summary. `caddy_list_routes`, `caddy_pki`, `caddy_tls` and `caddy_upstreams health:true` return `structuredContent`. A `caddy_config_by_id` call is at the root when Caddy resolves its `id` to `/config` and its subpath is empty or a lone `...`. The tool finds out by asking Caddy, not by comparing against the top-level `@id`: `GET /id/<id>/@id` answers with an ETag of `"<resolved path>/@id <hash>"` (`api.idObjectPath` parses it), which also catches a numeric `@id` and a nested one under keys whose `..` Caddy's `path.Join` collapses. An id that does not resolve inside the config tree is refused. All three tools share one root write branch and one root delete branch in `src/tools/config.ts`. Whether a path IS the root is `api.isRootConfigPath`, which shares `normalizePath` with the request functions and also absorbs the lone trailing `...` segment Caddy strips before it picks a method. In-memory by default; `CADDY_MCP_SNAPSHOT_DIR` persists them to disk and rehydrates on first access, so rollback survives a restart. On disk the ring keeps the newest 10 VALID snapshots (an invalid file never counts, and is deleted once 10 newer valid ones exist), and one directory belongs to one server process. Every whole-config change (load and the three root branches) refuses, changing nothing, when its pre-read of the current config fails, so the promised snapshot always exists. `caddy_revert` apply is the deliberate exception: it still reverts (the read can fail while Caddy restarts its admin listener, exactly when a rollback is needed) and warns that the replaced config went unrecorded. `caddy_load` does not push a prior config identical to snapshot [0]. A successful `caddy_revert` apply pushes the config it replaced as [0] (shifting every index; `apply index:0` undoes the revert) and reports the target's new index.
- `src/tools/config.ts` — Low-level config CRUD: get, set, delete, load, revert, config_by_id.
- `src/tools/routes.ts` — Route management: reverse_proxy shortcut, add_route, list_routes, remove_route.
- `src/tools/adapt.ts` — Config format conversion (Caddyfile → JSON).
- `src/tools/tls.ts` — TLS/HTTPS settings management.
- `src/tools/operational.ts` — Status, list_servers, upstreams, PKI, metrics, stop. Also owns the `TLS:` label in the server summaries, which replays Caddy's automatic-HTTPS rule (`autohttps.go` + `app.go:535`) over the stored config instead of guessing from the listen port — including a port-range parser that mirrors `caddy.ParseNetworkAddress` for every listen string Caddy will load. A placeholder port (`:{env.P}`) reads `off (HTTP only: ...)` because automatic HTTPS runs before placeholders are replaced (app.go:200 vs 290-296), or `unknown (placeholder in listen; ...)` where the per-listener split at app.go:535, which sees the replaced port, decides. A server with no `listen` binds nothing in Caddy's JSON config and reads `listen: none`.
- `src/resources.ts` — MCP resources: caddy://config, caddy://upstreams, caddy://metrics, caddy://servers. `caddy://servers` is the raw `apps/http/servers` config object, not the per-server summary `caddy_list_servers` builds.

## Runtime: oam for the release binary, Node for tests and start, auto-detect for typecheck

[oam](https://oamjs.org) is **not** an npm dependency and is never assumed present.
Discovery lives in `scripts/runtime.mjs`: `$OAM_BIN`, then the installed locations
(`$OAM_INSTALL_DIR`, `%LOCALAPPDATA%\oam\bin`, `~/.oam/bin`, in the launcher's order), then `oam` on PATH, then Node.
The version helpers both floor checkers and runtime.mjs use live in `scripts/lib/versions.mjs`; the launcher keeps its own copy because it is the only published file. The `bin`
launcher (`bin/caddy-mcp.mjs`) searches `OAM_INSTALL_DIR`, the installed locations and
PATH too, but asks every candidate for its version and picks the NEWEST usable one
rather than the first found.

The split is deliberate — **auto-detect for tools, explicit for artifacts**:

| Task | Default | Alternate |
|---|---|---|
| `npm run typecheck` | `oam check .` if available, else `tsc --noEmit` | `CADDY_MCP_RUNTIME=node` forces tsc; `typecheck:tsc` pins it |
| `npm run build:binary:oam` | **oam compile**, on an oam at or above the launcher floor (`OAM_MIN`) | — (single carrier; no qualifying oam is a hard error) |
| `npm test` | vitest (Node) | — |
| `npm start` | Node | — |
| `bin` entry (`bin/caddy-mcp.mjs`) | newest oam at or above 0.29.0, else Node | `CADDY_MCP_RUNTIME=node` / `=oam`, `OAM_BIN`; see the launcher header |

**Why the binary does NOT auto-detect a fallback carrier.** It is a release
artifact. If a carrier were chosen by what happens to be installed, the same git
tag could produce a different binary on one machine and another, silently. So the
single carrier is `oam compile`, and a missing oam is a hard **error** rather than
a quiet downgrade. So is an oam below `OAM_MIN`: `scripts/build-binary-oam.mjs` passes the
launcher floor to `findOam`, so a stale `~/.oam/bin` copy cannot outrank a current oam on PATH. (The repo used to carry a second carrier -- Node SEA + postject
-- which is gone.) Type-checking auto-detects because it emits nothing — a type
error is a type error under either checker.

**oam ships signed releases** (a signed release manifest, Authenticode on Windows,
codesigned on macOS); 0.29.0 is the floor this server is verified on, and
`scripts/check-oam-floor.mjs` keeps the floor consistent and current. Anyone without
oam still gets the Node path for the dev loop (`npm test`, `npm start`) and the `bin`
launcher's fallback; the release binary itself is oam-only.

Measured on windows-arm64, 7-run averages of `--version`, re-measured on oam 0.21.1
with Node 26.13.1 (the `tsc` row is from an earlier run):

| | startup | size |
|---|---|---|
| **`node dist/index.js`** | **~300 ms** | needs node + node_modules |
| oam compiled binary | ~440 ms | 71.31 MB |
| `tsc --noEmit` | 8449 ms | — |
| **`oam check .`** | **1103 ms** | — |

The binary no longer starts faster than Node: on oam 0.19/0.20 it measured 529 ms
against Node's 730 ms at 57.53 MB. It is still the self-contained release artifact;
the startup win is gone, not the reason for shipping it.

Two deliberate non-changes:

- **`oam run` is used only by the published `bin` launcher**, on the built
  `dist/index.js`. An earlier note here called it *slower* than Node (853 ms vs
  701 ms); that timed an oam inside `target/release` mid-rebuild. Against an
  installed oam it is faster (184 ms vs 213 ms, see the header of `scripts/runtime.mjs`).
  The launcher never serves on an oam older than 0.29.0.
- **Tests stay on vitest.** oam ships its own runner (`import 'oam:test'`), but the
  suite leans on `vi.mock` for module-level api mocking; porting it would trade a
  working suite of nearly a thousand tests for a rewrite and would break the Node-only path.

## Environment variables

Read by `src/api.ts`, except `CADDY_MCP_SNAPSHOT_DIR` (`src/snapshots.ts`) and `CADDY_MCP_READONLY` (`src/readonly.ts`). All optional.

| Var | Default | Purpose |
|---|---|---|
| `CADDY_ADMIN_URL` | `http://localhost:2019` | Admin API base URL. Trailing slashes stripped. A `unix:///path` or `unix//path` value switches the transport from global `fetch` to `node:http` with `socketPath` — `fetch` cannot dial a unix socket. The unix path deliberately sends **no** `Origin` header: Caddy builds no default origin allowlist for a unix/fd admin listener and only runs its origin check when `Origin` or `Sec-Fetch-Mode` is present, so sending one opts into a check against an empty list and always 403s. The value is trimmed, and the `unix` scheme matches case-insensitively. A value with no http/https scheme (a schemeless `localhost:2019` -- Caddy's own `CADDY_ADMIN` form -- or the unparseable `127.0.0.1:2019`, `:2019`, `[::1]:2019`) is refused up front, without retrying, with a message suggesting `http://localhost:2019`. |
| `CADDY_API_TOKEN` | (unset) | Sent as `Authorization: Bearer <token>` when present. Trimmed; a whitespace-only value means unset. |
| `CADDY_TIMEOUT` | `10000` | Per-request timeout in ms for requests that do not change the config (GETs, `/adapt`, `/stop`, PKI, upstreams, metrics). Anything but a plain positive decimal integer (after trimming) means the default -- `0x10`, `1e3`, `1.5` included; values above 2147483647 (the largest delay a timer honours) are clamped to it. |
| `CADDY_LOAD_TIMEOUT` | `55000` | Timeout for every config change — `POST /load` and every non-GET under `/config` and `/id` — because each is the same synchronous full reload inside Caddy. A timeout on one of these is never retried, and its error says the outcome is unknown (the response carries `outcomeUnknown`, on which `caddy_load` / `caddy_revert` keep their snapshot). A timeout is recognised by the error's name (`TimeoutError` / `AbortError`), not its text, which differs between runtimes; fetch's own undici headers timeout (cause code `UND_ERR_HEADERS_TIMEOUT`, 300 s by default, so it fires first when `CADDY_LOAD_TIMEOUT` is above 300000) counts as a timeout too, not as "Cannot connect". The default is one constant, `LOAD_TIMEOUT`, deliberately below the MCP SDK client's 60 s request timeout; at or above it the outcome-unknown error is never delivered. Parsed and clamped like `CADDY_TIMEOUT`. |
| `CADDY_MAX_RETRIES` | `2` | Retries on transient failures: a network error, or a 502/503/504 (only a proxy in front of Caddy sends those). Hard-capped at 5; exceeding the cap warns once on stderr. Anything but a plain non-negative integer (after trimming) means the default. Never retries 4xx (including 412), Caddy's own 500s, a config change whose timeout fired, or — unless the connection was refused — a POST under `/config` or `/id`, a PUT/DELETE at an array index, or a PUT to a bare `/id/<id>` (Caddy resolves it to an array index for a route). Those path shapes match with trailing slashes and with the trailing `/...` segment Caddy strips before it picks a method, so `.../routes/0/...` and `PUT /id/<id>/...` are covered; a trailing `/...` with no index in front of it is not, and still retries. `/stop` never retries unless the connection was refused, and a 3xx never retries. |
| `CADDY_MCP_READONLY` | (unset) | `1`/`true` (any case, trimmed): read-only mode. Every mutating tool and every mutating action of `caddy_revert` (save/apply), `caddy_config_by_id` (set/delete) and `caddy_tls` (set_*/add_tailscale_policy) refuses in-handler before any request or snapshot (`src/readonly.ts`); read tools stay registered and work. `0`/`false`/`off`/`no` leave it off silently; any other value leaves it off and warns once on stderr. |
| `CADDY_MCP_SNAPSHOT_DIR` | (unset) | Persist `caddy_revert` snapshots here instead of memory-only. Opt-in because snapshots are full configs and can carry secrets; a directory it creates is `0700` and each file `0600` (POSIX). Write failures degrade to in-memory rather than failing the tool call. |

## Build

- **Bundler:** tsup (CLI with shebang, library with types).
- **Linter:** Biome.
- **Tests:** Vitest.
- **TypeScript:** Strict mode, ES2022, ESM.

## Commands

```bash
npm run build      # Compile with tsup
npm run dev        # Watch mode
npm test           # Run vitest
npm run lint       # Biome check (src/ bin/ scripts/ tsup.config.ts vitest.config.ts)
npm run lint:fix   # Biome auto-fix, same scope
npm run typecheck  # oam check . if oam is found, else tsc --noEmit
npm run test:ci    # Build + test
```
