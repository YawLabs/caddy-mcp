import { X509Certificate } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as api from "../api.js";
import { errorMessage, formatResult } from "../format.js";
import { isReadOnly, readOnlyToolRefusal } from "../readonly.js";
import { NAME_PATTERN } from "./routes.js";
import { firstPolicyIssuer } from "./tls.js";

interface CaddyServerSummary {
  listen?: unknown;
  routes?: unknown;
  tls_connection_policies?: unknown;
  automatic_https?: unknown;
}

interface CaddyAutoHttps {
  disable?: unknown;
  skip?: unknown;
}

interface CaddyConfigShape {
  apps?: {
    http?: {
      servers?: unknown;
      http_port?: unknown;
      https_port?: unknown;
    };
    tls?: {
      automation?: {
        policies?: unknown;
      };
    };
  };
}

/**
 * Caddy's own http_port / https_port defaults. `app.httpPort()` / `httpsPort()`
 * (modules/caddyhttp/app.go:813-825 at v2.11.4) substitute these whenever the
 * configured value is 0, so "absent", "0" and "80"/"443" all mean the same thing.
 */
const DEFAULT_HTTP_PORT = 80;
const DEFAULT_HTTPS_PORT = 443;

/** Inclusive listener port range, mirroring `caddy.NetworkAddress{StartPort,EndPort}`. */
interface PortRange {
  start: number;
  end: number;
}

/**
 * Read an app-level `http_port` / `https_port`, mirroring `app.httpPort()`
 * (app.go:813-825): 0 -- and anything that is not a usable port number -- means
 * "use Caddy's default", never "port 0".
 */
function appPort(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535 ? value : fallback;
}

/**
 * The port token of a `host:port` string, mirroring Go's `net.SplitHostPort` as
 * `caddy.SplitNetworkAddress` calls it (listeners.go:378-405 at v2.11.4).
 *
 * Returns undefined for every shape Go reports an error for, because Caddy's
 * recovery path on that error throws the port away (`port = ""`) and re-parses,
 * which lands on port 0 -- so "Go errored" and "no port here" are one answer.
 *
 * That holds for every listen string Caddy will actually load, not for every
 * string: when the recovery re-parse ALSO fails (`a]:80`, say), Caddy returns an
 * error where this returns port 0. Such a config never runs -- `App.Validate`
 * (app.go:392-400 at v2.11.4) refuses any listen address ParseNetworkAddress
 * rejects -- so the difference cannot reach a label for a live server.
 */
function splitPort(hostport: string): string | undefined {
  const i = hostport.lastIndexOf(":");
  if (i < 0) return undefined; // Go: "missing port in address"
  if (hostport.startsWith("[")) {
    // Go expects the FIRST ']' immediately before the LAST ':', and rejects any
    // further bracket after the ones it consumed.
    const end = hostport.indexOf("]");
    if (end < 0 || end + 1 !== i) return undefined;
    if (hostport.slice(1).includes("[") || hostport.slice(end + 1).includes("]")) return undefined;
  } else {
    if (hostport.slice(0, i).includes(":")) return undefined; // Go: "too many colons in address"
    if (hostport.includes("[") || hostport.includes("]")) return undefined;
  }
  return hostport.slice(i + 1);
}

/**
 * The port range one Caddy listen string resolves to, mirroring
 * `caddy.ParseNetworkAddress` (listeners.go:315-374 at v2.11.4). Returns
 * undefined where Caddy returns an error, because
 * `listenersUseAnyPortOtherThan` (server.go:548-551) `continue`s past those
 * entries -- an unparseable listener contributes nothing rather than counting
 * as port 0.
 *
 * Exact for listen strings Caddy will load; a few it refuses parse here anyway:
 * `a]:80` (see splitPort), a unix socket path with bad permission bits, and --
 * on Caddy master, not 2.11.4 -- a range covering all 65536 ports (`:0-65535`)
 * or a port token longer than 11 characters. `App.Validate` (app.go:392-400) rejects every one
 * of them on load, so none can describe a running server.
 *
 * A placeholder in the port or network (`:{env.HTTPS_PORT}`) is the one
 * unparseable shape that DOES load: describeServer handles it separately.
 *
 * Two shapes surprise people, and both used to be read wrong here:
 *   - The network is whatever precedes the FIRST '/', so `tcp/:443` is port 443
 *     while `:443/h3` is network ":443" with no port at all, i.e. port 0. There
 *     is no protocol suffix on a Caddy listen address; protocols live in the
 *     server's separate `listen_protocols` array. Verified against Caddy 2.11.4:
 *     POSTing a server with listen [":443/h3"] answers HTTP 400 {"error":"...
 *     listening on :443/h3:0: listen :443: unknown network :443"} -- network
 *     ":443", host "h3", port 0. Through 2.5.3 this file read it as port 443.
 *   - `unix*` and `fd*` networks carry no port and come back as 0-0
 *     (listeners.go:322-343), which is why a socket-activated `fd/3` listener
 *     (Caddy 2.9.0+) is neither "on the HTTP port" nor "on the HTTPS port".
 */
function parseListenPortRange(entry: string): PortRange | undefined {
  let rest = entry;
  const slash = entry.indexOf("/");
  if (slash >= 0) {
    // SplitNetworkAddress lowercases and trims the network token before its
    // HasPrefix tests, so "FD/3" and " unix//tmp/caddy.sock" resolve the same way.
    const network = entry.slice(0, slash).trim().toLowerCase();
    rest = entry.slice(slash + 1);
    if (network.startsWith("unix") || network.startsWith("fd")) return { start: 0, end: 0 };
  }
  const port = splitPort(rest);
  if (port === undefined || port === "") return { start: 0, end: 0 };
  // strings.Cut(port, "-"): a range is inclusive, and a bare port is its own end.
  const dash = port.indexOf("-");
  const start = parseUint16(dash < 0 ? port : port.slice(0, dash));
  const end = parseUint16(dash < 0 ? port : port.slice(dash + 1));
  if (start === undefined || end === undefined || end < start) return undefined;
  return { start, end };
}

/** `strconv.ParseUint(s, 10, 16)`: digits only, no sign, no separators, <= 65535. */
function parseUint16(s: string): number | undefined {
  if (!/^[0-9]+$/.test(s)) return undefined;
  const n = Number(s);
  return n <= 65535 ? n : undefined;
}

/**
 * Whether a listen string's PORT (or network) is a placeholder, so the port it
 * binds is decided at load time and cannot be read from the stored config.
 *
 * Caddy runs `repl.ReplaceOrErr` over srv.Listen in Provision (app.go:290-296 at
 * v2.11.4), but GET /config returns the raw string. The two halves of the TLS
 * decision see different strings:
 *   - automaticHTTPSPhase1 runs BEFORE that replacement (app.go:200), so its
 *     `listenersUseAnyPortOtherThan` parses the raw `:{env.P}`, fails, and skips
 *     it. parseListenPortRange reproduces that, so the automatic-HTTPS branches
 *     stay exact. Verified against Caddy 2.11.4: listen [":{env.TPORT}"] with
 *     TPORT=38443 and a host matcher served plain HTTP and logged "server is
 *     listening only on the HTTP port", where [":38443"] served TLS.
 *   - app.go:535 decides useTLS per socket from the RESOLVED port. Verified
 *     against 2.11.4: the same placeholder with tls_connection_policies [{}] and
 *     http_port 38080 served plain HTTP at TPORT=38080 and TLS at TPORT=38444,
 *     while GET /config returned [":{env.TPORT}"] both times.
 *
 * A placeholder only in the host (`{env.HOST}:443`, what Caddyfile `bind
 * {env.HOST}` adapts to) leaves the port literal, so it does not count here.
 */
function placeholderInPortOrNetwork(entry: string): boolean {
  if (!entry.includes("{")) return false;
  const slash = entry.indexOf("/");
  if (slash >= 0) {
    const network = entry.slice(0, slash).trim().toLowerCase();
    if (network.includes("{")) return true;
    // unix* / fd* carry no port, so a placeholder in the path or fd number changes nothing here.
    if (network.startsWith("unix") || network.startsWith("fd")) return false;
  }
  const rest = slash >= 0 ? entry.slice(slash + 1) : entry;
  const colon = rest.lastIndexOf(":");
  // No colon at all ("{env.ADDR}") means the whole address, port included, is
  // whatever the placeholder resolves to.
  return colon < 0 || rest.slice(colon + 1).includes("{");
}

/**
 * Whether some TOP-LEVEL route carries a host matcher that qualifies the server
 * for automatic HTTPS. Mirrors autohttps.go:150-167 at v2.11.4: top-level
 * routes only (not routes nested in a subroute handler), `host` matchers only,
 * minus the names listed in `automatic_https.skip`.
 *
 * Caddy runs each name through the replacer first; a stored config can only
 * compare the raw string, so a placeholder host matcher is matched literally
 * against `skip` -- the closest a config reader can get without provisioning.
 */
function qualifyingHosts(routes: unknown[], skip: Set<string>): string[] {
  const hosts: string[] = [];
  for (const route of routes) {
    if (!route || typeof route !== "object") continue;
    const matcherSets = (route as { match?: unknown }).match;
    if (!Array.isArray(matcherSets)) continue;
    for (const set of matcherSets) {
      if (!set || typeof set !== "object") continue;
      const list = (set as { host?: unknown }).host;
      if (!Array.isArray(list)) continue;
      for (const host of list) {
        if (typeof host === "string" && !skip.has(host)) hosts.push(host);
      }
    }
  }
  return hosts;
}

function hasQualifyingHost(routes: unknown[], skip: Set<string>): boolean {
  return qualifyingHosts(routes, skip).length > 0;
}

/** Whether a host name is a Tailscale MagicDNS name (`*.ts.net`, `isTailscaleDomain` in Caddy's autohttps.go). */
function isTailscaleHost(host: string): boolean {
  return host.toLowerCase().endsWith(".ts.net");
}

/**
 * Tailnet IP prefixes: Tailscale allocates from 100.64.0.0/10 (CGNAT) and its
 * IPv6 ULA fd7a:115c:a1e0::/48. Used to spot a listen address that is the
 * tailnet interface, and to warn when a route's private_ranges guard does not
 * cover tailnet peers (caddyserver/caddy#5133: Caddy's PrivateRangesCIDR omits
 * 100.64.0.0/10 and the Tailscale IPv6 prefix).
 */
const TAILNET_V4 = "100.64.0.0/10";
const TAILNET_V6 = "fd7a:115c:a1e0::/48";

/**
 * Whether a listen string binds the tailnet interface. Two shapes count:
 *   - a raw address in Tailscale's CGNAT range (100.64.0.0/10) or its IPv6 ULA
 *     prefix (fd7a:115c:a1e0::/48), e.g. "100.64.0.5:443" / "[fd7a:115c:a1e0::1]:443";
 *   - the caddy-tailscale plugin's network address, e.g. "tailscale/node:443"
 *     (the tool's own `listen` description advertises this spelling), whose
 *     network prefix is "tailscale".
 */
function isTailnetListen(entry: string): boolean {
  const slash = entry.indexOf("/");
  if (slash > 0 && entry.slice(0, slash).toLowerCase() === "tailscale") return true;
  const rest = slash >= 0 ? entry.slice(slash + 1) : entry;
  const host = rest.startsWith("[") ? rest.slice(1, rest.indexOf("]")) : rest.slice(0, rest.lastIndexOf(":"));
  if (!host) return false;
  const lower = host.toLowerCase();
  if (lower.startsWith("fd7a:115c:a1e0:")) return true;
  const m = lower.match(/^(\d+)\.(\d+)\./);
  if (!m) return false;
  const first = Number(m[1]);
  const second = Number(m[2]);
  return first === 100 && second >= 64 && second <= 127;
}

/** Caddy's `private_ranges` shortcut list (internal/ranges.go PrivateRangesCIDR, v2.11.4). */
const CADDY_PRIVATE_RANGES = ["192.168.0.0/16", "172.16.0.0/12", "10.0.0.0/8", "127.0.0.1/8", "fd00::/8", "::1"];

/** Whether a ranges list is (a superset of) Caddy's private_ranges expansion, without any tailnet prefix. */
function isPrivateRangesWithoutTailnet(ranges: unknown[]): boolean {
  const set = new Set(ranges.filter((r): r is string => typeof r === "string"));
  if (!CADDY_PRIVATE_RANGES.every((r) => set.has(r))) return false;
  const hasTailnet = [...set].some((r) => r === TAILNET_V4 || r === TAILNET_V6 || r === "100.64.0.0/10");
  return !hasTailnet;
}

/** Whether a route's matcher sets carry a qualifying `*.ts.net` host (top-level only; recursion is separate). */
function routesHaveTailscaleHost(routes: unknown[]): boolean {
  return routes.some((r) => {
    if (!r || typeof r !== "object") return false;
    const sets = (r as { match?: unknown }).match;
    if (!Array.isArray(sets)) return false;
    const hasHost = sets.some((s) => {
      const hosts = s && typeof s === "object" ? (s as { host?: unknown }).host : undefined;
      return Array.isArray(hosts) && hosts.some((h) => typeof h === "string" && isTailscaleHost(h));
    });
    if (hasHost) return true;
    return nestedRoutes(r).some((nested) => routesHaveTailscaleHost(nested));
  });
}

/**
 * The route arrays held inside a route's `subroute` handlers (Caddyfile `handle`
 * / `handle_path` become `handle: [{ handler: "subroute", routes: [...] }]`).
 * Only `subroute` carries nested routes; other handlers may hold config that
 * looks like one, which this deliberately ignores.
 */
function nestedRoutes(route: unknown): unknown[][] {
  if (!route || typeof route !== "object") return [];
  const handle = (route as { handle?: unknown }).handle;
  if (!Array.isArray(handle)) return [];
  const out: unknown[][] = [];
  for (const h of handle) {
    if (h && typeof h === "object" && (h as { handler?: unknown }).handler === "subroute") {
      const inner = (h as { routes?: unknown }).routes;
      if (Array.isArray(inner)) out.push(inner);
    }
  }
  return out;
}

/**
 * Routes whose remote_ip/client_ip guard uses the private_ranges expansion
 * (which does NOT include 100.64.0.0/10, caddy#5133) on a server that serves
 * the tailnet -- either a tailnet listen address or a *.ts.net host. Such a
 * guard quietly rejects tailnet peers as non-private. Recurses into `subroute`
 * handlers (Caddyfile `handle` blocks). Returns one string per offending route,
 * numbered by its 0-based `routes[]` index (nested routes as `route 0/subroute 0`)
 * -- the same index caddy_list_routes prints as "Route N" and the config path
 * `routes/N` uses.
 */
function privateRangesTailnetWarnings(routes: unknown[], listen: unknown[]): string[] {
  const tailnetFacing =
    listen.some((e) => typeof e === "string" && isTailnetListen(e)) || routesHaveTailscaleHost(routes);
  if (!tailnetFacing) return [];
  const out: string[] = [];
  const scan = (routeList: unknown[], prefix: string): void => {
    routeList.forEach((r, i) => {
      if (!r || typeof r !== "object") return;
      const label = `${prefix}${i}`;
      const sets = (r as { match?: unknown }).match;
      if (Array.isArray(sets)) {
        for (const s of sets) {
          if (!s || typeof s !== "object") continue;
          for (const key of ["remote_ip", "client_ip"] as const) {
            const m = (s as Record<string, unknown>)[key];
            const ranges = m && typeof m === "object" ? (m as { ranges?: unknown }).ranges : undefined;
            if (Array.isArray(ranges) && isPrivateRangesWithoutTailnet(ranges)) {
              out.push(`route ${label} uses ${key} private_ranges, which omits the tailnet prefix ${TAILNET_V4}`);
            }
          }
        }
      }
      for (const nested of nestedRoutes(r)) scan(nested, `${label}/subroute `);
    });
  };
  scan(routes, "");
  return out;
}

/**
 * Structured companion to describeServer: the same facts as typed fields, so a
 * host can consume caddy_status / caddy_list_servers via structuredContent
 * instead of re-parsing the one-line text. `tls` is computeTlsLabel's string,
 * Tailscale suffix included -- the same label describeServer prints.
 */
interface ServerSummary {
  routes: number;
  listen: string[];
  tls: string;
  tailscaleHost: boolean;
  tailnetListen: boolean;
}

function summarizeServer(
  rawValue: unknown,
  httpPort: number = DEFAULT_HTTP_PORT,
  httpsPort: number = DEFAULT_HTTPS_PORT,
): ServerSummary {
  const raw: CaddyServerSummary =
    rawValue !== null && typeof rawValue === "object" && !Array.isArray(rawValue)
      ? (rawValue as CaddyServerSummary)
      : {};
  const listen: string[] = Array.isArray(raw.listen) ? raw.listen.map(String) : [];
  const routes: unknown[] = Array.isArray(raw.routes) ? raw.routes : [];
  const skip = new Set<string>(
    Array.isArray((raw.automatic_https as CaddyAutoHttps | undefined)?.skip)
      ? ((raw.automatic_https as CaddyAutoHttps).skip as unknown[]).filter((s): s is string => typeof s === "string")
      : [],
  );
  const tailscaleHost = qualifyingHosts(routes, skip).some(isTailscaleHost);
  return {
    routes: routes.length,
    listen,
    tls: computeTlsLabel(rawValue, httpPort, httpsPort, tailscaleHost),
    tailscaleHost,
    tailnetListen: listen.some(isTailnetListen),
  };
}

/**
 * Whether a TLS label describes a server that actually serves TLS: a plain
 * `enabled` (policies, or no socket on the HTTP port), the `mixed` arm (TLS on
 * the non-HTTP listeners), and both `auto (HTTPS...)` arms. The `off` and
 * `n/a` labels, `enabled (no listener gets TLS: ...)` (policies configured but
 * every socket on the HTTP port), and `unknown (placeholder in listen; ...)`
 * either say no TLS is served or do not say, so they get no Tailscale note.
 */
const TLS_LABEL_SERVES_TLS = /^(enabled(?! \(no listener gets TLS)|mixed|auto \(HTTPS)/;

function describeServer(
  rawValue: unknown,
  httpPort: number = DEFAULT_HTTP_PORT,
  httpsPort: number = DEFAULT_HTTPS_PORT,
): string {
  const s = summarizeServer(rawValue, httpPort, httpsPort);
  // Only append the suffix when a listener actually is the tailnet interface;
  // leave every other line byte-identical to before (tests pin these strings).
  const tailnet = s.listen.filter(isTailnetListen);
  const listenStr =
    (s.listen.length > 0 ? s.listen.join(", ") : "none") +
    (tailnet.length > 0 ? ` (tailnet interface: ${tailnet.join(", ")})` : "");
  return `${s.routes} route(s), listen: ${listenStr}, TLS: ${s.tls}`;
}

/**
 * The TLS label for a stored server config.
 *
 * The TLS label is the stored-config form of Caddy's own decision, not a
 * listen-port guess. Through 2.5.3 this tested the listen strings for ":443",
 * which mislabeled every server whose TLS comes from a host matcher on some
 * other port. Verified against Caddy 2.11.4: a server on 127.0.0.1:30238 with a
 * host matcher and NO tls_connection_policies served TLS 1.3 and answered plain
 * HTTP with 400 "Client sent an HTTP request to an HTTPS server", while the old
 * heuristic reported "TLS: off (HTTP only)". Socket-activated `fd/N` listeners
 * hit the same path (they parse to port 0), and were the symptom that surfaced
 * it -- but the common victim is an ordinary `example.com:8443` site.
 *
 * Branch order mirrors autohttps.go:119-231 with app.go:535:
 *   0. No listen addresses -> no sockets, so no TLS claim at all ("n/a").
 *   1. `tls_connection_policies: []` -> TLS OFF. Caddy compares the slice against
 *      nil (autohttps.go:138 and :230) and JSON `[]` unmarshals to a non-nil
 *      empty slice, so an empty array BLOCKS the policy Caddy would otherwise add
 *      and leaves `len(srv.TLSConnPolicies) > 0` false at app.go:535. Verified
 *      against Caddy 2.11.4: a server with `[]`, a host matcher and a non-443
 *      port served plain HTTP 200, failed the TLS handshake, and logged "HTTP/2
 *      skipped because it requires TLS". 2.5.2-2.5.3 asserted the opposite here.
 *   2. Policies present and non-empty -> TLS is configured outright. A
 *      present-but-non-array value is a malformed config we cannot interpret;
 *      keep the "something is configured here" reading rather than call it off.
 *      But app.go:535 decides PER SOCKET, so "configured" is not "served": a
 *      server whose every listener is http_port gets useTLS false everywhere
 *      and serves plain HTTP however many policies are written out, and one
 *      that binds http_port alongside other ports is plain HTTP on that socket
 *      and TLS on the rest. Both get their own label (see perListener below).
 *   3. `automatic_https.disable` -> autohttps.go:119-121 skips the server, so a
 *      `:443` listener really does serve plain HTTP.
 *   4. No listener on a port other than http_port -> autohttps.go:125-132
 *      disables automatic HTTPS for the server.
 *   5. No listener on a port other than https_port -> autohttps.go:138-145 adds
 *      a policy without needing one to be written out.
 *   6. A qualifying top-level host matcher -> autohttps.go:230-231 adds one.
 *   7. Otherwise autohttps.go:185-187 bails: no domains, no policy, no TLS.
 *
 * None of this shows up in GET /config: Caddy adds those policies in memory
 * while provisioning, so a reader of the stored config has to redo the rule.
 *
 * A placeholder in a listen PORT splits the two halves: branches 3-7 read the
 * raw string exactly as Caddy does, but the per-socket step does not, so every
 * label that goes through perListener becomes "unknown (placeholder in listen;
 * ...)". See placeholderInPortOrNetwork.
 *
 * The Tailscale suffix: when `tailscaleHost` is true and the label says the server
 * serves TLS, the label is suffixed with the Tailscale certificate-manager
 * note -- the suffix lives HERE rather than in describeServer so it also
 * reaches caddy_status / caddy_list_servers `structuredContent.servers[].tls`,
 * which carries the same label string.
 */
function computeTlsLabel(
  rawValue: unknown,
  httpPort: number = DEFAULT_HTTP_PORT,
  httpsPort: number = DEFAULT_HTTPS_PORT,
  tailscaleHost = false,
): string {
  // The config body is whatever the admin API returned, not a validated shape --
  // a malformed entry ("srv0": null, or a string) must render, not throw.
  const raw: CaddyServerSummary =
    rawValue !== null && typeof rawValue === "object" && !Array.isArray(rawValue)
      ? (rawValue as CaddyServerSummary)
      : {};
  const listen: unknown[] = Array.isArray(raw.listen) ? raw.listen : [];
  const routes: unknown[] = Array.isArray(raw.routes) ? raw.routes : [];

  const ranges: PortRange[] = [];
  for (const entry of listen) {
    if (typeof entry !== "string") continue;
    const range = parseListenPortRange(entry);
    if (range) ranges.push(range);
  }
  /** `Server.listenersUseAnyPortOtherThan` (server.go:545-558) verbatim, including its answer of `false` for an empty listen array. */
  const usesAnyPortOtherThan = (port: number) => ranges.some((r) => port > r.end || port < r.start);
  /** The complement: app.go:535 decides useTLS per socket, so a server that also binds http_port is two things at once. */
  const bindsPort = (port: number) => ranges.some((r) => r.start <= port && port <= r.end);

  const autoHttps: CaddyAutoHttps =
    raw.automatic_https !== null && typeof raw.automatic_https === "object" && !Array.isArray(raw.automatic_https)
      ? (raw.automatic_https as CaddyAutoHttps)
      : {};
  const skip = new Set<string>(
    Array.isArray(autoHttps.skip) ? autoHttps.skip.filter((s): s is string => typeof s === "string") : [],
  );

  /**
   * Every socket this server opens is the HTTP port, so app.go:535 leaves
   * useTLS false on ALL of them and the policies are provisioned but never
   * wrapped around a listener.
   *
   * Deliberately NOT `!usesAnyPortOtherThan(httpPort)`: that is Caddy's
   * `listenersUseAnyPortOtherThan` (server.go:547-556), which asks whether
   * http_port falls OUTSIDE each range, so a range STRADDLING it -- `:80-443`
   * -- answers false while app.go:535's portOffset loop still serves TLS on
   * every socket but the first. `ranges.length > 0` keeps an absent or empty
   * `listen` out of this arm as well: there are no listeners at all there.
   */
  const allSocketsOnHttpPort = (port: number) =>
    ranges.length > 0 && ranges.every((r) => r.start === port && r.end === port);

  // A server that binds http_port AND something else serves plain HTTP on the
  // one and TLS on the others (app.go:535 excludes the http_port socket even
  // when a policy exists). Naming a single state for it would be wrong in one
  // direction or the other, so say it is both -- and when http_port is the ONLY
  // thing it binds, say that no listener gets TLS at all rather than "enabled".
  // Only the policies-present branch can reach that arm: everything below it
  // sits behind `usesAnyPortOtherThan(httpPort)`, which is false whenever every
  // socket is http_port, so branch 4 ("off (HTTP only)") claims those first.
  //
  // A placeholder port (see placeholderInPortOrNetwork) is resolved before
  // app.go:535 runs, so which socket lands on http_port is unknowable here:
  // whatever the literal listeners say, name the label as unknown per listener.
  const portPlaceholder = listen.some((e) => typeof e === "string" && placeholderInPortOrNetwork(e));
  const perListener = (label: string) =>
    portPlaceholder
      ? `unknown (placeholder in listen; ${label} except on a listener that resolves to the HTTP port)`
      : allSocketsOnHttpPort(httpPort)
        ? "enabled (no listener gets TLS: all are on the HTTP port)"
        : bindsPort(httpPort)
          ? "mixed (TLS on non-HTTP listeners only)"
          : label;

  // http_port === https_port is not refused by Caddy (app.go httpPort()/httpsPort()
  // just return the configured values). Branch 4 then claims every listener on
  // that shared port before branch 5 can, matching autohttps.go, which tests
  // http_port first; app.go:535 likewise denies TLS on it even with policies.
  const tlsPolicies = raw.tls_connection_policies;
  let tls: string;
  if (listen.length === 0) {
    // No listen addresses means no sockets at all -- see the `listen: none` note below.
    tls = "n/a (no listeners)";
  } else if (Array.isArray(tlsPolicies) && tlsPolicies.length === 0) {
    tls = "off (empty tls_connection_policies)";
  } else if (tlsPolicies) {
    tls = perListener("enabled");
  } else if (autoHttps.disable === true) {
    tls = "off (automatic HTTPS disabled)";
  } else if (!usesAnyPortOtherThan(httpPort)) {
    // Exact even with a placeholder port: automaticHTTPSPhase1 reads the raw
    // string, cannot parse it, and skips it, so no policy is ever added.
    tls = portPlaceholder ? "off (HTTP only: automatic HTTPS skips a placeholder listen port)" : "off (HTTP only)";
  } else if (!usesAnyPortOtherThan(httpsPort)) {
    tls = perListener("auto (HTTPS)");
  } else if (hasQualifyingHost(routes, skip)) {
    tls = perListener("auto (HTTPS: host matchers on a non-HTTP port)");
  } else {
    tls = "off (no host matchers)";
  }

  // An absent or empty `listen` binds NOTHING: the JSON http app has no default
  // listen address. Server.Listen is a plain `json:"listen,omitempty"` slice
  // (modules/caddyhttp/server.go), nothing in Provision fills it in, and Start
  // opens one listener per entry (app.go:509 at v2.11.4), so zero entries is zero
  // sockets. (The Caddyfile adapter always writes listen out, which is why this
  // only shows up in hand-written JSON.) Verified against Caddy 2.11.4: a server
  // with routes but no listen loaded, logged "server running" with no address,
  // and nothing answered on :80, :443, :2015 or :8080.
  //
  // B1: a *.ts.net host is not ACME-managed. Caddy's autohttps puts tailscale
  // names in their own policy carrying the tls.get_certificate.tailscale manager
  // (autohttps.go:788-803, v2.11.4), fetched at handshake time -- so say so
  // rather than implying ACME. Only when TLS is actually served: the plain
  // `enabled`, `mixed` and both `auto (HTTPS...)` arms -- whatever the port or
  // a placeholder -- and not the `off` / `n/a` arms or the all-on-HTTP-port
  // `enabled (no listener gets TLS: ...)` one (on `:8443` with no host matcher
  // Caddy serves plain HTTP, so there is no certificate to explain).
  if (tailscaleHost && TLS_LABEL_SERVES_TLS.test(tls)) {
    tls += " -- includes a *.ts.net host: TLS via Caddy's Tailscale certificate manager, NOT ACME";
  }
  return tls;
}

/** Default max_lines for caddy_metrics. Prometheus output on busy servers can be megabytes; 500 lines is enough to skim. */
export const METRICS_DEFAULT_MAX_LINES = 500;

/**
 * Hard upper bound for caddy_metrics `max_lines`. The tool exists because the
 * raw body can be megabytes; without a ceiling an agent asking for 1,000,000
 * lines would pull the whole body into context.
 */
export const METRICS_MAX_LINES_CAP = 10000;

/**
 * Extract the metric name from a Prometheus exposition line.
 * Returns undefined for blank lines or unrecognizable comments (e.g. `# arbitrary comment`).
 *
 * Handled forms:
 *   - `# HELP metric_name help text`
 *   - `# TYPE metric_name counter`
 *   - `metric_name{label="v"} 1.0`
 *   - `metric_name 1.0`
 */
function metricNameFromLine(line: string): string | undefined {
  const trimmed = line.trimStart();
  if (trimmed === "") return undefined;
  if (trimmed.startsWith("#")) {
    const m = trimmed.match(/^#\s+(?:HELP|TYPE)\s+([A-Za-z_:][A-Za-z0-9_:]*)/);
    return m ? m[1] : undefined;
  }
  const m = trimmed.match(/^([A-Za-z_:][A-Za-z0-9_:]*)/);
  return m ? m[1] : undefined;
}

/**
 * The metrics body as text. Caddy's /metrics is Prometheus text, which the api
 * layer hands over as a string; but a proxy or a metrics module that answers in
 * JSON arrives parsed, and String() of that renders "[object Object]" -- a
 * success carrying no data. Render any non-string body as its JSON instead.
 * Shared by the caddy_metrics tool and the caddy://metrics resource.
 */
export function metricsBodyText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data === undefined) return "";
  return JSON.stringify(data, null, 2);
}

/**
 * Apply the optional substring filter and max_lines truncation to raw Prometheus exposition text.
 *
 * Filter rule: a line is kept if the metric name on that line contains the filter substring.
 * Both `# HELP` / `# TYPE` comment lines and sample lines are matched on their metric name, so any
 * retained metric keeps its descriptive comments alongside its samples. Lines with no parseable
 * metric name (blank lines, free-form `#` comments) are dropped when filtering.
 *
 * Truncation: if the resulting line count exceeds `maxLines`, output is cut at `maxLines` and a
 * trailing `# [truncated, N lines omitted; max_lines=M -- use filter or raise max_lines]` comment
 * is appended, where N is the number of lines cut and M is `maxLines`. If the input contained a
 * `# EOF` end-of-file marker that would have been dropped by the cut, it is re-appended after the
 * truncation comment so strict downstream parsers still see a terminated stream.
 */
export function applyMetricsControls(raw: string, filter: string | undefined, maxLines: number): string {
  const lines = raw.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  let filtered: string[];
  if (filter && filter.length > 0) {
    filtered = lines.filter((line) => {
      // Preserve the Prometheus end-of-file marker so strict downstream parsers don't break.
      // Use trim() (not trimStart()) so CRLF inputs and stray trailing whitespace still match.
      if (line.trim() === "# EOF") return true;
      const name = metricNameFromLine(line);
      return name?.includes(filter) ?? false;
    });
  } else {
    filtered = lines;
  }

  if (filtered.length <= maxLines) return filtered.join("\n");

  const dropped = filtered.length - maxLines;
  const kept = filtered.slice(0, maxLines);
  kept.push(`# [truncated, ${dropped} lines omitted; max_lines=${maxLines} -- use filter or raise max_lines]`);
  // If the input had a `# EOF` marker and it landed in the dropped tail, re-emit it so the
  // output remains a well-formed Prometheus exposition. The filter path above already keeps
  // EOF unconditionally; only the unfiltered/truncated case can lose it.
  const keptHasEof = kept.some((l) => l.trim() === "# EOF");
  if (!keptHasEof && filtered.slice(maxLines).some((l) => l.trim() === "# EOF")) {
    kept.push("# EOF");
  }
  return kept.join("\n");
}

/**
 * Whether a metrics body carries nothing but blank lines and `# EOF` markers.
 * An OpenMetrics body ends in `# EOF`, which the filter keeps unconditionally,
 * so a filter that matched nothing leaves exactly that line behind.
 */
function isEmptyExposition(text: string): boolean {
  return text.split("\n").every((line) => {
    const t = line.trim();
    return t === "" || t === "# EOF";
  });
}

/**
 * The ACME email line for caddy_status, read strictly from
 * `policies[0].issuers[0].email` -- the one issuer `caddy_tls set_email` writes, walked
 * by the same helper -- so the line never reports an email set_email would not update.
 *
 * When that issuer has none but some other issuer does, say so rather than print
 * nothing: silence read as "no ACME email anywhere" on a config that has one.
 */
function acmeEmailLine(policies: unknown): string | undefined {
  const walk = firstPolicyIssuer(policies);
  if (walk.ok && typeof walk.issuer.email === "string") return `ACME email: ${walk.issuer.email}`;
  const elsewhere =
    Array.isArray(policies) &&
    policies.some(
      (p) =>
        isRecord(p) &&
        Array.isArray(p.issuers) &&
        p.issuers.some((i) => isRecord(i) && typeof i.email === "string" && i.email !== ""),
    );
  return elsewhere
    ? "ACME email: not on policies[0].issuers[0], but another issuer sets one (see caddy_tls status)"
    : undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** One parsed X.509 certificate for caddy_pki's structuredContent. */
interface PkiCertificateInfo {
  subject: string;
  notAfter: string;
}

/**
 * Every `-----BEGIN CERTIFICATE-----...-----END CERTIFICATE-----` block in a
 * string, in order. Non-greedy so consecutive blocks stay separate; a body
 * with zero or one block is fine.
 */
const PEM_CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/**
 * Parse PEM certificate blocks into `{ subject, notAfter }` entries for
 * caddy_pki's structuredContent, using node:crypto's X509Certificate (no
 * dependency). `validTo` comes back as a Go-style date string ("Dec 29 ..."),
 * so convert it to ISO-8601 when Date can read it and fall back to the raw
 * string otherwise. A block X509Certificate cannot parse (truncated, garbage)
 * is skipped rather than thrown -- the formatted text still carries it.
 */
function parsePemCertificates(pem: string): PkiCertificateInfo[] {
  const out: PkiCertificateInfo[] = [];
  for (const block of pem.match(PEM_CERT_BLOCK) ?? []) {
    try {
      const cert = new X509Certificate(block);
      const parsed = new Date(cert.validTo);
      const notAfter = Number.isNaN(parsed.getTime()) ? cert.validTo : parsed.toISOString();
      out.push({ subject: cert.subject, notAfter });
    } catch {
      // Skip a block that fails to parse (or has an unreadable date); the raw
      // text output still shows it verbatim.
    }
  }
  return out;
}

/**
 * Metric name of the per-upstream health gauge, registered by Caddy's
 * reverse_proxy handler (modules/caddyhttp/reverseproxy/metrics.go) and
 * refreshed every 10s while the handler is provisioned. The only place Caddy
 * exposes active/passive upstream health; /reverse_proxy/upstreams itself has
 * just address, num_requests and fails.
 */
const UPSTREAM_HEALTH_METRIC = "caddy_reverse_proxy_upstreams_healthy";

/**
 * Undo Prometheus text-format escaping inside a quoted label value: `\\` -> `\`,
 * `\"` -> `"`, `\n` -> newline. Any other backslash pair is kept verbatim so a
 * non-standard escape loses nothing.
 */
function unescapePromLabel(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      out += "\\";
      break;
    }
    if (next === "\\") out += "\\";
    else if (next === '"') out += '"';
    else if (next === "n") out += "\n";
    else out += "\\" + next;
    i++;
  }
  return out;
}

/**
 * Parse one Prometheus label set (the text between `{` and `}`) into name ->
 * decoded value. Returns undefined for a malformed set (a missing `=`, an
 * unterminated quote). Blank space and commas between labels are skipped.
 */
function parsePromLabelSet(inner: string): Record<string, string> | undefined {
  const labels: Record<string, string> = {};
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && (inner[i] === " " || inner[i] === ",")) i++;
    if (i >= inner.length) break;
    const nameStart = i;
    while (i < inner.length && /[A-Za-z0-9_]/.test(inner[i])) i++;
    const name = inner.slice(nameStart, i);
    if (name === "" || inner[i] !== "=" || inner[i + 1] !== '"') return undefined;
    i += 2;
    let value = "";
    let closed = false;
    while (i < inner.length) {
      const ch = inner[i];
      if (ch === "\\") {
        value += ch + (inner[i + 1] ?? "");
        i += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        i++;
        break;
      }
      value += ch;
      i++;
    }
    if (!closed) return undefined;
    labels[name] = unescapePromLabel(value);
  }
  return labels;
}

/**
 * Extract address -> healthy from a Prometheus exposition body, reading only
 * the `caddy_reverse_proxy_upstreams_healthy{upstream="<dial>"}` gauge samples.
 * A sample value of 1 is healthy; 0 is unhealthy; any other finite number is
 * read as value > 0 (the gauge is 0/1 in practice, and the first matching
 * sample for an address wins). Comment lines (`# HELP`, `# TYPE`) and any
 * other metric are ignored; an optional trailing timestamp is ignored too.
 *
 * Deliberately NOT the caddy_metrics filter helpers: those exist to keep or
 * drop display lines, not to parse sample values.
 */
function parseUpstreamHealth(text: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const prefix = `${UPSTREAM_HEALTH_METRIC}{`;
    if (!line.startsWith(prefix)) continue;
    // Find the closing brace, skipping over quoted label values (a value could
    // in principle hold a '}' or a '}' escaped as part of a dial address).
    let close = -1;
    let inQuotes = false;
    for (let i = prefix.length; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === "\\") i++;
        else if (ch === '"') inQuotes = false;
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === "}") {
        close = i;
        break;
      }
    }
    if (close < 0) continue;
    const labels = parsePromLabelSet(line.slice(prefix.length, close));
    if (!labels) continue;
    const keys = Object.keys(labels);
    // The gauge carries exactly one label, `upstream`.
    if (keys.length !== 1 || keys[0] !== "upstream") continue;
    const rest = line
      .slice(close + 1)
      .trim()
      .split(/\s+/);
    const value = Number(rest[0]);
    if (!Number.isFinite(value)) continue;
    out.set(labels.upstream, value > 0);
  }
  return out;
}

export function registerOperationalTools(server: McpServer) {
  server.registerTool(
    "caddy_status",
    {
      title: "Caddy status",
      description:
        "Check Caddy connectivity and get a config summary: servers, routes, listen addresses, and TLS status.",
      inputSchema: {},
      outputSchema: {
        servers: z.array(
          z.object({
            name: z.string(),
            routes: z.number(),
            listen: z.array(z.string()),
            tls: z.string(),
            tailscaleHost: z.boolean(),
            tailnetListen: z.boolean(),
          }),
        ),
        acmeEmail: z.string().optional(),
        warnings: z.array(z.string()),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const res = await api.configGet<CaddyConfigShape>();
      if (!res.ok) return formatResult(res);

      const config = res.data ?? {};
      const httpAppRaw: unknown = config.apps?.http;
      const httpApp = isRecord(httpAppRaw) ? httpAppRaw : undefined;
      const rawServers = httpApp?.servers;
      // Object.keys on a string or array would list character / index "servers".
      const servers: Record<string, unknown> = isRecord(rawServers) ? rawServers : {};
      const serverNames = Object.keys(servers);

      // This tool already holds the whole config, so it can feed describeServer
      // the app's real http_port / https_port. Both change which listeners count
      // as plain-HTTP and which get an automatic TLS policy (autohttps.go:125-145).
      const httpPort = appPort(httpApp?.http_port, DEFAULT_HTTP_PORT);
      const httpsPort = appPort(httpApp?.https_port, DEFAULT_HTTPS_PORT);

      const lines: string[] = ["Caddy is running", ""];
      const summaries: Array<{
        name: string;
        routes: number;
        listen: string[];
        tls: string;
        tailscaleHost: boolean;
        tailnetListen: boolean;
      }> = [];
      const warnings: string[] = [];

      if (rawServers !== undefined && rawServers !== null && !isRecord(rawServers)) {
        lines.push(
          `apps/http/servers is not an object (got ${Array.isArray(rawServers) ? "array" : typeof rawServers})`,
        );
      } else if (serverNames.length === 0) {
        lines.push("No HTTP servers configured");
      } else {
        for (const name of serverNames) {
          const summary = summarizeServer(servers[name], httpPort, httpsPort);
          summaries.push({ name, ...summary });
          lines.push(`Server "${name}": ${describeServer(servers[name], httpPort, httpsPort)}`);
          const srvRaw = servers[name];
          if (srvRaw && typeof srvRaw === "object" && !Array.isArray(srvRaw)) {
            const s = srvRaw as { routes?: unknown; listen?: unknown };
            const warns = privateRangesTailnetWarnings(
              Array.isArray(s.routes) ? s.routes : [],
              Array.isArray(s.listen) ? s.listen : [],
            );
            for (const w of warns) {
              warnings.push(`${name}: ${w}`);
              lines.push(`  Note (${name}): ${w}`);
            }
          }
        }
      }

      const emailLine = acmeEmailLine(config.apps?.tls?.automation?.policies);
      if (emailLine) lines.push(`\n${emailLine}`);
      const policies = config.apps?.tls?.automation?.policies;
      const walk = firstPolicyIssuer(policies);
      const emailValue = walk.ok && typeof walk.issuer.email === "string" ? walk.issuer.email : undefined;

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: {
          servers: summaries,
          ...(emailValue !== undefined ? { acmeEmail: emailValue } : {}),
          warnings,
        },
      };
    },
  );

  server.registerTool(
    "caddy_list_servers",
    {
      title: "List servers",
      description:
        "List all configured HTTP servers with their names, listen addresses, route counts, and TLS status. Use this to discover server names before calling route tools. " +
        "The TLS label assumes Caddy's default http_port 80 and https_port 443: on a config that sets a custom apps/http http_port or https_port it can be wrong, so use caddy_status, which reads them, for an accurate label.",
      inputSchema: {},
      outputSchema: {
        servers: z.array(
          z.object({
            name: z.string(),
            routes: z.number(),
            listen: z.array(z.string()),
            tls: z.string(),
            tailscaleHost: z.boolean(),
            tailnetListen: z.boolean(),
          }),
        ),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const res = await api.configGet<unknown>("apps/http/servers");
      // A config-less Caddy has no `apps` key at all, so this read fails the path
      // walk rather than returning an empty object: 2.11.4 answers HTTP 400
      // {"error":"invalid traversal path at: config/apps/http"}. Surfacing that raw
      // made the tool whose entire job is "tell me what servers exist" answer a
      // fresh instance with a Go internal error instead of the obvious truth.
      //
      // The path is a fixed literal, so every way this walk can fail -- missing
      // apps, http, or servers -- means the same thing and only that thing: no HTTP
      // servers are configured. That makes the friendly answer honest here rather
      // than a guess. caddy_status already reports it this way for the same state.
      if (api.isMissingConfigPath(res)) {
        return {
          content: [{ type: "text" as const, text: "No HTTP servers configured" }],
          structuredContent: { servers: [] },
        };
      }
      if (!res.ok) return formatResult(res);

      const rawServers = res.data;
      if (rawServers !== undefined && rawServers !== null && !isRecord(rawServers)) {
        // Object.keys on a string or array would list character / index "servers".
        const got = Array.isArray(rawServers) ? "array" : typeof rawServers;
        return {
          content: [{ type: "text" as const, text: `apps/http/servers is not an object (got ${got})` }],
          structuredContent: { servers: [] },
        };
      }
      const servers: Record<string, unknown> = isRecord(rawServers) ? rawServers : {};
      const names = Object.keys(servers);
      if (names.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No HTTP servers configured" }],
          structuredContent: { servers: [] },
        };
      }

      // Deliberately still reading "apps/http/servers" and taking describeServer's
      // 80/443 defaults, rather than widening the read to "apps/http" to pick up a
      // custom http_port / https_port. The isMissingConfigPath contract above rests
      // on this path being a fixed literal whose every failure means "no HTTP
      // servers"; "apps/http" would succeed with no servers key and break that.
      // The cost is that a server on a non-default http_port/https_port can carry
      // the wrong TLS label here -- caddy_status reads the whole config and gets it
      // right, so the accurate answer is one tool call away.
      const lines = names.map((name) => `  ${name}: ${describeServer(servers[name])}`);
      const summaries = names.map((name) => ({ name, ...summarizeServer(servers[name]) }));
      return {
        content: [{ type: "text" as const, text: `HTTP Servers:\n${lines.join("\n")}` }],
        structuredContent: { servers: summaries },
      };
    },
  );

  server.registerTool(
    "caddy_upstreams",
    {
      title: "Proxy upstreams",
      description:
        "Caddy's /reverse_proxy/upstreams array (address, num_requests, fails), returned verbatim. " +
        "On Caddy 2.11.2+ it is not the configured upstream list. Dynamic-upstream backends stay listed about 1 h " +
        "(up to ~65 min) after the dynamic source last returned them, even after a config change removes them, " +
        "so an address may appear that no current config references. A backend with requests in flight can appear " +
        "twice when its resolved address differs from the entry's text (dynamic upstreams, tcp/ or unix// dials, " +
        "placeholder dials). That extra copy always shows fails 0 and repeats num_requests, so do not sum " +
        "num_requests across entries. " +
        "Set health=true to also read Caddy's /metrics and correlate the " +
        'caddy_reverse_proxy_upstreams_healthy{upstream="..."} gauge (1 = healthy, 0 = unhealthy; refreshed every ' +
        "10s; only present when metrics are enabled and a reverse_proxy handler is configured) -- an upstream with " +
        "no sample reports null ('unknown') in structuredContent.",
      inputSchema: {
        health: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "When true, in addition to the /reverse_proxy/upstreams array, read Caddy's /metrics and correlate the " +
              'caddy_reverse_proxy_upstreams_healthy{upstream="..."} gauge (1 = healthy, 0 = unhealthy; refreshed every ' +
              "10s; only present when metrics are enabled and a reverse_proxy handler is configured). " +
              "An upstream with no sample reports null ('unknown').",
          ),
      },
      outputSchema: {
        upstreams: z.array(
          z.object({
            address: z.string(),
            num_requests: z.number(),
            fails: z.number(),
            healthy: z.boolean().nullable(),
          }),
        ),
        healthAvailable: z.boolean(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ health }) => {
      const res = await api.getUpstreams();
      if (!res.ok) return formatResult(res);
      const entries = Array.isArray(res.data) ? res.data : [];
      const base = entries.map((e: any) => ({
        address: String(e?.address ?? ""),
        num_requests: Number(e?.num_requests ?? 0),
        fails: Number(e?.fails ?? 0),
      }));

      // health=false/absent: keep the existing fetch (getUpstreams only) and the
      // existing text byte-identical. The schema still demands `healthy` and
      // `healthAvailable`, so the structured copy carries null / false.
      if (!health) {
        const upstreams = base.map((u) => ({ ...u, healthy: null }));
        return { ...formatResult(res), structuredContent: { upstreams, healthAvailable: false } };
      }

      // health=true: /reverse_proxy/upstreams has no health field; the gauge in
      // /metrics (modules/caddyhttp/reverseproxy/metrics.go) is the only source.
      const metricsRes = await api.getMetrics();
      if (!metricsRes.ok) {
        // A metrics failure must not sink the upstream list that already
        // succeeded: degrade to `healthy: null` plus a note in the second block.
        const upstreams = base.map((u) => ({ ...u, healthy: null }));
        return {
          content: [
            ...formatResult(res).content,
            {
              type: "text" as const,
              text: `Health unavailable: ${errorMessage(metricsRes)}`,
            },
          ],
          structuredContent: { upstreams, healthAvailable: false },
        };
      }

      const healthByAddress = parseUpstreamHealth(metricsBodyText(metricsRes.data));
      const upstreams = base.map((u) => {
        const mapped = healthByAddress.get(u.address);
        return { ...u, healthy: mapped === undefined ? null : mapped };
      });

      // Every entry gets a line, in the upstreams order, with unknown named
      // explicitly rather than omitted -- silence read as "healthy" is the
      // failure mode this exists to prevent.
      const healthLines = upstreams.map((u) => {
        const label = u.healthy === null ? "unknown" : u.healthy ? "healthy" : "unhealthy";
        return `  ${u.address}: ${label}`;
      });
      const note =
        healthByAddress.size === 0
          ? "\nNo caddy_reverse_proxy_upstreams_healthy samples found in /metrics (metrics may be disabled, or no reverse_proxy handler is configured)."
          : "";
      return {
        content: [
          ...formatResult(res).content,
          {
            type: "text" as const,
            text: `Health (caddy_reverse_proxy_upstreams_healthy):\n${healthLines.join("\n")}${note}`,
          },
        ],
        structuredContent: { upstreams, healthAvailable: true },
      };
    },
  );

  server.registerTool(
    "caddy_pki",
    {
      title: "PKI certificate authority",
      description:
        "Get PKI certificate authority info or the CA certificate chain. " +
        "Note: reading the default CA 'local' (GET /pki/ca/local) provisions it if it has not been created yet, " +
        "so a first read can write the CA's root certificate to storage -- the read is not entirely side-effect free. " +
        "structuredContent carries the parsed certificate list (subject + notAfter) alongside the raw text.",
      inputSchema: {
        ca: z
          .string()
          // Same rule as server names and @ids: a CA id is a key under
          // apps/pki/certificate_authorities, so a dotted id is legitimate, while an
          // all-dot one would be a traversal segment in /pki/ca/<id>.
          .regex(NAME_PATTERN)
          .optional()
          .default("local")
          .describe("CA ID (default: 'local')"),
        certificates: z.boolean().optional().default(false).describe("If true, return the full CA certificate chain"),
      },
      outputSchema: {
        ca: z.string(),
        name: z.string().optional(),
        rootCommonName: z.string().optional(),
        intermediateCommonName: z.string().optional(),
        certificates: z.array(z.object({ subject: z.string(), notAfter: z.string() })),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ ca, certificates }) => {
      const res = certificates ? await api.getPkiCertificates(ca) : await api.getPki(ca);
      // Error responses stay plain formatResult: they are isError, and the SDK
      // skips outputSchema validation for those (no structuredContent needed).
      if (!res.ok) return formatResult(res);

      if (certificates) {
        // GET /pki/ca/<id>/certificates sends application/pem-certificate-chain
        // (intermediate chain, then root) as one PEM string.
        const certificatesParsed = typeof res.data === "string" ? parsePemCertificates(res.data) : [];
        return { ...formatResult(res), structuredContent: { ca, certificates: certificatesParsed } };
      }

      // GET /pki/ca/<id> returns { id, name, root_common_name,
      // intermediate_common_name, root_certificate, intermediate_certificate }
      // (caddypki/adminapi.go, v2.11.4). Parse defensively: a non-object body
      // answers with just the CA id and an empty list.
      const data = isRecord(res.data) ? res.data : {};
      const rootPem = typeof data.root_certificate === "string" ? data.root_certificate : "";
      const intermediatePem = typeof data.intermediate_certificate === "string" ? data.intermediate_certificate : "";
      const structuredContent: {
        ca: string;
        name?: string;
        rootCommonName?: string;
        intermediateCommonName?: string;
        certificates: PkiCertificateInfo[];
      } = {
        ca,
        certificates: [...parsePemCertificates(rootPem), ...parsePemCertificates(intermediatePem)],
      };
      // Optional fields go in only when Caddy actually returned a string.
      if (typeof data.name === "string") structuredContent.name = data.name;
      if (typeof data.root_common_name === "string") structuredContent.rootCommonName = data.root_common_name;
      if (typeof data.intermediate_common_name === "string") {
        structuredContent.intermediateCommonName = data.intermediate_common_name;
      }
      return { ...formatResult(res), structuredContent };
    },
  );

  server.registerTool(
    "caddy_metrics",
    {
      title: "Prometheus metrics",
      description:
        "Get Prometheus metrics from Caddy. Shows request counts, durations, TLS handshake stats, active connections, and more. " +
        "Output can be megabytes on busy servers -- use `filter` to keep only metrics whose name contains a substring " +
        "(e.g. 'http_requests' or 'tls'); HELP/TYPE comment lines for retained metrics are kept. " +
        "Filter-mode drops blank lines and free-form '# comment' lines, keeping only '# HELP'/'# TYPE' lines for matching metrics; the '# EOF' end-of-file marker is always preserved. " +
        "Use `max_lines` to cap the response (default 500); a trailing comment reports how many lines were dropped.",
      inputSchema: {
        filter: z
          .string()
          .optional()
          .describe(
            "Substring to match against metric names. Keeps sample lines whose metric name contains this substring, " +
              "plus their `# HELP` and `# TYPE` comment lines. Empty/absent = no filtering. " +
              "Label values are NOT matched -- use a Prometheus-aware client for label filtering.",
          ),
        max_lines: z
          .number()
          .int()
          .positive()
          .max(METRICS_MAX_LINES_CAP)
          .optional()
          .describe(
            `Maximum number of output lines (default 500, hard cap ${METRICS_MAX_LINES_CAP}). Excess lines are dropped and a summary is appended.`,
          ),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ filter, max_lines }) => {
      const res = await api.getMetrics();
      if (!res.ok) return formatResult(res);

      const raw = metricsBodyText(res.data);
      // An empty body and a filter that matched nothing used to both answer a
      // bare "OK", which reads as success with nothing to say. Name which one.
      // "Empty" ignores `# EOF` lines: an OpenMetrics body that carries only the
      // terminator has no metrics in it, and a filter that matched nothing keeps
      // exactly that terminator, which used to come back as a bare "# EOF".
      if (isEmptyExposition(raw)) {
        return { content: [{ type: "text" as const, text: "Caddy returned an empty metrics body" }] };
      }
      const limit = max_lines ?? METRICS_DEFAULT_MAX_LINES;
      const text = applyMetricsControls(raw, filter, limit);
      if (isEmptyExposition(text)) {
        return { content: [{ type: "text" as const, text: `No metrics matched filter ${JSON.stringify(filter)}` }] };
      }
      return { content: [{ type: "text" as const, text }] };
    },
  );

  server.registerTool(
    "caddy_stop",
    {
      title: "Stop Caddy",
      description: "Gracefully shut down the Caddy server. Requires confirm=true to prevent accidental shutdown.",
      inputSchema: { confirm: z.boolean().describe("Must be true to confirm shutdown") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ confirm }) => {
      if (isReadOnly()) {
        return readOnlyToolRefusal("caddy_stop", "It shuts Caddy down.");
      }
      if (!confirm) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Error: confirm must be true to shut down Caddy" }],
        };
      }
      return formatResult(await api.stop());
    },
  );
}
