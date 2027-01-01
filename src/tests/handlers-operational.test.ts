import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResponse } from "../api.js";

// Mock the api module — all tests control responses via these mocks.
//
// Every REQUEST function is a vi.fn(); `isMissingConfigPath` deliberately is not.
// It is a pure predicate over a response body, not I/O, so a stub would mean these
// tests assert against a second copy of the marker matching instead of the one
// production runs -- and the two could drift without anything failing. Take the
// real implementation via importOriginal.
//
// The mock is WHOLESALE, so any export added to src/api.ts must be added here too:
// an omission surfaces as "No <name> export is defined on the ../api.js mock" from
// every test that touches the module, not as a targeted failure.
vi.mock("../api.js", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("../api.js");
  return {
    configGet: vi.fn(),
    configPost: vi.fn(),
    configPut: vi.fn(),
    configPatch: vi.fn(),
    configDelete: vi.fn(),
    loadConfig: vi.fn(),
    adapt: vi.fn(),
    stop: vi.fn(),
    getUpstreams: vi.fn(),
    getPki: vi.fn(),
    getPkiCertificates: vi.fn(),
    configByIdGet: vi.fn(),
    configByIdSet: vi.fn(),
    configByIdDelete: vi.fn(),
    getMetrics: vi.fn(),
    isMissingConfigPath: actual.isMissingConfigPath,
    // Same reasoning: the root predicate is what decides whether a write or a
    // delete takes the whole-config branch, and a stub here would let the
    // handler tests pass against a spelling the production predicate misses.
    isRootConfigPath: actual.isRootConfigPath,
    // Pure ETag parsing for caddy_config_by_id's resolution step: real, like the two above.
    idObjectPath: actual.idObjectPath,
    // Pure env read (the admin URL the config handlers echo into their admin
    // notes): real, so a note names exactly the URL requests would go to.
    getBaseUrl: actual.getBaseUrl,
  };
});

// Pin the two variables that decide where these tests reach. Exported in a developer
// shell, CADDY_MCP_SNAPSHOT_DIR would have every snapshot-taking test here write
// and prune a real directory (src/snapshots.ts is not mocked), and CADDY_ADMIN_URL
// is echoed into the admin-note text the config handlers build.
// Top-level beforeEach, not beforeAll: it runs before every nested hook, so a
// describe that sets one deliberately still wins, and one that restores the
// ambient value in its own afterEach is re-pinned before the next test.
const AMBIENT_ENV = {
  CADDY_ADMIN_URL: process.env.CADDY_ADMIN_URL,
  CADDY_MCP_SNAPSHOT_DIR: process.env.CADDY_MCP_SNAPSHOT_DIR,
  CADDY_MCP_READONLY: process.env.CADDY_MCP_READONLY,
};

beforeEach(() => {
  delete process.env.CADDY_ADMIN_URL;
  delete process.env.CADDY_MCP_SNAPSHOT_DIR;
  delete process.env.CADDY_MCP_READONLY;
});

afterAll(() => {
  for (const [name, value] of Object.entries(AMBIENT_ENV)) {
    if (value !== undefined) process.env[name] = value;
    else delete process.env[name];
  }
});

function ok<T>(data?: T): ApiResponse<T> {
  return { ok: true, status: 200, data };
}

function err(status: number, error: string): ApiResponse {
  return { ok: false, status, error };
}

/** Extract the handler function for a named tool from the mock server */
function getToolHandler(mockServer: { registerTool: ReturnType<typeof vi.fn> }, toolName: string) {
  const call = mockServer.registerTool.mock.calls.find((c: any[]) => c[0] === toolName);
  if (!call) throw new Error(`Tool "${toolName}" not found in mock server`);
  // registerTool(name, config, handler): handler is the third argument.
  return call[2] as (...args: any[]) => Promise<any>;
}

/** The registered config object (`{ title, description, inputSchema, annotations }`) for a named tool. */
function getToolConfig(mockServer: { registerTool: ReturnType<typeof vi.fn> }, toolName: string): Record<string, any> {
  const call = mockServer.registerTool.mock.calls.find((c: any[]) => c[0] === toolName);
  if (!call) throw new Error(`Tool "${toolName}" not found in mock server`);
  return call[1];
}

describe("tool handler behavior", () => {
  let api: any;

  beforeEach(async () => {
    api = await import("../api.js");
  });

  // resetAllMocks, not clearAllMocks: clearing forgets calls but keeps every
  // mockResolvedValue / mockImplementation, so a test that forgot to set up a
  // mock passed (or failed) on whatever an earlier test left wired in.
  // Resetting drops implementations too, so each test sees only what it sets.
  afterEach(() => {
    vi.resetAllMocks();
  });

  // ─── caddy_reverse_proxy ──────────────────────────────────────────────

  describe("caddy_upstreams", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerOperationalTools } = await import("../tools/operational.js");
      registerOperationalTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_upstreams");
    });

    it("returns upstream health from the api", async () => {
      api.getUpstreams.mockResolvedValue(ok([{ address: "localhost:3000", num_requests: 2, fails: 0 }]));

      const result = await handler({});

      expect(api.getUpstreams).toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("localhost:3000");
    });

    it("surfaces a failure as a tool error", async () => {
      api.getUpstreams.mockResolvedValue(err(500, "upstream probe failed"));

      const result = await handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("upstream probe failed");
    });

    const healthyMetrics = [
      "# HELP caddy_reverse_proxy_upstreams_healthy Upstream health",
      "# TYPE caddy_reverse_proxy_upstreams_healthy gauge",
      'caddy_reverse_proxy_upstreams_healthy{upstream="localhost:3000"} 1',
      'caddy_reverse_proxy_upstreams_healthy{upstream="localhost:3001"} 0',
      'caddy_reverse_proxy_upstreams_healthy{upstream="10.0.0.9:8080"} 1 1700000000000',
    ].join("\n");

    it("health=false keeps the raw text and does not read metrics", async () => {
      api.getUpstreams.mockResolvedValue(ok([{ address: "localhost:3000", num_requests: 2, fails: 0 }]));

      const result = await handler({ health: false });

      expect(api.getMetrics).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
      // Single text block, byte-identical to formatResult of the upstreams array.
      expect(result.content).toHaveLength(1);
      expect(JSON.parse(result.content[0].text)).toEqual([{ address: "localhost:3000", num_requests: 2, fails: 0 }]);
      expect(result.structuredContent).toEqual({
        upstreams: [{ address: "localhost:3000", num_requests: 2, fails: 0, healthy: null }],
        healthAvailable: false,
      });
    });

    it("health=true correlates the gauge: healthy, unhealthy, unknown per address", async () => {
      api.getUpstreams.mockResolvedValue(
        ok([
          { address: "localhost:3000", num_requests: 2, fails: 0 },
          { address: "localhost:3001", num_requests: 5, fails: 3 },
          { address: "localhost:3999", num_requests: 0, fails: 0 },
        ]),
      );
      api.getMetrics.mockResolvedValue(ok(healthyMetrics));

      const result = await handler({ health: true });

      expect(result.isError).toBeFalsy();
      // content[0] is still the raw upstreams array.
      expect(result.content[0].text).toContain("localhost:3000");
      expect(result.content).toHaveLength(2);
      const healthText = result.content[1].text as string;
      expect(healthText).toContain("Health (caddy_reverse_proxy_upstreams_healthy):");
      expect(healthText).toContain("localhost:3000: healthy");
      expect(healthText).toContain("localhost:3001: unhealthy");
      expect(healthText).toContain("localhost:3999: unknown");
      expect(result.structuredContent).toEqual({
        upstreams: [
          { address: "localhost:3000", num_requests: 2, fails: 0, healthy: true },
          { address: "localhost:3001", num_requests: 5, fails: 3, healthy: false },
          { address: "localhost:3999", num_requests: 0, fails: 0, healthy: null },
        ],
        healthAvailable: true,
      });
    });

    it('decodes Prometheus label escapes (\\\\ and \\") in the upstream label', async () => {
      // The dial can hold a backslash or a quote only via escaping in the exposition:
      //   runtime label value  unix//tmp/q"uote.sock  <-> exposition  upstream="unix//tmp/q\"uote.sock"
      //   runtime label value  unix//tmp/c\caddy.sock <-> exposition  upstream="unix//tmp/c\\caddy.sock"
      const metrics = [
        'caddy_reverse_proxy_upstreams_healthy{upstream="unix//tmp/q\\"uote.sock"} 0',
        'caddy_reverse_proxy_upstreams_healthy{upstream="unix//tmp/c\\\\caddy.sock"} 1',
      ].join("\n");
      api.getUpstreams.mockResolvedValue(
        ok([
          { address: 'unix//tmp/q"uote.sock', num_requests: 1, fails: 0 },
          { address: "unix//tmp/c\\caddy.sock", num_requests: 1, fails: 0 },
        ]),
      );
      api.getMetrics.mockResolvedValue(ok(metrics));

      const result = await handler({ health: true });

      expect(result.structuredContent.upstreams[0].healthy).toBe(false);
      expect(result.structuredContent.upstreams[1].healthy).toBe(true);
    });

    it("degrades when metrics cannot be read: upstreams still returned, healthAvailable false", async () => {
      api.getUpstreams.mockResolvedValue(ok([{ address: "localhost:3000", num_requests: 2, fails: 0 }]));
      api.getMetrics.mockResolvedValue(err(500, "metrics exploded"));

      const result = await handler({ health: true });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("localhost:3000");
      expect(result.content[1].text).toBe("Health unavailable: metrics exploded");
      expect(result.structuredContent).toEqual({
        upstreams: [{ address: "localhost:3000", num_requests: 2, fails: 0, healthy: null }],
        healthAvailable: false,
      });
    });

    it("reports no samples when the gauge is absent (metrics enabled, no reverse_proxy)", async () => {
      api.getUpstreams.mockResolvedValue(ok([{ address: "localhost:3000", num_requests: 2, fails: 0 }]));
      api.getMetrics.mockResolvedValue(ok("go_goroutines 23\n# EOF\n"));

      const result = await handler({ health: true });

      expect(result.isError).toBeFalsy();
      const healthText = result.content[1].text as string;
      expect(healthText).toContain("localhost:3000: unknown");
      expect(healthText).toContain("No caddy_reverse_proxy_upstreams_healthy samples found");
      expect(result.structuredContent).toEqual({
        upstreams: [{ address: "localhost:3000", num_requests: 2, fails: 0, healthy: null }],
        healthAvailable: true,
      });
    });

    it("skips malformed metric lines and keeps the healthy:null mapping for addresses with no valid sample", async () => {
      // Each malformed line is dropped by parseUpstreamHealth (unterminated
      // quote, missing '=', non-numeric sample, extra label), so 3000 and 3001
      // stay unknown while the valid 3002 sample maps to true.
      const metrics = [
        'caddy_reverse_proxy_upstreams_healthy{upstream="broken} 1',
        "caddy_reverse_proxy_upstreams_healthy{upstream 1}",
        'caddy_reverse_proxy_upstreams_healthy{upstream="localhost:3000"} abc',
        'caddy_reverse_proxy_upstreams_healthy{upstream="localhost:3001",extra="x"} 1',
        'caddy_reverse_proxy_upstreams_healthy{upstream="localhost:3002"} 1',
      ].join("\n");
      api.getUpstreams.mockResolvedValue(
        ok([
          { address: "localhost:3000", num_requests: 1, fails: 0 },
          { address: "localhost:3001", num_requests: 1, fails: 0 },
          { address: "localhost:3002", num_requests: 1, fails: 0 },
        ]),
      );
      api.getMetrics.mockResolvedValue(ok(metrics));

      const result = await handler({ health: true });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        upstreams: [
          { address: "localhost:3000", num_requests: 1, fails: 0, healthy: null },
          { address: "localhost:3001", num_requests: 1, fails: 0, healthy: null },
          { address: "localhost:3002", num_requests: 1, fails: 0, healthy: true },
        ],
        healthAvailable: true,
      });
    });
  });

  describe("caddy_status", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerOperationalTools } = await import("../tools/operational.js");
      registerOperationalTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_status");
    });

    it("does not misclassify port 4430 as HTTPS", async () => {
      // Port 4430 is not https_port, so Caddy adds no policy for the port alone
      // (autohttps.go:138-145). With routes: [] there is no host matcher either,
      // so autohttps.go:185-187 bails and the server really does serve plain
      // HTTP -- it is "off (no host matchers)", NOT "off (HTTP only)": nothing
      // here listens on http_port. The pre-2.5.4 label got the right verdict for
      // the wrong reason, by testing the listen string for ":443".
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: { srv0: { listen: [":4430"], routes: [] } },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("TLS: off (no host matchers)");
      expect(result.content[0].text).not.toContain("auto (HTTPS)");
    });

    it("reads `:443/h3` as Caddy does -- network ':443', no port -- not as port 443", async () => {
      // There is no protocol suffix on a Caddy listen address; protocols live in
      // the server's separate `listen_protocols` array. SplitNetworkAddress cuts
      // at the FIRST '/' (listeners.go:378-386), so ":443/h3" parses as network
      // ":443" with host "h3" and no port, i.e. port 0 -- a config Caddy could
      // never actually bind. Verified against Caddy 2.11.4: loading it answers
      // HTTP 400 {"error":"... listening on :443/h3:0: listen :443: unknown
      // network :443"}. Through 2.5.3 this file asserted "auto (HTTPS)" here on
      // the strength of a ":443" substring that Caddy never reads as a port.
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: { srv0: { listen: [":443/h3"], routes: [] } },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("TLS: off (no host matchers)");
      expect(result.content[0].text).not.toContain("auto (HTTPS)");
    });

    it("recognizes a network prefix on the HTTPS port (`tcp/:443`)", async () => {
      // The real prefix form: network before the first '/', address after it.
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: { srv0: { listen: ["tcp/:443"], routes: [] } },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("TLS: auto (HTTPS)");
    });

    it("recognizes port 443 on a bound address (e.g. `127.0.0.1:443`)", async () => {
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: { srv0: { listen: ["127.0.0.1:443"], routes: [] } },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("auto (HTTPS)");
    });

    it("shows enabled when tls_connection_policies present", async () => {
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: { srv0: { listen: [":443"], routes: [], tls_connection_policies: [{}] } },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("TLS: enabled");
    });

    it.each([
      [":443"],
      [":80"],
      [":8443"],
    ])("an EMPTY tls_connection_policies turns TLS OFF, whatever the port (%s)", async (port) => {
      // Not the same as an absent key, which is what 2.5.2-2.5.3 assumed.
      // Caddy compares the slice against nil (autohttps.go:138 and :230) and
      // JSON `[]` unmarshals to a non-nil EMPTY slice, so an empty array blocks
      // the policy Caddy would otherwise add and leaves `len(TLSConnPolicies) > 0`
      // false at app.go:535. Verified against Caddy 2.11.4: a server with `[]`,
      // a host matcher and a non-443 port served plain HTTP 200, failed the TLS
      // handshake, and logged "HTTP/2 skipped because it requires TLS".
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                srv0: {
                  listen: [port],
                  routes: [{ match: [{ host: ["example.com"] }] }],
                  tls_connection_policies: [],
                },
              },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("TLS: off (empty tls_connection_policies)");
      expect(result.content[0].text).not.toContain("TLS: enabled");
      expect(result.content[0].text).not.toContain("auto (HTTPS)");
    });

    it("keeps the 'enabled' reading for a present-but-non-array tls_connection_policies", async () => {
      // Deliberately NOT folded into the empty-array case: a non-array value is
      // a malformed config we cannot interpret, and "something is configured
      // here" is the safer summary than silently calling it off. Pinned so a
      // future tightening of the empty-array fix is a deliberate change.
      //
      // The listener here is :80 only, so the qualifier below is the whole
      // label: asserting the bare "TLS: enabled" would pass on the qualified
      // string too and pin nothing.
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: { srv0: { listen: [":80"], routes: [], tls_connection_policies: { alpn: ["h2"] } } },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("TLS: enabled (no listener gets TLS: all are on the HTTP port)");
    });

    it("says policies on an http_port-only server reach no listener", async () => {
      // The realistic shape the malformed-value case above cannot cover: a
      // non-empty ARRAY of policies on a server that only binds http_port.
      // app.go:535 is `len(TLSConnPolicies) > 0 && port != app.httpPort()`, so
      // useTLS is false on every socket and Caddy serves plain HTTP -- the
      // policy is provisioned and never wrapped around a listener. A flat
      // "enabled" tells the operator a certificate is in effect when no TLS
      // handshake is ever offered.
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                srv0: {
                  listen: [":80"],
                  routes: [{ match: [{ host: ["example.com"] }] }],
                  tls_connection_policies: [{}],
                },
              },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("TLS: enabled (no listener gets TLS: all are on the HTTP port)");
    });

    it("applies the same reading to a custom http_port", async () => {
      // http_port 8080 moves the exclusion with it (app.go:813-817), so :8080
      // is the socket app.go:535 denies TLS to and :80 is now just another port.
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              http_port: 8080,
              servers: { srv0: { listen: [":8080"], routes: [], tls_connection_policies: [{}] } },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("TLS: enabled (no listener gets TLS: all are on the HTTP port)");
    });

    // ─── TLS label == Caddy's own automatic-HTTPS rule ────────────────────
    //
    // Caddy decides TLS in autohttps.go:119-231 and app.go:535, and adds the
    // resulting connection policies IN MEMORY during provisioning -- GET /config
    // never shows them. So the only honest label is a replay of that rule over
    // the stored config. Through 2.5.3 this was a ":443" substring test, which
    // reported "TLS: off (HTTP only)" for servers that were serving TLS 1.3 and
    // refusing plain HTTP (verified live against Caddy 2.11.4).
    describe("TLS label mirrors Caddy's automatic-HTTPS rule", () => {
      const statusFor = async (config: unknown) => {
        api.configGet.mockResolvedValue(ok(config));
        return (await handler({})).content[0].text as string;
      };
      const withServers = (servers: unknown, appExtras: Record<string, unknown> = {}) => ({
        apps: { http: { ...appExtras, servers } },
      });
      const hostRoutes = [{ match: [{ host: ["example.com"] }], handle: [] }];

      it.each([
        ["fd/3"],
        ["fdgram/3"],
        ["unix//tmp/caddy.sock"],
      ])("labels a socket-activated / unix listener with a host matcher as auto (%s)", async (addr) => {
        // fd* and unix* networks carry no port at all (listeners.go:322-343),
        // so they are neither http_port nor https_port and land on the host-matcher
        // branch. Verified against Caddy 2.11.4: an "fd/3" server with a host
        // matcher and no tls_connection_policies served TLS 1.3 over HTTP/2 and
        // answered plain HTTP with 400 "Client sent an HTTP request to an HTTPS
        // server", while 2.5.3 labelled it "off (HTTP only)".
        const text = await statusFor(withServers({ srv0: { listen: [addr], routes: hostRoutes } }));
        expect(text).toContain("TLS: auto (HTTPS: host matchers on a non-HTTP port)");
      });

      it("labels an ordinary example.com:8443 site as auto, not HTTP-only", async () => {
        // The common victim, not the exotic one: `example.com:8443 { ... }` adapts
        // to listen [":8443"] plus a host matcher and NO tls_connection_policies
        // (httptype.go:838-839, 978-985 skip the explicit policy), and Caddy serves
        // it over TLS.
        const text = await statusFor(withServers({ srv0: { listen: [":8443"], routes: hostRoutes } }));
        expect(text).toContain("TLS: auto (HTTPS: host matchers on a non-HTTP port)");
        expect(text).not.toContain("off (HTTP only)");
      });

      it("labels the same port with no host matcher as off", async () => {
        // autohttps.go:185-187: no qualifying domains and no policies -> continue.
        const text = await statusFor(withServers({ srv0: { listen: [":8443"], routes: [] } }));
        expect(text).toContain("TLS: off (no host matchers)");
      });

      it("ignores host matchers nested below a top-level route", async () => {
        // autohttps.go:150-152 walks srv.Routes and their own MatcherSets only;
        // a host matcher inside a subroute handler never reaches the domain set.
        const nested = [{ handle: [{ handler: "subroute", routes: hostRoutes }] }];
        const text = await statusFor(withServers({ srv0: { listen: [":8443"], routes: nested } }));
        expect(text).toContain("TLS: off (no host matchers)");
      });

      it("ignores a host matcher listed in automatic_https.skip", async () => {
        // autohttps.go:163-165 drops skipped names from the domain set, which can
        // empty it out and take the server back down the no-TLS path.
        const text = await statusFor(
          withServers({
            srv0: { listen: [":8443"], routes: hostRoutes, automatic_https: { skip: ["example.com"] } },
          }),
        );
        expect(text).toContain("TLS: off (no host matchers)");
      });

      it("reports automatic_https.disable as off even on :443", async () => {
        // autohttps.go:119-121 skips the server outright, so the policy that would
        // otherwise be added for an https_port listener never appears and the
        // server serves plain HTTP. The old heuristic said "auto (HTTPS)".
        const text = await statusFor(
          withServers({ srv0: { listen: [":443"], routes: hostRoutes, automatic_https: { disable: true } } }),
        );
        expect(text).toContain("TLS: off (automatic HTTPS disabled)");
        expect(text).not.toContain("auto (HTTPS)");
      });

      it("treats a port RANGE spanning http_port as HTTP-only", async () => {
        // listenersUseAnyPortOtherThan tests the whole inclusive range
        // (server.go:548-556), so [":80-443"] does NOT use any port other than 80
        // and autohttps.go:125-132 disables automatic HTTPS for the server. A naive
        // per-port loop would call this one HTTPS.
        const text = await statusFor(withServers({ srv0: { listen: [":80-443"], routes: hostRoutes } }));
        expect(text).toContain("TLS: off (HTTP only)");
        expect(text).not.toContain("auto (HTTPS)");
      });

      it("calls a server that binds BOTH http_port and another port mixed", async () => {
        // app.go:535 decides useTLS per socket: `len(TLSConnPolicies) > 0 && port
        // != app.httpPort()`. So listen [":80", ":8443"] with a host matcher is
        // plain HTTP on 80 and TLS on 8443 at the same time -- one flat verdict
        // would be wrong in one direction or the other.
        const text = await statusFor(withServers({ srv0: { listen: [":80", ":8443"], routes: hostRoutes } }));
        expect(text).toContain("TLS: mixed (TLS on non-HTTP listeners only)");
      });

      it("calls explicit policies on http_port PLUS another port mixed, not enabled", async () => {
        // A hand-written `listen: [":80", ":443"]` carrying its own
        // tls_connection_policies is the common shape with no host matcher to
        // fall back on -- and it reaches the label by the policies branch, not
        // the host-matcher one the test above covers. app.go:535 still decides
        // per socket, so :80 serves plain HTTP however many policies exist.
        const text = await statusFor(
          withServers({ srv0: { listen: [":80", ":443"], routes: [], tls_connection_policies: [{}] } }),
        );
        expect(text).toContain("TLS: mixed (TLS on non-HTTP listeners only)");
        expect(text).not.toContain("TLS: enabled");
      });

      it("calls an auto-HTTPS server that also binds http_port mixed", async () => {
        // The third perListener call site, the auto-HTTPS branch. Deliberately
        // synthetic: to reach that branch AND bind http_port, every range has to
        // contain https_port while one also spans http_port. A range spanning
        // :80 on its own takes the earlier "off (HTTP only)" branch, because
        // listenersUseAnyPortOtherThan tests the whole inclusive range
        // (server.go:547-556) -- so [":80-443"] alone cannot get here, and the
        // second [":443"] listener is what makes usesAnyPortOtherThan(80) true.
        const text = await statusFor(withServers({ srv0: { listen: [":80-443", ":443"], routes: [] } }));
        expect(text).toContain("TLS: mixed (TLS on non-HTTP listeners only)");
        expect(text).not.toContain("TLS: auto (HTTPS)");
      });

      it("calls a range STRADDLING http_port mixed, not enabled", async () => {
        // The trap in reading Caddy's helper as "all listeners are on the HTTP
        // port": listenersUseAnyPortOtherThan asks whether http_port falls
        // OUTSIDE each range, so [":80-443"] answers false -- yet app.go:535's
        // portOffset loop gives useTLS=false for :80 alone and true for the
        // other 363 sockets. TLS really is served here, just not on :80.
        const text = await statusFor(
          withServers({ srv0: { listen: [":80-443"], routes: [], tls_connection_policies: [{}] } }),
        );
        expect(text).toContain("TLS: mixed (TLS on non-HTTP listeners only)");
        expect(text).not.toContain("all are on the HTTP port");
      });

      it("reads a bracketed IPv6 listen address", async () => {
        // Caddy's own adapter emits this: `https://example.com { bind [::1] }`
        // adapts to listen ["[::1]:443"]. splitPort mirrors net.SplitHostPort --
        // the FIRST ']' must sit immediately before the LAST ':' -- and getting
        // that wrong drops the address to port 0, which reads as
        // "off (no host matchers)" for a plainly HTTPS server.
        const text = await statusFor(withServers({ srv0: { listen: ["[::1]:443"], routes: [] } }));
        expect(text).toContain("TLS: auto (HTTPS)");
        expect(text).not.toContain("off (no host matchers)");
      });

      it("reads a bracketed IPv6 address on a non-HTTP port", async () => {
        // `example.com:8443 { bind [::1] }` adapts to exactly this shape.
        const text = await statusFor(withServers({ srv0: { listen: ["[::1]:8443"], routes: hostRoutes } }));
        expect(text).toContain("TLS: auto (HTTPS: host matchers on a non-HTTP port)");
      });

      it.each([
        [":70000"],
        [":443-80"],
        ["[::1]:70000"],
      ])("treats an unparseable listener as no listener at all (%s)", async (addr) => {
        // Caddy rejects each of these in ParseNetworkAddress -- the port bound
        // is strconv.ParseUint(s, 10, 16) and a range must not run backwards
        // (listeners.go:344-367) -- and listenersUseAnyPortOtherThan `continue`s
        // past the error (server.go:548-551) rather than counting it as port 0.
        // With nothing left it returns false for the empty set (server.go:557),
        // which autohttps.go:125-132 reads as "no port other than http_port" and
        // disables automatic HTTPS. So the honest label is HTTP-only, NOT the
        // "off (no host matchers)" a port-0 fallback would produce. (App.Validate,
        // app.go:392-400, refuses these on load, so this is a reading of a config
        // Caddy will not run -- unlike a placeholder port, tested below.)
        const text = await statusFor(withServers({ srv0: { listen: [addr], routes: [] } }));
        expect(text).toContain("TLS: off (HTTP only)");
        expect(text).not.toContain("placeholder");
        expect(text).not.toContain("off (no host matchers)");
      });

      it("labels a placeholder-only listen port HTTP-only, as Caddy's raw-string auto-HTTPS pass does", async () => {
        // automaticHTTPSPhase1 runs (app.go:200) BEFORE Provision replaces the
        // placeholders in srv.Listen (app.go:290-296), so it cannot parse
        // ":{env.HTTPS_PORT}" and skips it. Verified against Caddy 2.11.4: listen
        // [":{env.TPORT}"] with TPORT=38443 and a host matcher served plain HTTP
        // and logged "listening only on the HTTP port"; [":38443"] served TLS.
        const text = await statusFor(withServers({ srv0: { listen: [":{env.HTTPS_PORT}"], routes: hostRoutes } }));
        expect(text).toContain("TLS: off (HTTP only: automatic HTTPS skips a placeholder listen port)");
      });

      it("says per-listener TLS is unknown when policies meet a placeholder port", async () => {
        // app.go:535 decides useTLS from the RESOLVED port. Verified against
        // 2.11.4 with policies [{}] and http_port 38080: TPORT=38080 served plain
        // HTTP and TPORT=38444 served TLS, while GET /config showed the same raw
        // [":{env.TPORT}"] both times -- so the stored config cannot say which.
        const text = await statusFor(
          withServers({ srv0: { listen: [":{env.TPORT}"], routes: [], tls_connection_policies: [{}] } }),
        );
        expect(text).toContain(
          "TLS: unknown (placeholder in listen; enabled except on a listener that resolves to the HTTP port)",
        );
      });

      it.each([
        [[":443", ":{env.EXTRA_PORT}"], "auto (HTTPS)"],
        [["{env.ADDR}"], "auto (HTTPS: host matchers on a non-HTTP port)"],
        [["tcp/:{env.P}", ":8443"], "auto (HTTPS: host matchers on a non-HTTP port)"],
      ])("marks an automatic-HTTPS label unknown per listener with a placeholder port (%j)", async (listen, label) => {
        // The automatic decision itself is exact (raw strings, as Caddy reads
        // them); only which socket ends up on http_port is not.
        const text = await statusFor(withServers({ srv0: { listen, routes: hostRoutes } }));
        expect(text).toContain(
          `TLS: unknown (placeholder in listen; ${label} except on a listener that resolves to the HTTP port)`,
        );
      });

      it("keeps the exact label when the placeholder is only in the host", async () => {
        // Caddyfile `bind {env.HOST}` adapts to "{env.HOST}:443": the port is
        // literal, so both halves of the decision read it the same way.
        const text = await statusFor(withServers({ srv0: { listen: ["{env.HOST}:443"], routes: [] } }));
        expect(text).toContain("TLS: auto (HTTPS)");
        expect(text).not.toContain("placeholder");
      });

      it.each([
        ["an empty listen array", { listen: [], routes: hostRoutes }],
        ["no listen key", { routes: hostRoutes }],
      ])("says a server with %s binds nothing and makes no TLS claim", async (_name, srv) => {
        // The JSON http app has no default listen address: Start opens one
        // listener per entry (app.go:509), so zero entries is zero sockets.
        // Verified against 2.11.4: such a server logged "server running" with no
        // address and nothing answered on :80, :443, :2015 or :8080.
        const text = await statusFor(withServers({ srv0: srv }));
        expect(text).toContain('Server "srv0": 1 route(s), listen: none, TLS: n/a (no listeners)');
        expect(text).not.toContain("default");
      });

      it("honours a non-default http_port / https_port from the app config", async () => {
        // app.httpPort()/httpsPort() (app.go:813-825) are what autohttps.go compares
        // against, so with http_port 8080 / https_port 8443 the roles of :80 and
        // :443 are gone: :8080 is the plain-HTTP port and :8443 is the auto-TLS one.
        const text = await statusFor(
          withServers(
            {
              plain: { listen: [":8080"], routes: hostRoutes },
              secure: { listen: [":8443"], routes: [] },
              eighty: { listen: [":80"], routes: [] },
            },
            { http_port: 8080, https_port: 8443 },
          ),
        );
        expect(text).toContain('Server "plain": 1 route(s), listen: :8080, TLS: off (HTTP only)');
        expect(text).toContain('Server "secure": 0 route(s), listen: :8443, TLS: auto (HTTPS)');
        // :80 is now just another port: no host matcher, so nothing enables TLS.
        expect(text).toContain('Server "eighty": 0 route(s), listen: :80, TLS: off (no host matchers)');
      });

      it("falls back to 80/443 when http_port / https_port are 0 or absent", async () => {
        // app.httpPort() substitutes the default for a configured 0, so a literal
        // 0 must not be read as "port 0".
        const text = await statusFor(
          withServers({ srv0: { listen: [":443"], routes: [] } }, { http_port: 0, https_port: 0 }),
        );
        expect(text).toContain("TLS: auto (HTTPS)");
      });
    });

    it("shows ACME email when present at policies[0].issuers[0].email", async () => {
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: { servers: {} },
            tls: {
              automation: {
                policies: [{ issuers: [{ module: "acme", email: "ops@example.com" }] }],
              },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("ACME email: ops@example.com");
    });

    it("points at caddy_tls status when [0][0] has no email but a later policy/issuer does", async () => {
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: { servers: {} },
            tls: {
              automation: {
                policies: [
                  // [0][0] has no email; [0][1] and [1][0] do.
                  { issuers: [{ module: "acme" }, { module: "acme", email: "second@example.com" }] },
                  { issuers: [{ module: "acme", email: "other-policy@example.com" }] },
                ],
              },
            },
          },
        }),
      );

      const result = await handler({});
      const text = result.content[0].text;
      // Still never prints an address set_email would not update ([0][0] is
      // what it writes), but no longer reads as "no ACME email anywhere".
      expect(text).toContain(
        "ACME email: not on policies[0].issuers[0], but another issuer sets one (see caddy_tls status)",
      );
      expect(text).not.toContain("second@example.com");
      expect(text).not.toContain("other-policy@example.com");
    });

    it("finds an email on a later POLICY when policies[0] has none", async () => {
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            tls: {
              automation: {
                policies: [
                  { issuers: [{ module: "internal" }] },
                  { subjects: ["example.com"], issuers: [{ module: "acme", email: "ops@example.com" }] },
                ],
              },
            },
          },
        }),
      );

      const text = (await handler({})).content[0].text;
      expect(text).toContain("ACME email: not on policies[0].issuers[0]");
      expect(text).not.toContain("ops@example.com");
    });

    it("prints no ACME email line when no issuer has one", async () => {
      api.configGet.mockResolvedValue(
        ok({ apps: { tls: { automation: { policies: [{ issuers: [{ module: "acme" }] }, { issuers: [] }] } } } }),
      );

      expect((await handler({})).content[0].text).not.toContain("ACME email");
    });

    it.each([
      ["a string", "srv0", "string"],
      ["an array", [{ listen: [":443"] }], "array"],
    ])("says apps/http/servers is malformed when it is %s, instead of listing its keys", async (_n, servers, got) => {
      // Object.keys("srv0") is ["0","1","2","3"]: four bogus servers.
      api.configGet.mockResolvedValue(ok({ apps: { http: { servers } } }));

      const text = (await handler({})).content[0].text;
      expect(text).toContain(`apps/http/servers is not an object (got ${got})`);
      expect(text).not.toContain('Server "0"');
    });

    it("renders a NULL config body as running with no servers", async () => {
      // A running Caddy 2.11.4 that has never been configured answers
      // GET /config/ with a literal `null`, which api.ts parses to data: null.
      // The sibling tests pass {} and { apps: {} }, so neither exercises the
      // nullish fallback that keeps this from dereferencing null.
      api.configGet.mockResolvedValue(ok(null));

      const result = await handler({});

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("Caddy is running");
      expect(result.content[0].text).toContain("No HTTP servers configured");
    });

    it("does not throw when policies[0] is null", async () => {
      // Reachable on a live instance despite looking impossible: loading
      // {"apps":{"tls":{"automation":{"policies":[null]}}}} panics Caddy inside
      // (*AutomationPolicy).Provision, but the raw config is ALREADY swapped in
      // by then -- so the next GET /config/ really does return policies: [null].
      api.configGet.mockResolvedValue(ok({ apps: { tls: { automation: { policies: [null] } } } }));

      const result = await handler({});

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).not.toContain("ACME email");
    });
  });

  describe("caddy_list_servers", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerOperationalTools } = await import("../tools/operational.js");
      registerOperationalTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_list_servers");
    });

    it("lists servers with names, routes, and listen addresses", async () => {
      api.configGet.mockResolvedValue(
        ok({
          srv0: { listen: [":443"], routes: [{}, {}] },
          api: { listen: [":8080"], routes: [{}] },
        }),
      );

      const result = await handler({});
      const text = result.content[0].text;

      expect(text).toContain("srv0: 2 route(s), listen: :443");
      expect(text).toContain("api: 1 route(s), listen: :8080");
    });

    it("reads an empty tls_connection_policies as TLS off here too", async () => {
      // caddy_status and caddy_list_servers share describeServer, so the
      // empty-array rule has to show up on both surfaces -- this is the second
      // one. `[]` blocks the policy Caddy would add (autohttps.go:138, :230
      // compare against nil), so even a :443 server serves plain HTTP.
      api.configGet.mockResolvedValue(
        ok({
          srv0: { listen: [":443"], routes: [], tls_connection_policies: [] },
          plain: { listen: [":80"], routes: [], tls_connection_policies: [] },
        }),
      );

      const text = (await handler({})).content[0].text;

      expect(text).toContain("srv0: 0 route(s), listen: :443, TLS: off (empty tls_connection_policies)");
      expect(text).toContain("plain: 0 route(s), listen: :80, TLS: off (empty tls_connection_policies)");
    });

    it("applies Caddy's host-matcher rule on this surface too (fd/ and :8443)", async () => {
      // The defect that started this: 2.5.3 reported "TLS: off (HTTP only)" for
      // both of these, and the fd/3 one was verified live against Caddy 2.11.4
      // serving TLS 1.3 and answering plain HTTP with 400.
      api.configGet.mockResolvedValue(
        ok({
          fdsrv: { listen: ["fd/3"], routes: [{ match: [{ host: ["localhost"] }] }] },
          tcpsrv: { listen: [":8443"], routes: [{ match: [{ host: ["example.com"] }] }] },
          plainsrv: { listen: [":8081"], routes: [] },
        }),
      );

      const text = (await handler({})).content[0].text;

      expect(text).toContain("fdsrv: 1 route(s), listen: fd/3, TLS: auto (HTTPS: host matchers on a non-HTTP port)");
      expect(text).toContain("tcpsrv: 1 route(s), listen: :8443, TLS: auto (HTTPS: host matchers on a non-HTTP port)");
      expect(text).toContain("plainsrv: 0 route(s), listen: :8081, TLS: off (no host matchers)");
    });

    it("shows message when no servers configured", async () => {
      api.configGet.mockResolvedValue(ok({}));

      const result = await handler({});

      expect(result.content[0].text).toContain("No HTTP servers configured");
    });

    it("says the same thing on a config-less instance, which answers with an error", async () => {
      // The empty state a first-time operator actually hits. A Caddy with no
      // config has no `apps` key, so this read fails the path walk instead of
      // returning {} -- verified on 2.11.4: HTTP 400 {"error":"invalid traversal
      // path at: config/apps/http"}. Surfacing that raw made the tool whose whole
      // job is "tell me what servers exist" answer a fresh instance with a Go
      // internal error. The path is a fixed literal, so every way the walk can
      // fail means no HTTP servers are configured and nothing else.
      api.configGet.mockResolvedValue(err(400, '{"error":"invalid traversal path at: config/apps/http"}'));

      const result = await handler({});

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe("No HTTP servers configured");
    });

    it("still surfaces a genuine read failure rather than claiming emptiness", async () => {
      // The boundary: only a TRAVERSAL failure means "empty". An unreachable
      // Caddy or an auth rejection must not be laundered into "no servers", which
      // would tell an operator their production config had vanished.
      api.configGet.mockResolvedValue(err(0, "Cannot connect to Caddy admin API at http://localhost:2019"));

      const result = await handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Cannot connect");
      expect(result.content[0].text).not.toContain("No HTTP servers configured");
    });

    it("renders a malformed server entry instead of throwing", async () => {
      // The GET body is raw admin-API JSON, not a validated shape. A null or
      // primitive server entry must degrade to the empty-config rendering.
      api.configGet.mockResolvedValue(
        ok({
          good: { listen: [":443"], routes: [{}] },
          broken: null,
          alsoBroken: "not-a-server",
          arrayish: [],
        }),
      );

      const result = await handler({});
      const text = result.content[0].text;

      expect(result.isError).toBeFalsy();
      expect(text).toContain("good: 1 route(s), listen: :443");
      expect(text).toContain("broken: 0 route(s), listen: none, TLS: n/a (no listeners)");
      expect(text).toContain("alsoBroken: 0 route(s), listen: none, TLS: n/a (no listeners)");
      expect(text).toContain("arrayish: 0 route(s), listen: none, TLS: n/a (no listeners)");
    });

    it.each([
      ["a string", "srv0", "string"],
      ["an array", [{ listen: [":443"] }], "array"],
    ])("says the servers value is malformed when it is %s, instead of listing its keys", async (_n, servers, got) => {
      api.configGet.mockResolvedValue(ok(servers));

      const result = await handler({});
      expect(result.content[0].text).toBe(`apps/http/servers is not an object (got ${got})`);
    });

    it("reports no servers when the servers key resolves to NULL", async () => {
      // Verified against a live Caddy 2.11.4: with {"apps":{"http":{}}} loaded,
      // GET /config/apps/http/servers answers 200 null -- not 400, not {} -- so
      // the `?? {}` fallback sits on an ordinary path, not a defensive one.
      api.configGet.mockResolvedValue(ok(null));

      const result = await handler({});

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("No HTTP servers configured");
    });
  });

  describe("caddy_metrics", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerOperationalTools } = await import("../tools/operational.js");
      registerOperationalTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_metrics");
    });

    const sampleMetrics = [
      "# HELP caddy_http_requests_total Counter of HTTP requests.",
      "# TYPE caddy_http_requests_total counter",
      'caddy_http_requests_total{server="srv0",code="200"} 42',
      'caddy_http_requests_total{server="srv0",code="500"} 1',
      "# HELP caddy_tls_handshakes_total Counter of TLS handshakes.",
      "# TYPE caddy_tls_handshakes_total counter",
      "caddy_tls_handshakes_total 17",
      "# HELP go_goroutines Number of active goroutines.",
      "# TYPE go_goroutines gauge",
      "go_goroutines 23",
    ].join("\n");

    it("returns the full body when neither filter nor max_lines is provided and body is small", async () => {
      api.getMetrics.mockResolvedValue(ok(sampleMetrics));

      const result = await handler({});

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe(sampleMetrics);
    });

    it("filter substring keeps matching sample lines and their HELP/TYPE; drops others", async () => {
      api.getMetrics.mockResolvedValue(ok(sampleMetrics));

      const result = await handler({ filter: "http_requests" });
      const text = result.content[0].text;

      // Kept: HELP, TYPE, two sample lines for caddy_http_requests_total.
      expect(text).toContain("# HELP caddy_http_requests_total");
      expect(text).toContain("# TYPE caddy_http_requests_total");
      expect(text).toContain('caddy_http_requests_total{server="srv0",code="200"} 42');
      expect(text).toContain('caddy_http_requests_total{server="srv0",code="500"} 1');

      // Dropped: TLS and goroutines metrics (HELP, TYPE, samples).
      expect(text).not.toContain("caddy_tls_handshakes_total");
      expect(text).not.toContain("go_goroutines");
    });

    it("filter with no matches says so instead of a bare OK", async () => {
      api.getMetrics.mockResolvedValue(ok(sampleMetrics));

      const result = await handler({ filter: "no_such_metric_anywhere" });

      expect(result.isError).toBeFalsy();
      // No lines kept: "OK" read as success with nothing to say.
      expect(result.content[0].text).toBe('No metrics matched filter "no_such_metric_anywhere"');
    });

    it("filter with no matches on an OpenMetrics body says so instead of a bare '# EOF'", async () => {
      // The filter keeps `# EOF` unconditionally, so on an OpenMetrics body a
      // filter that matched nothing left exactly that line, and the old
      // `text.trim() === ""` emptiness test never fired.
      api.getMetrics.mockResolvedValue(ok(`${sampleMetrics}\n# EOF\n`));

      const result = await handler({ filter: "no_such_metric_anywhere" });

      expect(result.content[0].text).toBe('No metrics matched filter "no_such_metric_anywhere"');
    });

    it("a filter that does match on an OpenMetrics body still keeps '# EOF'", async () => {
      api.getMetrics.mockResolvedValue(ok(`${sampleMetrics}\n# EOF\n`));

      const text = (await handler({ filter: "go_goroutines" })).content[0].text;

      expect(text).toContain("go_goroutines 23");
      expect(text.trimEnd().endsWith("# EOF")).toBe(true);
    });

    it("treats a body of only '# EOF' as empty", async () => {
      api.getMetrics.mockResolvedValue(ok("# EOF\n"));

      const result = await handler({});

      expect(result.content[0].text).toBe("Caddy returned an empty metrics body");
    });

    it("max_lines truncation produces the expected trailing line with the correct dropped count", async () => {
      // 10 lines in sampleMetrics; max_lines=4 -> keep 4, drop 6.
      api.getMetrics.mockResolvedValue(ok(sampleMetrics));

      const result = await handler({ max_lines: 4 });
      const text = result.content[0].text;
      const lines = text.split("\n");

      // 4 kept lines + 1 truncation comment.
      expect(lines).toHaveLength(5);
      expect(lines[lines.length - 1]).toBe(
        "# [truncated, 6 lines omitted; max_lines=4 -- use filter or raise max_lines]",
      );
      // First four lines should be the first four of the input.
      expect(lines.slice(0, 4)).toEqual(sampleMetrics.split("\n").slice(0, 4));
    });

    it("does not truncate when line count is within max_lines", async () => {
      api.getMetrics.mockResolvedValue(ok(sampleMetrics));

      const result = await handler({ max_lines: 100 });

      expect(result.content[0].text).toBe(sampleMetrics);
      expect(result.content[0].text).not.toContain("# [truncated");
    });

    it("error path (api.getMetrics returns ok=false) surfaces the error via formatResult", async () => {
      api.getMetrics.mockResolvedValue(
        err(0, "Cannot connect to Caddy admin API at http://localhost:2019 -- is Caddy running?"),
      );

      const result = await handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Cannot connect to Caddy");
    });

    it("filter and max_lines compose: filter narrows first, then truncation applies", async () => {
      api.getMetrics.mockResolvedValue(ok(sampleMetrics));

      // Filter to caddy_http_requests_total (4 lines: HELP, TYPE, 2 samples), then cap at 2.
      const result = await handler({ filter: "http_requests", max_lines: 2 });
      const text = result.content[0].text;
      const lines = text.split("\n");

      expect(lines).toHaveLength(3); // 2 kept + 1 truncation comment
      expect(lines[2]).toBe("# [truncated, 2 lines omitted; max_lines=2 -- use filter or raise max_lines]");
    });

    it("preserves the `# EOF` end-of-file marker when a filter is applied", async () => {
      const body = ["# HELP foo a counter", "# TYPE foo counter", "foo 1", "# EOF"].join("\n");
      api.getMetrics.mockResolvedValue(ok(body));

      const result = await handler({ filter: "foo" });
      const text = result.content[0].text;
      const lines = text.split("\n");

      expect(lines).toEqual(["# HELP foo a counter", "# TYPE foo counter", "foo 1", "# EOF"]);
    });

    it("preserves the `# EOF` marker even with trailing CR or whitespace (CRLF inputs)", async () => {
      // CRLF input -- the trailing \r stays attached to "# EOF" after split-on-\n.
      const body = "# HELP foo c\r\n# TYPE foo counter\r\nfoo 1\r\n# EOF\r\n";
      api.getMetrics.mockResolvedValue(ok(body));

      const result = await handler({ filter: "foo" });
      const lines = result.content[0].text.split("\n");

      // The "# EOF\r" line must be preserved; trim() tolerates the stray \r.
      expect(lines.some((l: string) => l.trim() === "# EOF")).toBe(true);
    });

    it("re-appends `# EOF` after truncation when the marker was in the dropped tail", async () => {
      // No filter: truncation cuts from the tail. If # EOF was in the dropped
      // segment, the contract is to re-emit it after the truncation comment so
      // strict downstream parsers still see a terminated stream.
      const body = [
        "# HELP a counter a",
        "# TYPE a counter",
        "a 1",
        "# HELP b counter b",
        "# TYPE b counter",
        "b 1",
        "# EOF",
      ].join("\n");
      api.getMetrics.mockResolvedValue(ok(body));

      // 7 lines total, cap at 3 -> 4 dropped (including # EOF). Output should be
      // 3 kept + truncation comment + re-emitted EOF = 5 lines.
      const result = await handler({ max_lines: 3 });
      const lines = result.content[0].text.split("\n");

      expect(lines).toHaveLength(5);
      expect(lines.slice(0, 3)).toEqual(["# HELP a counter a", "# TYPE a counter", "a 1"]);
      expect(lines[3]).toBe("# [truncated, 4 lines omitted; max_lines=3 -- use filter or raise max_lines]");
      expect(lines[4]).toBe("# EOF");
    });

    it("does not duplicate `# EOF` when it survives truncation in the kept slice", async () => {
      // If # EOF is within max_lines it stays in place; the re-append guard
      // must not duplicate it.
      const body = ["a 1", "# EOF", "trailing junk dropped"].join("\n");
      api.getMetrics.mockResolvedValue(ok(body));

      const result = await handler({ max_lines: 2 });
      const lines = result.content[0].text.split("\n");

      const eofCount = lines.filter((l: string) => l.trim() === "# EOF").length;
      expect(eofCount).toBe(1);
    });

    it("drops blank lines and free-form comments when filtering", async () => {
      // metricNameFromLine returns undefined for these, so they can never match
      // a filter -- pinning that they're dropped rather than silently kept.
      const body = ["", "# a free-form note", "   ", "# HELP foo c", "foo 1", "bar 2"].join("\n");
      api.getMetrics.mockResolvedValue(ok(body));

      const lines = (await handler({ filter: "foo" })).content[0].text.split("\n");

      expect(lines).toEqual(["# HELP foo c", "foo 1"]);
    });

    it("renders a non-string metrics body as JSON, not [object Object]", async () => {
      // /metrics is text, but a proxy returning JSON would make data an object.
      api.getMetrics.mockResolvedValue(ok({ unexpected: "json" }));

      const result = await handler({});

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).not.toContain("[object Object]");
      expect(JSON.parse(result.content[0].text)).toEqual({ unexpected: "json" });
    });

    it("does not invent a `# EOF` when input had none", async () => {
      const body = ["a 1", "a 2", "a 3", "a 4"].join("\n");
      api.getMetrics.mockResolvedValue(ok(body));

      const result = await handler({ max_lines: 2 });
      const text = result.content[0].text;

      expect(text).not.toContain("# EOF");
    });

    it.each([
      undefined,
      "",
      "\n",
    ])("names an empty metrics body (%o) rather than printing 'undefined' or a bare OK", async (body) => {
      // api.ts yields data: undefined for any empty 200, and String(undefined)
      // would put the word "undefined" in front of the caller as though it were
      // the metrics text; a bare "OK" hid that Caddy sent nothing.
      api.getMetrics.mockResolvedValue(ok(body));

      const result = await handler({ filter: "http" });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe("Caddy returned an empty metrics body");
    });
  });

  describe("caddy_stop", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerOperationalTools } = await import("../tools/operational.js");
      registerOperationalTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_stop");
    });

    it("rejects when confirm is false", async () => {
      const result = await handler({ confirm: false });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("confirm must be true");
      expect(api.stop).not.toHaveBeenCalled();
    });

    it("calls stop and returns OK when confirm is true", async () => {
      api.stop.mockResolvedValue(ok());

      const result = await handler({ confirm: true });

      expect(api.stop).toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe("OK");
    });

    it("surfaces the error when stop fails", async () => {
      api.stop.mockResolvedValue(err(500, "shutdown failed"));

      const result = await handler({ confirm: true });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("shutdown failed");
    });
  });

  describe("caddy_pki", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerOperationalTools } = await import("../tools/operational.js");
      registerOperationalTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_pki");
    });

    it("calls getPki with the supplied ca when certificates is false", async () => {
      api.getPki.mockResolvedValue(ok({ name: "Caddy Local Authority" }));
      const result = await handler({ ca: "local", certificates: false });
      expect(api.getPki).toHaveBeenCalledWith("local");
      expect(api.getPkiCertificates).not.toHaveBeenCalled();
      expect(result.content[0].text).toContain("Caddy Local Authority");
    });

    it("calls getPkiCertificates when certificates is true", async () => {
      api.getPkiCertificates.mockResolvedValue(ok({ root: "PEM..." }));
      const result = await handler({ ca: "local", certificates: true });
      expect(api.getPkiCertificates).toHaveBeenCalledWith("local");
      expect(api.getPki).not.toHaveBeenCalled();
      expect(result.content[0].text).toContain("PEM");
    });

    it("accepts dotted CA ids and refuses all-dot ones (shared NAME_PATTERN)", async () => {
      // A CA id is a map key under apps/pki/certificate_authorities, so "corp.v2"
      // is reachable now; "." / ".." would be traversal segments in /pki/ca/<id>.
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerOperationalTools } = await import("../tools/operational.js");
      registerOperationalTools(mockServer as any);
      const cfg = getToolConfig(mockServer, "caddy_pki");
      const { z } = await import("zod");
      const schema = z.object(cfg.inputSchema);
      for (const ca of ["local", "corp.v2", "intermediate-1", ".hidden"]) {
        expect(schema.safeParse({ ca }).success, ca).toBe(true);
      }
      for (const ca of [".", "..", "...", "a/b", "", "has space", "x".repeat(129)]) {
        expect(schema.safeParse({ ca }).success, ca).toBe(false);
      }
    });

    // Static self-signed EC test certificates (generated once with openssl; no
    // private keys are stored). X509Certificate needs a real DER body to parse,
    // which node:crypto cannot mint on its own, so the fixtures are embedded.
    const ROOT_PEM = `-----BEGIN CERTIFICATE-----
MIIBmzCCAUKgAwIBAgIUaeI/2xrFKo4Mi9Os21g2e0EUCfwwCgYIKoZIzj0EAwIw
NDEbMBkGA1UEAwwSQ2FkZHkgVGVzdCBSb290IENBMRUwEwYDVQQKDAxUZXN0IEZp
eHR1cmUwHhcNMjcwMTAxMDA0NDU1WhcNMzYxMjI5MDA0NDU1WjA0MRswGQYDVQQD
DBJDYWRkeSBUZXN0IFJvb3QgQ0ExFTATBgNVBAoMDFRlc3QgRml4dHVyZTBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABKTIY+ht9DvTNwj3DcjfNj1YbmKicceWQEpZ
xnlAqiOG4q4SXyp9GnjaROfvgbmfdtEFJuH7spKGcSbCBDn2Hu+jMjAwMB0GA1Ud
DgQWBBRwxh6T92z88Y5izuAmXsFoumh4YTAPBgNVHRMBAf8EBTADAQH/MAoGCCqG
SM49BAMCA0cAMEQCIGXc0qAyL/urxlnFyb+LTTCS08ckkefGbn3wYNzas+Z4AiBs
x+mce8bgGVr3ak2hI5YfAHgLJJ+Ip9i9rJJ/9NpJNA==
-----END CERTIFICATE-----`;
    const INTER_PEM = `-----BEGIN CERTIFICATE-----
MIIBqzCCAVKgAwIBAgIUQdSSYPjTa5aUkLvg7DkKFozpoNIwCgYIKoZIzj0EAwIw
PDEjMCEGA1UEAwwaQ2FkZHkgVGVzdCBJbnRlcm1lZGlhdGUgQ0ExFTATBgNVBAoM
DFRlc3QgRml4dHVyZTAeFw0yNzAxMDEwMDQ0NTZaFw0zMTEyMzEwMDQ0NTZaMDwx
IzAhBgNVBAMMGkNhZGR5IFRlc3QgSW50ZXJtZWRpYXRlIENBMRUwEwYDVQQKDAxU
ZXN0IEZpeHR1cmUwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATCxNUZoQb9DMMS
9UzFTBLjkR01KK8fQY02HBg7acYp/0cX8AD+4+bKxwQBYet0OXPlvLSKOYy0wirP
w7dSwT1NozIwMDAdBgNVHQ4EFgQU3raWCAfkRP2e5ju3xREez4DTvjAwDwYDVR0T
AQH/BAUwAwEB/zAKBggqhkjOPQQDAgNHADBEAiBywEOutZTDcTPuMruMJFbVqf0O
/XnAkZ+GNImUEegsnwIgSc4O9aIJS6TFaEbrPY19iOknP4fkTw+LOHXSJZuelFM=
-----END CERTIFICATE-----`;

    it("structuredContent on the CA info branch parses root then intermediate PEM", async () => {
      api.getPki.mockResolvedValue(
        ok({
          id: "local",
          name: "Caddy Local Authority",
          root_common_name: "Caddy Test Root CA",
          intermediate_common_name: "Caddy Test Intermediate CA",
          root_certificate: ROOT_PEM,
          intermediate_certificate: INTER_PEM,
        }),
      );

      const result = await handler({ ca: "local", certificates: false });

      expect(result.isError).toBeFalsy();
      // Existing text output is unchanged: the raw response still renders.
      expect(result.content[0].text).toContain("Caddy Local Authority");
      const sc = result.structuredContent;
      expect(sc.ca).toBe("local");
      expect(sc.name).toBe("Caddy Local Authority");
      expect(sc.rootCommonName).toBe("Caddy Test Root CA");
      expect(sc.intermediateCommonName).toBe("Caddy Test Intermediate CA");
      // Root first, then the intermediate chain.
      expect(sc.certificates).toHaveLength(2);
      expect(sc.certificates[0].subject).toContain("CN=Caddy Test Root CA");
      expect(sc.certificates[1].subject).toContain("CN=Caddy Test Intermediate CA");
      for (const cert of sc.certificates) {
        expect(cert.notAfter).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      }
    });

    it("structuredContent omits name/CN fields when Caddy did not send them", async () => {
      api.getPki.mockResolvedValue(ok({ root_certificate: ROOT_PEM }));

      const result = await handler({ ca: "local", certificates: false });

      expect(result.structuredContent).toEqual({
        ca: "local",
        certificates: [{ subject: expect.stringContaining("CN=Caddy Test Root CA"), notAfter: expect.any(String) }],
      });
      expect("name" in result.structuredContent).toBe(false);
      expect("rootCommonName" in result.structuredContent).toBe(false);
      expect("intermediateCommonName" in result.structuredContent).toBe(false);
    });

    it("structuredContent on the certificates branch parses a multi-block PEM chain", async () => {
      // GET /pki/ca/<id>/certificates: intermediate(s) then root as one PEM string.
      api.getPkiCertificates.mockResolvedValue(ok(`${INTER_PEM}\n${ROOT_PEM}\n`));

      const result = await handler({ ca: "local", certificates: true });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("BEGIN CERTIFICATE");
      expect(result.structuredContent.ca).toBe("local");
      expect(result.structuredContent.certificates).toHaveLength(2);
      expect(result.structuredContent.certificates[0].subject).toContain("CN=Caddy Test Intermediate CA");
      expect(result.structuredContent.certificates[1].subject).toContain("CN=Caddy Test Root CA");
    });

    it("degrades on a non-object CA info body to an empty certificate list", async () => {
      // A proxy or misbehaving server can answer with anything; the tool must
      // not throw and must still match the outputSchema.
      api.getPki.mockResolvedValue(ok("not-an-object"));

      const result = await handler({ ca: "local", certificates: false });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ ca: "local", certificates: [] });
    });

    it("ignores non-string PEM and name fields without throwing", async () => {
      // Non-string fields are treated as absent: no PEM parsed, no `name` on
      // the structured body, and no throw.
      api.getPki.mockResolvedValue(
        ok({ root_certificate: 42, intermediate_certificate: { not: "a string" }, name: 7 }),
      );

      const result = await handler({ ca: "local", certificates: false });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ ca: "local", certificates: [] });
      expect("name" in result.structuredContent).toBe(false);
    });

    it("skips PEM blocks that fail to parse instead of throwing", async () => {
      api.getPki.mockResolvedValue(
        ok({
          id: "local",
          root_certificate: ROOT_PEM,
          intermediate_certificate: "-----BEGIN CERTIFICATE-----\nnot-a-cert\n-----END CERTIFICATE-----",
        }),
      );

      const result = await handler({ certificates: false });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent.certificates).toHaveLength(1);
      expect(result.structuredContent.certificates[0].subject).toContain("CN=Caddy Test Root CA");
    });

    it("structuredContent on the certificates branch is empty for garbage data", async () => {
      api.getPkiCertificates.mockResolvedValue(ok({ unexpected: "object" }));

      const result = await handler({ ca: "local", certificates: true });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ ca: "local", certificates: [] });
    });

    it("error path stays isError with no structuredContent", async () => {
      api.getPki.mockResolvedValue(err(500, "pki exploded"));

      const result = await handler({ ca: "local", certificates: false });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("pki exploded");
      expect(result.structuredContent).toBeUndefined();
    });
  });

  describe("caddy_status missing apps/http/servers", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerOperationalTools } = await import("../tools/operational.js");
      registerOperationalTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_status");
    });

    it("reports 'No HTTP servers' when apps.http is absent (not just empty)", async () => {
      // Optional-chain fallback path: config.apps.http is undefined, not {}.
      api.configGet.mockResolvedValue(ok({ apps: {} }));
      const result = await handler({});
      expect(result.content[0].text).toContain("No HTTP servers configured");
    });

    it("does not throw when a server entry is null", async () => {
      api.configGet.mockResolvedValue(ok({ apps: { http: { servers: { srv0: null } } } }));
      const result = await handler({});
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Server "srv0": 0 route(s)');
    });
  });
});
