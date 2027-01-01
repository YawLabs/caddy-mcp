import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResponse } from "../api.js";

// Same wholesale mock as the handlers-*.test.ts files: every api export the module under
// test reads must be listed here or it fails with "No <name> export".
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
    isRootConfigPath: actual.isRootConfigPath,
    idObjectPath: actual.idObjectPath,
    getBaseUrl: actual.getBaseUrl,
  };
});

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

function getToolHandler(mockServer: { registerTool: ReturnType<typeof vi.fn> }, toolName: string) {
  const call = mockServer.registerTool.mock.calls.find((c: any[]) => c[0] === toolName);
  if (!call) throw new Error(`Tool "${toolName}" not found in mock server`);
  return call[2] as (...args: any[]) => Promise<any>;
}

describe("2026-12 improvements", () => {
  let api: any;

  beforeEach(async () => {
    api = await import("../api.js");
  });
  afterEach(() => {
    vi.resetAllMocks();
  });

  // ── A2: caddy_metrics max_lines has an upper bound ────────────────────
  describe("A2: caddy_metrics max_lines cap", () => {
    it("rejects max_lines above the cap and accepts one at the cap", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const { METRICS_MAX_LINES_CAP } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const cfg = mockServer.registerTool.mock.calls.find((c: any[]) => c[0] === "caddy_metrics")?.[1];
      const schema = cfg.inputSchema.max_lines;
      expect(schema.safeParse(METRICS_MAX_LINES_CAP).success).toBe(true);
      expect(schema.safeParse(METRICS_MAX_LINES_CAP + 1).success).toBe(false);
      expect(schema.safeParse(1000000).success).toBe(false);
    });
  });

  // ── A3: caddy_pki description notes the local-CA provisioning side effect ──
  describe("A3: caddy_pki description", () => {
    it("warns that reading the default CA provisions it", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const desc = mockServer.registerTool.mock.calls.find((c: any[]) => c[0] === "caddy_pki")?.[1].description;
      expect(desc).toContain("provisions it");
    });
  });

  // ── B1: Tailscale-aware TLS label ─────────────────────────────────────
  describe("B1: ts.net TLS label", () => {
    it("labels an auto-HTTPS server carrying a *.ts.net host as Tailscale-managed, not ACME", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                tail: { listen: [":443"], routes: [{ match: [{ host: ["app.tailnet.ts.net"] }], handle: [] }] },
              },
            },
          },
        }),
      );
      const result = await handler({});
      expect(result.content[0].text).toContain("Tailscale certificate manager, NOT ACME");
      expect(result.structuredContent.servers[0].tailscaleHost).toBe(true);
    });

    it("adds the note on a non-443 auto-HTTPS server and carries it in structuredContent.tls too", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                tail: { listen: [":8443"], routes: [{ match: [{ host: ["app.tailnet.ts.net"] }], handle: [] }] },
              },
            },
          },
        }),
      );
      const result = await handler({});
      expect(result.content[0].text).toContain(
        "auto (HTTPS: host matchers on a non-HTTP port) -- includes a *.ts.net host",
      );
      expect(result.structuredContent.servers[0].tls).toContain("Tailscale certificate manager, NOT ACME");
    });

    it("does not add the Tailscale note when TLS is off (no host matcher on :8443)", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                tail: { listen: [":8443"], routes: [{ handle: [] }] },
              },
            },
          },
        }),
      );
      const result = await handler({});
      expect(result.content[0].text).toContain("TLS: off (no host matchers)");
      expect(result.content[0].text).not.toContain("Tailscale certificate manager");
    });

    it("marks (tailnet interface: ...) only for tailnet addresses, not for the neighbouring 100.63/100.128 ranges", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                low: { listen: ["100.63.255.1:443"], routes: [] },
                high: { listen: ["100.128.0.1:443"], routes: [] },
                v6: { listen: ["[fd7a:115c:a1e0::1]:443"], routes: [] },
                upper: { listen: ["Tailscale/node:443"], routes: [] },
              },
            },
          },
        }),
      );
      const result = await handler({});
      const byName = Object.fromEntries(result.structuredContent.servers.map((s: any) => [s.name, s]));
      expect(byName.low.tailnetListen).toBe(false);
      expect(byName.high.tailnetListen).toBe(false);
      expect(byName.v6.tailnetListen).toBe(true);
      expect(byName.upper.tailnetListen).toBe(true);
      expect(result.content[0].text).not.toContain("tailnet interface: 100.63.255.1:443");
      expect(result.content[0].text).toContain("(tailnet interface: [fd7a:115c:a1e0::1]:443)");
      expect(result.content[0].text).toContain("(tailnet interface: Tailscale/node:443)");
    });

    it("does not add the Tailscale note for an ordinary ACME host", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: { servers: { web: { listen: [":443"], routes: [{ match: [{ host: ["example.com"] }] }] } } },
          },
        }),
      );
      const result = await handler({});
      expect(result.content[0].text).not.toContain("Tailscale certificate manager");
    });
  });

  // ── B2: caddy_tls add_tailscale_policy ────────────────────────────────
  describe("B2: caddy_tls add_tailscale_policy", () => {
    async function tlsHandler() {
      const { registerTlsTools } = await import("../tools/tls.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerTlsTools(mockServer as any);
      return getToolHandler(mockServer, "caddy_tls");
    }

    it("refuses non-ts.net subjects", async () => {
      const handler = await tlsHandler();
      const result = await handler({ action: "add_tailscale_policy", subjects: ["example.com"] });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("ts.net");
      expect(api.configPut).not.toHaveBeenCalled();
      expect(api.configPatch).not.toHaveBeenCalled();
    });

    it("creates apps/tls with the get_certificate via tailscale policy when absent", async () => {
      const handler = await tlsHandler();
      api.configGet.mockResolvedValue(err(400, "invalid traversal path at: config/apps/tls"));
      api.configPut.mockResolvedValue(ok());
      const result = await handler({ action: "add_tailscale_policy", subjects: ["node.tail.ts.net"] });
      expect(result.isError).toBeFalsy();
      expect(api.configPut).toHaveBeenCalledWith("apps/tls", {
        automation: { policies: [{ subjects: ["node.tail.ts.net"], get_certificate: [{ via: "tailscale" }] }] },
      });
    });

    it("appends the policy to an existing apps/tls config", async () => {
      const handler = await tlsHandler();
      api.configGet.mockResolvedValue(
        ok({ automation: { policies: [{ subjects: ["a.example.com"], issuers: [{ module: "acme" }] }] } }),
      );
      api.configPatch.mockResolvedValue(ok());
      await handler({ action: "add_tailscale_policy", subjects: ["*.tail.ts.net"] });
      expect(api.configPatch).toHaveBeenCalledWith("apps/tls", {
        automation: {
          policies: [
            { subjects: ["a.example.com"], issuers: [{ module: "acme" }] },
            { subjects: ["*.tail.ts.net"], get_certificate: [{ via: "tailscale" }] },
          ],
        },
      });
    });

    it("is a no-op when the identical policy is already present (idempotentHint)", async () => {
      const handler = await tlsHandler();
      api.configGet.mockResolvedValue(
        ok({
          automation: {
            policies: [
              { get_certificate: [{ via: "tailscale" }], subjects: ["node.tail.ts.net"] }, // key order differs
            ],
          },
        }),
      );
      const result = await handler({ action: "add_tailscale_policy", subjects: ["node.tail.ts.net"] });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("already in apps/tls.automation.policies[0]");
      expect(api.configPatch).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
    });

    it("is a no-op when the same subjects are listed in another order or case", async () => {
      // Caddy lowercases (punycode) subjects in Provision and does not care about
      // their order; a re-run with ["B.tail.ts.net","a.tail.ts.net"] is the same
      // policy as the stored ["a.tail.ts.net","b.tail.ts.net"], not a conflict.
      const handler = await tlsHandler();
      api.configGet.mockResolvedValue(
        ok({
          automation: {
            policies: [{ subjects: ["a.tail.ts.net", "b.tail.ts.net"], get_certificate: [{ via: "tailscale" }] }],
          },
        }),
      );
      const result = await handler({
        action: "add_tailscale_policy",
        subjects: ["B.tail.ts.net", "a.tail.ts.net"],
      });
      expect(result.isError, result.content[0].text).toBeFalsy();
      expect(result.content[0].text).toContain("already in apps/tls.automation.policies[0]");
      expect(api.configPatch).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
    });

    it("refuses the same subjects when the existing policy has a different get_certificate manager", async () => {
      // Same subjects but a different manager is NOT "the exact policy" (the
      // samePolicy check requires the rest of the policy to match too), so this
      // must be the conflict error, not the idempotent no-op.
      const handler = await tlsHandler();
      api.configGet.mockResolvedValue(
        ok({
          automation: {
            policies: [{ subjects: ["node.tail.ts.net"], get_certificate: [{ via: "http", url: "https://x" }] }],
          },
        }),
      );
      const result = await handler({ action: "add_tailscale_policy", subjects: ["node.tail.ts.net"] });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("already in another automation policy");
      expect(api.configPatch).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
    });

    it("refuses subjects another automation policy already claims (Caddy rejects a host in two policies)", async () => {
      const handler = await tlsHandler();
      api.configGet.mockResolvedValue(
        ok({ automation: { policies: [{ subjects: ["node.tail.ts.net"], get_certificate: [{ via: "tailscale" }] }] } }),
      );
      const result = await handler({
        action: "add_tailscale_policy",
        subjects: ["NODE.tail.ts.net", "other.tail.ts.net"],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("already in another automation policy");
      expect(api.configPatch).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
    });

    it("surfaces a GET failure as an error and writes nothing", async () => {
      const handler = await tlsHandler();
      api.configGet.mockResolvedValue(err(503, "gateway down"));
      const result = await handler({ action: "add_tailscale_policy", subjects: ["node.tail.ts.net"] });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("gateway down");
      expect(api.configPatch).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
    });

    it("refuses a non-object apps/tls instead of echoing it back as success", async () => {
      const handler = await tlsHandler();
      api.configGet.mockResolvedValue(ok("not an object"));
      const result = await handler({ action: "add_tailscale_policy", subjects: ["node.tail.ts.net"] });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("nothing was written");
      expect(api.configPatch).not.toHaveBeenCalled();
    });
  });

  // ── B3: caddy_reverse_proxy listen creates the server ────────────────
  describe("B3: caddy_reverse_proxy listen", () => {
    async function rpHandler() {
      const { registerRouteTools } = await import("../tools/routes.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerRouteTools(mockServer as any);
      return getToolHandler(mockServer, "caddy_reverse_proxy");
    }

    it("creates the missing server with the given listen and the route in one PUT", async () => {
      const handler = await rpHandler();
      api.configPost.mockResolvedValue(err(500, "invalid traversal path at: config/apps/http/servers/tail/routes"));
      api.configPut.mockResolvedValue(ok());
      const result = await handler({
        from: "app.tail.ts.net",
        to: ["localhost:3000"],
        server: "tail",
        listen: ["100.64.0.5:443"],
      });
      expect(result.isError).toBeFalsy();
      expect(api.configPut).toHaveBeenCalledWith("apps/http/servers/tail", {
        listen: ["100.64.0.5:443"],
        routes: [
          {
            match: [{ host: ["app.tail.ts.net"] }],
            handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:3000" }] }],
            terminal: true,
          },
        ],
      });
      expect(result.content[0].text).toContain('Server "tail" created on 100.64.0.5:443');
    });

    it("creates the missing server on the first-create @id path too, naming the @id", async () => {
      const handler = await rpHandler();
      api.configByIdGet.mockResolvedValue(err(404, "unknown object ID 'r1'"));
      api.configPost.mockResolvedValue(err(500, "invalid traversal path at: config/apps/http/servers/tail/routes"));
      api.configPut.mockResolvedValue(ok());
      const result = await handler({
        from: "app.tail.ts.net",
        to: ["localhost:3000"],
        server: "tail",
        id: "r1",
        listen: [":443"],
      });
      expect(result.isError, result.content[0].text).toBeFalsy();
      expect(api.configPut).toHaveBeenCalledWith("apps/http/servers/tail", {
        listen: [":443"],
        routes: [
          {
            "@id": "r1",
            match: [{ host: ["app.tail.ts.net"] }],
            handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:3000" }] }],
            terminal: true,
          },
        ],
      });
      expect(result.content[0].text).toContain('Server "tail" created on :443 with route @id="r1"');
    });

    it("surfaces a failed create PUT (409, another writer made the server) as an error", async () => {
      const handler = await rpHandler();
      api.configPost.mockResolvedValue(err(500, "invalid traversal path at: config/apps/http/servers/tail/routes"));
      api.configPut.mockResolvedValue(err(409, "key already exists: tail"));
      const result = await handler({
        from: "app.tail.ts.net",
        to: ["localhost:3000"],
        server: "tail",
        listen: [":443"],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("key already exists: tail");
    });

    it("still returns the server-not-found recipe when listen is omitted", async () => {
      const handler = await rpHandler();
      api.configPost.mockResolvedValue(err(500, "invalid traversal path at: config/apps/http/servers/nosuch/routes"));
      const result = await handler({ from: "app.local", to: ["localhost:3000"], server: "nosuch" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Server "nosuch" does not exist');
      expect(api.configPut).not.toHaveBeenCalled();
    });
  });

  describe("B3: caddy_add_route listen", () => {
    it("creates the missing server with the given listen and the route in one PUT", async () => {
      const { registerRouteTools } = await import("../tools/routes.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerRouteTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_add_route");
      const route = { match: [{ host: ["static.tail.ts.net"] }], handle: [{ handler: "file_server" }], terminal: true };
      api.configPost.mockResolvedValue(err(500, "invalid traversal path at: config/apps/http/servers/tail/routes"));
      api.configPut.mockResolvedValue(ok());
      const result = await handler({ ...route, server: "tail", listen: [":443"] });
      expect(result.isError).toBeFalsy();
      expect(api.configPut).toHaveBeenCalledWith("apps/http/servers/tail", { listen: [":443"], routes: [route] });
      expect(result.content[0].text).toContain('Server "tail" created on :443');
    });

    it("surfaces a failed create PUT (409) instead of claiming the server was created", async () => {
      const { registerRouteTools } = await import("../tools/routes.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerRouteTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_add_route");
      api.configPost.mockResolvedValue(err(500, "invalid traversal path at: config/apps/http/servers/tail/routes"));
      api.configPut.mockResolvedValue(err(409, "key already exists: tail"));
      const result = await handler({ match: [], handle: [], server: "tail", listen: [":443"] });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("key already exists: tail");
    });

    it("without listen still answers server-not-found and writes nothing", async () => {
      const { registerRouteTools } = await import("../tools/routes.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerRouteTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_add_route");
      api.configPost.mockResolvedValue(err(500, "invalid traversal path at: config/apps/http/servers/nosuch/routes"));
      const result = await handler({ match: [], handle: [], server: "nosuch" });
      expect(result.isError).toBe(true);
      expect(api.configPut).not.toHaveBeenCalled();
    });
  });

  // ── B4: caddy_status private_ranges lint ─────────────────────────────
  describe("B4: private_ranges tailnet lint", () => {
    it("warns when a tailnet-facing server's route guards with private_ranges", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                tail: {
                  listen: ["100.64.0.5:443"],
                  routes: [
                    {
                      match: [
                        {
                          remote_ip: {
                            ranges: ["192.168.0.0/16", "172.16.0.0/12", "10.0.0.0/8", "127.0.0.1/8", "fd00::/8", "::1"],
                          },
                        },
                      ],
                      handle: [],
                    },
                  ],
                },
              },
            },
          },
        }),
      );
      const result = await handler({});
      expect(result.content[0].text).toContain("route 0 uses remote_ip private_ranges");
      expect(result.content[0].text).toContain("100.64.0.0/10");
      expect(result.structuredContent.warnings.length).toBeGreaterThan(0);
      expect(result.structuredContent.warnings[0]).toContain("route 0 uses");
    });

    it("does not warn on a non-tailnet server", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                web: {
                  listen: [":443"],
                  routes: [
                    {
                      match: [{ remote_ip: { ranges: ["10.0.0.0/8", "192.168.0.0/16"] } }],
                      handle: [],
                    },
                  ],
                },
              },
            },
          },
        }),
      );
      const result = await handler({});
      expect(result.structuredContent.warnings).toEqual([]);
    });

    const PRIVATE_RANGES = ["192.168.0.0/16", "172.16.0.0/12", "10.0.0.0/8", "127.0.0.1/8", "fd00::/8", "::1"];

    it("warns when tailnet-facing only via a *.ts.net host matcher on a plain :443 listen", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                tail: {
                  listen: [":443"],
                  routes: [
                    {
                      match: [{ host: ["app.tail.ts.net"] }, { remote_ip: { ranges: PRIVATE_RANGES } }],
                      handle: [],
                    },
                  ],
                },
              },
            },
          },
        }),
      );
      const result = await handler({});
      expect(result.structuredContent.servers[0].tailnetListen).toBe(false);
      expect(result.structuredContent.warnings[0]).toContain("route 0 uses remote_ip private_ranges");
    });

    it("does not warn when the guard's ranges already include the tailnet CIDR", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                tail: {
                  listen: ["100.64.0.5:443"],
                  routes: [{ match: [{ remote_ip: { ranges: [...PRIVATE_RANGES, "100.64.0.0/10"] } }], handle: [] }],
                },
              },
            },
          },
        }),
      );
      const result = await handler({});
      expect(result.structuredContent.warnings).toEqual([]);
    });

    it("names client_ip when that is the matcher guarding the route", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                tail: {
                  listen: ["100.64.0.5:443"],
                  routes: [{ match: [{ client_ip: { ranges: PRIVATE_RANGES } }], handle: [] }],
                },
              },
            },
          },
        }),
      );
      const result = await handler({});
      expect(result.content[0].text).toContain("route 0 uses client_ip private_ranges");
      expect(result.structuredContent.warnings[0]).toContain("client_ip");
    });

    it("warns on a caddy-tailscale plugin network listen (tailscale/<node>:443)", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                tail: {
                  listen: ["tailscale/node:443"],
                  routes: [
                    {
                      match: [
                        {
                          remote_ip: {
                            ranges: ["192.168.0.0/16", "172.16.0.0/12", "10.0.0.0/8", "127.0.0.1/8", "fd00::/8", "::1"],
                          },
                        },
                      ],
                      handle: [],
                    },
                  ],
                },
              },
            },
          },
        }),
      );
      const result = await handler({});
      expect(result.structuredContent.servers[0].tailnetListen).toBe(true);
      expect(result.content[0].text).toContain("tailnet interface: tailscale/node:443");
      expect(result.structuredContent.warnings[0]).toContain("route 0 uses remote_ip private_ranges");
    });

    it("warns on a private_ranges guard inside a subroute (Caddyfile handle block)", async () => {
      const { registerOperationalTools } = await import("../tools/operational.js");
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      registerOperationalTools(mockServer as any);
      const handler = getToolHandler(mockServer, "caddy_status");
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                tail: {
                  listen: [":443"],
                  routes: [
                    {
                      match: [{ host: ["app.tail.ts.net"] }],
                      handle: [
                        {
                          handler: "subroute",
                          routes: [
                            {
                              match: [
                                {
                                  remote_ip: {
                                    ranges: [
                                      "192.168.0.0/16",
                                      "172.16.0.0/12",
                                      "10.0.0.0/8",
                                      "127.0.0.1/8",
                                      "fd00::/8",
                                      "::1",
                                    ],
                                  },
                                },
                              ],
                              handle: [],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
        }),
      );
      const result = await handler({});
      expect(result.content[0].text).toContain("route 0/subroute 0 uses remote_ip private_ranges");
      expect(result.structuredContent.warnings[0]).toContain("route 0/subroute 0");
    });
  });
});
