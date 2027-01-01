# @yawlabs/caddy-mcp

[![Add to Yaw MCP](https://yaw.sh/yaw-mcp-button.svg)](https://yaw.sh/mcp/install?name=Caddy&command=npx&args=-y%2C%40yawlabs%2Fcaddy-mcp&description=Manage%20Caddy%20web%20servers%20-%20config%2C%20routes%2C%20TLS%2C%20PKI&source=https%3A%2F%2Fgithub.com%2FYawLabs%2Fcaddy-mcp)

One click adds this to your local Yaw MCP config so it's available in every Yaw Terminal session. Tested with Yaw MCP 1.2.13 or newer. Or install manually below.

[![npm version](https://img.shields.io/npm/v/@yawlabs/caddy-mcp)](https://www.npmjs.com/package/@yawlabs/caddy-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![GitHub stars](https://img.shields.io/github/stars/YawLabs/caddy-mcp)](https://github.com/YawLabs/caddy-mcp/stargazers)

**Manage Caddy web servers from Claude Code, Cursor, and any MCP client.** 18 tools, 4 resources + 2 resource templates, and 6 workflow prompts covering every endpoint in Caddy's admin API reference — config, routes, reverse proxies, TLS, PKI, metrics, snapshots.

Built and maintained by [Yaw Labs](https://yaw.sh).

## Why this one?

Other Caddy MCP servers wrap half the admin API and silently swallow errors. This one doesn't.

- **Complete admin API coverage** — every endpoint in [Caddy's admin API reference](https://caddyserver.com/docs/api): `/load`, `/config/*`, `/id/*`, `/stop`, `/adapt`, `/pki/ca/*`, `/reverse_proxy/upstreams`, `/metrics`. No placeholder tools that 404. Caddy's Go runtime debug endpoints (`/debug/pprof/*`, `/debug/vars`) are deliberately not wrapped — for leak trends use `caddy_metrics` with `filter: "go_goroutines"` or `"go_memstats"`, which come from the same admin registry; for stack dumps, CPU profiles and traces, curl the admin endpoint directly ([Caddy profiling docs](https://caddyserver.com/docs/profiling)).
- **Safe concurrent writes** — uses ETags (`If-Match`) so your changes never silently overwrite someone else's. Surfaces `HTTP 412 Precondition Failed` as a clear message, not a cryptic error.
- **Safe-by-default mutations** — `caddy_config_set` defaults to idempotent `overwrite` (PATCH), not `append` (POST). Calling twice doesn't duplicate your route. A write to the config root — which replaces the *entire* config, admin endpoint included — is refused without `confirm=true` and snapshotted first, like `caddy_load`.
- **Defensive parsing** — `caddy_list_routes` never crashes on malformed config, even if routes are null, handlers are strings, or matchers are non-arrays. Regression-tested.
- **No leaked credentials in errors** — if `CADDY_ADMIN_URL` contains a token in the path/query, the connect-failed message shows only the origin. (A `CADDY_ADMIN_URL` refused as malformed -- a bad unix-socket spelling, or one with no http(s) scheme -- is echoed in full, so the operator can see what was wrong.)
- **Fallback error surfacing** — when a TLS write PATCH fails and the fallback write also fails, both error bodies are returned so you know what actually went wrong.
- **Tool annotations** — every tool declares `readOnlyHint`, `destructiveHint`, and `idempotentHint`, so MCP clients can skip confirmations for safe ops.
- **Instant startup** — ships as a single bundle with two runtime deps (the MCP SDK + Zod). No 5-minute `node_modules` install.
- **Input hardening** — adapter names, `@id` values, server names, and CA ids are all regex-validated with length caps. Blocks CRLF header injection and ReDoS.

## Quick start

**1. Enable the Caddy admin API**

Caddy ships with the admin API enabled on `localhost:2019` by default. If you're running Caddy in Docker or on a remote host, expose it via `CADDY_ADMIN_URL`.

**2. Create `.mcp.json` in your project root**

macOS / Linux / WSL:

```json
{
  "mcpServers": {
    "caddy": {
      "command": "npx",
      "args": ["-y", "@yawlabs/caddy-mcp@latest"]
    }
  }
}
```

Windows:

```json
{
  "mcpServers": {
    "caddy": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "@yawlabs/caddy-mcp@latest"]
    }
  }
}
```

> **Why the extra step on Windows?** Since Node 20, `child_process.spawn` cannot directly execute `.cmd` files (that's what `npx` is on Windows). Wrapping with `cmd /c` is the standard workaround. This file is safe to commit — it contains no secrets.

**3. Restart and approve**

Restart Claude Code (or your MCP client) and approve the Caddy MCP server when prompted.

That's it. Now ask your AI assistant:

> "Proxy api.local to localhost:3000"
>
> "What routes are configured on srv0?"
>
> "Show me the Prometheus metrics"

## Configuration

| Environment variable | Default | Description |
|---|---|---|
| `CADDY_ADMIN_URL` | `http://localhost:2019` | Caddy admin API URL. Set to `http://caddy:2019` inside Docker, or an https URL for an admin endpoint behind a TLS-terminating reverse proxy — see Troubleshooting for the `Host` / `Origin` rules Caddy applies to anything that is not its own loopback address. Caddy's native remote admin listener (`admin.remote`, default `:2021`) is **not** supported: it requires a TLS client certificate, which caddy-mcp does not present. Also accepts a unix socket, in either `unix:///var/run/caddy-admin.sock` or Caddy's own `unix//var/run/caddy-admin.sock` spelling — see below. Include the scheme: a bare `localhost:2019` (Caddy's own `CADDY_ADMIN` spelling), `127.0.0.1:2019` or `:2019` is refused up front with a hint to use `http://localhost:2019`. |
| `CADDY_API_TOKEN` | (none) | Optional Bearer token, sent as `Authorization: Bearer <token>` on every request. Trimmed, so a stray newline from a `.env` file does no harm; a whitespace-only value means unset. Caddy's admin API has no token auth of its own and ignores this header — it matters only to an authenticating proxy in front of the admin endpoint, so leave it unset when caddy-mcp reaches Caddy directly. If the header does arrive at the admin listener, Caddy 2.0 through 2.11.2 writes it in clear into the `admin.api` "received request" log line, at INFO — on every path except `/metrics`, which has logged at DEBUG since 2.2.1. Run Caddy 2.11.3 or later, which logs it as `REDACTED`, or have the proxy strip the header once it has authenticated (Caddy: `header_up -Authorization`; nginx: `proxy_set_header Authorization "";`). |
| `CADDY_MCP_SNAPSHOT_DIR` | (none) | Directory for persisting `caddy_revert` snapshots. Unset, snapshots live in memory only and are lost when this server restarts. Snapshots are full Caddy configs and can contain secrets, so the location is opt-in rather than defaulted, and on POSIX a directory the server creates is `0700` and each snapshot file `0600`. The newest 10 valid snapshots are kept; an unreadable or invalid file does not count toward the 10 and is deleted once 10 newer valid ones exist. Give each server process its own directory, since each prunes it independently. |
| `CADDY_MCP_READONLY` | (unset) | `1` or `true` (any case, trimmed) turns on read-only mode: every mutating tool (`caddy_config_set`, `caddy_config_delete`, `caddy_load`, `caddy_reverse_proxy`, `caddy_add_route`, `caddy_remove_route`, `caddy_stop`) and every mutating action of a mixed tool (`caddy_revert` save/apply, `caddy_config_by_id` set/delete, `caddy_tls` set_*/add_tailscale_policy) refuses with an error naming the flag, before any request reaches Caddy and without snapshotting. Read tools stay available for diagnosis. `0`, `false`, `off` and `no` (any case, trimmed) leave it off silently; any OTHER value leaves it off and warns once on stderr. |
| `CADDY_MAX_RETRIES` | `2` | Number of retries on transient failures: network errors, and 502/503/504 (which only a proxy in front of Caddy sends). Caddy's own 500s are deterministic rejections and never retry, nor do 4xx and 412. Requests a replay could change the outcome of also skip retry: POSTs to `/config/*` and `/id/*` (they append, or replace an existing key -- retrying could duplicate routes), and a PUT or DELETE at an array index such as `.../routes/0` (a replay would insert a second route, or remove the one that slid into that index), including a PUT to a bare `/id/<id>`, which Caddy resolves to the identified element's array index. Those match however the path is spelled — with trailing slashes, or with the trailing `/...` segment Caddy strips before it picks a method, so `.../routes/0/...` and `PUT /id/<id>/...` are covered too. A config change whose timeout fired is never retried (see `CADDY_LOAD_TIMEOUT`). A refused connection retries for every method, since nothing was sent. POSTs to `/load` and `/adapt` still retry; `/stop` retries only when its first connection was refused, so a stop whose answer was lost is not reported as a failure. A redirect is never followed and never retried: caddy-mcp reports any 3xx answer as a failure. Hard-capped at 5; values above the cap log a one-time stderr notice so the clamp is visible. Set to `0` to disable. Anything but a plain non-negative integer (after trimming) means the default, 2. |
| `CADDY_TIMEOUT` | `10000` | Timeout in ms for admin API requests that do not change the config: GETs, `/adapt`, `/stop`, PKI, upstreams and metrics. Config changes use `CADDY_LOAD_TIMEOUT`. Anything but a plain positive decimal integer (after trimming) falls back to the default -- `0x10`, `1e3` and `1.5` included; values above 2147483647 (the largest delay a timer honours) are clamped to it. |
| `CADDY_LOAD_TIMEOUT` | `55000` | Timeout in ms for every request that changes the config: `POST /load`, and every POST/PUT/PATCH/DELETE under `/config/*` and `/id/*`. Each is a full synchronous reload inside Caddy, which can legitimately run long -- Caddy sleeps through `apps.http.shutdown_delay` inside the reload whenever a change closes a listener, and a change can wait behind another reload. A timeout here is never retried: Caddy keeps applying a change after the client gives up, so the error says the outcome is unknown and to re-read the config before retrying (`caddy_load` and `caddy_revert` keep their snapshot in that case). Keep it below your MCP client's request timeout (60 s by default in the MCP SDK), or that error arrives after the client has given up and is never shown; the default sits 5 s under it. Anything but a plain positive decimal integer (after trimming) falls back to the default -- `0x10`, `1e3` and `1.5` included; values above 2147483647 (the largest delay a timer honours) are clamped to it. |

**Unix socket admin endpoints:**

Caddy's recommended hardening is to move the admin API off a loopback port and
onto a unix socket, where access is governed by filesystem permissions:

```
{
  admin unix//var/run/caddy-admin.sock
}
```

Point `CADDY_ADMIN_URL` at the same path (`unix:///var/run/caddy-admin.sock`)
and requests are sent over the socket instead of TCP. The process running
caddy-mcp needs read/write permission on the socket file. Leave
`CADDY_API_TOKEN` unset here unless an authenticating proxy actually listens on
that socket: over a unix path caddy-mcp is usually talking to Caddy's own
socket, where the token does nothing — and, before Caddy 2.11.3, is logged in
clear.

**Runtime (oam or Node):**

The `caddy-mcp` command prefers [oam](https://oamjs.org) when it finds a usable
one and otherwise runs on Node. It never serves on an oam older than 0.29.0.

| Environment variable | Default | Description |
|---|---|---|
| `CADDY_MCP_RUNTIME` | `auto` | `auto`: the newest oam at 0.29.0 or newer, else Node. `oam`: oam or exit with an error. `node`: always Node -- the escape hatch when a problem only shows up under oam. Under `node` the launcher prints no sandbox warnings, since no sandbox exists there. Trimmed and case-insensitive. |
| `CADDY_MCP_SANDBOX` | (unset) | `1` or `true` (any case) runs the server under oam's `--permission` sandbox: network limited to the `CADDY_ADMIN_URL` host and port (a `CADDY_ADMIN_URL` with no readable host, such as a schemeless `localhost:2019`, leaves the network grant open to every host, and the launcher says so on stderr; write it as `http://host:port`), filesystem limited to `CADDY_MCP_SNAPSHOT_DIR`, no child processes. Needs oam; under `auto` a machine without one runs unsandboxed, so pair it with `CADDY_MCP_RUNTIME=oam` when the sandbox has to hold. A unix-socket `CADDY_ADMIN_URL` is not reachable under the sandbox yet. Any other non-empty value leaves the sandbox off and warns on stderr. |
| `OAM_BIN` | (unset) | Path to the oam binary to use. Otherwise the launcher checks `OAM_INSTALL_DIR`, the installed locations (`~/.oam/bin`, and `%LOCALAPPDATA%\oam\bin` on Windows) and `PATH`, and takes the newest. |

An outdated oam is fixed with `oam self-update`. Under Yaw MCP, which runs servers
on oam by default, `yaw-mcp set <namespace> runtime=node` switches this server to
Node.

**Alternate MCP clients:**

| Client | Config file |
|---|---|
| Claude Code | `.mcp.json` (project root) or `~/.claude.json` (global) |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) |
| Cursor | `~/.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| VS Code | `.vscode/mcp.json` |

Use the same JSON block shown above in any of these.

## Tools

### Config management (6)

- **caddy_config_get** — Read config at any JSON path (or the full config).
- **caddy_config_set** — Write config at a path. Modes: `overwrite` (PATCH, default, idempotent; the key must exist, and the whole subtree at the path is replaced), `append` (POST: appends to an array, but replaces an existing non-array key and cannot create missing parents), `insert` (PUT: inserts at an array position, or strictly creates a key along with any missing parents and fails with 409 if it exists — the way to create a server or app, even on an instance with no config). `append` at a path ending in `/...` (e.g. `apps/http/servers/srv0/routes/...`) with an **array** value appends every element in one request — all or nothing, one reload; without the `/...`, an array value is added as a single element and Caddy rejects the load for typed arrays like `routes` or `listen`. A path that addresses the config **root** (`''`, `'/'`, `'config'`, `'/config/'`, a slash-only variant, or any of those followed by a lone `...` segment) addresses the **entire** config and requires `confirm=true`: `overwrite` and `append` there replace the whole configuration with `value`, exactly as `caddy_load` would, including the `admin` block unless `value` carries one — after which Caddy re-binds its admin endpoint to the new config's `admin.listen`, to its default address when it sets none, or to no address at all when it sets `admin.disabled`, and a `CADDY_ADMIN_URL` pointing anywhere else stops working. A root write auto-snapshots the prior config first so `caddy_revert` can restore it, and refuses, changing nothing, when that prior config cannot be read; no other path is snapshotted. A path with an empty segment inside it (`apps//http`) is refused up front: Caddy's admin server would answer it with a redirect instead of handling it, and caddy-mcp never follows a redirect. `insert` at the root only succeeds after a root `caddy_config_delete` (409 otherwise), and `overwrite` is the reverse: after a root delete it answers 404 until `append`, `insert` or `caddy_load` re-creates the config.
- **caddy_config_delete** — Delete config at a path. Requires `confirm=true` (deleting a parent path also removes every descendant). A path that addresses the config root (`''`, `'/'`, `'config'`, `'/config/'`, a slash-only variant, or any of those followed by a lone `...` segment) addresses the **entire** config: it unloads every app and server plus the `admin` block, after which Caddy re-binds its admin endpoint to its default address (`localhost:2019`, or `$CADDY_ADMIN` in Caddy's environment) — if `CADDY_ADMIN_URL` points anywhere else, neither caddy-mcp nor `caddy_revert` can reach Caddy afterwards. A root delete auto-snapshots the prior config first (and refuses, changing nothing, when it cannot be read), so `caddy_revert` can restore it while Caddy is still reachable; no other path is snapshotted. To replace the config rather than unload it, use `caddy_load`.
- **caddy_config_by_id** — Get/set/delete config by `@id` tag — much easier than navigating deep paths. The `delete` action requires `confirm=true`. Every `set` and `delete` first asks Caddy where the `id` resolves, and refuses one that does not resolve inside the config tree. If it resolves to the config root — normally because it is the config's own top-level `@id`, string or number — it names the **entire** config: `set` and `delete` with no subpath (or a lone `...`) then replace or unload the whole configuration, exactly as a root `caddy_config_set` / `caddy_config_delete` does — both require `confirm=true`, snapshot the prior config first, and report where the admin endpoint went. A subpath inside it is an ordinary write. `set` and `delete` need Caddy 2.8.0 or later, which sends the `ETag` the resolve check reads. An `id` may contain dots (`api.v2`) but cannot be made only of dots.
- **caddy_load** — Replace the entire config atomically. Runs on `CADDY_LOAD_TIMEOUT` (55 seconds by default), like every config change. Auto-snapshots the prior config, refuses (changing nothing) when that config cannot be read, and keeps the snapshot when the load times out with its outcome unknown. A prior config identical to snapshot [0] is not pushed again, so repeating a load does not push older rollback targets out of the ring. Lists the Caddyfile adapter's warnings, and reports a load that failed as an error even when Caddy answered HTTP 200 — which Caddy 2.11.4 does for a Caddyfile that adapted with warnings ([caddyserver/caddy#7246](https://github.com/caddyserver/caddy/issues/7246)); Caddy 2.11.6 and later answer that failure with a 400 that carries the error and the warnings together ([caddyserver/caddy#7267](https://github.com/caddyserver/caddy/pull/7267)), which caddy-mcp also reports as an error with both parts. `format` is `json` (default) or `caddyfile`, and a JSON object passed with `format: "caddyfile"` is refused; stock Caddy registers only the `caddyfile` adapter, so for any other adapter compiled into a custom build, adapt first with `caddy_adapt` and load the JSON (the Atomic deploy example below). A successful JSON load says where the admin endpoint went, in the same words as a root `caddy_config_set`; a Caddyfile load cannot say where it went, because the adapted `admin.listen` is never visible to caddy-mcp, but it does warn when the config it replaced had set `admin.listen`. A load that times out carries the same admin-endpoint note.
- **caddy_revert** — Manage config snapshots for rollback. Actions: `list`, `diff` (preview what applying a snapshot would change, no confirm needed, writes nothing), `save`, `apply` (confirm-gated). In-memory, last 10. Auto-captured before `caddy_load`, before a `caddy_config_delete`, `caddy_config_set` or `caddy_config_by_id` that addresses the config root, and before `caddy_remove_route` (one snapshot per consecutive run of removals, coalesced so a burst cannot flush the ring). A successful `apply` appends a structural diff summary of the change it made. An `apply` that times out with its outcome unknown keeps the pre-revert config as snapshot [0], which shifts every older snapshot down one index; the error says where the target now sits. A successful `apply` also pushes the config it replaced as snapshot [0], so `apply index:0` right afterwards undoes the revert; the reply gives the applied snapshot's new index, and reports where the admin endpoint went, like `caddy_load`. Unlike the other whole-config changes, an `apply` still reverts when the current config cannot be read first (the read can fail while Caddy restarts its admin listener, which is when a rollback is needed most); the reply then warns that the replaced config was not captured and cannot be rolled back to.

### Route operations (4)

- **caddy_reverse_proxy** — Add a reverse proxy in one call: `from='api.local' to=['localhost:3000']`. Pass an optional `id` for idempotent writes — repeat calls replace the route in place instead of duplicating. Optional `listen` (e.g. `[':443']`, `['100.64.0.5:443']` for the tailnet interface, or the caddy-tailscale plugin's `['tailscale/node:443']`) creates the server with that route in one strictly-create PUT when the server does not exist yet. The upstream scheme matches case-insensitively (`HTTPS://` gets the TLS transport too). An `http(s)://` upstream carrying a path, query or fragment is refused: a dial is host and port only, so rewrite the path with a separate handler (a `rewrite` route via `caddy_add_route`, or Caddyfile `handle_path`). A portless `http://` upstream dials port 80 and a portless `https://` one port 443; a schemeless upstream is used exactly as written. `from: '/'` writes a catch-all route with no matcher. Works on a server that has no `routes` key yet. Optional load-balancing and health-check knobs are written to the handler's `load_balancing` / `health_checks`: `loadBalancing` (`round_robin`, `random`, `least_conn`, `first`, `ip_hash`, `uri_hash`, `header` — the last requires `loadBalancingField`, the header name), `retries`, `tryDuration`, `tryInterval` (Caddy duration strings like `3s` / `250ms`), and `healthCheck: { path, interval?, timeout?, status? }` where `path` maps to Caddy's `health_checks.active.uri` (active checks only run when a uri/path/port is set) and `status` to `expect_status`.
- **caddy_add_route** — Add a route with full match/handle control (any Caddy handler). Optional `id` (written as `@id`, so the route can later be managed by id), `group`, and `listen` (same create-the-missing-server behavior as `caddy_reverse_proxy`).
- **caddy_remove_route** — Remove a route by `@id` (preferred) or by index. Requires `confirm=true`. By index, the route is re-read just before the delete, which carries an `If-Match`; if the routes changed in between, nothing is deleted. The whole config is snapshotted before the removal (coalesced across consecutive removals, so one ring entry restores the config from before the burst) and the reply names `caddy_revert` apply index 0 as the undo.
- **caddy_list_routes** — Human-readable route summary, plus a parseable `structuredContent` list (`server`, `listen`, `routes[]` with `index`, `id`, `group`, `match`, `upstreams`, `handlerTypes`, `terminal`; capped at 500 routes like the summary). Defensive: never crashes on weird config. Long host lists, upstream lists and expressions are shortened, so one route cannot flood the summary.

Server names and `@id`s in the route tools may contain dots (`prod.1`, `api.v2`) but cannot be made only of dots.

### TLS & config conversion (2)

- **caddy_tls** — Check or set TLS settings. Actions: `status`, `set_email` (ACME email), `set_acme_ca` (ACME CA URL), `set_acme_profile` (ACME profile, Caddy 2.10+ — experimental upstream: the ACME profiles spec is still a draft and Caddy marks the field subject to change. Caddy accepts any profile name on load, so a name the CA does not advertise fails only at issuance, in Caddy's own logs), `add_tailscale_policy` (`subjects`: `*.ts.net` names issued through Caddy's built-in `get_certificate` Tailscale manager, Caddy 2.11+ — appends `{ subjects, get_certificate: [{ via: "tailscale" }] }` to `apps/tls.automation.policies`, creating `apps/tls` if absent; a repeat of the identical policy is a no-op, and subjects already claimed by another automation policy are refused because Caddy rejects a host in two policies), and the read-only `ech_status` (the Encrypted ClientHello config at `apps/tls/encrypted_client_hello`, Caddy 2.10+). The set actions PATCH first; when `apps/tls` is not set they PUT a minimal config, which also creates any missing parents, so they work on an instance with no config at all. On an existing config they deep-merge into the issuer path and PATCH the result back, preserving siblings (custom certs, `on_demand`, additional policies). When `policies[0].issuers[0]` already carries the field, the PATCH overwrites it in place whatever the issuer's module; only the merge path checks for an `acme` module. Otherwise it refuses with a shape-specific error if the existing structure is unexpected. Annotated `destructiveHint: true`, since the set actions overwrite existing values. Every non-error result also carries `structuredContent` (`action`, `ok`, and for `status`/`ech_status`: `configured` plus `policies`/issuer fields or the ECH object).
- **caddy_adapt** — Convert a config in any registered adapter format to Caddy JSON without applying it. `caddyfile` (built-in, default) plus any adapter module compiled into your Caddy binary — e.g., `nginx` ([caddy-nginx-adapter](https://github.com/caddyserver/nginx-adapter)), `yaml` ([caddy-yaml](https://github.com/abiosoft/caddy-yaml)). Great for previewing or porting from existing configs. One caveat on Caddy 2.11.4 and earlier: a Caddyfile `order` global option is not preview-only. It mutates that Caddy process's directive order, so it carries into later Caddyfile adapts and loads in the same process, and an `order` line that *fails* still removes the directive it names ([caddyserver/caddy#7995](https://github.com/caddyserver/caddy/pull/7995), fixed in Caddy 2.11.6).

### Server operations (6)

- **caddy_status** — Connectivity check + config summary (server count, routes, TLS mode; plus `structuredContent` with the same per-server fields, an `acmeEmail` when set, and a `warnings` array). The TLS label replays Caddy's own automatic-HTTPS rule over the stored config instead of guessing from the listen port, so it reads `enabled`, `enabled (no listener gets TLS: all are on the HTTP port)`, `auto (HTTPS)`, `auto (HTTPS: host matchers on a non-HTTP port)`, `mixed (TLS on non-HTTP listeners only)`, `off (HTTP only)`, `off (no host matchers)`, `off (automatic HTTPS disabled)` or `off (empty tls_connection_policies)`. A port given as a placeholder (`:{env.HTTPS_PORT}`) reads `off (HTTP only: automatic HTTPS skips a placeholder listen port)`, which is what Caddy does, or `unknown (placeholder in listen; ...)` where the answer depends on which port the placeholder resolves to. A server with no listen addresses reads `listen: none, TLS: n/a (no listeners)`: Caddy's JSON config has no default listener, so it binds nothing. The two qualified `enabled` readings come from Caddy deciding TLS per socket rather than per server (`app.go:535`): connection policies are ignored on the HTTP-port listener, so a server that binds only that port is configured for TLS and serves none of it. When a qualifying host ends in `.ts.net`, the label is suffixed with `-- includes a *.ts.net host: TLS via Caddy's Tailscale certificate manager, NOT ACME` (that manager fetches from the local Tailscale daemon at handshake time; tailnet HTTPS must be enabled and Caddy run as root or with `TS_PERMIT_CERT_UID`). A listener on the tailnet interface (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`, or the caddy-tailscale plugin's `tailscale/<node>:443` network address) gets ` (tailnet interface: <addr>)` appended. A tailnet-facing server whose route guards with `remote_ip` / `client_ip` using Caddy's `private_ranges` expansion gets a warning note naming the 0-based route index (nested `subroute` routes read `route N/subroute M`) — that expansion omits `100.64.0.0/10` ([caddyserver/caddy#5133](https://github.com/caddyserver/caddy/issues/5133)). The Tailscale suffix applies to every TLS-on label (`enabled`, `mixed`, both `auto (HTTPS...)` forms), including the `structuredContent` `tls` string.
- **caddy_list_servers** — List all HTTP servers with names, addresses, route counts, and TLS status. Same labels as `caddy_status`, but this tool reads only `apps/http/servers` and so assumes the default `http_port` 80 / `https_port` 443 — on an instance with custom ports, `caddy_status` is the one that gets the label right.
- **caddy_upstreams** — Reverse proxy backend health, as Caddy's `/reverse_proxy/upstreams` array returned verbatim. On Caddy 2.11.2+ this is **not** the configured upstream list: dynamic upstreams stay listed about 1 h after the dynamic source last returned them (so an address can outlive the config that referenced it), and a backend with requests in flight can appear twice when its resolved address differs from the entry's dial text. The extra copy always shows `fails 0` and repeats `num_requests` — do not sum `num_requests` across entries. Pass `health: true` to also read Caddy's `/metrics` and correlate the `caddy_reverse_proxy_upstreams_healthy{upstream="..."}` gauge (1 healthy / 0 unhealthy, refreshed every 10 s, present only when metrics are enabled and a `reverse_proxy` handler is configured); each upstream then reports `healthy: true|false|null` in `structuredContent` alongside `healthAvailable: true|false` (false when `health` was not requested or `/metrics` could not be read), and a readable health block is appended to the tool output. A metrics failure degrades to `Health unavailable: <reason>` without failing the upstream list.
- **caddy_metrics** — Prometheus metrics (request counts, durations, connections, TLS handshakes). Optional `filter` (substring match on metric name, keeps `# HELP` / `# TYPE` lines for retained metrics) and `max_lines` (default 500) keep responses compact on busy servers. A filter that keeps nothing answers `No metrics matched filter "<filter>"` (an OpenMetrics `# EOF` line does not count as a match), an empty body answers `Caddy returned an empty metrics body`, and a non-text body (e.g. JSON from a proxy) is rendered as JSON in the tool and in `caddy://metrics`.
- **caddy_pki** — CA info and certificate chains (default CA: `local`), with `structuredContent` carrying `ca`, the CA names when present, and `certificates: [{ subject, notAfter }]` parsed from the PEM (CA info: root then intermediates; `/certificates`: intermediate chain then root, as Caddy writes them). Reading the default CA (`GET /pki/ca/local`) provisions it if it does not exist yet, so a first read can write the CA's root certificate to storage.
- **caddy_stop** — Graceful shutdown. Requires `confirm=true` to prevent accidents. Not retried unless the first connection was refused.

## Resources

Browsable read-only data — MCP clients can fetch these directly without a tool call:

- `caddy://config` — Current full Caddy JSON configuration.
- `caddy://servers` — The raw `apps/http/servers` config for all configured HTTP servers.
- `caddy://upstreams` — Reverse proxy upstream health status, verbatim. Same 2.11.2+ caveat as `caddy_upstreams`: lingering dynamic upstreams and duplicate in-flight entries; do not sum `num_requests`.
- `caddy://metrics` — Prometheus metrics (text exposition format). Capped at the first 500 lines to keep client context bounded; use the `caddy_metrics` tool with `filter` / `max_lines` for filtered or larger output.
- `caddy://config/{+path}` (resource template) — Config subtree at a path, e.g. `caddy://config/apps/http/servers`. Path segments are percent-encoded in the URI (decoded before the read); a path with an empty segment is refused as `caddy_config_get` refuses it.
- `caddy://servers/{name}/routes` (resource template) — Raw routes array of one HTTP server (`[]` when the server has no routes; an unknown server name is an error).

## Prompts

Workflow prompts a host can surface as slash commands:

- `add_reverse_proxy` (`from`, `to`) — list servers, call `caddy_reverse_proxy` with a stable `id`, confirm with `caddy_status`.
- `enable_https` (`email`) — check `caddy_tls` status, set the ACME email, confirm with `caddy_status`.
- `rollback_config` — `caddy_revert list`, preview with `diff index:0`, then `apply index:0 confirm:true`, confirm with `caddy_status`.
- `diagnose_upstream` (`host`) — triage order for a 502/503: `caddy_status`, `caddy_list_routes`, `caddy_upstreams health:true`, `caddy_metrics`, `caddy_pki`/`caddy_tls`.
- `add_subdomain` (`host`, `upstream`) — bind a subdomain with `caddy_reverse_proxy` (stable `id`, optional `listen`) and confirm with `caddy_status`.
- `migrate_caddyfile` (`caddyfile`) — `caddy_adapt`, compare with `caddy_config_get`, confirm with the user, `caddy_load confirm:true`, `caddy_status`.

The server also sends session-level `instructions` in the MCP handshake (confirm-gating, root-path semantics, If-Match, snapshot ring).

## Examples

### Add a reverse proxy

```
> "Proxy api.example.com to my app on port 3000"
→ caddy_reverse_proxy({ from: "api.example.com", to: ["localhost:3000"] })
```

### Idempotent reverse proxy (safe to re-run from automation)

```
> "Make sure api.example.com points at localhost:3000, with a stable id"
→ caddy_reverse_proxy({ from: "api.example.com", to: ["localhost:3000"], id: "api-prod" })
  # First call creates the route under @id="api-prod".
  # Subsequent calls with the same id REPLACE in place — no duplicate routes.
  # Refuses with a clear error if "api-prod" is already in use by a non-route
  # config object (TLS issuer, server, etc.) — @ids are config-global in Caddy.
```

### Filter Prometheus metrics

```
> "Just the HTTP request metrics, please"
→ caddy_metrics({ filter: "http_requests" })
  # Keeps sample lines whose metric name contains "http_requests",
  # plus their `# HELP` / `# TYPE` lines. Drops the rest.
```

### Preview a Caddyfile before applying it

```
> "Convert this Caddyfile to JSON so I can review it:
   example.com {
     reverse_proxy localhost:8080
   }"
→ caddy_adapt({ config: "..." })
```

### Diagnose slow routes

```
> "Fetch Prometheus metrics and tell me which route is slowest"
→ caddy_metrics()
```

### Safely update a route by @id

```
> "Update the route with @id 'api-v2' to point to the new backend"
→ caddy_config_by_id({ id: "api-v2", action: "set", value: {...} })
  # Uses ETags — you'll get HTTP 412 if someone else changed it first
```

### Atomic deploy

```
> "Replace the whole config with this Caddyfile"
→ caddy_adapt({ config: "..." })  # validate first
→ caddy_load({ config: adaptedJson })  # apply atomically
```

## Troubleshooting

**"Cannot connect to Caddy admin API"**

- Make sure Caddy is running. `caddy run` or `systemctl status caddy`.
- Check the admin endpoint. Default is `http://localhost:2019`. If Caddy is in Docker, use the container hostname.
- Set `CADDY_ADMIN_URL` in your MCP config `env` to match.
- Over an SSH tunnel, map the **same** port on both ends (`ssh -L 2019:localhost:2019 <host>`) and leave `CADDY_ADMIN_URL` at its default. Caddy checks the `Host` header against its own listen address, so a tunnel on a different local port answers `403 host not allowed: localhost:<port>`.
- Behind a reverse proxy, add the proxy's `host:port` to the remote Caddy's `admin.origins`. Caddy checks both `Host` and `Origin`, and setting `admin.origins` **replaces** the default `localhost` / `127.0.0.1` / `::1` entries, so list `localhost:2019` too if local tools still need access. A non-loopback or wildcard `admin.listen` — the Docker `http://caddy:2019` above, for instance — does not allow an arbitrary `Host` either, so it needs `admin.origins` set as well.
- The message ends with `(cause: ...)` when the runtime reported why the connection failed, such as `ECONNREFUSED`, `ENOTFOUND` (DNS) or a TLS certificate error from an https proxy.
- Pointing `CADDY_ADMIN_URL` at Caddy's native remote admin listener (`admin.remote`, default `:2021`) fails before any HTTP is exchanged, because that listener requires a TLS client certificate and caddy-mcp does not present one. It surfaces as this message even though Caddy is running and accepted the connection.

**"HTTP 412 Precondition Failed"**

- Someone (or something) changed the config between your read and your write.
- The cached ETag has been invalidated. Re-read the config and retry.

**"HTTP 401" or "HTTP 403" on any request**

- Caddy's own checks run on every admin request, reads included, and always answer with a JSON `{"error":...}` body. If you got one, it is Caddy: the `admin.listen` / `admin.origins` allowlists (`host not allowed: ...`, `client is not allowed to access from origin ...`, `required Origin header is missing or invalid` — see the tunnel and proxy bullets above), or, on `admin.remote`, its mTLS identity and permission checks.
- A **bodiless** 401/403 came from something in front of Caddy — a proxy, a gateway, an SSO layer. `CADDY_API_TOKEN` applies there and only there, so a missing or wrong token is one cause and the proxy's other access rules are another.
- Caddy's admin API has no bearer-token auth of its own, so setting `CADDY_API_TOKEN` will not clear a 401/403 that carries a Caddy error body.

**"directive 'X' is not an ordered HTTP handler"** from `caddy_adapt`, or from `caddy_load` with `format: "caddyfile"`

- Two causes, and Caddy's error cannot tell them apart:
  - The directive has no registered order — usually a plugin directive. Add an `order` global option, or wrap it in a `route` block.
  - On Caddy 2.11.4 and earlier, an earlier failed or concurrent Caddyfile adaptation that used `order` in this same Caddy process removed that directive from the process-wide directive order. Restarting Caddy restores the default order ([caddyserver/caddy#7995](https://github.com/caddyserver/caddy/pull/7995), fixed in Caddy 2.11.6).
- The second cause is why a Caddyfile that adapted a minute ago can start failing with no edit to it. Caddy's own advice ("try … using the order global option") fixes the first cause and papers over the second.

**`SIGUSR1` / `systemctl reload caddy` stops reloading the Caddyfile**

- Expected, and not caused by a bug here. Since Caddy 2.11.1, `SIGUSR1` reloads
  from the file on disk **only if the config has never been changed through the
  admin API**. The first write from caddy-mcp (or any other API client) makes
  Caddy consider the running config API-owned, and `SIGUSR1` becomes a no-op.
- Pick one owner per instance. If the Caddyfile is the source of truth, use
  caddy-mcp read-only tools (`caddy_status`, `caddy_list_routes`, `caddy_adapt`)
  and reload from the file. If caddy-mcp owns the config, apply changes with
  `caddy_load` instead of `SIGUSR1`.
- One qualification on Caddy 2.11.4 and earlier: `caddy_adapt` is read-only with
  respect to the config, but not with respect to the adapter. A Caddyfile `order`
  global option changes that process's directive order, and a failed `order` line
  can break later in-process adaptations — which is what a `SIGUSR1` reload and
  `caddy run --watch` do. `caddy reload`, which is what the packaged
  `systemctl reload caddy` runs, adapts in the CLI process and is unaffected.

**Windows: MCP server doesn't start**

- Use the `cmd /c npx ...` pattern from the Quick start section. Node 20+ can't spawn `.cmd` files directly.

## Requirements

- Node.js 20+
- Caddy 2.11.3 or later, with the admin API enabled (default: `localhost:2019`).
  The latest 2.11.x is recommended; verified against Caddy 2.11.4. Two admin-side
  reasons for that floor:
  - Caddy 2.11.2 and earlier log every admin request's headers at INFO, so if the
    `Authorization` header from `CADDY_API_TOKEN` reaches the admin listener, the
    token is written to Caddy's log in plain text
    ([caddyserver/caddy#7578](https://github.com/caddyserver/caddy/pull/7578)).
  - Caddy 2.11.1 and earlier accept a duplicate `@id` silently. A racing
    `caddy_reverse_proxy` create, or a `caddy_config_by_id` set with
    `mode: "insert"` on a route id, leaves two elements sharing one `@id`, and
    `/id/` resolves to only one of them.

  Older 2.x mostly works, with two exceptions that both come from how Caddy sends
  its `ETag`. Caddy 2.8.0 and later send it as a response header. Caddy 2.5.2
  through 2.7.x send it as an HTTP trailer, which this client cannot read, and
  earlier versions send none. So before 2.8.0:
  - the `If-Match` (ETag) concurrency guard is inactive, because no ETag is ever
    cached to echo back;
  - every `caddy_config_by_id` `set` and `delete` is refused, because the tool
    reads the ETag to learn where Caddy resolves the `@id` before it writes
    through it, and fails closed when it cannot.

  The `@id` write path relies on `PATCH` semantics that the live integration
  suite pins per release.

## Contributing

```bash
git clone https://github.com/YawLabs/caddy-mcp.git
cd caddy-mcp
npm install
npm run lint       # Biome check
npm run lint:fix   # Auto-fix
npm run build      # tsup bundle
npm test           # Vitest (1156 unit tests, incl. 15 POSIX-only unix-socket and signal tests skipped on Windows; +40 live-Caddy integration tests gated by CADDY_MCP_INTEGRATION=1)
npm run typecheck  # oam check . if oam is found, else tsc --noEmit
```

The integration suite replaces the target Caddy's config while it runs and loads
the original back afterwards, so point it at a scratch instance. Set its admin
address with `CADDY_ADMIN`, not an `admin` block: each test loads `{}`, and Caddy
then re-binds to its default admin address.

```bash
CADDY_ADMIN=127.0.0.1:20190 caddy run
CADDY_MCP_INTEGRATION=1 CADDY_ADMIN_URL=http://127.0.0.1:20190 npx vitest run src/tests/integration.test.ts
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow. Releases are cut with `./release.sh`.

## License

MIT

[![Follow @YawLabs on X](https://img.shields.io/badge/follow-%40YawLabs-000000?logo=x&logoColor=white)](https://x.com/YawLabs)
