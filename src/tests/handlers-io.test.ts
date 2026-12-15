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
};

beforeEach(() => {
  delete process.env.CADDY_ADMIN_URL;
  delete process.env.CADDY_MCP_SNAPSHOT_DIR;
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

  describe("caddy_adapt", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerAdaptTools } = await import("../tools/adapt.js");
      registerAdaptTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_adapt");
    });

    it("separates warnings from result", async () => {
      api.adapt.mockResolvedValue(
        ok({
          result: { apps: { http: {} } },
          warnings: [{ directive: "tls", message: "deprecated option" }],
        }),
      );

      const result = await handler({ config: "example.com { }", adapter: "caddyfile" });

      expect(result.content).toHaveLength(2);
      expect(result.content[0].text).toContain("Warnings:");
      expect(result.content[0].text).toContain("  - (tls): deprecated option");
      expect(result.content[1].text).toContain('"apps"');
    });

    it("prints a warning as Caddy does: file:line, the directive only when sent, never 'unknown'", async () => {
      // The same rendering caddy_load gives its adapter warnings. The common
      // "input is not formatted" warning carries file and line but no
      // directive; it used to print as "unknown: ..." with its location lost.
      api.adapt.mockResolvedValue(
        ok({
          result: { apps: {} },
          warnings: [
            { file: "Caddyfile", line: 2, message: "Caddyfile input is not formatted" },
            { file: "Caddyfile", line: 7, directive: "tls", message: "deprecated option" },
            { message: "bare message" },
          ],
        }),
      );

      const result = await handler({ config: "example.com { }", adapter: "caddyfile" });

      expect(result.content[0].text).toBe(
        "Warnings:\n" +
          "  - Caddyfile:2: Caddyfile input is not formatted\n" +
          "  - Caddyfile:7 (tls): deprecated option\n" +
          "  - bare message",
      );
      expect(result.content[0].text).not.toContain("unknown");
    });

    it("returns only result when no warnings", async () => {
      api.adapt.mockResolvedValue(
        ok({
          result: { apps: {} },
          warnings: [],
        }),
      );

      const result = await handler({ config: "example.com { }", adapter: "caddyfile" });

      expect(result.content).toHaveLength(1);
      expect(result.content[0].text).toContain('"apps"');
    });
  });

  describe("formatResult", () => {
    it('returns "OK" for empty string data', async () => {
      const { formatResult } = await import("../format.js");
      const result = formatResult({ ok: true, status: 200, data: "" });
      expect(result.content[0].text).toBe("OK");
    });

    it('returns "OK" for undefined data', async () => {
      const { formatResult } = await import("../format.js");
      const result = formatResult({ ok: true, status: 200 });
      expect(result.content[0].text).toBe("OK");
    });

    it("returns JSON-stringified data for objects", async () => {
      const { formatResult } = await import("../format.js");
      const result = formatResult({ ok: true, status: 200, data: { key: "value" } });
      expect(result.content[0].text).toContain('"key": "value"');
    });

    it("returns error text for failed responses", async () => {
      const { formatResult } = await import("../format.js");
      const result = formatResult({ ok: false, status: 404, error: "not found" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("not found");
    });

    it('renders a null body as the literal "null"', async () => {
      // Caddy returns null for an empty config, so caddy_config_get against a
      // fresh instance lands here. Pinning current behavior: "null" (a truthy
      // string) wins over the "OK" fallback.
      const { formatResult } = await import("../format.js");
      const result = formatResult({ ok: true, status: 200, data: null });
      expect(result.content[0].text).toBe("null");
    });

    it("falls back to the status code when a failed response carries no error text", async () => {
      const { formatResult } = await import("../format.js");
      const result = formatResult({ ok: false, status: 503 });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("Error: HTTP 503");
    });

    // `warnings` is set only by POST /load (see readLoadBody in api.ts). These pin
    // how they render: readable for the shape Caddy 2.11.4 sends, verbatim JSON
    // for anything else, and in the same content item as the result either way.
    describe("adapter warnings", () => {
      const NOT_FORMATTED = "Caddyfile input is not formatted; run 'caddy fmt --overwrite' to fix inconsistencies";

      it("appends them to a success, in the form Caddy's own Warning.String() uses", async () => {
        const { formatResult } = await import("../format.js");
        const result = formatResult({
          ok: true,
          status: 200,
          warnings: [
            { file: "Caddyfile", line: 2, message: NOT_FORMATTED },
            { file: "Caddyfile", line: 9, directive: "header_up", message: "unnecessary header_up X-Forwarded-For" },
          ],
        });
        expect(result.isError).toBeUndefined();
        expect(result.content).toHaveLength(1);
        expect(result.content[0].text).toBe(
          `OK\n\nAdapter warnings (2):\n  - Caddyfile:2: ${NOT_FORMATTED}\n` +
            "  - Caddyfile:9 (header_up): unnecessary header_up X-Forwarded-For",
        );
      });

      it("appends them to an error in the SAME content item, so a client reading content[0] sees both", async () => {
        const { formatResult } = await import("../format.js");
        const result = formatResult({
          ok: false,
          status: 200,
          error: '{"error":"loading config: boom"}',
          warnings: [{ file: "Caddyfile", line: 2, message: NOT_FORMATTED }],
        });
        expect(result.isError).toBe(true);
        expect(result.content).toHaveLength(1);
        expect(result.content[0].text).toBe(
          `Error: {"error":"loading config: boom"}\n\nAdapter warnings (1):\n  - Caddyfile:2: ${NOT_FORMATTED}`,
        );
      });

      it("prints only the parts a warning carries: Caddy omits every empty field", async () => {
        const { formatResult } = await import("../format.js");
        const text = formatResult({
          ok: true,
          status: 200,
          warnings: [
            { message: "bare" },
            { line: 4, message: "line only" },
            { file: "Caddyfile", message: "file only" },
            { directive: "tls", message: "directive only" },
          ],
        }).content[0].text;
        expect(text).toContain("\n  - bare\n");
        expect(text).toContain("\n  - line 4: line only\n");
        expect(text).toContain("\n  - Caddyfile: file only\n");
        expect(text).toContain("\n  - (tls): directive only");
      });

      // Lossless: a warning this code does not fully recognize is printed whole,
      // never trimmed to the fields it knows -- a later Caddy, or a third-party
      // adapter, can add to the shape.
      it.each([
        ["an unknown extra field", { file: "Caddyfile", line: 2, message: "m", severity: "info" }],
        ["no message", { file: "Caddyfile", line: 2 }],
        ["an empty message", { file: "Caddyfile", line: 2, message: "" }],
        ["a line that is not a number", { file: "Caddyfile", line: "2", message: "m" }],
        ["a file that is not a string", { file: 7, message: "m" }],
        ["a directive that is not a string", { directive: ["tls"], message: "m" }],
        ["a plain string", "just a string"],
        ["a number", 42],
        ["null", null],
        ["an array", [1, 2]],
      ])("prints a warning with %s as its JSON", async (_label, warning) => {
        const { formatResult } = await import("../format.js");
        const text = formatResult({ ok: true, status: 200, warnings: [warning] }).content[0].text;
        expect(text).toBe(`OK\n\nAdapter warnings (1):\n  - ${JSON.stringify(warning)}`);
      });

      it("adds nothing for an empty warnings array", async () => {
        const { formatResult } = await import("../format.js");
        expect(formatResult({ ok: true, status: 200, warnings: [] }).content[0].text).toBe("OK");
        expect(formatResult({ ok: false, status: 400, error: "bad", warnings: [] }).content[0].text).toBe("Error: bad");
      });
    });
  });

  describe("caddy_adapt defensive branches", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerAdaptTools } = await import("../tools/adapt.js");
      registerAdaptTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_adapt");
    });

    it("emits 'OK (no output)' when adapt response has warnings but no result field", async () => {
      // Warning-only responses are real -- e.g. a Caddyfile that adapts to an
      // empty/null result while still emitting a deprecation warning.
      api.adapt.mockResolvedValue(
        ok({
          warnings: [{ directive: "tls", message: "deprecated option" }],
          // no result field
        }),
      );
      const result = await handler({ config: "x", adapter: "caddyfile" });
      expect(result.content).toHaveLength(2);
      expect(result.content[0].text).toContain("Warnings:");
      expect(result.content[1].text).toBe("OK (no output)");
    });

    it("falls back on a warning object whose fields are the wrong type", async () => {
      // Adapter modules are third-party; a warning with a numeric directive or
      // an object message must still render rather than print [object Object].
      api.adapt.mockResolvedValue(
        ok({
          result: { apps: {} },
          warnings: [
            { directive: 42, message: "numeric directive" },
            { directive: "tls", message: { nested: "object message" } },
          ],
        }),
      );

      const text = (await handler({ config: "x", adapter: "caddyfile" })).content[0].text;

      // Off-shape warnings print whole, as their JSON, rather than half-parsed.
      expect(text).toContain('  - {"directive":42,"message":"numeric directive"}');
      expect(text).toContain('  - {"directive":"tls","message":{"nested":"object message"}}');
      expect(text).not.toContain("unknown");
    });

    it("treats a non-array warnings field as no warnings", async () => {
      api.adapt.mockResolvedValue(ok({ result: { apps: {} }, warnings: "not-an-array" }));

      const result = await handler({ config: "x", adapter: "caddyfile" });

      expect(result.content).toHaveLength(1);
      expect(result.content[0].text).toContain('"apps"');
    });

    it("renders a non-object warning entry as its JSON", async () => {
      // formatWarning's defensive path: warnings array contains a primitive.
      api.adapt.mockResolvedValue(
        ok({
          result: { apps: {} },
          warnings: ["just a string", 42],
        }),
      );
      const result = await handler({ config: "x", adapter: "caddyfile" });
      expect(result.content[0].text).toBe('Warnings:\n  - "just a string"\n  - 42');
    });
  });

  describe("resource handlers", () => {
    /** Capture and invoke a registered resource handler by name. */
    async function getResourceHandler(name: string) {
      const mockServer = { registerTool: vi.fn(), registerResource: vi.fn() };
      const { registerResources } = await import("../resources.js");
      registerResources(mockServer as any);
      const call = mockServer.registerResource.mock.calls.find((c: any[]) => c[0] === name);
      if (!call) throw new Error(`Resource "${name}" not registered`);
      // server.registerResource signature is (name, uri, config, handler) -- handler is last.
      return call[call.length - 1] as () => Promise<any>;
    }

    it("caddy://config: JSON mimeType + body on success", async () => {
      api.configGet.mockResolvedValue(ok({ apps: { http: {} } }));
      const handler = await getResourceHandler("caddy-config");
      const result = await handler();
      expect(result.contents[0].mimeType).toBe("application/json");
      expect(() => JSON.parse(result.contents[0].text)).not.toThrow();
    });

    it("caddy://config: renders a config-less instance as null, not as an empty config", async () => {
      // Caddy answers `null` when there is NO config (never loaded, or
      // root-deleted). Rendering that as {} made it indistinguishable from a
      // loaded config that happens to be empty.
      api.configGet.mockResolvedValueOnce(ok(null));
      let handler = await getResourceHandler("caddy-config");
      let result = await handler();
      expect(result.contents[0].mimeType).toBe("application/json");
      expect(result.contents[0].text).toBe("null");

      api.configGet.mockResolvedValueOnce(ok({}));
      handler = await getResourceHandler("caddy-config");
      result = await handler();
      expect(result.contents[0].text).toBe("{}");
    });

    it("caddy://config: text/plain mimeType + Error: prefix on failure", async () => {
      api.configGet.mockResolvedValue(err(500, "down"));
      const handler = await getResourceHandler("caddy-config");
      const result = await handler();
      expect(result.contents[0].mimeType).toBe("text/plain");
      expect(result.contents[0].text).toMatch(/^Error: /);
    });

    it("caddy://upstreams: JSON mimeType on success, text/plain on failure", async () => {
      api.getUpstreams.mockResolvedValueOnce(ok([{ address: "localhost:3000", num_requests: 0 }]));
      let handler = await getResourceHandler("caddy-upstreams");
      let result = await handler();
      expect(result.contents[0].mimeType).toBe("application/json");

      api.getUpstreams.mockResolvedValueOnce(err(0, "fetch failed"));
      handler = await getResourceHandler("caddy-upstreams");
      result = await handler();
      expect(result.contents[0].mimeType).toBe("text/plain");
      expect(result.contents[0].text).toMatch(/^Error: /);
    });

    it("caddy://servers: JSON mimeType on success, text/plain on failure", async () => {
      api.configGet.mockResolvedValueOnce(ok({ srv0: { listen: [":443"], routes: [] } }));
      let handler = await getResourceHandler("caddy-servers");
      let result = await handler();
      expect(result.contents[0].mimeType).toBe("application/json");

      api.configGet.mockResolvedValueOnce(err(404, "not found"));
      handler = await getResourceHandler("caddy-servers");
      result = await handler();
      expect(result.contents[0].mimeType).toBe("text/plain");
      expect(result.contents[0].text).toMatch(/^Error: /);
    });

    it.each([
      ["a null config", '{"error":"invalid traversal path at: config/apps"}'],
      ["a config with no http app", '{"error":"invalid traversal path at: config/apps/http"}'],
    ])("caddy://servers: %s reads as {} instead of a traversal error", async (_label, body) => {
      // What a live Caddy answers when nothing above `servers` exists. That is
      // "no servers", which caddy_list_servers already says in words.
      api.configGet.mockResolvedValueOnce(err(400, body));
      const handler = await getResourceHandler("caddy-servers");
      const result = await handler();

      expect(result.contents[0].mimeType).toBe("application/json");
      expect(JSON.parse(result.contents[0].text)).toEqual({});
    });

    it("caddy://servers: describes itself as raw config, not a summary", async () => {
      const mockServer = { registerTool: vi.fn(), registerResource: vi.fn() };
      const { registerResources } = await import("../resources.js");
      registerResources(mockServer as any);
      const call = mockServer.registerResource.mock.calls.find((c: any[]) => c[0] === "caddy-servers");
      const description = call?.[2]?.description as string;

      expect(description).toContain("Raw JSON config");
      expect(description).not.toMatch(/^Summary/);
    });

    it.each([
      ["caddy-config", "configGet"],
      ["caddy-upstreams", "getUpstreams"],
      ["caddy-servers", "configGet"],
    ])("%s: renders {} when the read succeeds with no body", async (resource, method) => {
      // Caddy returns an empty body for an absent config subtree, so `data` is
      // undefined -- the `?? {}` fallback keeps the resource valid JSON instead
      // of emitting the string "undefined".
      (api as any)[method].mockResolvedValueOnce(ok(undefined));
      const handler = await getResourceHandler(resource);
      const result = await handler();

      expect(result.contents[0].mimeType).toBe("application/json");
      expect(JSON.parse(result.contents[0].text)).toEqual({});
    });

    it("caddy://metrics: renders a non-string body as JSON, not [object Object]", async () => {
      api.getMetrics.mockResolvedValueOnce(ok({ unexpected: "json" }));
      const handler = await getResourceHandler("caddy-metrics");
      const result = await handler();

      expect(result.contents[0].mimeType).toBe("text/plain");
      expect(result.contents[0].text).not.toContain("[object Object]");
      expect(JSON.parse(result.contents[0].text)).toEqual({ unexpected: "json" });
    });

    it("caddy://metrics: text/plain mimeType in both success and failure", async () => {
      api.getMetrics.mockResolvedValueOnce(ok("# HELP foo bar\nfoo 1\n"));
      let handler = await getResourceHandler("caddy-metrics");
      let result = await handler();
      expect(result.contents[0].mimeType).toBe("text/plain");
      expect(result.contents[0].text).toContain("foo 1");

      api.getMetrics.mockResolvedValueOnce(err(0, "Cannot connect"));
      handler = await getResourceHandler("caddy-metrics");
      result = await handler();
      expect(result.contents[0].mimeType).toBe("text/plain");
      expect(result.contents[0].text).toMatch(/^Error: /);
    });

    it("caddy://metrics: caps the body at 500 lines plus a truncation comment", async () => {
      // The README documents a 500-line cap on this resource. Every other max_lines
      // assertion goes through the caddy_metrics tool, so this is the only guard on
      // the resource path. No `# EOF` in the body keeps the re-append path out of scope.
      const sampleLines = Array.from({ length: 600 }, (_, i) => `metric_${i} 1`);
      api.getMetrics.mockResolvedValueOnce(ok(`${sampleLines.join("\n")}\n`));
      const handler = await getResourceHandler("caddy-metrics");
      const result = await handler();
      const lines = result.contents[0].text.split("\n");

      expect(lines).toHaveLength(501);
      expect(lines.slice(0, 500)).toEqual(sampleLines.slice(0, 500));
      expect(lines[500]).toBe("# [truncated, 100 lines omitted; max_lines=500 -- use filter or raise max_lines]");
    });

    it.each([
      ["caddy-config", "configGet"],
      ["caddy-upstreams", "getUpstreams"],
      ["caddy-servers", "configGet"],
      ["caddy-metrics", "getMetrics"],
    ])("%s: falls back to the status code when the failure carries no error text", async (resource, method) => {
      // `error` is optional on ApiResponse -- only the failure paths api.ts
      // builds itself are guaranteed to fill it, so a body-less non-2xx can
      // arrive without one. Interpolating it bare rendered the literal string
      // "Error: undefined" to the client, which says nothing; the status at
      // least reports what the server answered.
      (api as any)[method].mockResolvedValueOnce({ ok: false, status: 503 });
      const handler = await getResourceHandler(resource);
      const result = await handler();

      expect(result.contents[0].mimeType).toBe("text/plain");
      expect(result.contents[0].text).toBe("Error: HTTP 503");
    });

    describe("resource templates", () => {
      /** Capture and invoke a registered template handler by resource name. */
      async function getTemplateHandler(name: string) {
        const mockServer = { registerTool: vi.fn(), registerResource: vi.fn() };
        const { registerResources } = await import("../resources.js");
        registerResources(mockServer as any);
        const call = mockServer.registerResource.mock.calls.find((c: any[]) => c[0] === name);
        if (!call) throw new Error(`Template "${name}" not registered`);
        return call[call.length - 1] as (uri: URL, vars: Record<string, unknown>) => Promise<any>;
      }

      it("caddy-config-path: decodes a percent-encoded path once, and renders an empty body as null", async () => {
        api.configGet.mockResolvedValueOnce(ok(undefined));
        const handler = await getTemplateHandler("caddy-config-path");
        const result = await handler(new URL("caddy://config/apps/http/servers/a%20b"), {
          path: "apps/http/servers/a%20b",
        });

        expect(api.configGet).toHaveBeenCalledWith("apps/http/servers/a b");
        expect(result.contents[0].mimeType).toBe("application/json");
        expect(result.contents[0].text).toBe("null");
        expect(result.contents[0].uri).toBe("caddy://config/apps/http/servers/a%20b");
      });

      it("caddy-config-path: surfaces a failed read as text/plain error text", async () => {
        api.configGet.mockResolvedValueOnce(err(400, "invalid traversal path at: config/apps//http"));
        const handler = await getTemplateHandler("caddy-config-path");
        const result = await handler(new URL("caddy://config/apps//http"), { path: "apps//http" });

        expect(result.contents[0].mimeType).toBe("text/plain");
        expect(result.contents[0].text).toBe("Error: invalid traversal path at: config/apps//http");
      });

      it("caddy-server-routes: renders [] when the server exists with no routes key", async () => {
        api.configGet.mockResolvedValueOnce(ok(undefined));
        const handler = await getTemplateHandler("caddy-server-routes");
        const result = await handler(new URL("caddy://servers/srv0/routes"), { name: "srv0" });

        expect(api.configGet).toHaveBeenCalledWith("apps/http/servers/srv0/routes");
        expect(result.contents[0].mimeType).toBe("application/json");
        expect(JSON.parse(result.contents[0].text)).toEqual([]);
      });

      it("caddy-server-routes: decodes a percent-encoded server name before the path", async () => {
        api.configGet.mockResolvedValueOnce(ok([{ handle: [] }]));
        const handler = await getTemplateHandler("caddy-server-routes");
        await handler(new URL("caddy://servers/srv%200/routes"), { name: "srv%200" });

        expect(api.configGet).toHaveBeenCalledWith("apps/http/servers/srv 0/routes");
      });
    });
  });
});
