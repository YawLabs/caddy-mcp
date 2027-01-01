import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCaddyServer, version } from "../server.js";
import { builtCliSkipReason, DIST_CLI, REPO_ROOT } from "./helpers/built-cli.js";

const require_ = createRequire(import.meta.url);
const pkg = require_("../../package.json") as { version: string };

// See src/tests/helpers/built-cli.ts: a missing OR stale build skips.
const BUILT_CLI_SKIP = builtCliSkipReason(DIST_CLI, join(REPO_ROOT, "src"));
if (BUILT_CLI_SKIP) console.warn(`[server.test] skipping the built-CLI tests: ${BUILT_CLI_SKIP}`);
/** Appended to the built-CLI describe names, so a skip says why in the report. */
const BUILT_CLI_NOTE = BUILT_CLI_SKIP ? ` (skipped: ${BUILT_CLI_SKIP})` : "";

// Pin the two variables that decide where these tests reach. Exported in a developer
// shell, CADDY_ADMIN_URL as a unix:// or path-prefixed URL would send the
// fetch-mocked GHSA tests down the socket transport (a live Caddy) or to other
// paths, and CADDY_MCP_SNAPSHOT_DIR would have them write and prune a real
// directory. The spawned-CLI tests are unaffected: they pass their own env.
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

/**
 * Connect the real server to a real MCP client over an in-memory transport.
 *
 * Every other test in this suite registers tools against a hand-rolled
 * `{ registerTool: vi.fn(), registerResource: vi.fn() }`, which records names and validates
 * NOTHING. The real McpServer converts each zod shape into a JSON Schema at
 * registration time and serializes it on tools/list -- so a schema the SDK
 * rejects passes every mock-based test and throws on first launch. This is the
 * only path that catches that class of break.
 */
async function connectedClient() {
  const server = createCaddyServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "caddy-mcp-test", version: "0.0.0" }, { capabilities: {} });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

describe("server assembly", () => {
  let open: Client | undefined;

  afterEach(async () => {
    await open?.close();
    open = undefined;
  });

  it("serves tools/list over a real transport with all 18 tools", async () => {
    open = await connectedClient();
    const { tools } = await open.listTools();

    expect(tools).toHaveLength(18);
    expect(new Set(tools.map((t) => t.name)).size).toBe(18);
    for (const tool of tools) {
      expect(tool.name).toMatch(/^caddy_/);
      expect(tool.description).toBeTruthy();
    }
  });

  it("gives every tool a human-readable title", async () => {
    // `title` is optional in the MCP Tool schema, so a typo or a dropped field in
    // a registerTool config passes every handler test; this reads what a host sees.
    open = await connectedClient();
    const { tools } = await open.listTools();

    for (const tool of tools) {
      expect(tool.title, `${tool.name} has no title`).toBeTruthy();
    }
  });

  it("serializes every tool's input schema to a valid JSON Schema object", async () => {
    // The assertion a vi.fn() mock cannot make: the zod shape survived
    // conversion and round-tripped through JSON-RPC intact.
    open = await connectedClient();
    const { tools } = await open.listTools();

    for (const tool of tools) {
      expect(tool.inputSchema, `${tool.name} has no inputSchema`).toBeDefined();
      expect(tool.inputSchema.type, `${tool.name} schema is not an object schema`).toBe("object");
      // Must survive a JSON round-trip -- that is what the transport does.
      expect(() => JSON.parse(JSON.stringify(tool.inputSchema))).not.toThrow();
    }
  });

  it("exposes the documented required/optional params on a representative tool", async () => {
    // Guards against a schema that serializes but loses its shape --
    // caddy_reverse_proxy's `from`/`to` are required, `server`/`id`/`listen` are not.
    open = await connectedClient();
    const { tools } = await open.listTools();
    const rp = tools.find((t) => t.name === "caddy_reverse_proxy");

    expect(rp).toBeDefined();
    const schema = rp?.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
      "from",
      "healthCheck",
      "id",
      "listen",
      "loadBalancing",
      "loadBalancingField",
      "retries",
      "server",
      "to",
      "tryDuration",
      "tryInterval",
    ]);
    expect((schema.required ?? []).sort()).toEqual(["from", "to"]);
  });

  it("exposes the server's instructions over the handshake", async () => {
    open = await connectedClient();
    expect(open.getInstructions()).toContain("confirm=true");
  });

  it("advertises prompts/list and resource templates over the real transport", async () => {
    open = await connectedClient();
    const { prompts } = await open.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual([
      "add_reverse_proxy",
      "add_subdomain",
      "diagnose_upstream",
      "enable_https",
      "migrate_caddyfile",
      "rollback_config",
    ]);
    const { resourceTemplates } = await open.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toContain("caddy://config/{+path}");
  });

  it("serves prompts/get for each documented prompt, and rejects a missing required argument", async () => {
    open = await connectedClient();

    const rp = await open.getPrompt({
      name: "add_reverse_proxy",
      arguments: { from: "api.example.com", to: "localhost:3000" },
    });
    expect(rp.messages[0]?.content).toMatchObject({ type: "text" });
    expect(String((rp.messages[0]?.content as { text: string }).text)).toContain("caddy_reverse_proxy");

    const https = await open.getPrompt({ name: "enable_https", arguments: { email: "ops@example.com" } });
    expect(String((https.messages[0]?.content as { text: string }).text)).toContain('action: "set_email"');

    const rb = await open.getPrompt({ name: "rollback_config" });
    expect(String((rb.messages[0]?.content as { text: string }).text)).toContain('action: "apply"');
    // rollback_config previews with caddy_revert action diff before applying.
    expect(String((rb.messages[0]?.content as { text: string }).text)).toContain("diff");

    const diag = await open.getPrompt({ name: "diagnose_upstream", arguments: { host: "api.example.com" } });
    expect(String((diag.messages[0]?.content as { text: string }).text)).toContain("caddy_upstreams");
    // diagnose_upstream names the two caddy_metrics filters to try.
    expect(String((diag.messages[0]?.content as { text: string }).text)).toContain("caddy_http_request");
    expect(String((diag.messages[0]?.content as { text: string }).text)).toContain("reverse_proxy");

    const sub = await open.getPrompt({
      name: "add_subdomain",
      arguments: { host: "a.example.com", upstream: "localhost:3000" },
    });
    expect(String((sub.messages[0]?.content as { text: string }).text)).toContain("caddy_reverse_proxy");

    const mig = await open.getPrompt({
      name: "migrate_caddyfile",
      arguments: { caddyfile: "example.com { respond hi }" },
    });
    expect(String((mig.messages[0]?.content as { text: string }).text)).toContain("caddy_adapt");

    await expect(open.getPrompt({ name: "enable_https", arguments: {} })).rejects.toThrow(
      /Invalid arguments for prompt/,
    );
  });

  it("advertises caddy_adapt's description as returning 'any warnings', not 'risk warnings'", async () => {
    open = await connectedClient();
    const { tools } = await open.listTools();
    const adapt = tools.find((t) => t.name === "caddy_adapt");
    expect(adapt?.description).toContain("any warnings");
    expect(adapt?.description).not.toContain("risk warnings");
  });

  it("serves structuredContent for caddy_status validated against its outputSchema", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ apps: { http: { servers: {} } } }), { status: 200 }),
    ) as any;
    try {
      open = await connectedClient();
      const res = (await open.callTool({ name: "caddy_status", arguments: {} })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent?: { servers: unknown[]; warnings: string[] };
      };
      expect(res.isError, res.content[0]?.text).toBeFalsy();
      expect(res.structuredContent).toEqual({ servers: [], warnings: [] });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // GHSA-6859-g3p8-jc93 was about what a HOST sees: a client that auto-approves
  // on destructiveHint:false let a root caddy_config_set replace the entire
  // config unasked. tools.test.ts reads the raw argument handed to registerTool,
  // which would still pass if the SDK dropped or misread it -- this reads what
  // actually crosses the wire.
  it("advertises caddy_config_set as destructive, with an optional boolean confirm, over tools/list", async () => {
    open = await connectedClient();
    const { tools } = await open.listTools();
    const set = tools.find((t) => t.name === "caddy_config_set");

    expect(set).toBeDefined();
    expect(set?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    const schema = set?.inputSchema as {
      properties?: Record<string, { type?: string; default?: unknown }>;
      required?: string[];
    };
    expect(schema.properties?.confirm?.type).toBe("boolean");
    expect(schema.properties?.confirm?.default).toBe(false);
    expect(schema.required ?? []).not.toContain("confirm");
  });

  it("serves resources/list with the four caddy:// resources", async () => {
    open = await connectedClient();
    const { resources } = await open.listResources();

    expect(resources).toHaveLength(4);
    expect(resources.map((r) => r.uri).sort()).toEqual([
      "caddy://config",
      "caddy://metrics",
      "caddy://servers",
      "caddy://upstreams",
    ]);
  });
});

// The advisory's own reproduction, driven the way the reporter drove it: a real
// MCP client and a real tools/call, so zod's schema defaults are applied exactly
// as they are for a host. The handler tests call the handler directly and skip
// that layer, so a schema that lost `confirm` -- or defaulted it to anything
// but false -- would get past every one of them.
describe("GHSA-6859-g3p8-jc93 over the real protocol", () => {
  const originalFetch = globalThis.fetch;
  let open: Client | undefined;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await open?.close();
    open = undefined;
  });

  type CallResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
  const lockprobe = { apps: { http: { servers: { lockprobe: { listen: [":9595"], routes: [] } } } } };

  it("refuses the advisory's PoC call -- a root path with no confirm -- and sends nothing to Caddy", async () => {
    const sent: string[] = [];
    globalThis.fetch = vi.fn(async (url: any, opts: any) => {
      sent.push(`${opts?.method ?? "GET"} ${new URL(String(url)).pathname}`);
      return new Response("{}", { status: 200 });
    }) as any;
    open = await connectedClient();

    const res = (await open.callTool({
      name: "caddy_config_set",
      arguments: { path: "", value: lockprobe },
    })) as CallResult;

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("ENTIRE config");
    expect(res.content[0].text).toContain("confirm=true");
    expect(sent).toEqual([]);
  });

  it("lets the same call through once confirm=true arrives over the wire, reading first and writing the canonical root", async () => {
    // Proves confirm survives the schema as `true`, not only that its default
    // is false: the handler reads the config, then PATCHes /config/ (the
    // default mode, applied by zod), and reports the snapshot.
    const sent: string[] = [];
    globalThis.fetch = vi.fn(async (url: any, opts: any) => {
      const method = opts?.method ?? "GET";
      sent.push(`${method} ${new URL(String(url)).pathname}`);
      return method === "GET"
        ? new Response(JSON.stringify({ apps: { http: { servers: { srv0: { listen: [":8080"] } } } } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        : new Response(null, { status: 200 });
    }) as any;
    open = await connectedClient();

    const res = (await open.callTool({
      name: "caddy_config_set",
      arguments: { path: "/config/...", value: lockprobe, confirm: true },
    })) as CallResult;

    expect(res.isError, res.content[0]?.text).toBeFalsy();
    expect(sent).toEqual(["GET /config/", "PATCH /config/"]);
    expect(res.content[0].text).toContain("Replaced the entire config");
    expect(res.content[0].text).toContain("trigger=caddy_config_set");
  });

  it("sends If-Match on a caddy_config_by_id delete over the wire (D2)", async () => {
    // The by-id write path used to prime nothing under its own write path, so the
    // DELETE went out with no If-Match at all. The handler now GETs the write path
    // first; its ETag is cached under that path and echoed on the DELETE. This is
    // a wire-level test (real client -> real server -> stub fetch) because the
    // handler-level tests mock api.configByIdDelete and cannot show the header.
    const sent: Array<{ method: string; path: string; ifMatch: string | null }> = [];
    const RESOLVED = "/config/apps/http/servers/srv0/routes/0";
    const PROBE_ETAG = `"${RESOLVED}/@id abc123"`;
    const WRITE_ETAG = `"${RESOLVED} abc123"`;
    globalThis.fetch = vi.fn(async (url: any, opts: any) => {
      const u = new URL(String(url));
      const method = opts?.method ?? "GET";
      sent.push({ method, path: u.pathname, ifMatch: opts?.headers?.["If-Match"] ?? null });
      if (method === "GET" && u.pathname.endsWith("/%40id")) {
        // The resolve probe: GET /id/r1/@id, whose ETag carries the resolved path + /@id.
        return new Response(JSON.stringify({ "@id": "r1" }), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: PROBE_ETAG },
        });
      }
      if (method === "GET") {
        // The priming GET of the write path /id/r1: Caddy answers with the ETag of
        // the resolved config path (handleConfig writes r.URL.Path after rewrite).
        return new Response(JSON.stringify({ "@id": "r1", handle: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: WRITE_ETAG },
        });
      }
      return new Response(null, { status: 200 });
    }) as any;
    open = await connectedClient();

    const res = (await open.callTool({
      name: "caddy_config_by_id",
      arguments: { id: "r1", action: "delete", confirm: true },
    })) as CallResult;

    expect(res.isError, res.content[0]?.text).toBeFalsy();
    const del = sent.find((s) => s.method === "DELETE");
    expect(del).toBeDefined();
    expect(del?.path).toBe("/id/r1");
    expect(del?.ifMatch).toBe(WRITE_ETAG);
  });

  it("decodes percent-encoded template variables once before the config read", async () => {
    // UriTemplate.match returns variables still percent-encoded; api.configGet
    // encodes each segment again, so without a decode "a b" would be read as a
    // key literally named "a%20b" and any key with a space would be unreachable.
    const paths: string[] = [];
    globalThis.fetch = vi.fn(async (url: any) => {
      paths.push(new URL(String(url)).pathname);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as any;
    open = await connectedClient();

    const byPath = await open.readResource({ uri: "caddy://config/apps/http/servers/a%20b%2Fc" });
    // Decoded once ("a b/c"), then api.configGet re-encodes per segment -- the same
    // reading caddy_config_get gives a path written "a b/c" (%2F is a separator there too).
    expect(paths.at(-1)).toBe("/config/apps/http/servers/a%20b/c");
    expect(byPath.contents[0]?.mimeType).toBe("application/json");

    await open.readResource({ uri: "caddy://servers/srv%200/routes" });
    expect(paths.at(-1)).toBe("/config/apps/http/servers/srv%200/routes");
  });

  it("surfaces a traversal error from caddy://servers/{name}/routes as an error, not as []", async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "invalid traversal path at: config/apps/http/servers/typo/routes" }), {
          status: 400,
        }),
    ) as any;
    open = await connectedClient();

    const res = await open.readResource({ uri: "caddy://servers/typo/routes" });
    const item = res.contents[0];
    expect(item?.mimeType).toBe("text/plain");
    expect(item && "text" in item ? item.text : "").toMatch(/^Error: .*invalid traversal path/);
  });

  it("serves structuredContent for caddy_config_get validated against its outputSchema", async () => {
    globalThis.fetch = vi.fn(async (url: any) => {
      const pathname = new URL(String(url)).pathname;
      const body = pathname === "/config/apps" ? { http: {} } : { apps: { http: {} } };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as any;
    open = await connectedClient();

    const res = (await open.callTool({ name: "caddy_config_get", arguments: { path: "apps" } })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent?: { data: unknown };
    };
    expect(res.isError, res.content[0]?.text).toBeFalsy();
    expect(res.structuredContent).toEqual({ data: { http: {} } });
  });
});

describe("built-CLI staleness gate", () => {
  let root: string;
  // Fixed instants, set with utimes, so the order does not depend on how fast
  // the files are written.
  const OLD = new Date("2026-01-01T00:00:00Z");
  const NEW = new Date("2026-01-02T00:00:00Z");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "caddy-mcp-dist-"));
    mkdirSync(join(root, "src", "tools"), { recursive: true });
    mkdirSync(join(root, "src", "tests"), { recursive: true });
    mkdirSync(join(root, "dist"));
    for (const f of ["src/api.ts", "src/tools/routes.ts", "src/tests/x.test.ts", "dist/index.js"]) {
      writeFileSync(join(root, f), "");
      utimesSync(join(root, f), OLD, OLD);
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const reason = () => builtCliSkipReason(join(root, "dist", "index.js"), join(root, "src"));

  it("runs against a build no older than the source", () => {
    expect(reason()).toBeUndefined();
  });

  it("skips when there is no build", () => {
    rmSync(join(root, "dist", "index.js"));
    expect(reason()).toBe("dist/index.js is not built");
  });

  it("skips, naming the file, when a nested source file is newer than the build", () => {
    utimesSync(join(root, "src", "tools", "routes.ts"), NEW, NEW);
    expect(reason()).toBe("dist/index.js is older than src/tools/routes.ts -- run npm run build");
  });

  it("ignores a newer file under src/tests, which is not in the bundle", () => {
    utimesSync(join(root, "src", "tests", "x.test.ts"), NEW, NEW);
    expect(reason()).toBeUndefined();
  });
});

describe("version resolution", () => {
  it("resolves the package version at import time", () => {
    // Covers the createRequire(import.meta.url) branch of resolveVersion --
    // the one that runs unbundled from dist/ or source.
    expect(version).toBe(pkg.version);
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("reports the same version through the McpServer handshake", async () => {
    const client = await connectedClient();
    try {
      const info = client.getServerVersion();
      expect(info?.name).toBe("caddy-mcp");
      expect(info?.version).toBe(pkg.version);
    } finally {
      await client.close();
    }
  });

  // Runs only against a build at least as new as src/ (see builtCliSkipReason).
  // `npm test` alone runs it only if one is lying around; `npm run test:ci`
  // (build + test) always covers it. dist/ is tsup's ESM output, so this is still the
  // createRequire(import.meta.url) branch of resolveVersion, now resolving
  // ../package.json from the bundled file's location -- only a real subprocess
  // against real output proves that path holds. It is NOT the CJS `__VERSION__`
  // branch resolveVersion's own comment warns about (ERR_INVALID_ARG_VALUE):
  // that one exists only in the oam binary (scripts/build-binary-oam.mjs) and
  // nothing here runs it.
  describe.skipIf(BUILT_CLI_SKIP !== undefined)(`built CLI${BUILT_CLI_NOTE}`, () => {
    it("prints the version and exits 0 for --version", () => {
      const out = execFileSync(process.execPath, [DIST_CLI, "--version"], { encoding: "utf8" });
      expect(out.trim()).toBe(`caddy-mcp ${pkg.version}`);
    });

    it("accepts the -V short flag", () => {
      const out = execFileSync(process.execPath, [DIST_CLI, "-V"], { encoding: "utf8" });
      expect(out.trim()).toBe(`caddy-mcp ${pkg.version}`);
    });
  });
});

/**
 * End-to-end against the SHIPPED artifact: spawns `node dist/index.js` and
 * speaks real JSON-RPC over real pipes. This is the only test that exercises
 * `startServer()` -- the stdio transport wiring that is the actual production
 * entry point, and the one path a mocked transport would misrepresent.
 */
describe.skipIf(BUILT_CLI_SKIP !== undefined)(`built CLI over stdio${BUILT_CLI_NOTE}`, () => {
  it("completes an MCP handshake and serves tools/list from a spawned process", async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [DIST_CLI] });
    const client = new Client({ name: "caddy-mcp-e2e", version: "0.0.0" }, { capabilities: {} });
    try {
      await client.connect(transport);

      expect(client.getServerVersion()?.name).toBe("caddy-mcp");
      expect(client.getServerVersion()?.version).toBe(pkg.version);

      const { tools } = await client.listTools();
      expect(tools).toHaveLength(18);

      const { resources } = await client.listResources();
      expect(resources).toHaveLength(4);
    } finally {
      await client.close();
    }
  }, 30000);

  it("surfaces a tool error over the wire when Caddy is unreachable", async () => {
    // Drives a real tool call through the real transport against an admin URL
    // nothing is listening on, proving errors round-trip as tool results rather
    // than killing the process.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_CLI],
      env: { ...process.env, CADDY_ADMIN_URL: "http://127.0.0.1:1", CADDY_MAX_RETRIES: "0" },
    });
    const client = new Client({ name: "caddy-mcp-e2e", version: "0.0.0" }, { capabilities: {} });
    try {
      await client.connect(transport);
      const res = (await client.callTool({ name: "caddy_status", arguments: {} })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("Cannot connect to Caddy admin API");
    } finally {
      await client.close();
    }
  }, 30000);
});
