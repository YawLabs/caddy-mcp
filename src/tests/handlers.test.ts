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

/**
 * Every spelling api.isRootConfigPath accepts (its own tests pin the
 * predicate), shared by the caddy_config_set and caddy_config_delete root
 * tests so a spelling one branch is tested on cannot be missing from the
 * other. The "..." family is here because Caddy strips a lone trailing "..."
 * before it picks a method, so `/config/...` IS `/config/` (verified against
 * 2.11.4).
 */
const ROOT_CONFIG_PATHS = [
  "",
  "/",
  "config",
  "config/",
  "/config",
  "/config/",
  "//",
  "///",
  "config//",
  "/config//",
  "...",
  "/...",
  "config/...",
  "/config/...",
  "/config/.../",
  ".../",
  "//...",
  "///...",
  "config//...",
];

function err(status: number, error: string): ApiResponse {
  return { ok: false, status, error };
}

/** Extract the handler function for a named tool from the mock server */
function getToolHandler(mockServer: { tool: ReturnType<typeof vi.fn> }, toolName: string) {
  const call = mockServer.tool.mock.calls.find((c: any[]) => c[0] === toolName);
  if (!call) throw new Error(`Tool "${toolName}" not found in mock server`);
  // handler is the last argument (position varies: name, desc, schema, hints, handler)
  return call[call.length - 1] as (...args: any[]) => Promise<any>;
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

  describe("caddy_reverse_proxy", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerRouteTools } = await import("../tools/routes.js");
      registerRouteTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_reverse_proxy");
    });

    it("builds correct route JSON and strips scheme from upstreams", async () => {
      api.configPost.mockResolvedValue(ok());

      const result = await handler({ from: "api.local", to: ["http://localhost:3000"], server: "srv0" });

      expect(api.configPost).toHaveBeenCalledWith("apps/http/servers/srv0/routes", {
        match: [{ host: ["api.local"] }],
        handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:3000" }] }],
        terminal: true,
      });
      expect(result.content[0].text).toContain("Route added");
      expect(result.content[0].text).toContain("localhost:3000");
    });

    it("strips trailing slashes from upstream addresses", async () => {
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "/api", to: ["localhost:3000/"], server: "srv0" });

      const routeArg = api.configPost.mock.calls[0][1];
      expect(routeArg.handle[0].upstreams[0].dial).toBe("localhost:3000");
    });

    it("an https:// upstream gets a TLS transport and defaults to port 443", async () => {
      // The scheme is load-bearing: Caddy dials in the clear unless the HANDLER
      // carries transport.tls, so reducing "https://backend" to { dial:
      // "backend" } would silently downgrade the hop to the upstream. And once
      // the scheme is stripped a dial is a socket address with nothing left to
      // imply 443, so the port the caller meant has to be written out.
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: ["https://backend.example.com"], server: "srv0" });

      const routeArg = api.configPost.mock.calls[0][1];
      expect(routeArg.handle[0]).toEqual({
        handler: "reverse_proxy",
        upstreams: [{ dial: "backend.example.com:443" }],
        transport: { protocol: "http", tls: {} },
      });
    });

    it("matches the upstream scheme case-insensitively, so HTTPS:// still gets TLS and :443", async () => {
      // URL schemes are case-insensitive. A case-sensitive test wrote
      // "HTTPS://backend" verbatim as the dial, with no TLS transport.
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "HTTPS://api.local", to: ["HTTPS://backend.example.com"], server: "srv0" });

      const routeArg = api.configPost.mock.calls[0][1];
      expect(routeArg.match).toEqual([{ host: ["api.local"] }]);
      expect(routeArg.handle[0]).toEqual({
        handler: "reverse_proxy",
        upstreams: [{ dial: "backend.example.com:443" }],
        transport: { protocol: "http", tls: {} },
      });
    });

    it.each([
      "https://backend.example.com/api",
      "http://localhost:3000/v1/",
      "https://backend.example.com?x=1",
      "HTTP://localhost:3000#frag",
    ])("refuses upstream %o, which carries a path, query or fragment a dial cannot", async (upstream) => {
      // "https://backend.example.com/api" used to become the dial
      // "backend.example.com/api:443".
      const result = await handler({ from: "api.local", to: [upstream], server: "srv0" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("path, query or fragment");
      expect(result.content[0].text).toContain("rewrite");
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPatch).not.toHaveBeenCalled();
    });

    it("still accepts a schemeless network address whose '/' is Caddy's network separator", async () => {
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: ["unix//run/app.sock"], server: "srv0" });

      expect(api.configPost.mock.calls[0][1].handle[0].upstreams).toEqual([{ dial: "unix//run/app.sock" }]);
    });

    it("keeps an explicit port on an https:// upstream", async () => {
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: ["https://backend.example.com:8443"], server: "srv0" });

      const routeArg = api.configPost.mock.calls[0][1];
      expect(routeArg.handle[0].upstreams).toEqual([{ dial: "backend.example.com:8443" }]);
      expect(routeArg.handle[0].transport).toEqual({ protocol: "http", tls: {} });
    });

    it("brackets a bare IPv6 https:// upstream before appending the port", async () => {
      // "::1:443" would parse as another address group, not host + port, so the
      // literal has to be bracketed first. An already-bracketed one is left as
      // written.
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: ["https://::1"], server: "srv0" });
      await handler({ from: "api.local", to: ["https://[::1]"], server: "srv0" });
      await handler({ from: "api.local", to: ["https://[::1]:8443"], server: "srv0" });

      const dials = api.configPost.mock.calls.map((c: any[]) => c[1].handle[0].upstreams[0].dial);
      expect(dials).toEqual(["[::1]:443", "[::1]:443", "[::1]:8443"]);
    });

    it("carries one transport for a list of https:// upstreams", async () => {
      api.configPost.mockResolvedValue(ok());

      await handler({
        from: "api.local",
        to: ["https://a.example.com", "https://b.example.com:9443"],
        server: "srv0",
      });

      const routeArg = api.configPost.mock.calls[0][1];
      expect(routeArg.handle[0].upstreams).toEqual([{ dial: "a.example.com:443" }, { dial: "b.example.com:9443" }]);
      expect(routeArg.handle[0].transport).toEqual({ protocol: "http", tls: {} });
    });

    it.each([
      ["localhost:3000"],
      ["http://localhost:3000"],
    ])("omits `transport` entirely for a non-https upstream (%s)", async (upstream) => {
      // `transport` present-but-empty is not the same config as `transport`
      // absent, so the plain-http route must keep the exact handler shape it
      // has always had rather than gaining an empty key.
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: [upstream], server: "srv0" });

      const handleArg = api.configPost.mock.calls[0][1].handle[0];
      expect("transport" in handleArg).toBe(false);
    });

    it("refuses a `to` list that mixes https:// and non-https upstreams", async () => {
      // transport is a property of the whole handler, not of one upstream, so
      // either resolution would silently apply one entry's scheme to the
      // other's connection. That decision stays with the caller.
      const result = await handler({
        from: "api.local",
        to: ["https://secure.example.com", "localhost:3000"],
        server: "srv0",
      });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("mixes https:// and non-https");
      expect(result.content[0].text).toContain("caddy_add_route");
    });

    // An empty `to` array is refused by the zod schema (`.min(1)`, pinned in
    // tools.test.ts) before any MCP call reaches the handler; the handler's own
    // copy of that check could never fire and is gone.

    it.each(["   ", "\t", "http://", "https://"])("refuses `to`=[%j] -- no address left to dial", async (upstream) => {
      // Each of these survives z.string().min(1) but cleans to an empty dial:
      // whitespace-only, or a bare scheme with no authority. Writing { dial:
      // "" } produces a route Caddy accepts and can never proxy.
      const result = await handler({ from: "api.local", to: [upstream], server: "srv0" });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("no address to dial");
    });

    it("trims surrounding whitespace on upstreams, matching how `from` is trimmed", async () => {
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: ["  https://backend.example.com:8443  "], server: "srv0" });

      const routeArg = api.configPost.mock.calls[0][1];
      expect(routeArg.handle[0].upstreams).toEqual([{ dial: "backend.example.com:8443" }]);
    });

    it.each([
      "https://",
      " ",
      "   ",
      "https:// ",
      "\t",
    ])("refuses `from`=%j instead of writing a dead route", async (from) => {
      // These survive the min(1) schema check but carry no matchable token.
      // Regression: only the exact-empty case was caught, so whitespace
      // produced a host matcher of [" "] that can never fire.
      const result = await handler({ from, to: ["localhost:3000"], server: "srv0" });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("no host or path to match on");
    });

    it("trims surrounding whitespace rather than baking it into the matcher", async () => {
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "  /api  ", to: ["localhost:3000"], server: "srv0" });

      const routeArg = api.configPost.mock.calls[0][1];
      expect(routeArg.match).toEqual([{ path: ["/api"] }]);
    });

    it("returns server-not-found error when server does not exist (legacy body match, 500)", async () => {
      // Regression: keep the existing body-match path working even when status is non-404.
      api.configPost.mockResolvedValue(err(500, "key does not exist"));

      const result = await handler({ from: "app.local", to: ["localhost:3000"], server: "srv99" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Server "srv99" does not exist');
      expect(result.content[0].text).toContain("caddy_list_servers");
    });

    it("returns server-not-found on a 404 status alone (no body match)", async () => {
      // Belt-and-braces: 404 must be treated as parent-missing even when the
      // body doesn't carry the legacy "key does not exist" phrase.
      api.configPost.mockResolvedValue(err(404, "Not Found"));

      const result = await handler({ from: "app.local", to: ["localhost:3000"], server: "srv99" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Server "srv99" does not exist');
    });

    it("treats a traversal failure as server-not-found -- the shape live Caddy sends", async () => {
      // The marker that actually matters, and the one that was missing. Verified
      // on 2.11.4: POST to a missing server's routes answers HTTP 500 with
      // {"error":"invalid traversal path at: config/apps/http/servers/srv99/routes"}
      // -- no 404, and no "key does not exist". Matching only the older markers
      // made serverNotFoundError unreachable for its own headline case, so the
      // operator got a raw Go error instead of the recipe for creating the server.
      api.configPost.mockResolvedValue(
        err(500, '{"error":"invalid traversal path at: config/apps/http/servers/srv99/routes"}'),
      );

      const result = await handler({ from: "app.local", to: ["localhost:3000"], server: "srv99" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Server "srv99" does not exist');
    });

    it("gives create-it advice that actually works", async () => {
      // Every clause here was live-verified, and the advice has now been wrong
      // twice. The ORIGINAL omitted the mode and "routes": [] -- the default
      // "overwrite" (PATCH) answers "key does not exist", and without "routes": []
      // the first route POST dies with "cannot unmarshal object into ...
      // RouteList", because POST creates a missing routes key as an object, not an
      // array. The SECOND named mode "append" (POST) and claimed that on an
      // instance with no config "caddy_config_set cannot create the apps/http
      // tree". Verified on 2.11.4: POST there is 500 "invalid traversal path at:
      // config/apps", but PUT (mode "insert") creates the missing parents and
      // answers 200 -- and POST over a server that DOES exist replaces it, where
      // PUT answers 409. Advice that does not work is worse than no advice: it
      // costs the operator a round of debugging before they distrust it, and this
      // one sent them to caddy_load, a whole-config replace, for a one-key write.
      api.configPost.mockResolvedValue(err(404, "Not Found"));

      const text = (await handler({ from: "app.local", to: ["localhost:3000"], server: "srv99" })).content[0].text;

      expect(text).toContain('"routes": []');
      // ...but no longer insists on it: the route tools now create the array on
      // a routeless server themselves.
      expect(text).not.toContain("must be present");
      expect(text).toContain('"routes": [] is optional');
      expect(text).toContain('mode: "insert"');
      // "append" may be NAMED -- as the verb to avoid -- but never recommended.
      expect(text).not.toContain('mode: "append"');
      // The false limitation, and the detour it sent operators on, are gone.
      // (POST "cannot create missing parents" is still said, because it is true.)
      expect(text).not.toContain("cannot create the apps/http tree");
      expect(text).not.toContain("caddy_load");
    });

    it("surfaces an ordinary validation failure verbatim, NOT as server-not-found", async () => {
      // The parent-missing translation must not swallow a real Caddy
      // validation error -- "unknown handler" means the route is wrong, not
      // that the server is missing, and mistranslating sends the caller to fix
      // the wrong thing.
      api.configPost.mockResolvedValue(err(400, "loading handler module: unknown handler 'reverse_prox'"));

      const result = await handler({ from: "app.local", to: ["localhost:3000"], server: "srv0" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("unknown handler 'reverse_prox'");
      expect(result.content[0].text).not.toContain("does not exist. Use caddy_list_servers");
    });

    it("replaces in place via PATCH when @id resolves to an existing route", async () => {
      // GET /id/<id> returns a route-shaped object (top-level handle array)
      // -> tool PATCHes the new body in place. No POST, no clobber check fires.
      api.configByIdGet.mockResolvedValue(
        ok({
          "@id": "my-api-route",
          match: [{ host: ["old.local"] }],
          handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:9999" }] }],
          terminal: true,
        }),
      );
      api.configByIdSet.mockResolvedValue(ok());

      const result = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        id: "my-api-route",
      });

      expect(api.configByIdGet).toHaveBeenCalledWith("my-api-route");
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configByIdSet).toHaveBeenCalledWith(
        "my-api-route",
        {
          "@id": "my-api-route",
          match: [{ host: ["api.local"] }],
          handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:3000" }] }],
          terminal: true,
        },
        // PATCH, not PUT: /id/<id> resolves to an array position, where PUT
        // inserts a duplicate and Caddy rejects the config with "duplicate ID".
        "PATCH",
      );
      expect(result.content[0].text).toContain('Route set @id="my-api-route"');
    });

    it("refuses to clobber when @id resolves to a non-route object", async () => {
      // The supplied id collides with a TLS issuer that the user @id'd. @ids
      // are config-global; the tool MUST refuse rather than silently overwrite
      // an unrelated subsystem's object with a route body.
      api.configByIdGet.mockResolvedValue(
        ok({
          "@id": "my-api-route",
          module: "acme",
          email: "ops@example.com",
          ca: "https://acme.example.com/dir",
        }),
      );

      const result = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        id: "my-api-route",
      });

      expect(api.configByIdGet).toHaveBeenCalledWith("my-api-route");
      // No write of any kind must happen.
      expect(api.configByIdSet).not.toHaveBeenCalled();
      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("non-route config object");
      expect(result.content[0].text).toContain("config-global");
      // Error message should point at the recovery path so the caller doesn't
      // have to grep docs.
      expect(result.content[0].text).toContain("caddy_config_by_id");
    });

    it("refuses to clobber when @id resolves to a server (no top-level handle)", async () => {
      // Defense-in-depth: any non-route shape must refuse, not just TLS.
      api.configByIdGet.mockResolvedValue(ok({ "@id": "my-api-route", listen: [":443"], routes: [] }));

      const result = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        id: "my-api-route",
      });

      expect(api.configByIdSet).not.toHaveBeenCalled();
      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("non-route config object");
    });

    it("first-create via id: GET 404 -> POST registers the @id", async () => {
      // GET reports the @id doesn't exist yet -> tool POSTs the route body
      // (with @id embedded) under the real config path so the @id registers.
      api.configByIdGet.mockResolvedValue(err(404, "unknown object ID"));
      api.configPost.mockResolvedValue(ok());

      const result = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        id: "new-route",
      });

      expect(api.configByIdGet).toHaveBeenCalledTimes(1);
      // Speculative PATCH must NOT happen -- the GET already confirmed absent.
      expect(api.configByIdSet).not.toHaveBeenCalled();
      expect(api.configPost).toHaveBeenCalledWith("apps/http/servers/srv0/routes", {
        "@id": "new-route",
        match: [{ host: ["api.local"] }],
        handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:3000" }] }],
        terminal: true,
      });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Route created @id="new-route"');
    });

    it("first-create via id: GET 404 + POST 'key does not exist' -> server-not-found", async () => {
      // GET 404 confirms the @id is absent. POST then fails parent-missing,
      // which now genuinely means the server doesn't exist.
      api.configByIdGet.mockResolvedValue(err(404, "unknown object ID"));
      api.configPost.mockResolvedValue(err(500, "key does not exist"));

      const result = await handler({
        from: "app.local",
        to: ["localhost:3000"],
        server: "srv99",
        id: "some-id",
      });

      expect(api.configPost).toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Server "srv99" does not exist');
    });

    it("first-create via id: GET 404 + POST 404 -> server-not-found", async () => {
      api.configByIdGet.mockResolvedValue(err(404, ""));
      api.configPost.mockResolvedValue(err(404, "Not Found"));

      const result = await handler({
        from: "app.local",
        to: ["localhost:3000"],
        server: "srv99",
        id: "some-id",
      });

      expect(api.configPost).toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Server "srv99" does not exist');
    });

    it("non-404 GET failure (e.g. 500 unrelated body) is surfaced verbatim, no speculative write", async () => {
      // A real GET error (auth failure, transport, server-side bug) must NOT
      // be reinterpreted as "first-create" -- otherwise we'd POST a route the
      // caller didn't ask to create. Loose token "unknown" by itself must not
      // trigger fallback either; only status 404 OR a tight body marker
      // ("unknown object id" / "no id found") does -- either one alone (see the
      // 500-with-marker test below).
      api.configByIdGet.mockResolvedValue(err(500, "unknown handler 'foo'"));

      const result = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        id: "some-id",
      });

      expect(api.configByIdSet).not.toHaveBeenCalled();
      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("unknown handler 'foo'");
    });

    it("PATCH failure on the replace path is surfaced verbatim", async () => {
      // GET said route is there; PATCH then fails for a real reason (concurrency
      // conflict, validation, transport). Must not retry as POST -- that would
      // append a duplicate alongside the existing @id'd route.
      api.configByIdGet.mockResolvedValue(
        ok({
          "@id": "my-api-route",
          match: [{ host: ["old.local"] }],
          handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:9999" }] }],
        }),
      );
      api.configByIdSet.mockResolvedValue(err(412, "Config has been modified"));

      const result = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        id: "my-api-route",
      });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Config has been modified");
    });

    it("PATCH replace path: parent-missing body surfaces verbatim, NOT as server-not-found", async () => {
      // A 404 / "key does not exist" on PATCH /id/<id> is ambiguous -- the more
      // common cause is a concurrent caddy_remove_route deleting the @id
      // between the GET above and the PATCH, not the parent server being torn
      // down. Translating to serverNotFoundError would mislead the caller
      // about which thing is missing, so the raw body must surface as-is.
      // Regression guard against re-introducing the buggy translation.
      api.configByIdGet.mockResolvedValue(
        ok({
          "@id": "my-api-route",
          match: [{ host: ["api.local"] }],
          handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:9999" }] }],
        }),
      );
      api.configByIdSet.mockResolvedValue(err(500, "key does not exist"));

      const result = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        id: "my-api-route",
      });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("key does not exist");
      expect(result.content[0].text).not.toContain("does not exist. Use caddy_list_servers");
    });

    it("first-create via id: POST failing for a non-parent reason surfaces verbatim", async () => {
      // The GET 404 confirms the @id is absent, so the POST runs -- but a 400
      // "duplicate ID" is a validation failure, not a missing server. Widening
      // the parent-missing translation to swallow it would repeat the v1.2.5
      // bug on this exact code path: a (status + body) shape that could come
      // from more than one cause got translated, and the caller was sent to fix
      // the wrong thing.
      api.configByIdGet.mockResolvedValue(err(404, "unknown object ID"));
      api.configPost.mockResolvedValue(
        err(400, "duplicate ID 'some-id' found at apps/http/servers/srv0/routes/0 and .../routes/1"),
      );

      const result = await handler({ from: "api.local", to: ["localhost:3000"], server: "srv0", id: "some-id" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("duplicate ID 'some-id'");
      expect(result.content[0].text).not.toContain("does not exist. Use caddy_list_servers");
    });

    it("first-create via id: a 500 carrying the unknown-id marker still counts as absent, and POSTs", async () => {
      // isUnknownId is 404 OR a tight body marker, not 404 AND the marker: Caddy
      // has answered an unknown @id with the phrase under a non-404 status, and
      // the phrase alone is specific enough to trust. Pin that the POST happens.
      api.configByIdGet.mockResolvedValue(err(500, "unknown object ID 'new-route'"));
      api.configPost.mockResolvedValue(ok());

      const result = await handler({ from: "api.local", to: ["localhost:3000"], server: "srv0", id: "new-route" });

      expect(api.configByIdSet).not.toHaveBeenCalled();
      expect(api.configPost).toHaveBeenCalledWith(
        "apps/http/servers/srv0/routes",
        expect.objectContaining({ "@id": "new-route" }),
      );
      expect(result.content[0].text).toContain('Route created @id="new-route"');
    });

    describe("a server with no routes array", () => {
      const ROUTELIST_ERR = err(
        400,
        "loading new config: loading http app module: provision http: server bare: json: cannot unmarshal object into Go struct field Server.routes of type caddyhttp.RouteList",
      );
      const ROUTE = {
        match: [{ host: ["api.local"] }],
        handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:3000" }] }],
        terminal: true,
      };
      const ROUTES = "apps/http/servers/bare/routes";

      it("PUTs [route] when the routes key is absent", async () => {
        api.configPost.mockResolvedValue(ROUTELIST_ERR);
        api.configPut.mockResolvedValue(ok());

        const result = await handler({ from: "api.local", to: ["localhost:3000"], server: "bare" });

        expect(api.configPut).toHaveBeenCalledWith(ROUTES, [ROUTE]);
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain("Route added");
      });

      it("does the same on the first-create @id path", async () => {
        api.configByIdGet.mockResolvedValue(err(404, "unknown object ID"));
        api.configPost.mockResolvedValue(ROUTELIST_ERR);
        api.configPut.mockResolvedValue(ok());

        const result = await handler({ from: "api.local", to: ["localhost:3000"], server: "bare", id: "r1" });

        expect(api.configPut).toHaveBeenCalledWith(ROUTES, [{ "@id": "r1", ...ROUTE }]);
        expect(result.content[0].text).toContain('Route created @id="r1"');
      });

      it("PATCHes [route] when the key exists but holds null (PUT 409, re-read null)", async () => {
        api.configPost.mockResolvedValue(ROUTELIST_ERR);
        api.configPut.mockResolvedValue(err(409, "key already exists: routes"));
        api.configGet.mockResolvedValue(ok(null));
        api.configPatch.mockResolvedValue(ok());

        const result = await handler({ from: "api.local", to: ["localhost:3000"], server: "bare" });

        expect(api.configGet).toHaveBeenCalledWith(ROUTES);
        expect(api.configPatch).toHaveBeenCalledWith(ROUTES, [ROUTE]);
        expect(result.isError).toBeFalsy();
      });

      it("appends with a second POST when another writer created the array meanwhile", async () => {
        api.configPost.mockResolvedValueOnce(ROUTELIST_ERR).mockResolvedValueOnce(ok());
        api.configPut.mockResolvedValue(err(409, "key already exists: routes"));
        api.configGet.mockResolvedValue(ok([{ handle: [{ handler: "file_server" }] }]));

        const result = await handler({ from: "api.local", to: ["localhost:3000"], server: "bare" });

        expect(api.configPost).toHaveBeenCalledTimes(2);
        expect(api.configPost).toHaveBeenLastCalledWith(ROUTES, ROUTE);
        expect(api.configPatch).not.toHaveBeenCalled();
        expect(result.isError).toBeFalsy();
      });

      it("does not append a duplicate when the 409 came from its own replayed PUT", async () => {
        // The PUT landed, its response was lost, api.ts replayed it, and the
        // replay is what answered 409: the route is already there.
        api.configPost.mockResolvedValue(ROUTELIST_ERR);
        api.configPut.mockResolvedValue(err(409, "key already exists: routes"));
        api.configGet.mockResolvedValue(
          ok([{ terminal: true, handle: ROUTE.handle, match: ROUTE.match }]), // Caddy's key order
        );

        const result = await handler({ from: "api.local", to: ["localhost:3000"], server: "bare" });

        expect(api.configPost).toHaveBeenCalledTimes(1);
        expect(api.configPatch).not.toHaveBeenCalled();
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain("Route added");
      });

      it("surfaces any other POST failure without trying the array write", async () => {
        api.configPost.mockResolvedValue(
          err(400, "json: cannot unmarshal string into Go value of type caddyhttp.Route"),
        );

        const result = await handler({ from: "api.local", to: ["localhost:3000"], server: "bare" });

        expect(api.configPut).not.toHaveBeenCalled();
        expect(result.isError).toBe(true);
      });
    });

    it("defaults a portless http:// upstream to :80, and leaves a schemeless one as written", async () => {
      // Once the scheme is stripped a dial is a socket address with nothing
      // left to imply 80. A schemeless entry may be a Caddy network address,
      // so it is never rewritten.
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: ["http://backend.internal"], server: "srv0" });
      await handler({ from: "api.local", to: ["HTTP://[::1]", "http://::1", "http://b:8080"], server: "srv0" });
      await handler({ from: "api.local", to: ["backend.internal"], server: "srv0" });

      const dials = api.configPost.mock.calls.map((c: any[]) => c[1].handle[0].upstreams.map((u: any) => u.dial));
      expect(dials).toEqual([["backend.internal:80"], ["[::1]:80", "[::1]:80", "b:8080"], ["backend.internal"]]);
      // Still plain HTTP: no TLS transport.
      expect("transport" in api.configPost.mock.calls[0][1].handle[0]).toBe(false);
    });

    it.each(["/", "https:///", "  /  "])("treats from=%j as a catch-all route with no matcher", async (from) => {
      // path: ["/"] matches ONLY the literal root (Caddy path matchers are
      // exact), so "/" now means every path, as "example.com/" already did.
      api.configPost.mockResolvedValue(ok());

      const result = await handler({ from, to: ["localhost:3000"], server: "srv0" });

      expect(result.isError).toBeFalsy();
      expect(api.configPost).toHaveBeenCalledWith("apps/http/servers/srv0/routes", {
        handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:3000" }] }],
        terminal: true,
      });
    });

    it("drops the bare-root path in the host form too (example.com/ -> host only)", async () => {
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "example.com/", to: ["localhost:3000"], server: "srv0" });

      expect(api.configPost.mock.calls[0][1].match).toEqual([{ host: ["example.com"] }]);
    });
  });

  // ─── caddy_add_route ──────────────────────────────────────────────────

  describe("caddy_add_route", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerRouteTools } = await import("../tools/routes.js");
      registerRouteTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_add_route");
    });

    it("returns server-not-found error when server does not exist (legacy body match, 500)", async () => {
      // Regression: body-match path still works for non-404 statuses.
      api.configPost.mockResolvedValue(err(500, "key does not exist"));

      const result = await handler({
        match: [{ host: ["x.local"] }],
        handle: [{ handler: "file_server" }],
        server: "missing",
        terminal: true,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Server "missing" does not exist');
    });

    it("returns server-not-found on a 404 status alone (no body match)", async () => {
      api.configPost.mockResolvedValue(err(404, "Not Found"));

      const result = await handler({
        match: [{ host: ["x.local"] }],
        handle: [{ handler: "file_server" }],
        server: "missing",
        terminal: true,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Server "missing" does not exist');
    });

    it("surfaces an ordinary validation failure verbatim, NOT as server-not-found", async () => {
      api.configPost.mockResolvedValue(err(400, "invalid matcher: unrecognized field 'hosts'"));

      const result = await handler({
        match: [{ hosts: ["x.local"] }],
        handle: [{ handler: "file_server" }],
        server: "srv0",
        terminal: true,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("unrecognized field 'hosts'");
      expect(result.content[0].text).not.toContain("does not exist. Use caddy_list_servers");
    });
  });

  // ─── caddy_list_routes ────────────────────────────────────────────────

  describe("caddy_list_routes", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerRouteTools } = await import("../tools/routes.js");
      registerRouteTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_list_routes");
    });

    it("shows @id and group fields", async () => {
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443"],
          routes: [
            {
              "@id": "my-route",
              group: "api-group",
              match: [{ host: ["api.local"] }],
              handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "localhost:3000" }] }],
              terminal: true,
            },
          ],
        }),
      );

      const result = await handler({ server: "srv0" });
      const text = result.content[0].text;

      expect(text).toContain('@id="my-route"');
      expect(text).toContain('group="api-group"');
    });

    it("shows unknown matchers with fallback", async () => {
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443"],
          routes: [
            {
              match: [{ remote_ip: { ranges: ["192.168.1.0/24"] }, custom_matcher: true }],
              handle: [{ handler: "respond" }],
            },
          ],
        }),
      );

      const result = await handler({ server: "srv0" });
      const text = result.content[0].text;

      expect(text).toContain("remote_ip=[192.168.1.0/24]");
      expect(text).toContain("custom_matcher=...");
    });

    it("shows rewrite and subroute handler details", async () => {
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443"],
          routes: [
            {
              match: [{ path: ["/old"] }],
              handle: [{ handler: "rewrite", uri: "/new" }],
            },
            {
              match: [{ host: ["app.local"] }],
              handle: [{ handler: "subroute", routes: [{}, {}, {}] }],
            },
          ],
        }),
      );

      const result = await handler({ server: "srv0" });
      const text = result.content[0].text;

      expect(text).toContain("rewrite(/new)");
      expect(text).toContain("subroute(3 routes)");
    });

    it("handles empty routes gracefully", async () => {
      api.configGet.mockResolvedValue(ok({ listen: [":80"], routes: [] }));

      const result = await handler({ server: "srv0" });

      expect(result.content[0].text).toContain("no routes configured");
    });

    it.each([
      ["a null body (unknown server, or a server whose config is null)", null],
      ["an empty body", undefined],
    ])("errors on %s rather than reporting an empty server", async (_label, body) => {
      // Caddy answers an UNKNOWN server with 200 and a body of literal `null`,
      // not a 404 -- verified against 2.11.4. So res.ok is true and the !ok guard
      // never fires; before this check, `data || {}` collapsed null into an empty
      // config and the tool cheerfully reported
      //   Server "typo" (listen: none) -- no routes configured
      // with no isError, telling an operator a live-looking server is empty and
      // inviting them to overwrite it.
      api.configGet.mockResolvedValue(ok(body));

      const result = await handler({ server: "typo" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).not.toContain("no routes configured");
      // Both causes named, neither asserted: the two are byte-identical on the
      // wire, and naming the likelier one is the 1.2.5 mistake.
      expect(result.content[0].text).toContain("is not configured, or its config is null");
      expect(result.content[0].text).toContain("caddy_list_servers");
      // The recipe names its mode. Left unnamed, the caller lands on the default
      // "overwrite" -- a PATCH, which 404s on an unknown server. "insert" (PUT) is
      // strictly-create, so it cannot damage either case.
      expect(result.content[0].text).toContain('mode: "insert"');
      expect(result.content[0].text).toContain("409");
      // But a 409 from that PUT proves only that the key exists NOW: it may have
      // held null all along, or been created after this read (another writer, or
      // a replay of this same PUT whose first response was lost). The text used to
      // name the first cause alone and prescribe "overwrite" -- a PATCH that would
      // wipe a real server's routes in the other two cases. It must cover every
      // cause and send the caller to re-read before overwriting.
      expect(result.content[0].text).not.toContain("the server is present with a null config");
      expect(result.content[0].text).toContain("created after this read");
      expect(result.content[0].text).toContain("an earlier attempt of this same write");
      expect(result.content[0].text).toContain('caddy_config_get { path: "apps/http/servers/typo" }');
      expect(result.content[0].text).toContain('mode "overwrite" only if that read still shows null');
    });

    it("answers a config-less instance with the create-it recipe, not a Go error", async () => {
      // A traversal failure means a segment ABOVE the server name is missing, so
      // this is the FIRST-RUN state: no apps/http tree at all. Verified on 2.11.4:
      // HTTP 400 {"error":"invalid traversal path at: config/apps/http"}.
      // Unlike the ambiguous null body, this one is decisive -- no parent chain
      // means no server -- so asserting non-existence here is honest.
      api.configGet.mockResolvedValue(err(400, '{"error":"invalid traversal path at: config/apps/http"}'));

      const result = await handler({ server: "srv0" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Server "srv0" does not exist');
      // This IS the config-less state, so the recipe has to be one that works
      // there: mode "insert" (PUT) creates the missing apps/http/servers parents.
      // It used to say caddy_load was the only way, which is false on 2.11.4.
      expect(result.content[0].text).toContain('mode: "insert"');
      expect(result.content[0].text).not.toContain("caddy_load");
      // The raw Go error must not be what the operator reads.
      expect(result.content[0].text).not.toContain("invalid traversal path");
    });

    it("still renders a routeless server that really exists", async () => {
      // The boundary the null check must not cross: `{}` is a REAL server with no
      // routes yet -- exactly what caddy_config_set creates -- and Caddy returns
      // it as an empty object, distinguishable from the null above. It must keep
      // rendering as a normal empty listing, not as the not-configured error.
      api.configGet.mockResolvedValue(ok({}));

      const result = await handler({ server: "srv0" });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("no routes configured");
    });

    it("attaches the raw JSON block in full when it is under the cap", async () => {
      api.configGet.mockResolvedValue(
        ok({ listen: [":443"], routes: [{ match: [{ host: ["a.local"] }], handle: [{ handler: "encode" }] }] }),
      );

      const result = await handler({ server: "srv0" });

      expect(result.content).toHaveLength(2);
      expect(result.content[1].text).not.toContain("truncated");
      expect(() => JSON.parse(result.content[1].text)).not.toThrow();
    });

    function bulkRoutes(n: number) {
      return Array.from({ length: n }, (_, i) => ({
        match: [{ host: [`host-${i}.example.com`] }],
        handle: [{ handler: "reverse_proxy", upstreams: [{ dial: `10.0.0.${i % 255}:8080` }] }],
        terminal: true,
      }));
    }

    it("truncates the JSON block on whole-route boundaries so it still parses", async () => {
      // Regression: a character-level slice left the block invalid JSON, which
      // broke any caller that parsed it. Truncation must cut between routes.
      const many = bulkRoutes(400);
      api.configGet.mockResolvedValue(ok({ listen: [":443"], routes: many }));

      const result = await handler({ server: "srv0" });
      const json = result.content[1].text;

      const parsed = JSON.parse(json);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed.length).toBeGreaterThan(0);
      expect(parsed.length).toBeLessThan(many.length);
      // Whole routes, not fragments.
      expect(parsed[0]).toEqual(many[0]);
      expect(parsed[parsed.length - 1]).toEqual(many[parsed.length - 1]);
      expect(json.length).toBeLessThanOrEqual(20000);
    });

    it("emits the truncation note in its own block, leaving the JSON block clean", async () => {
      const many = bulkRoutes(400);
      api.configGet.mockResolvedValue(ok({ listen: [":443"], routes: many }));

      const result = await handler({ server: "srv0" });

      expect(result.content).toHaveLength(3);
      expect(() => JSON.parse(result.content[1].text)).not.toThrow();
      const note = result.content[2].text;
      expect(note).toContain("of 400 routes");
      expect(note).toContain("caddy_config_get");
      expect(note).toContain("apps/http/servers/srv0/routes");
    });

    it("omits the note block entirely when nothing was truncated", async () => {
      api.configGet.mockResolvedValue(ok({ listen: [":443"], routes: bulkRoutes(2) }));

      const result = await handler({ server: "srv0" });

      expect(result.content).toHaveLength(2);
      expect(JSON.parse(result.content[1].text)).toHaveLength(2);
    });

    it("keeps the first route even when it alone exceeds the JSON cap", async () => {
      const huge = [
        { match: [{ host: ["big.local"] }], handle: [{ handler: "static_response", body: "x".repeat(40000) }] },
      ];
      api.configGet.mockResolvedValue(ok({ listen: [":443"], routes: huge }));

      const result = await handler({ server: "srv0" });

      // One oversized entry beats an empty array, and it must still parse.
      expect(JSON.parse(result.content[1].text)).toHaveLength(1);
      expect(result.content).toHaveLength(2);
    });

    it("caps the summary at 500 routes and says how many were omitted", async () => {
      api.configGet.mockResolvedValue(ok({ listen: [":443"], routes: bulkRoutes(640) }));

      const result = await handler({ server: "srv0" });
      const summary = result.content[0].text;

      expect(summary).toContain("Route 0:");
      expect(summary).toContain("Route 499:");
      expect(summary).not.toContain("Route 500:");
      expect(summary).toContain("140 more route(s) not shown");
    });
  });

  // ─── caddy_config_get ─────────────────────────────────────────────────

  describe("caddy_config_get", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerConfigTools } = await import("../tools/config.js");
      registerConfigTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_config_get");
    });

    it("passes the requested path straight through", async () => {
      api.configGet.mockResolvedValue(ok({ listen: [":443"] }));

      const result = await handler({ path: "apps/http/servers/srv0" });

      expect(api.configGet).toHaveBeenCalledWith("apps/http/servers/srv0");
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain(":443");
    });

    it("reads the whole config when path is the empty default", async () => {
      api.configGet.mockResolvedValue(ok({ apps: {} }));

      await handler({ path: "" });

      expect(api.configGet).toHaveBeenCalledWith("");
    });

    it("surfaces a read failure as a tool error", async () => {
      api.configGet.mockResolvedValue(err(0, "Cannot connect to Caddy admin API"));

      const result = await handler({ path: "" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Cannot connect");
    });
  });

  // ─── caddy_upstreams ──────────────────────────────────────────────────

  describe("caddy_upstreams", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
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
  });

  // ─── caddy_config_set modes ───────────────────────────────────────────

  describe("caddy_config_set", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const { clearSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerConfigTools } = await import("../tools/config.js");
      registerConfigTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_config_set");
    });

    it.each([
      "apps/http",
      "",
    ])("refuses an omitted value at path %o and sends nothing, even with confirm", async (path) => {
      // Without the guard an omitted value went out as a bodiless PATCH: Caddy's
      // raw decode error at a leaf, and a whole-config write at the root.
      const result = await handler({ path, mode: "overwrite", confirm: true });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("value is required");
      expect(api.configGet).not.toHaveBeenCalled();
      expect(api.configPatch).not.toHaveBeenCalled();
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
    });

    it("uses POST for append mode", async () => {
      api.configPost.mockResolvedValue(ok());
      const result = await handler({ path: "apps/http", value: { a: 1 }, mode: "append" });
      expect(api.configPost).toHaveBeenCalledWith("apps/http", { a: 1 });
      expect(api.configPatch).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe("OK");
    });

    it("uses PATCH for overwrite mode", async () => {
      api.configPatch.mockResolvedValue(ok());
      const result = await handler({ path: "apps/http", value: { a: 1 }, mode: "overwrite" });
      expect(api.configPatch).toHaveBeenCalledWith("apps/http", { a: 1 });
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe("OK");
    });

    it("uses PUT for insert mode", async () => {
      api.configPut.mockResolvedValue(ok());
      const result = await handler({ path: "apps/http/servers/srv0/routes/0", value: { a: 1 }, mode: "insert" });
      expect(api.configPut).toHaveBeenCalledWith("apps/http/servers/srv0/routes/0", { a: 1 });
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPatch).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe("OK");
    });

    it("defaults an absent mode to PATCH, as the schema and caddy_config_by_id do", async () => {
      // Calling the handler directly bypasses zod's default; the write must
      // still be the idempotent overwrite, never a POST that appends.
      api.configPatch.mockResolvedValue(ok());
      await handler({ path: "apps/http", value: { a: 1 } });
      expect(api.configPatch).toHaveBeenCalledWith("apps/http", { a: 1 });
      expect(api.configPost).not.toHaveBeenCalled();
    });

    it("leaves a non-root write exactly as it was: no confirm, no pre-read, no snapshot", async () => {
      // The gate and the snapshot are for the whole-config case only. One
      // snapshot per leaf write would evict the caddy_load rollback targets the
      // 10-deep ring exists for, and a confirm on every write would train
      // callers to always send it.
      api.configPatch.mockResolvedValue(ok());
      const result = await handler({ path: "apps/http/servers/srv0", value: { listen: [":80"] }, mode: "overwrite" });
      expect(result.isError).toBeFalsy();
      expect(api.configPatch).toHaveBeenCalledWith("apps/http/servers/srv0", { listen: [":80"] });
      expect(api.configGet).not.toHaveBeenCalled();
      const { listSnapshots } = await import("../snapshots.js");
      expect(listSnapshots()).toHaveLength(0);
      // ...and a "..." bulk-append under a real array is still a leaf.
      api.configPost.mockResolvedValue(ok());
      await handler({ path: "apps/http/servers/srv0/routes/...", value: [{}], mode: "append" });
      expect(api.configPost).toHaveBeenCalledWith("apps/http/servers/srv0/routes/...", [{}]);
      expect(api.configGet).not.toHaveBeenCalled();
    });

    it("ignores confirm=true on a leaf path, as the schema promises", async () => {
      // A caller that sends confirm on every write must not turn a leaf write
      // into a root one: the caller's path goes out unchanged, with no pre-read
      // and no snapshot.
      api.configPatch.mockResolvedValue(ok());
      const result = await handler({
        path: "apps/http/servers/srv0",
        value: { listen: [":80"] },
        mode: "overwrite",
        confirm: true,
      });
      expect(result.isError).toBeFalsy();
      expect(api.configPatch).toHaveBeenCalledWith("apps/http/servers/srv0", { listen: [":80"] });
      expect(api.configPatch).not.toHaveBeenCalledWith("", expect.anything());
      expect(api.configGet).not.toHaveBeenCalled();
      const { listSnapshots } = await import("../snapshots.js");
      expect(listSnapshots()).toHaveLength(0);
      expect(result.content[0].text).not.toContain("Replaced the entire config");
    });

    // GHSA-6859-g3p8-jc93. A root path is PATCH or POST /config/ -- Caddy sets
    // the whole config to the body and runs it, exactly as caddy_load does, but
    // this tool used to do it with no confirm, no snapshot, destructiveHint:false
    // and a description that called the default mode "safe". It takes the admin
    // block with it unless the value carries one, so Caddy re-binds the admin
    // endpoint to the new config's admin.listen or its default address, and a
    // CADDY_ADMIN_URL pointing at the old one stops working -- with nothing to
    // revert to. Verified against Caddy 2.11.4.
    describe("a path that addresses the whole config", () => {
      // ROOT_CONFIG_PATHS (top of file): the same spellings caddy_config_delete
      // is tested against, so the two root branches cannot drift apart.
      const rootPaths = ROOT_CONFIG_PATHS;
      const modes = ["overwrite", "append", "insert"] as const;
      const verb = { overwrite: "configPatch", append: "configPost", insert: "configPut" } as const;

      it.each(
        rootPaths,
      )("refuses path %o in every mode without confirm=true, naming the whole config", async (path) => {
        for (const mode of modes) {
          const result = await handler({ path, value: { apps: {} }, mode });
          expect(result.isError, mode).toBe(true);
          const text = result.content[0].text;
          expect(text, mode).toContain("ENTIRE config");
          expect(text, mode).toContain("confirm=true");
          // The consequence the old tool never mentioned: the admin endpoint moves.
          expect(text, mode).toContain("admin");
          expect(text, mode).toContain("localhost:2019");
          expect(text, mode).toContain("CADDY_ADMIN_URL");
          // And the deliberate way to do a whole-config replace.
          expect(text, mode).toContain("caddy_load");
        }
        expect(api.configPatch).not.toHaveBeenCalled();
        expect(api.configPost).not.toHaveBeenCalled();
        expect(api.configPut).not.toHaveBeenCalled();
        expect(api.configGet).not.toHaveBeenCalled();
      });

      it.each(
        modes,
      )("with confirm, mode %s reads first, sends the CANONICAL root path, snapshots, and says so", async (mode) => {
        const prior = {
          admin: { config: { persist: false } },
          apps: { http: { servers: { srv0: { listen: [":80"] } } } },
        };
        const value = { apps: { http: { servers: { lockprobe: { listen: [":9595"], routes: [] } } } } };
        api.configGet.mockResolvedValue(ok(prior));
        api[verb[mode]].mockResolvedValue(ok());

        const result = await handler({ path: "/config/...", value, mode, confirm: true });

        expect(result.isError, result.content[0].text).toBeFalsy();
        // The caller's spelling would be encoded to `/config/...` -- not the
        // key the preceding GET cached its ETag under, so the write would go
        // out with no If-Match. Canonical "" hits the same key.
        expect(api[verb[mode]]).toHaveBeenCalledWith("", value);
        // Read first: the GET refreshes that ETag, so the write carries
        // If-Match for exactly the config being snapshotted.
        expect(api.configGet.mock.invocationCallOrder[0]).toBeLessThan(api[verb[mode]].mock.invocationCallOrder[0]);
        const { listSnapshots } = await import("../snapshots.js");
        const snaps = listSnapshots();
        expect(snaps).toHaveLength(1);
        expect(snaps[0].trigger).toBe("caddy_config_set");
        expect(snaps[0].config).toEqual(prior);
        expect(result.content[0].text).toContain("Replaced the entire config");
        expect(result.content[0].text).toContain("snapshot [0]");
        expect(result.content[0].text).toContain("caddy_revert");
        // An admin block with no `listen` on the old side and none on the new
        // side: Caddy binds the default address both times, nothing moves.
        expect(result.content[0].text).not.toContain("admin.listen");
      });

      it("does NOT snapshot when the write fails, and passes Caddy's body through", async () => {
        // A failed write changed nothing server-side; a snapshot for it would
        // burn a slot in the ring. PUT at the root is the usual failure: Caddy
        // answers 409 whenever the "config" key exists, which is every instance
        // except one root-deleted since it started.
        api.configGet.mockResolvedValue(ok({ apps: {} }));
        api.configPut.mockResolvedValue(err(409, "[/config/] key already exists: config"));

        const result = await handler({ path: "", value: { apps: {} }, mode: "insert", confirm: true });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("[/config/] key already exists: config");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      it("keeps the snapshot when the write's deadline fired, and says it was kept", async () => {
        // Same exception caddy_load and the root delete make: Caddy goes on
        // applying a config change it has read after the client hangs up, and a
        // timed-out change is never replayed -- so the config this write may
        // have replaced is recorded nowhere else.
        const prior = { apps: { http: {} } };
        api.configGet.mockResolvedValue(ok(prior));
        api.configPatch.mockResolvedValue({
          ok: false,
          status: 0,
          outcomeUnknown: true,
          error: "Request timed out after 55000ms -- the outcome is unknown: Caddy may still be applying this change.",
        } as ApiResponse);

        const result = await handler({ path: "", value: { apps: {} }, mode: "overwrite", confirm: true });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("the outcome is unknown");
        expect(result.content[0].text).toContain("kept anyway, as snapshot [0] (trigger=caddy_config_set)");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()[0]?.config).toEqual(prior);
        // Neither side set an admin.listen, so nothing can have moved -- and
        // the timed-out message must not claim otherwise.
        expect(result.content[0].text).not.toContain("admin.listen");
        expect(result.content[0].text).not.toContain("If the write applied:");
      });

      it("keeps no snapshot when the deadline fired and the prior config was known-empty", async () => {
        // A config-less instance reads back as `null`: nothing to keep, and a
        // value with no admin block cannot have moved anything -- the timeout
        // is passed through as the api layer worded it.
        api.configGet.mockResolvedValue(ok(null));
        api.configPatch.mockResolvedValue({
          ok: false,
          status: 0,
          outcomeUnknown: true,
          error: "Request timed out after 55000ms -- the outcome is unknown: Caddy may still be applying this change.",
        } as ApiResponse);

        const result = await handler({ path: "", value: { apps: {} }, mode: "overwrite", confirm: true });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe(
          "Error: Request timed out after 55000ms -- the outcome is unknown: Caddy may still be applying this change.",
        );
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      it("carries the admin note on a timed-out write even when no snapshot was kept", async () => {
        // A config-less instance reads back as `null`, so nothing is kept --
        // but a value that disables the admin endpoint is knowable from the
        // value alone, and the operator's next re-read will fail without it.
        api.configGet.mockResolvedValue(ok(null));
        api.configPatch.mockResolvedValue({
          ok: false,
          status: 0,
          outcomeUnknown: true,
          error: "Request timed out after 55000ms -- the outcome is unknown: Caddy may still be applying this change.",
        } as ApiResponse);

        const disabled = await handler({
          path: "",
          value: { admin: { disabled: true }, apps: {} },
          mode: "overwrite",
          confirm: true,
        });
        expect(disabled.content[0].text).toContain("If the write applied: The new config sets admin.disabled");
        expect(disabled.content[0].text).not.toContain("kept anyway");
        expect(disabled.content[0].text).not.toContain("that snapshot is simply");

        // Known-empty prior config and a value with no admin block: nothing can
        // have moved, so the timeout is passed through with no note at all.
        const quiet = await handler({ path: "", value: { apps: {} }, mode: "overwrite", confirm: true });
        expect(quiet.content[0].text).not.toContain("If the write applied");
      });

      it("makes the SAME admin-endpoint claims on a timed-out write as on a successful one", async () => {
        // The two messages are built from one note, so a timeout can never say
        // the endpoint "moved back to the default" when the new value disables
        // it outright, or when neither side set a listen at all.
        const timedOut = {
          ok: false,
          status: 0,
          outcomeUnknown: true,
          error: "Request timed out after 55000ms -- the outcome is unknown: Caddy may still be applying this change.",
        } as ApiResponse;
        const prior = { admin: { listen: "localhost:2020" }, apps: {} };
        const { clearSnapshots } = await import("../snapshots.js");

        api.configGet.mockResolvedValue(ok(prior));
        api.configPatch.mockResolvedValue(timedOut);
        const disabled = await handler({
          path: "",
          value: { admin: { disabled: true }, apps: {} },
          mode: "overwrite",
          confirm: true,
        });
        expect(disabled.content[0].text).toContain("If the write applied: The new config sets admin.disabled");
        expect(disabled.content[0].text).toContain("ANY admin address");
        expect(disabled.content[0].text).not.toContain("default address");

        clearSnapshots();
        const dropped = await handler({ path: "", value: { apps: {} }, mode: "overwrite", confirm: true });
        expect(dropped.content[0].text).toContain(
          'If the write applied: The replaced config set admin.listen to "localhost:2020"',
        );
        expect(dropped.content[0].text).toContain("the new one sets none");

        // The success path carries the identical note for the identical input.
        clearSnapshots();
        api.configPatch.mockResolvedValue(ok());
        const succeeded = await handler({ path: "", value: { apps: {} }, mode: "overwrite", confirm: true });
        const note = dropped.content[0].text.split("If the write applied:")[1].split(" If it did not apply")[0];
        expect(succeeded.content[0].text).toContain(note);
      });

      it("reports an unsnapshotable prior config without calling it a read failure", async () => {
        // Caddy answers a config-less instance with a literal `null` at HTTP 200.
        api.configGet.mockResolvedValue(ok(null));
        api.configPost.mockResolvedValue(ok());

        const result = await handler({ path: "", value: { apps: {} }, mode: "append", confirm: true });

        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain("empty or not a JSON object");
        expect(result.content[0].text).not.toContain("could not be read");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      it.each(modes)("refuses mode %s when the prior config could not be read, sending nothing", async (mode) => {
        // The confirm text promised a snapshot; without the read there is
        // none, and the replaced config would be recorded nowhere. Refused
        // with the read's own error, and distinct from the `null` case above,
        // which is a read that succeeded.
        api.configGet.mockResolvedValue(err(0, "Cannot connect to Caddy admin API"));

        const result = await handler({ path: "", value: { apps: {} }, mode, confirm: true });

        expect(result.isError).toBe(true);
        const text = result.content[0].text;
        expect(text).toContain("could not read the current config before replacing it");
        expect(text).toContain("Nothing was changed");
        expect(text).toContain("Cannot connect to Caddy admin API");
        expect(api.configPatch).not.toHaveBeenCalled();
        expect(api.configPost).not.toHaveBeenCalled();
        expect(api.configPut).not.toHaveBeenCalled();
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      describe("the admin endpoint note", () => {
        // This branch holds both sides -- the replaced config and the value
        // that replaced it -- so it can say more than the delete branch: the
        // endpoint moves when the two resolve to different addresses, in
        // EITHER direction. The wording stays hedged because $CADDY_ADMIN lives
        // in Caddy's environment and "{env.X}" can expand to empty.
        // Every call passes mode "overwrite" explicitly. Calling the handler
        // directly bypasses zod, so an omitted mode is `undefined`; writeAt
        // sends that as PATCH too, but naming the mode keeps each test's verb
        // visible next to the configPatch mock below.
        beforeEach(() => {
          api.configPatch.mockResolvedValue(ok());
        });

        it("warns when the replaced config set admin.listen and the new value drops it", async () => {
          // The advisory's PoC: the endpoint falls back to the default and
          // CADDY_ADMIN_URL, still pointed at :2020, reaches nothing.
          api.configGet.mockResolvedValue(ok({ admin: { listen: "localhost:2020" }, apps: {} }));
          const result = await handler({ path: "", value: { apps: {} }, mode: "overwrite", confirm: true });
          expect(api.configPatch).toHaveBeenCalledWith("", { apps: {} });
          const text = result.content[0].text;
          expect(text).toContain('set admin.listen to "localhost:2020"');
          expect(text).toContain("the new one sets none");
          expect(text).toContain("localhost:2019");
          expect(text).toContain("CADDY_ADMIN_URL");
        });

        it("warns when the new value moves admin.listen elsewhere, naming both", async () => {
          api.configGet.mockResolvedValue(ok({ admin: { listen: "localhost:2020" }, apps: {} }));
          const result = await handler({
            path: "",
            value: { admin: { listen: "localhost:2021" }, apps: {} },
            mode: "overwrite",
            confirm: true,
          });
          const text = result.content[0].text;
          expect(text).toContain('set admin.listen to "localhost:2020"');
          expect(text).toContain('the new one sets it to "localhost:2021"');
        });

        it("warns when the new value ADDS an admin.listen the replaced config did not have", async () => {
          // Moving AWAY from the default is a lockout too: CADDY_ADMIN_URL
          // pointed at localhost:2019 now reaches nothing.
          api.configGet.mockResolvedValue(ok({ apps: {} }));
          const result = await handler({
            path: "",
            value: { admin: { listen: "localhost:2020" }, apps: {} },
            mode: "overwrite",
            confirm: true,
          });
          expect(result.content[0].text).toContain('The new config sets admin.listen to "localhost:2020"');
        });

        it("stays silent when the new value keeps the same admin.listen", async () => {
          api.configGet.mockResolvedValue(ok({ admin: { listen: "localhost:2020" }, apps: {} }));
          const result = await handler({
            path: "",
            value: { admin: { listen: "localhost:2020" }, apps: { http: {} } },
            mode: "overwrite",
            confirm: true,
          });
          expect(result.content[0].text).not.toContain("admin.listen");
        });

        it("stays silent for admin blocks without a listen on either side", async () => {
          // Caddy substitutes DefaultAdminListen for an absent or empty Listen
          // (admin.go:398-402 and :1391-1398), so these all bind the address
          // the instance was already on.
          for (const [prior, value] of [
            [
              { admin: { config: { persist: false } }, apps: {} },
              { admin: { origins: ["http://localhost:2019"] }, apps: {} },
            ],
            [{ admin: { listen: "" }, apps: {} }, { admin: { listen: "" } }],
            [{ apps: {} }, { apps: {} }],
            [{ apps: {} }, "not even an object"],
          ]) {
            const { clearSnapshots } = await import("../snapshots.js");
            clearSnapshots();
            api.configGet.mockResolvedValue(ok(prior));
            const result = await handler({ path: "", value, mode: "overwrite", confirm: true });
            expect(result.content[0].text, JSON.stringify(value)).not.toContain("admin.listen");
          }
        });

        it("says so when the new value disables the admin endpoint outright", async () => {
          // admin.disabled returns before any listener is bound (admin.go:405-408)
          // and the old one is still stopped: no admin API at all until Caddy is
          // restarted with a different config.
          api.configGet.mockResolvedValue(ok({ admin: { listen: "localhost:2020" }, apps: {} }));
          const result = await handler({
            path: "",
            value: { admin: { disabled: true }, apps: {} },
            mode: "overwrite",
            confirm: true,
          });
          const text = result.content[0].text;
          expect(text).toContain("admin.disabled");
          expect(text).toContain("restarted");
          expect(text).not.toContain("has moved");
        });
      });
    });
  });

  // ─── caddy_config_delete ──────────────────────────────────────────────

  describe("caddy_config_delete", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const { clearSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerConfigTools } = await import("../tools/config.js");
      registerConfigTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_config_delete");
    });

    it("refuses to delete without confirm=true", async () => {
      const result = await handler({ path: "apps/http/servers/srv0" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("confirm");
      expect(api.configDelete).not.toHaveBeenCalled();
    });

    it("deletes when confirm is true", async () => {
      api.configDelete.mockResolvedValue(ok({}));
      const result = await handler({ path: "apps/http/servers/srv0/routes/0", confirm: true });
      expect(api.configDelete).toHaveBeenCalledWith("apps/http/servers/srv0/routes/0");
      expect(result.isError).toBeFalsy();
    });

    // A root path is DELETE /config/ -- Caddy's documented "unload the entire
    // current configuration". It takes the admin block with it, so Caddy re-binds
    // the admin endpoint to its default address and a CADDY_ADMIN_URL pointing
    // anywhere else stops working. The refusal used to read `Refusing to delete
    // ""`, which named neither consequence.
    describe("a path that addresses the whole config", () => {
      // ROOT_CONFIG_PATHS (top of file). If that list and the predicate ever
      // disagree, a path would take Caddy's unloads-everything branch with this
      // tool's leaf branch: no warning, no snapshot -- which is exactly what
      // "..." did before the predicate learned it. The slash-only tails
      // normalize to `/config//` in api.ts, which is why the handler sends the
      // canonical "" instead (below).
      const rootPaths = ROOT_CONFIG_PATHS;

      it.each(rootPaths)("refuses path %o without confirm=true, naming the whole config", async (path) => {
        const result = await handler({ path });

        expect(result.isError).toBe(true);
        const text = result.content[0].text;
        expect(text).toContain("ENTIRE config");
        expect(text).toContain("confirm=true");
        // The consequence the old text never mentioned: the admin endpoint moves.
        expect(text).toContain("admin");
        expect(text).toContain("localhost:2019");
        expect(text).toContain("CADDY_ADMIN_URL");
        // And the non-destructive alternative for "I meant to change the config".
        expect(text).toContain("caddy_load");
        expect(api.configDelete).not.toHaveBeenCalled();
        expect(api.configGet).not.toHaveBeenCalled();
      });

      it("snapshots the config BEFORE deleting it, and says so", async () => {
        const prior = { apps: { http: { servers: { srv0: { listen: [":80"] } } } } };
        api.configGet.mockResolvedValue(ok(prior));
        api.configDelete.mockResolvedValue(ok({}));

        const result = await handler({ path: "", confirm: true });

        expect(result.isError).toBeFalsy();
        // Read first: the GET is also what refreshes the cached ETag, so the
        // DELETE carries If-Match and the snapshot is exactly what was unloaded.
        expect(api.configGet.mock.invocationCallOrder[0]).toBeLessThan(api.configDelete.mock.invocationCallOrder[0]);
        const { listSnapshots } = await import("../snapshots.js");
        const snaps = listSnapshots();
        expect(snaps).toHaveLength(1);
        expect(snaps[0].trigger).toBe("caddy_config_delete");
        expect(snaps[0].config).toEqual(prior);
        // A snapshot the caller is never told about is a safety net nobody reaches for.
        expect(result.content[0].text).toContain("snapshot [0]");
        expect(result.content[0].text).toContain("caddy_revert");
      });

      it("sends the CANONICAL root path, whatever spelling the caller used", async () => {
        // The handler's own GET caches the ETag under "/config/". api.ts encodes
        // "//" to `/config//` -- a different cache key, so the DELETE would go
        // out with no If-Match and the optimistic-concurrency guarantee this
        // branch documents would silently not hold. (Caddy's admin mux has the
        // config route registered at "/config/", so it answers `/config//` with
        // a redirect rather than dispatching; fetch follows it and the config
        // really is unloaded, unguarded, while node:http over a unix socket does
        // not follow redirects at all.)
        api.configGet.mockResolvedValue(ok({ apps: {} }));
        api.configDelete.mockResolvedValue(ok({}));

        await handler({ path: "//", confirm: true });

        expect(api.configDelete).toHaveBeenCalledWith("");
        expect(api.configDelete).not.toHaveBeenCalledWith("//");
      });

      it("warns that the admin endpoint moved only when the unloaded config set admin.listen", async () => {
        // Caddy substitutes DefaultAdminListen for an absent or empty Listen on
        // BOTH sides of the delete (admin.go:411 + :1391-1398 before, :398-402
        // after), so only a block that supplied a `listen` can have moved
        // anything. The mere presence of an 'admin' key cannot: an instance
        // already running on the default address does not MOVE, and saying it
        // did would send the operator after an endpoint that never changed.
        const { clearSnapshots } = await import("../snapshots.js");
        api.configDelete.mockResolvedValue(ok({}));

        api.configGet.mockResolvedValue(ok({ admin: { listen: "127.0.0.1:2020" }, apps: {} }));
        const moved = await handler({ path: "", confirm: true });
        expect(moved.content[0].text).toContain('set admin.listen to "127.0.0.1:2020"');

        // The shapes that carry an 'admin' key but no `listen`. The first is the
        // standard no-autosave config -- and the exact shape this repo's own
        // live-Caddy procedure runs -- so a note here is a false alarm on the
        // most common config there is.
        for (const config of [
          { admin: { config: { persist: false } }, apps: {} },
          { admin: { origins: ["http://localhost:2019"] }, apps: {} },
          { admin: { listen: "" }, apps: {} },
          { apps: {} },
        ]) {
          clearSnapshots();
          api.configGet.mockResolvedValue(ok(config));
          const notMoved = await handler({ path: "", confirm: true });
          expect(notMoved.content[0].text, JSON.stringify(config)).not.toContain("set admin.listen to");
        }
      });

      it("does NOT snapshot when the delete fails", async () => {
        // A failed delete changed nothing server-side; a snapshot for it would
        // burn a slot in the 10-deep ring and push older rollback targets down.
        api.configGet.mockResolvedValue(ok({ apps: {} }));
        api.configDelete.mockResolvedValue(err(412, "If-Match header did not match current config hash"));

        const result = await handler({ path: "", confirm: true });

        expect(result.isError).toBe(true);
        // Caddy's body, verbatim.
        expect(result.content[0].text).toContain("If-Match header did not match current config hash");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      it("keeps the snapshot when the delete's deadline fired, and says it was kept", async () => {
        // Same exception caddy_load makes: Caddy goes on applying a config change
        // it has read after the client hangs up, and a timed-out change is never
        // replayed -- so the config this delete may have unloaded is recorded
        // nowhere else.
        const prior = { apps: { http: {} } };
        api.configGet.mockResolvedValue(ok(prior));
        api.configDelete.mockResolvedValue({
          ok: false,
          status: 0,
          outcomeUnknown: true,
          // A root DELETE is a config change, so it runs on CADDY_LOAD_TIMEOUT (55 s).
          error: "Request timed out after 55000ms -- the outcome is unknown: Caddy may still be applying this change.",
        } as ApiResponse);

        const result = await handler({ path: "", confirm: true });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("the outcome is unknown");
        expect(result.content[0].text).toContain("kept anyway, as snapshot [0] (trigger=caddy_config_delete)");
        expect(result.content[0].text).toContain("restores what it unloaded");
        // No admin.listen in the unloaded config: nothing can have moved.
        expect(result.content[0].text).not.toContain("If the delete applied:");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()[0]?.config).toEqual(prior);
      });

      it("names the unloaded admin.listen on a timed-out delete, as the success does", async () => {
        // One note for both outcomes: the timeout used to hedge generically
        // ("when the deleted config set an admin.listen of its own") even
        // when it had read exactly which address that was.
        api.configGet.mockResolvedValue(ok({ admin: { listen: "localhost:2020" }, apps: {} }));
        api.configDelete.mockResolvedValue({
          ok: false,
          status: 0,
          outcomeUnknown: true,
          error: "Request timed out after 55000ms -- the outcome is unknown: Caddy may still be applying this change.",
        } as ApiResponse);

        const timedOut = await handler({ path: "", confirm: true });
        expect(timedOut.content[0].text).toContain(
          'If the delete applied: The unloaded config set admin.listen to "localhost:2020"',
        );

        const { clearSnapshots } = await import("../snapshots.js");
        clearSnapshots();
        api.configDelete.mockResolvedValue(ok({}));
        const succeeded = await handler({ path: "", confirm: true });
        const note = timedOut.content[0].text.split("If the delete applied:")[1].split(" If it did not apply")[0];
        expect(succeeded.content[0].text).toContain(note);
      });

      it("reports an unsnapshotable prior config without calling it a read failure", async () => {
        // Caddy answers a config-less instance with a literal `null` at HTTP 200.
        // That is not a read FAILURE, and naming one would send the operator after
        // a connectivity problem that does not exist.
        api.configGet.mockResolvedValue(ok(null));
        api.configDelete.mockResolvedValue(ok({}));

        const result = await handler({ path: "", confirm: true });

        expect(result.content[0].text).toContain("empty or not a JSON object");
        expect(result.content[0].text).not.toContain("could not be read");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      it("refuses when the config to unload could not be read, sending nothing", async () => {
        // The confirm text promised a snapshot; an unread config cannot be
        // snapshotted, and unloading it would record it nowhere.
        api.configGet.mockResolvedValue(err(0, "Cannot connect to Caddy admin API"));

        const unread = await handler({ path: "", confirm: true });

        expect(unread.isError).toBe(true);
        expect(unread.content[0].text).toContain("could not read the current config before unloading it");
        expect(unread.content[0].text).toContain("Nothing was changed");
        expect(unread.content[0].text).toContain("Cannot connect to Caddy admin API");
        expect(api.configDelete).not.toHaveBeenCalled();
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      it("leaves a non-root delete exactly as it was: no pre-read, no snapshot", async () => {
        // The snapshot is for the whole-config case only. One snapshot per route
        // removal would evict the caddy_load rollback targets the ring exists for.
        api.configDelete.mockResolvedValue(ok({}));

        const result = await handler({ path: "apps/http/servers/srv0/routes/0", confirm: true });

        expect(result.isError).toBeFalsy();
        expect(api.configGet).not.toHaveBeenCalled();
        expect(api.configDelete).toHaveBeenCalledWith("apps/http/servers/srv0/routes/0");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
        // ...and its refusal still reads as a leaf delete, not a whole-config one.
        const refusal = await handler({ path: "apps/http/servers/srv0" });
        expect(refusal.content[0].text).toContain('Refusing to delete "apps/http/servers/srv0"');
        expect(refusal.content[0].text).not.toContain("ENTIRE config");
      });
    });
  });

  // ─── caddy_config_by_id ───────────────────────────────────────────────

  describe("caddy_config_by_id", () => {
    let handler: (...args: any[]) => Promise<any>;

    /** A successful `GET /id/<id>/@id` answer whose ETag says Caddy resolved the id to `objectPath`. */
    function resolvedAt(objectPath: string, id: unknown = "x"): ApiResponse {
      return { ok: true, status: 200, data: id, etag: `"${objectPath}/@id 0123abcd"` };
    }

    beforeEach(async () => {
      const { clearSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      // Every set and delete first asks Caddy where the id resolves, via
      // `GET /id/<id>/@id` and the path in its ETag (issue #60). The ordinary
      // case every test below assumes unless it says otherwise: a route.
      api.configByIdGet.mockResolvedValue(resolvedAt("/config/apps/http/servers/srv0/routes/0", "my-route"));
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerConfigTools } = await import("../tools/config.js");
      registerConfigTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_config_by_id");
    });

    // Issue #60: an @id can resolve to the config ROOT -- a top-level "@id",
    // string or number, or a nested one under keys whose ".." Caddy's path.Join
    // collapses -- and then `/id/<id>` is `/config/`: PATCH and POST replace the
    // whole config, DELETE unloads it. It can also collapse OUTSIDE the config
    // tree. All verified against Caddy 2.11.4. So the tool resolves first.
    describe("resolving where the id goes", () => {
      const prior = { "@id": "root", apps: { http: { servers: { srv0: { listen: [":80"] } } } } };
      const replacement = { apps: { http: { servers: { lockprobe: { listen: [":9595"], routes: [] } } } } };
      /** Resolve every id to `objectPath`, and answer the snapshot read with `config`. */
      function resolvesTo(objectPath: string, config: unknown = prior) {
        api.configByIdGet.mockImplementation(async (id: string) => resolvedAt(objectPath, id));
        api.configGet.mockResolvedValue(ok(config));
      }

      it("resolves every set and delete through GET /id/<id>/@id, whatever the subpath", async () => {
        // Deeper subpaths too: an id that collapses to `/` would turn subpath
        // "load" into `/load`, so a deep subpath is not safe on its own.
        api.configByIdSet.mockResolvedValue(ok());
        api.configByIdDelete.mockResolvedValue(ok());

        await handler({ id: "my-route", action: "set", value: {}, subpath: "handle/0", mode: "overwrite" });
        await handler({ id: "my-route", action: "delete", subpath: "", confirm: true });

        expect(api.configByIdGet).toHaveBeenCalledTimes(2);
        expect(api.configByIdGet).toHaveBeenNthCalledWith(1, "my-route", "@id");
        expect(api.configByIdGet).toHaveBeenNthCalledWith(2, "my-route", "@id");
        expect(api.configByIdSet).toHaveBeenCalledWith("my-route", {}, "PATCH", "handle/0");
        expect(api.configByIdDelete).toHaveBeenCalledWith("my-route", "");
        expect(api.configGet).not.toHaveBeenCalled();
      });

      it.each([
        "",
        "...",
        "/",
        "/.../",
      ])("refuses a root set with subpath %o in every mode without confirm, naming the whole config and writing nothing", async (subpath) => {
        resolvesTo("/config");
        for (const mode of ["overwrite", "append", "insert"]) {
          const result = await handler({ id: "root", action: "set", value: replacement, subpath, mode });
          expect(result.isError, mode).toBe(true);
          const text = result.content[0].text;
          expect(text, mode).toContain("ENTIRE config");
          expect(text, mode).toContain(`Caddy resolves @id "root" to the config root`);
          expect(text, mode).toContain("localhost:2019");
          expect(text, mode).toContain("CADDY_ADMIN_URL");
          expect(text, mode).toContain("caddy_load");
        }
        expect(api.configByIdSet).not.toHaveBeenCalled();
        expect(api.configPatch).not.toHaveBeenCalled();
        expect(api.configPost).not.toHaveBeenCalled();
        expect(api.configPut).not.toHaveBeenCalled();
      });

      it("gates a NUMERIC root @id too: Caddy resolves /id/7 to the root while the top-level @id reads 7", async () => {
        // The reason resolution replaced comparing against the top-level
        // "@id": that read answers the JSON number 7, never the string "7".
        resolvesTo("/config");
        const result = await handler({ id: "7", action: "set", value: replacement, subpath: "", mode: "overwrite" });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(`Caddy resolves @id "7" to the config root`);
        expect(api.configByIdSet).not.toHaveBeenCalled();
      });

      it.each([
        ["overwrite", "configPatch"],
        ["append", "configPost"],
        ["insert", "configPut"],
      ] as const)("with confirm, mode %s takes the root branch: reads, writes the canonical root, snapshots, says so", async (mode, verb) => {
        resolvesTo("/config");
        api[verb].mockResolvedValue(ok());

        const result = await handler({
          id: "root",
          action: "set",
          value: replacement,
          subpath: "",
          mode,
          confirm: true,
        });

        expect(result.isError, result.content[0].text).toBeFalsy();
        // Sent to /config/ -- the same request /id/root resolves to, but under
        // the cache key the snapshot read filled, so it carries If-Match.
        expect(api[verb]).toHaveBeenCalledWith("", replacement);
        expect(api.configByIdSet).not.toHaveBeenCalled();
        const { listSnapshots } = await import("../snapshots.js");
        const snaps = listSnapshots();
        expect(snaps).toHaveLength(1);
        expect(snaps[0].trigger).toBe("caddy_config_by_id");
        expect(snaps[0].config).toEqual(prior);
        expect(result.content[0].text).toContain("Replaced the entire config");
        expect(result.content[0].text).toContain("trigger=caddy_config_by_id");
      });

      it("refuses a root delete with the whole-config text, and with confirm unloads via the canonical root", async () => {
        resolvesTo("/config");
        api.configDelete.mockResolvedValue(ok({}));

        const refused = await handler({ id: "root", action: "delete", subpath: "" });
        expect(refused.isError).toBe(true);
        expect(refused.content[0].text).toContain("Refusing to delete the ENTIRE config");
        expect(refused.content[0].text).toContain(`Caddy resolves @id "root" to the config root`);
        expect(api.configDelete).not.toHaveBeenCalled();
        expect(api.configByIdDelete).not.toHaveBeenCalled();

        const result = await handler({ id: "root", action: "delete", subpath: "...", confirm: true });
        expect(result.isError, result.content[0].text).toBeFalsy();
        expect(api.configDelete).toHaveBeenCalledWith("");
        expect(api.configByIdDelete).not.toHaveBeenCalled();
        expect(result.content[0].text).toContain("Unloaded the entire config");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()[0]?.trigger).toBe("caddy_config_by_id");
      });

      it("treats a subpath inside a root @id as an ordinary write: no confirm, no snapshot", async () => {
        // `/id/root/apps/http` is `/config/apps/http` -- a leaf.
        resolvesTo("/config");
        api.configByIdSet.mockResolvedValue(ok());

        const result = await handler({ id: "root", action: "set", value: {}, subpath: "apps/http", mode: "overwrite" });

        expect(result.isError).toBeFalsy();
        expect(api.configByIdSet).toHaveBeenCalledWith("root", {}, "PATCH", "apps/http");
        expect(api.configGet).not.toHaveBeenCalled();
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      it.each([
        ["set", { action: "set", value: {}, mode: "overwrite" }],
        ["delete", { action: "delete", confirm: true }],
      ] as const)("writes nothing when Caddy cannot resolve the id (%s), passing its error through", async (_n, args) => {
        // An unknown id, or an id that collapses outside the config tree to a
        // path no config handler serves: Caddy answers 404 and nothing more.
        api.configByIdGet.mockResolvedValue(err(404, "unknown object ID 'my-route'"));

        const result = await handler({ id: "my-route", subpath: "", ...args });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(`Could not check where Caddy resolves @id "my-route"`);
        expect(result.content[0].text).toContain("nothing was changed");
        expect(result.content[0].text).toContain("unknown object ID 'my-route'");
        expect(api.configByIdSet).not.toHaveBeenCalled();
        expect(api.configByIdDelete).not.toHaveBeenCalled();
        expect(api.configPatch).not.toHaveBeenCalled();
        expect(api.configDelete).not.toHaveBeenCalled();
      });

      it("answers an UNCONFIRMED delete with the confirm refusal even when the probe fails", async () => {
        // The probe only picks the wording of a refusal that happens anyway;
        // a failed probe must not replace "re-run with confirm" with "could
        // not check where...", which reads as though confirm would not help.
        api.configByIdGet.mockResolvedValue(err(0, "Cannot connect to Caddy admin API"));

        const result = await handler({ id: "my-route", action: "delete", subpath: "handle/0" });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe(
          'Refusing to delete @id="my-route" subpath "handle/0" without confirm=true. Re-run with confirm:true to proceed.',
        );
        expect(api.configByIdDelete).not.toHaveBeenCalled();
        expect(api.configDelete).not.toHaveBeenCalled();
      });

      it("refuses a confirmed root set when the snapshot read fails, writing nothing", async () => {
        resolvesTo("/config");
        api.configGet.mockResolvedValue(err(503, "admin restarting"));

        const result = await handler({
          id: "root",
          action: "set",
          value: replacement,
          subpath: "",
          mode: "overwrite",
          confirm: true,
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("could not read the current config before replacing it");
        expect(result.content[0].text).toContain("admin restarting");
        expect(api.configPatch).not.toHaveBeenCalled();
        expect(api.configByIdSet).not.toHaveBeenCalled();
      });

      it("writes nothing when the ETag is present but names no config path it can read", async () => {
        // Distinct from a MISSING ETag: one arrived, but not in Caddy's
        // `"<path> <hash>"` shape for an @id read (here the path does not end
        // in "/@id"), so there is no resolved path to judge.
        api.configByIdGet.mockResolvedValue({
          ok: true,
          status: 200,
          data: "my-route",
          etag: '"/config/apps abc"',
        } as ApiResponse);

        const set = await handler({ id: "my-route", action: "set", value: {}, subpath: "", mode: "overwrite" });
        const del = await handler({ id: "my-route", action: "delete", subpath: "", confirm: true });

        for (const result of [set, del]) {
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain("carried an ETag this tool could not read a config path from");
          expect(result.content[0].text).not.toContain("carried no ETag header");
          expect(result.content[0].text).toContain("Nothing was changed");
        }
        expect(api.configByIdSet).not.toHaveBeenCalled();
        expect(api.configByIdDelete).not.toHaveBeenCalled();
      });

      it("writes nothing when the resolution carries no ETag, naming every cause of that", async () => {
        // Caddy before 2.8.0 sends the ETag as a trailer (2.5.2-2.7.x) or not at
        // all, and a proxy can strip it: one signal, several causes.
        api.configByIdGet.mockResolvedValue({ ok: true, status: 200, data: "my-route" } as ApiResponse);

        const result = await handler({ id: "my-route", action: "set", value: {}, subpath: "", mode: "overwrite" });

        expect(result.isError).toBe(true);
        const text = result.content[0].text;
        expect(text).toContain("carried no ETag header");
        expect(text).toContain("2.8.0");
        expect(text).toContain("trailer");
        expect(text).toContain("proxy");
        expect(text).toContain("Nothing was changed");
        expect(api.configByIdSet).not.toHaveBeenCalled();
      });

      it.each([
        ["/load", '"/load/@id 0123abcd"'],
        ["/configX", '"/configX/@id 0123abcd"'],
        ["/", '"/@id 0123abcd"'],
      ])("refuses an id Caddy resolves to %s, outside the config tree, in set and delete alike", async (where, etag) => {
        // Unreachable on Caddy 2.11.4 (no config handler answers there, so the
        // read 404s with no ETag), but the guard is what stops a write landing
        // on /load or /stop if a Caddy ever answered one.
        api.configByIdGet.mockResolvedValue({ ok: true, status: 200, data: "x", etag } as ApiResponse);

        const set = await handler({ id: "x", action: "set", value: {}, subpath: "", mode: "append", confirm: true });
        const del = await handler({ id: "x", action: "delete", subpath: "", confirm: true });

        for (const result of [set, del]) {
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain("Nothing was changed");
        }
        expect(set.content[0].text).toContain(`resolves @id "x" to ${where}, which is outside the config tree`);
        expect(api.configByIdSet).not.toHaveBeenCalled();
        expect(api.configByIdDelete).not.toHaveBeenCalled();
        expect(api.configPost).not.toHaveBeenCalled();
        expect(api.configPatch).not.toHaveBeenCalled();
        expect(api.configPut).not.toHaveBeenCalled();
        expect(api.configDelete).not.toHaveBeenCalled();
      });
    });

    it("accepts dotted @ids and refuses all-dot ones, by the same rule caddy_add_route writes them under", async () => {
      // caddy_add_route can tag a route "api.v2"; under the old ^[\w-]{1,128}$
      // rule this tool could never address it.
      const { z } = await import("zod");
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerConfigTools } = await import("../tools/config.js");
      registerConfigTools(mockServer as any);
      const shape = mockServer.tool.mock.calls.find((c: any[]) => c[0] === "caddy_config_by_id")?.[2];
      const id = z.object(shape).shape.id;
      for (const ok of ["api.v2", "my-route", "a", ".hidden", "x.", "a".repeat(128)]) {
        expect(id.safeParse(ok).success, ok).toBe(true);
      }
      for (const bad of [".", "..", "...", "a/b", "", "has space", "a".repeat(129)]) {
        expect(id.safeParse(bad).success, bad).toBe(false);
      }
    });

    it("calls configByIdGet for get action", async () => {
      api.configByIdGet.mockResolvedValue(ok({ handler: "reverse_proxy" }));

      const result = await handler({ id: "my-route", action: "get", subpath: "" });

      expect(api.configByIdGet).toHaveBeenCalledWith("my-route", "");
      expect(result.content[0].text).toContain("reverse_proxy");
    });

    it("calls configByIdSet for set action", async () => {
      api.configByIdSet.mockResolvedValue(ok());

      await handler({ id: "my-route", action: "set", value: { listen: [":443"] }, subpath: "" });

      expect(api.configByIdSet).toHaveBeenCalledWith("my-route", { listen: [":443"] }, "PATCH", "");
    });

    it("uses POST for set action with mode=append", async () => {
      api.configByIdSet.mockResolvedValue(ok());

      await handler({ id: "routes", action: "set", value: { handle: [] }, subpath: "", mode: "append" });

      expect(api.configByIdSet).toHaveBeenCalledWith("routes", { handle: [] }, "POST", "");
    });

    it("uses PUT for set action with mode=insert", async () => {
      api.configByIdSet.mockResolvedValue(ok());

      await handler({ id: "my-route", action: "set", value: { handle: [] }, subpath: "", mode: "insert" });

      expect(api.configByIdSet).toHaveBeenCalledWith("my-route", { handle: [] }, "PUT", "");
    });

    it("calls configByIdDelete for delete action when confirmed", async () => {
      api.configByIdDelete.mockResolvedValue(ok());

      await handler({ id: "my-route", action: "delete", subpath: "", confirm: true });

      expect(api.configByIdDelete).toHaveBeenCalledWith("my-route", "");
    });

    it("refuses delete action without confirm=true", async () => {
      const result = await handler({ id: "my-route", action: "delete", subpath: "" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("confirm");
      expect(api.configByIdDelete).not.toHaveBeenCalled();
    });

    it("returns error when set action has no value", async () => {
      const result = await handler({ id: "my-route", action: "set", value: undefined, subpath: "" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("value is required");
    });

    it("names the sub-path in the delete refusal when one was supplied", async () => {
      // A subpath delete removes only part of the identified object, so the
      // refusal has to say WHICH part -- naming the @id alone reads as though
      // the whole route were about to go, which is a different consent.
      const result = await handler({ id: "my-route", action: "delete", subpath: "handle/0" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('@id="my-route" subpath "handle/0"');
      expect(api.configByIdDelete).not.toHaveBeenCalled();
    });
  });

  // ─── caddy_tls (PATCH happy-path + safe-fallback branches) ────────────

  describe("caddy_tls", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerTlsTools } = await import("../tools/tls.js");
      registerTlsTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_tls");
    });

    /**
     * Mock configPatch the way real Caddy actually behaves on the fallback
     * path: a PATCH of the issuer SUB-path 404s when that key is absent, while
     * a PATCH of the whole apps/tls object succeeds because apps/tls exists.
     *
     * Both writes go through configPatch now, so a blanket
     * `configPatch.mockResolvedValue(err(...))` would fail the merge too and
     * silently invert what these tests claim to prove.
     */
    function subpathPatchFails(subpathError: any = err(404, "key does not exist")) {
      api.configPatch.mockImplementation(async (path: string) => (path === "apps/tls" ? ok() : subpathError));
    }

    /** The merge write: the configPatch call targeting apps/tls as a whole. */
    function mergeCall(): any[] | undefined {
      return api.configPatch.mock.calls.find((c: any[]) => c[0] === "apps/tls");
    }

    it("uses PATCH when path already exists (no GET, no POST/PUT)", async () => {
      api.configPatch.mockResolvedValue(ok());

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(api.configPatch).toHaveBeenCalled();
      expect(api.configGet).not.toHaveBeenCalled();
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.content[0].text).toContain("test@example.com");
    });

    it.each([
      ["set_email", { email: "test@example.com" }],
      ["set_acme_ca", { ca: "https://ca.example/dir" }],
      ["set_acme_profile", { profile: "shortlived" }],
    ])("%s: a PATCH whose timeout fired is returned as is, with no GET and no second write", async (action, args) => {
      // The fallback is for "the key is not there". A deadline says nothing of the
      // kind -- Caddy may still be applying the PATCH -- so following it with a GET
      // and a merge write would be a second full reload on top of an unknown one.
      api.configPatch.mockResolvedValue({
        ok: false,
        status: 0,
        outcomeUnknown: true,
        error: "Request timed out after 55000ms -- the outcome is unknown",
      });
      api.configGet.mockResolvedValue(
        ok({ automation: { policies: [{ issuers: [{ module: "acme", email: "old@example.com" }] }] } }),
      );

      const result = await handler({ action, ...args });

      expect(api.configPatch).toHaveBeenCalledTimes(1);
      expect(api.configGet).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("Error: Request timed out after 55000ms -- the outcome is unknown");
    });

    // Branch 1: apps/tls not set -- create it, with PUT.
    //
    // These fixtures are the three shapes a live Caddy 2.11.4 actually answers
    // with. The originals mocked a GET 404, which Caddy never sends for a config
    // path (every GET error is wrapped as 400), so the suite stayed green while
    // set_* failed on every fresh instance: the traversal 400s below fell through
    // to "any other GET failure" and came back as two raw Go errors.
    const FRESH_STATES: Array<[string, ApiResponse, ApiResponse]> = [
      [
        "a null config (bare `caddy run`)",
        err(500, '{"error":"invalid traversal path at: config/apps"}'),
        err(400, '{"error":"invalid traversal path at: config/apps"}'),
      ],
      [
        "a config of {} / no `apps` key",
        err(500, '{"error":"invalid traversal path at: config/apps/tls"}'),
        err(400, '{"error":"invalid traversal path at: config/apps/tls"}'),
      ],
      [
        "`apps` present without tls (200 null)",
        err(500, '{"error":"invalid traversal path at: config/apps/tls/automation"}'),
        ok(null),
      ],
    ];

    it.each(FRESH_STATES)("set_email on %s -> PUTs a fresh apps/tls", async (_label, patchRes, getRes) => {
      api.configPatch.mockResolvedValue(patchRes);
      api.configGet.mockResolvedValue(getRes);
      api.configPut.mockResolvedValue(ok());

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(api.configGet).toHaveBeenCalledWith("apps/tls");
      expect(api.configPut).toHaveBeenCalledTimes(1);
      expect(api.configPut).toHaveBeenCalledWith("apps/tls", {
        automation: {
          policies: [{ issuers: [{ module: "acme", email: "test@example.com" }] }],
        },
      });
      // Never POST: on the first two states it cannot create the missing parents
      // (500, the same traversal failure), and on any state it REPLACES an
      // apps/tls that appeared since the GET, where PUT answers 409.
      expect(api.configPost).not.toHaveBeenCalled();
      expect(mergeCall()).toBeUndefined();
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe("ACME email set to: test@example.com");
      // The Go error is handled, not leaked.
      expect(result.content[0].text).not.toContain("invalid traversal path");
    });

    it.each([
      ["set_acme_ca", { ca: "https://acme.example.com/dir" }],
      ["set_acme_profile", { profile: "shortlived" }],
    ])("%s on a null config also PUTs a fresh apps/tls", async (action, args) => {
      // All three set_* actions share setIssuerField, so the fresh-instance fix
      // must hold for each of them, not just the one that was reported.
      api.configPatch.mockResolvedValue(err(500, '{"error":"invalid traversal path at: config/apps"}'));
      api.configGet.mockResolvedValue(err(400, '{"error":"invalid traversal path at: config/apps"}'));
      api.configPut.mockResolvedValue(ok());

      const result = await handler({ action, ...(args as Record<string, string>) });

      expect(api.configPut).toHaveBeenCalledWith("apps/tls", {
        automation: { policies: [{ issuers: [{ module: "acme", ...(args as Record<string, string>) }] }] },
      });
      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
    });

    it("PATCH fails + GET 404 -> surfaces the GET's 404 verbatim and writes nothing", async () => {
      // Caddy never answers a config GET with 404 (every readConfig error is a 400),
      // so this is some other layer -- a proxy, a wrong CADDY_ADMIN_URL -- and says
      // nothing about apps/tls. It used to be read as "absent": when apps/tls did
      // exist, the create-PUT got a 409 whose hint named two causes that were both
      // false, and a re-run met the same 404 and the same 409 every time.
      api.configPatch.mockResolvedValue(err(404, "key does not exist"));
      api.configGet.mockResolvedValue(err(404, "404 page not found"));

      const result = await handler({ action: "set_acme_profile", profile: "shortlived" });

      expect(api.configPut).not.toHaveBeenCalled();
      expect(api.configPost).not.toHaveBeenCalled();
      expect(mergeCall()).toBeUndefined();
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain("PATCH attempt: key does not exist");
      expect(text).toContain("GET apps/tls fallback: 404 page not found");
      // No create was attempted, so no create-conflict story is told.
      expect(text).not.toContain("something else created it");
    });

    it("PATCH fails + GET returns undefined data -> PUTs fresh apps/tls", async () => {
      api.configPatch.mockResolvedValue(err(500, "key does not exist"));
      api.configGet.mockResolvedValue(ok(undefined));
      api.configPut.mockResolvedValue(ok());

      const result = await handler({ action: "set_acme_ca", ca: "https://acme.example.com/dir" });

      expect(api.configPut).toHaveBeenCalledWith("apps/tls", {
        automation: {
          policies: [{ issuers: [{ module: "acme", ca: "https://acme.example.com/dir" }] }],
        },
      });
      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.content[0].text).toContain("https://acme.example.com/dir");
    });

    it("a create that loses the race surfaces Caddy's 409 verbatim, and writes nothing else", async () => {
      // apps/tls read as not set, then something created it before our PUT. POST
      // would have replaced that whole TLS config with a one-issuer stub and
      // reported success; PUT is strictly-create, so Caddy answers 409 -- verified
      // on 2.11.4: {"error":"[/config/apps/tls] key already exists: tls"}.
      api.configPatch.mockResolvedValue(err(500, '{"error":"invalid traversal path at: config/apps/tls"}'));
      api.configGet.mockResolvedValue(err(400, '{"error":"invalid traversal path at: config/apps/tls"}'));
      api.configPut.mockResolvedValue(err(409, '{"error":"[/config/apps/tls] key already exists: tls"}'));

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      // Both of Caddy's errors, untranslated.
      expect(text).toContain("invalid traversal path at: config/apps/tls");
      expect(text).toContain("PUT fallback:");
      expect(text).toContain("key already exists: tls");
      // The hint is appended, and names both ways the key can have appeared
      // rather than picking one: a concurrent writer, or our own replayed PUT.
      expect(text).toContain("nothing was overwritten");
      expect(text).toContain("something else created it");
      expect(text).toContain("an earlier attempt of this same write landed");
      // No second write of any kind -- in particular no "helpful" PATCH over
      // whatever is there now.
      expect(api.configPut).toHaveBeenCalledTimes(1);
      expect(api.configPost).not.toHaveBeenCalled();
      expect(mergeCall()).toBeUndefined();
    });

    // Branch 2: shape OK — deep-merge into existing config and PATCH it back.
    // PATCH, never PUT. Caddy's PUT on a non-array key is strictly-create and
    // returns 409 "key already exists: tls" whenever apps/tls is present --
    // which is precisely the condition this branch runs under. Verified against
    // a live Caddy 2.11.4.
    it("PATCH fails + apps/tls exists with expected shape -> PATCHes merged config (preserves siblings)", async () => {
      const existing = {
        automation: {
          policies: [{ issuers: [{ module: "acme", email: "old@example.com" }] }],
          on_demand: { rate_limit: { interval: "10s", burst: 5 } },
        },
        certificate_authorities: { custom: { name: "internal" } },
      };
      subpathPatchFails();
      api.configGet.mockResolvedValue(ok(existing));

      const result = await handler({ action: "set_acme_ca", ca: "https://new.example.com/dir" });

      // The merge must NOT go out as a PUT -- that is the 409.
      expect(api.configPut).not.toHaveBeenCalled();
      const call = mergeCall();
      expect(call, "expected a configPatch to apps/tls").toBeDefined();
      const mergedBody = (call as any[])[1];
      // Sibling fields preserved
      expect(mergedBody.automation.on_demand).toEqual({ rate_limit: { interval: "10s", burst: 5 } });
      expect(mergedBody.certificate_authorities).toEqual({ custom: { name: "internal" } });
      // Existing email kept, ca added
      expect(mergedBody.automation.policies[0].issuers[0]).toEqual({
        module: "acme",
        email: "old@example.com",
        ca: "https://new.example.com/dir",
      });
      // Deep clone — original input untouched
      expect(existing.automation.policies[0].issuers[0]).toEqual({ module: "acme", email: "old@example.com" });
      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("https://new.example.com/dir");
    });

    it("merge overwrites existing email when set_email targets a populated issuer", async () => {
      const existing = {
        automation: {
          policies: [{ issuers: [{ module: "acme", email: "old@example.com", ca: "https://old.example.com" }] }],
        },
      };
      subpathPatchFails();
      api.configGet.mockResolvedValue(ok(existing));

      await handler({ action: "set_email", email: "new@example.com" });

      const mergedBody = (mergeCall() as any[])[1];
      expect(mergedBody.automation.policies[0].issuers[0]).toEqual({
        module: "acme",
        email: "new@example.com",
        ca: "https://old.example.com",
      });
    });

    // Branch 3: unexpected shape — refuse, do not clobber.
    it("PATCH fails + apps/tls exists without automation -> refuses with shape-specific error", async () => {
      api.configPatch.mockResolvedValue(err(500, "key does not exist"));
      api.configGet.mockResolvedValue(ok({ certificate_authorities: { local: {} } }));

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Refusing to clobber");
      expect(result.content[0].text).toContain("automation");
      expect(result.content[0].text).toContain("caddy_config_set");
    });

    it("PATCH fails + apps/tls.automation.policies is empty -> refuses with shape-specific error", async () => {
      api.configPatch.mockResolvedValue(err(500, "key does not exist"));
      api.configGet.mockResolvedValue(ok({ automation: { policies: [] } }));

      const result = await handler({ action: "set_acme_ca", ca: "https://acme.example.com/dir" });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("policies");
      expect(result.content[0].text).toContain("caddy_config_set");
    });

    it("PATCH fails + issuers empty -> refuses with shape-specific error", async () => {
      api.configPatch.mockResolvedValue(err(500, "key does not exist"));
      api.configGet.mockResolvedValue(ok({ automation: { policies: [{ issuers: [] }] } }));

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("issuers");
    });

    it("PATCH fails + policies[0] is non-object -> refuses with shape-specific error", async () => {
      // The one shape variant the sibling refusal tests miss.
      api.configPatch.mockResolvedValue(err(500, "key does not exist"));
      api.configGet.mockResolvedValue(ok({ automation: { policies: ["not-an-object"] } }));

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("policies[0] is not an object");
    });

    it("PATCH fails + issuers[0] is non-object -> refuses with shape-specific error", async () => {
      api.configPatch.mockResolvedValue(err(500, "key does not exist"));
      api.configGet.mockResolvedValue(ok({ automation: { policies: [{ issuers: ["acme"] }] } }));

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("issuers[0]");
    });

    // Branch 3b: shape is fine, but the issuer sitting at policies[0].issuers[0]
    // is not an ACME one. `email` / `ca` / `profile` are fields of the acme
    // issuer module only, so merging them in writes a foreign key. `internal`
    // (Caddy's local CA) is the dangerous case rather than a hypothetical: it
    // carries its OWN `ca` key naming a PKI CA id, so set_acme_ca would quietly
    // repoint the local CA at an ACME directory URL.
    it.each([
      ["set_email", { email: "test@example.com" }],
      ["set_acme_ca", { ca: "https://acme.example.com/dir" }],
      ["set_acme_profile", { profile: "shortlived" }],
    ])("PATCH fails + issuers[0] is a non-ACME issuer -> %s refuses without writing", async (action, args) => {
      subpathPatchFails();
      api.configGet.mockResolvedValue(
        ok({ automation: { policies: [{ issuers: [{ module: "internal", ca: "local" }] }] } }),
      );

      const result = await handler({ action, ...(args as Record<string, string>) });

      // No write of any kind: not the whole-object merge PATCH, not a create.
      expect(mergeCall()).toBeUndefined();
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Refusing to write an ACME field onto a non-ACME issuer");
      // The message names what was actually found, so the caller can tell a
      // wrong-issuer refusal from the wrong-shape one above.
      expect(result.content[0].text).toContain('module is "internal", not "acme"');
      expect(result.content[0].text).toContain("caddy_config_set");
    });

    it("PATCH fails + issuers[0] carries no module key -> refuses, reporting it as absent", async () => {
      // An issuer with no `module` is not implicitly acme -- Caddy needs the key
      // to know which module to load -- so this refuses too, and says "absent"
      // rather than quoting a value that isn't there.
      subpathPatchFails();
      api.configGet.mockResolvedValue(ok({ automation: { policies: [{ issuers: [{ email: "old@example.com" }] }] } }));

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(mergeCall()).toBeUndefined();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('module is absent, not "acme"');
    });

    it("still merges when the issuer IS acme (the module guard does not block the happy path)", async () => {
      // Counterpart to the refusals above: the guard must reject non-ACME
      // issuers WITHOUT costing the ordinary merge, which is the path
      // set_acme_profile takes on every fresh issuer.
      subpathPatchFails();
      api.configGet.mockResolvedValue(ok({ automation: { policies: [{ issuers: [{ module: "acme" }] }] } }));

      const result = await handler({ action: "set_acme_profile", profile: "shortlived" });

      expect(result.isError).toBeFalsy();
      expect(mergeCall()?.[1].automation.policies[0].issuers[0]).toEqual({ module: "acme", profile: "shortlived" });
    });

    // Failure paths through bothErrors.
    it("PATCH fails + GET non-404 error -> surfaces both PATCH and GET errors", async () => {
      api.configPatch.mockResolvedValue(err(500, "patch-err-here"));
      api.configGet.mockResolvedValue(err(500, "get-err-here"));

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("patch-err-here");
      expect(result.content[0].text).toContain("get-err-here");
    });

    it("PATCH fails + apps/tls not set + PUT fails -> surfaces both PATCH and PUT errors", async () => {
      api.configPatch.mockResolvedValue(err(500, "patch-fail"));
      api.configGet.mockResolvedValue(ok(null));
      api.configPut.mockResolvedValue(err(500, "put-fail"));

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("patch-fail");
      expect(result.content[0].text).toContain("PUT fallback: put-fail");
      // The race hint belongs to a 409 only. On any other failure it would be a
      // guess at a cause, so the two errors go out with nothing appended.
      expect(result.content[0].text).not.toContain("nothing was overwritten");
    });

    it("PATCH fails + shape OK + merge write fails -> surfaces both errors", async () => {
      // Both writes fail here, so a blanket mock is what we actually want.
      api.configPatch.mockResolvedValue(err(500, "patch-fail"));
      api.configGet.mockResolvedValue(ok({ automation: { policies: [{ issuers: [{ module: "acme" }] }] } }));

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("patch-fail");
      expect(result.content[0].text).toContain("PATCH apps/tls fallback");
      expect(api.configPut).not.toHaveBeenCalled();
    });

    it("returns error when email is missing for set_email", async () => {
      const result = await handler({ action: "set_email" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("email is required");
    });

    it("returns error when ca is missing for set_acme_ca", async () => {
      const result = await handler({ action: "set_acme_ca" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("ca is required");
    });

    it("returns TLS config for status action", async () => {
      api.configGet.mockResolvedValue(ok({ automation: { policies: [] } }));

      const result = await handler({ action: "status" });

      expect(api.configGet).toHaveBeenCalledWith("apps/tls");
      expect(result.content[0].text).toContain("automation");
    });

    // An instance with no TLS config is an ordinary state. On a fresh one the GET
    // does not even succeed -- verified on 2.11.4: a null config answers 400
    // "invalid traversal path at: config/apps", a config of {} answers
    // ".../config/apps/tls" -- and `status` used to hand that Go error straight
    // to the caller. With `apps` present and no tls key it is a 200 null.
    it.each([
      ["a null config", err(400, '{"error":"invalid traversal path at: config/apps"}')],
      ["a config with no `apps` key", err(400, '{"error":"invalid traversal path at: config/apps/tls"}')],
      ["`apps` present without tls (200 null)", ok(null)],
    ])("status on %s says no TLS config is set, not an error", async (_label, getRes) => {
      api.configGet.mockResolvedValue(getRes);

      const result = await handler({ action: "status" });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("No TLS config is set");
      expect(result.content[0].text).not.toContain("invalid traversal path");
    });

    it.each([
      ["a 500", err(500, "internal error")],
      // Caddy does not 404 a config GET, so a 404 is some other layer answering
      // and says nothing about the config. It must not read as "not set".
      ["a 404", err(404, "not found")],
    ])("status still surfaces %s verbatim as an error", async (_label, getRes) => {
      api.configGet.mockResolvedValue(getRes);

      const result = await handler({ action: "status" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(getRes.error);
      expect(result.content[0].text).not.toContain("No TLS config is set");
    });

    // ACME profiles landed in Caddy 2.10; the issuer field is `profile`.
    it("set_acme_profile PATCHes the issuer's profile field", async () => {
      api.configPatch.mockResolvedValue(ok());

      const result = await handler({ action: "set_acme_profile", profile: "shortlived" });

      expect(api.configPatch).toHaveBeenCalledWith("apps/tls/automation/policies/0/issuers/0/profile", "shortlived");
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("shortlived");
    });

    it("set_acme_profile falls back to a fresh apps/tls carrying the profile", async () => {
      api.configPatch.mockResolvedValue(err(500, '{"error":"invalid traversal path at: config/apps/tls/automation"}'));
      api.configGet.mockResolvedValue(ok(null));
      api.configPut.mockResolvedValue(ok());

      const result = await handler({ action: "set_acme_profile", profile: "shortlived" });

      expect(api.configPut).toHaveBeenCalledWith("apps/tls", {
        automation: { policies: [{ issuers: [{ module: "acme", profile: "shortlived" }] }] },
      });
      expect(api.configPost).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
    });

    // This is the NORMAL path for set_acme_profile, not an edge case: a fresh
    // ACME issuer carries no `profile` key, so the sub-path PATCH 404s and the
    // fallback runs every time. Confirmed against a live Caddy 2.11.4.
    it("set_acme_profile merges into an existing issuer without dropping siblings", async () => {
      subpathPatchFails();
      api.configGet.mockResolvedValue(
        ok({
          automation: { policies: [{ issuers: [{ module: "acme", email: "keep@example.com" }] }] },
          certificates: { load_files: [{ certificate: "/c.pem" }] },
        }),
      );

      const result = await handler({ action: "set_acme_profile", profile: "shortlived" });

      expect(result.isError).toBeFalsy();
      expect(api.configPut).not.toHaveBeenCalled();
      const body = (mergeCall() as any[])[1];
      expect(body.automation.policies[0].issuers[0]).toEqual({
        module: "acme",
        email: "keep@example.com",
        profile: "shortlived",
      });
      // The sibling key must survive the merge.
      expect(body.certificates).toEqual({ load_files: [{ certificate: "/c.pem" }] });
    });

    it("returns error when profile is missing for set_acme_profile", async () => {
      const result = await handler({ action: "set_acme_profile" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("profile is required");
      expect(api.configPatch).not.toHaveBeenCalled();
    });

    // The JSON key is `encrypted_client_hello`. This test pinned "apps/tls/ech"
    // until 2.5.3 and passed the whole time, because a mock answers whatever path
    // it is asked: `ech` is only the Caddyfile global option, Caddy rejects
    // apps.tls.ech on load as an unknown field, and a GET of any unknown final key
    // is 200 null -- so against a real Caddy the old path could only ever say "not
    // configured", ECH on or off. A mock cannot catch a wrong path; the live
    // assertions in integration.test.ts are what actually hold this one down.
    it("ech_status reads apps/tls/encrypted_client_hello and never writes", async () => {
      // The body a live 2.11.4 returns with ECH on.
      api.configGet.mockResolvedValue(ok({ configs: [{ public_name: "ech.example.test" }] }));

      const result = await handler({ action: "ech_status" });

      expect(api.configGet).toHaveBeenCalledTimes(1);
      expect(api.configGet).toHaveBeenCalledWith("apps/tls/encrypted_client_hello");
      expect(api.configPatch).not.toHaveBeenCalled();
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("ech.example.test");
    });

    // ECH is rarely enabled, so this is the ordinary answer, not a failure. With
    // apps/tls present, the missing final key is a 200 null.
    it("ech_status treats a null body as 'not configured'", async () => {
      api.configGet.mockResolvedValue(ok(null));

      const result = await handler({ action: "ech_status" });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("not configured");
    });

    // The MOST common real config -- apps.http only, no apps/tls -- does not
    // answer with a null at all: the missing parent fails the path walk. Verified
    // on 2.11.4. This used to reach the caller as a raw isError.
    it.each([
      ["no apps/tls", '{"error":"invalid traversal path at: config/apps/tls/encrypted_client_hello"}'],
      ["no `apps` key", '{"error":"invalid traversal path at: config/apps/tls"}'],
      ["a null config", '{"error":"invalid traversal path at: config/apps"}'],
    ])("ech_status reports 'not configured' on a 400 traversal failure (%s)", async (_label, body) => {
      api.configGet.mockResolvedValue(err(400, body));

      const result = await handler({ action: "ech_status" });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("not configured");
      expect(result.content[0].text).not.toContain("invalid traversal path");
    });

    it("ech_status's not-configured hint names the key Caddy accepts", async () => {
      // The old hint told the operator to load a config with apps/tls/ech, which
      // Caddy rejects: 400 ... tls: json: unknown field "ech" (verified on 2.11.4).
      api.configGet.mockResolvedValue(ok(null));

      const text = (await handler({ action: "ech_status" })).content[0].text;

      expect(text).toContain("apps.tls.encrypted_client_hello");
      // The wrong key is never offered as a config path. It is NAMED once, in
      // dotted form, as the key Caddy rejects -- which is the useful half of the
      // correction for anyone who learned `ech` from the Caddyfile.
      expect(text).not.toContain("apps/tls/ech");
      expect(text).toContain("rejects apps.tls.ech as an unknown field");
    });

    it("ech_status still surfaces a real read failure as an error", async () => {
      api.configGet.mockResolvedValue(err(500, "internal error"));

      const result = await handler({ action: "ech_status" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("internal error");
    });

    it("ech_status does not read a 404 as 'not configured'", async () => {
      // Caddy wraps every config GET error as 400, so it never sends this. A 404
      // here is another layer answering (a proxy in front of the admin API, a
      // wrong CADDY_ADMIN_URL) and says nothing about whether ECH is on --
      // translating it would be naming a cause the response does not establish.
      api.configGet.mockResolvedValue(err(404, "not found"));

      const result = await handler({ action: "ech_status" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("not found");
      expect(result.content[0].text).not.toContain("not configured");
    });
  });

  // ─── caddy_adapt ──────────────────────────────────────────────────────

  describe("caddy_adapt", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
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

  // ─── caddy_status ─────────────────────────────────────────────────────

  describe("caddy_status", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerOperationalTools } = await import("../tools/operational.js");
      registerOperationalTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_status");
    });

    it("shows HTTPS auto for port 443", async () => {
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: { srv0: { listen: [":443"], routes: [] } },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("auto (HTTPS)");
    });

    it("shows HTTP only for port 80", async () => {
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: { srv0: { listen: [":80"], routes: [] } },
            },
          },
        }),
      );

      const result = await handler({});
      expect(result.content[0].text).toContain("off (HTTP only)");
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

  // ─── caddy_list_servers ───────────────────────────────────────────────

  describe("caddy_list_servers", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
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

  // ─── caddy_metrics ────────────────────────────────────────────────────

  describe("caddy_metrics", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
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

  // ─── caddy_stop ───────────────────────────────────────────────────────

  describe("caddy_stop", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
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

  // ─── caddy_load ───────────────────────────────────────────────────────

  describe("caddy_load", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const { clearSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerConfigTools } = await import("../tools/config.js");
      registerConfigTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_load");
    });

    it("refuses to replace the running config without confirm=true", async () => {
      // caddy_load discards every server and route absent from the supplied
      // config -- the same gate every other destructive tool here carries.
      const result = await handler({ config: { apps: {} }, format: "json" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("confirm=true");
      expect(api.loadConfig).not.toHaveBeenCalled();
      expect(api.configGet).not.toHaveBeenCalled();
    });

    it("sends JSON content type by default", async () => {
      api.configGet.mockResolvedValue(ok({ apps: { http: {} } }));
      api.loadConfig.mockResolvedValue(ok());

      await handler({ config: { apps: {} }, format: "json", confirm: true });

      expect(api.loadConfig).toHaveBeenCalledWith({ apps: {} }, "application/json");
    });

    it("sends caddyfile content type when format is caddyfile", async () => {
      api.configGet.mockResolvedValue(ok({ apps: { http: {} } }));
      api.loadConfig.mockResolvedValue(ok());

      await handler({ config: "example.com { }", format: "caddyfile", confirm: true });

      expect(api.loadConfig).toHaveBeenCalledWith("example.com { }", "text/caddyfile");
    });

    it("refuses a JSON object with format 'caddyfile', before the confirm gate, sending nothing", async () => {
      // An object under text/caddyfile reaches Caddy as text it cannot adapt,
      // and the adapter error never names the real mistake.
      for (const confirm of [true, false]) {
        const result = await handler({ config: { apps: {} }, format: "caddyfile", confirm });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("format 'caddyfile' takes the Caddyfile text as a string");
        expect(result.content[0].text).not.toContain("confirm=true");
      }
      expect(api.configGet).not.toHaveBeenCalled();
      expect(api.loadConfig).not.toHaveBeenCalled();
    });

    it("says where the admin endpoint went after a JSON load, as a root caddy_config_set does", async () => {
      api.configGet.mockResolvedValue(ok({ admin: { listen: "localhost:2020" }, apps: {} }));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ config: { apps: {} }, format: "json", confirm: true });

      expect(result.isError).toBeFalsy();
      const text = result.content[0].text;
      expect(text.startsWith("OK\n\n")).toBe(true);
      expect(text).toContain('The replaced config set admin.listen to "localhost:2020" and the new one sets none.');
      expect(text).toContain("CADDY_ADMIN_URL");
    });

    it("judges a JSON config passed as a string by its parsed admin block", async () => {
      api.configGet.mockResolvedValue(ok({ admin: { listen: "localhost:2020" }, apps: {} }));
      api.loadConfig.mockResolvedValue(ok());

      // The string keeps the same admin.listen: nothing moved, so no note --
      // judged unparsed it would claim the new config "sets none".
      const same = await handler({
        config: '{"admin":{"listen":"localhost:2020"},"apps":{}}',
        format: "json",
        confirm: true,
      });
      expect(same.content[0].text).toBe("OK");

      const moved = await handler({
        config: '{"admin":{"listen":"localhost:2021"},"apps":{}}',
        format: "json",
        confirm: true,
      });
      expect(moved.content[0].text).toContain("localhost:2021");
      expect(moved.content[0].text).not.toContain("sets none");
    });

    it("says the admin endpoint is gone after a JSON load that sets admin.disabled", async () => {
      api.configGet.mockResolvedValue(ok({ apps: {} }));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ config: { admin: { disabled: true } }, format: "json", confirm: true });

      expect(result.content[0].text).toContain("admin.disabled");
    });

    it("adds no admin note when nothing moved", async () => {
      api.loadConfig.mockResolvedValue(ok());
      api.configGet.mockResolvedValue(ok({ apps: {} }));
      const result = await handler({ config: { apps: {} }, format: "json", confirm: true });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe("OK");
    });

    it("gives a Caddyfile load only the half of the admin note it can see: the replaced config's", async () => {
      // A Caddyfile is adapted inside Caddy, so its admin address is unknown
      // here; judging the string as a config object would claim it "sets
      // none". But a replaced config that set admin.listen is known, and the
      // endpoint moves unless the Caddyfile names the same address.
      api.loadConfig.mockResolvedValue(ok());
      api.configGet.mockResolvedValue(ok({ admin: { listen: "localhost:2020" }, apps: {} }));
      const moved = await handler({ config: "example.com { }", format: "caddyfile", confirm: true });
      const text = moved.content[0].text;
      expect(text.startsWith("OK\n\n")).toBe(true);
      expect(text).toContain('The replaced config set admin.listen to "localhost:2020"');
      expect(text).toContain("caddy_adapt");
      expect(text).toContain("CADDY_ADMIN_URL (http://localhost:2019)");
      expect(text).not.toContain("sets none");

      // Nothing set on the replaced side: nothing this client can see moved.
      api.configGet.mockResolvedValue(ok({ admin: { config: { persist: false } }, apps: {} }));
      const quiet = await handler({ config: "example.com { }", format: "caddyfile", confirm: true });
      expect(quiet.content[0].text).toBe("OK");
    });

    it("echoes the resolved CADDY_ADMIN_URL in the admin note, trimmed and without trailing slashes", async () => {
      // The note names the URL requests actually go to (api.getBaseUrl), not
      // the raw variable.
      process.env.CADDY_ADMIN_URL = "  http://caddy.internal:2020/  ";
      api.loadConfig.mockResolvedValue(ok());
      api.configGet.mockResolvedValue(ok({ admin: { listen: "localhost:2020" }, apps: {} }));
      const result = await handler({ config: { apps: {} }, format: "json", confirm: true });
      expect(result.content[0].text).toContain("CADDY_ADMIN_URL (http://caddy.internal:2020) may no longer reach it");
    });

    it("does not push a duplicate snapshot when the same config is loaded again", async () => {
      // idempotentHint:true. A repeat load's prior config IS the config the
      // last load installed; pushing it each time would let ten identical
      // loads flush every older rollback target out of the ring.
      const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
      const rollbackTarget = { apps: { generation: "old" } };
      const loaded = { apps: { generation: "new" } };
      saveSnapshot(rollbackTarget, "caddy_load");
      api.loadConfig.mockResolvedValue(ok());

      api.configGet.mockResolvedValue(ok(rollbackTarget));
      await handler({ config: loaded, format: "json", confirm: true });
      // The first load's prior config equals snapshot [0] already: no push.
      expect(listSnapshots()).toHaveLength(1);

      api.configGet.mockResolvedValue(ok(loaded));
      for (let i = 0; i < 12; i++) await handler({ config: loaded, format: "json", confirm: true });
      // One push for the first time `loaded` was the prior config, none after.
      expect(listSnapshots().map((s) => s.config)).toEqual([loaded, rollbackTarget]);
    });

    it("snapshots the current config after a successful load", async () => {
      const prior = { apps: { http: { servers: { srv0: { listen: [":80"] } } } } };
      api.configGet.mockResolvedValue(ok(prior));
      api.loadConfig.mockResolvedValue(ok());

      await handler({ config: { apps: {} }, format: "json", confirm: true });

      const { listSnapshots } = await import("../snapshots.js");
      const snaps = listSnapshots();
      expect(snaps).toHaveLength(1);
      expect(snaps[0].trigger).toBe("caddy_load");
      expect(snaps[0].config).toEqual(prior);
    });

    it("refuses to load when the prior GET fails, sending nothing", async () => {
      // The confirm text promised a snapshot; without the read there is none,
      // and the replaced config would be recorded nowhere.
      api.configGet.mockResolvedValue(err(500, "down"));

      const result = await handler({ config: { apps: {} }, format: "json", confirm: true });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("could not read the current config before loading the new one");
      expect(result.content[0].text).toContain("Nothing was changed");
      expect(result.content[0].text).toContain("down");
      expect(api.loadConfig).not.toHaveBeenCalled();
      const { listSnapshots } = await import("../snapshots.js");
      expect(listSnapshots()).toHaveLength(0);
    });

    it("does not snapshot when the prior GET returns a non-object body", async () => {
      // Re-applying "" / [] / null / a string via /load would fail or replay
      // garbage. Only object roots are snapshotable.
      const { listSnapshots } = await import("../snapshots.js");
      for (const bogus of ["", "raw-text", null, [], 42]) {
        api.configGet.mockResolvedValueOnce(ok(bogus));
        api.loadConfig.mockResolvedValueOnce(ok());
        await handler({ config: { apps: {} }, format: "json", confirm: true });
        expect(listSnapshots()).toHaveLength(0);
      }
    });

    it("does NOT snapshot when loadConfig fails", async () => {
      // A failed load did not change anything server-side. Pushing a "pre-load"
      // snapshot would just consume a slot in the 10-deep ring and shift older
      // rollback targets one position deeper for no gain. Mirrors the same
      // deferral in caddy_revert apply.
      const prior = { apps: { http: { servers: { srv0: { listen: [":80"] } } } } };
      api.configGet.mockResolvedValue(ok(prior));
      api.loadConfig.mockResolvedValue(err(500, "config invalid"));

      const result = await handler({ config: { apps: {} }, format: "json", confirm: true });

      expect(result.isError).toBe(true);
      const { listSnapshots } = await import("../snapshots.js");
      expect(listSnapshots()).toHaveLength(0);
    });

    // A load whose deadline fired is never replayed, and Caddy goes on applying
    // a load it has read after the client hangs up -- so it may have replaced
    // the running config. Dropping the pre-load config here would leave nothing
    // to revert to in exactly that case.
    describe("a load whose outcome is unknown", () => {
      const prior = { apps: { http: { servers: { srv0: { listen: [":80"] } } } } };
      const timedOut: ApiResponse = {
        ok: false,
        status: 0,
        outcomeUnknown: true,
        error: "Request timed out after 55000ms -- the outcome is unknown: Caddy may still be applying this change.",
      };
      const originalFetch = globalThis.fetch;

      // The real loadConfig a test below wires in is dropped by the file-level
      // vi.resetAllMocks(); only fetch needs putting back here.
      afterEach(() => {
        globalThis.fetch = originalFetch;
      });

      it("keeps the pre-load snapshot, reports the failure, and says the snapshot was kept", async () => {
        api.configGet.mockResolvedValue(ok(prior));
        api.loadConfig.mockResolvedValue(timedOut);

        const result = await handler({ config: { apps: {} }, format: "json", confirm: true });

        expect(result.isError).toBe(true);
        const text = result.content[0].text;
        // Caddy-mcp's own timeout message leads, untouched.
        expect(text.startsWith(`Error: ${timedOut.error}`)).toBe(true);
        expect(text).toContain("The pre-load config was kept anyway, as snapshot [0] (trigger=caddy_load)");
        const { listSnapshots } = await import("../snapshots.js");
        const snaps = listSnapshots();
        expect(snaps).toHaveLength(1);
        expect(snaps[0].trigger).toBe("caddy_load");
        expect(snaps[0].config).toEqual(prior);
      });

      it("carries the admin note on a timed-out load, as a timed-out root write does", async () => {
        // caddy_load used to drop it: only the snapshot sentence was added.
        api.configGet.mockResolvedValue(ok({ admin: { listen: "localhost:2020" }, apps: {} }));
        api.loadConfig.mockResolvedValue(timedOut);

        const json = await handler({ config: { admin: { disabled: true } }, format: "json", confirm: true });
        expect(json.content[0].text).toContain("kept anyway, as snapshot [0] (trigger=caddy_load)");
        expect(json.content[0].text).toContain("If the load applied: The new config sets admin.disabled");
        expect(json.content[0].text).toContain("If it did not apply, that snapshot is simply");

        const caddyfile = await handler({ config: "example.com { }", format: "caddyfile", confirm: true });
        expect(caddyfile.content[0].text).toContain(
          'If the load applied: The replaced config set admin.listen to "localhost:2020"',
        );
      });

      it("adds the admin note alone when the deadline fired and nothing could be kept", async () => {
        // A config-less instance (`null`): nothing to snapshot, but a value
        // that disables the admin endpoint is knowable from the value alone.
        api.configGet.mockResolvedValue(ok(null));
        api.loadConfig.mockResolvedValue(timedOut);

        const result = await handler({ config: { admin: { disabled: true } }, format: "json", confirm: true });

        expect(result.content[0].text).toContain("If the load applied: The new config sets admin.disabled");
        expect(result.content[0].text).not.toContain("kept anyway");
        expect(result.content[0].text).not.toContain("that snapshot is simply");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      // The flag, not the status: a status-0 failure that is NOT this client's
      // deadline (a refused or reset connection) still keeps nothing.
      it("still keeps nothing for a status-0 failure that is not a timeout", async () => {
        api.configGet.mockResolvedValue(ok(prior));
        api.loadConfig.mockResolvedValue(err(0, "Cannot connect to Caddy admin API at http://localhost:2019"));

        const result = await handler({ config: { apps: {} }, format: "json", confirm: true });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).not.toContain("kept anyway");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      // End to end through the REAL api.loadConfig, only fetch stubbed: a fired
      // deadline must reach the tool as the flag, so this pins the api layer and
      // the tool agreeing, not just the tool's reading of a hand-built response.
      it("keeps the snapshot when the real api layer's deadline fires, sending the load once", async () => {
        const actual = await vi.importActual<typeof import("../api.js")>("../api.js");
        api.loadConfig.mockImplementation(actual.loadConfig);
        api.configGet.mockResolvedValue(ok(prior));
        const fetchMock = vi.fn(async () => {
          throw new DOMException("The operation timed out", "TimeoutError");
        });
        globalThis.fetch = fetchMock as any;

        const result = await handler({ config: { apps: {} }, format: "json", confirm: true });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("the outcome is unknown");
        expect(result.content[0].text).toContain("kept anyway, as snapshot [0]");
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(1);
        expect(listSnapshots()[0].config).toEqual(prior);
      });
    });

    // Caddy answers 200 for a Caddyfile load that adapted with a warning and
    // then failed: it writes the warnings first, which commits the status, and
    // appends the error object to a body that already went out as a success.
    // The bytes below are what Caddy 2.11.4 sent, captured live.
    describe("a load that failed behind a 200", () => {
      const WARNING_TEXT = "Caddyfile input is not formatted; run 'caddy fmt --overwrite' to fix inconsistencies";
      const ERROR_JSON =
        '{"error":"loading config: loading new config: loading http app module: provision http: getting tls app: ' +
        "loading tls app module: provision tls: loading certificates: open C:/nonexistent-caddy-mcp/cert.pem: " +
        'The system cannot find the path specified."}';
      const WARNINGS_JSON = JSON.stringify([{ file: "Caddyfile", line: 2, message: WARNING_TEXT }]);
      const prior = { apps: { http: { servers: { srv0: { listen: [":80"] } } } } };
      const caddyfile = "example.test {\n  tls C:/nonexistent-caddy-mcp/cert.pem C:/nonexistent-caddy-mcp/key.pem\n}\n";
      const originalFetch = globalThis.fetch;

      afterEach(() => {
        // The real loadConfig wired in below is dropped by the file-level
        // vi.resetAllMocks(), so later tests never send loads to a real fetch.
        globalThis.fetch = originalFetch;
      });

      /**
       * Run the handler over the REAL api.loadConfig, with only fetch stubbed,
       * so the test covers the path the bug lived on -- Caddy's bytes, through
       * the api layer's reading of them, to the tool result. Mocking loadConfig
       * here would only restate what this test wants to find out.
       */
      async function loadThroughRealApi(body: string, status = 200) {
        const actual = await vi.importActual<typeof import("../api.js")>("../api.js");
        api.loadConfig.mockImplementation(actual.loadConfig);
        api.configGet.mockResolvedValue(ok(prior));
        globalThis.fetch = vi.fn(async () => new Response(body, { status })) as any;
        return handler({ config: caddyfile, format: "caddyfile", confirm: true });
      }

      it("returns isError, with Caddy's error and the adapter warnings both shown", async () => {
        const result = await loadThroughRealApi(`${WARNINGS_JSON}${ERROR_JSON}\n`);

        expect(result.isError).toBe(true);
        const text = result.content[0].text;
        // Caddy's own error object, verbatim, leads.
        expect(text.startsWith(`Error: ${ERROR_JSON}`)).toBe(true);
        // What happened, stated as it happened -- no invented status.
        expect(text).toContain("Caddy answered HTTP 200");
        // The warnings are still there, and readable.
        expect(text).toContain(`Adapter warnings (1):\n  - Caddyfile:2: ${WARNING_TEXT}`);
      });

      it("does NOT snapshot: the running config was not replaced", async () => {
        await loadThroughRealApi(`${WARNINGS_JSON}${ERROR_JSON}\n`);

        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });

      it("still reports a load that APPLIED with warnings as a success, and snapshots it", async () => {
        const result = await loadThroughRealApi(WARNINGS_JSON);

        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toBe(`OK\n\nAdapter warnings (1):\n  - Caddyfile:2: ${WARNING_TEXT}`);
        const { listSnapshots } = await import("../snapshots.js");
        const snaps = listSnapshots();
        expect(snaps).toHaveLength(1);
        expect(snaps[0].config).toEqual(prior);
      });

      // caddyserver/caddy#7267 (released in v2.11.6; read from its diff,
      // never run) moves the failure to a real 400 with both parts in one object.
      it("shows both parts of the post-#7267 failure shape too", async () => {
        const result = await loadThroughRealApi(
          `{"error":"loading config: open cert.pem: no such file or directory","warnings":${WARNINGS_JSON}}\n`,
          400,
        );

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("loading config: open cert.pem: no such file or directory");
        expect(result.content[0].text).toContain(WARNING_TEXT);
        const { listSnapshots } = await import("../snapshots.js");
        expect(listSnapshots()).toHaveLength(0);
      });
    });
  });

  // ─── caddy_revert ─────────────────────────────────────────────────────

  describe("caddy_revert", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const { clearSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerConfigTools } = await import("../tools/config.js");
      registerConfigTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_revert");
    });

    it("list returns 'no snapshots' when empty", async () => {
      const result = await handler({ action: "list", index: 0, confirm: false });
      expect(result.content[0].text).toContain("No snapshots");
    });

    it("list renders index, ISO timestamp, trigger, and size for each snapshot", async () => {
      // This is the output an operator reads to pick a rollback target -- a
      // wrong index or ordering means reverting production to the wrong config.
      const { saveSnapshot } = await import("../snapshots.js");
      saveSnapshot({ apps: { oldest: true } }, "caddy_load");
      saveSnapshot({ apps: { newest: true } }, "manual");

      const result = await handler({ action: "list", index: 0, confirm: false });
      const lines = result.content[0].text.split("\n");

      expect(lines[0]).toBe("Snapshots:");
      // Newest first: index 0 is the most recent save.
      expect(lines[1]).toContain("[0]");
      expect(lines[1]).toContain("trigger=manual");
      expect(lines[2]).toContain("[1]");
      expect(lines[2]).toContain("trigger=caddy_load");
      // Timestamp is ISO-8601 and size is the serialized byte length.
      expect(lines[1]).toMatch(/\[0\] \d{4}-\d{2}-\d{2}T[\d:.]+Z /);
      expect(lines[1]).toContain(`size=${JSON.stringify({ apps: { newest: true } }).length}B`);
    });

    it("list index ordering matches what apply resolves", async () => {
      // The listed index must be the same index `apply` takes, or an operator
      // reading the list reverts to a different config than the one shown.
      const { saveSnapshot } = await import("../snapshots.js");
      const older = { apps: { generation: 1 } };
      const newer = { apps: { generation: 2 } };
      saveSnapshot(older, "caddy_load");
      saveSnapshot(newer, "manual");

      const listed = await handler({ action: "list", index: 0, confirm: false });
      expect(listed.content[0].text.split("\n")[2]).toContain("[1]");

      api.configGet.mockResolvedValue(ok({ apps: { current: true } }));
      api.loadConfig.mockResolvedValue(ok());
      await handler({ action: "apply", index: 1, confirm: true });

      expect(api.loadConfig).toHaveBeenCalledWith(older, "application/json");
    });

    it("apply says where the admin endpoint went when the snapshot sets a different admin.listen", async () => {
      // A revert is a whole-config load: restoring a snapshot taken under
      // another admin.listen moves the endpoint, and the reply has to say so.
      const { saveSnapshot } = await import("../snapshots.js");
      saveSnapshot({ admin: { listen: "localhost:2021" }, apps: {} }, "caddy_load");
      api.configGet.mockResolvedValue(ok({ apps: { current: true } }));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 0, confirm: true });

      expect(result.isError).toBeFalsy();
      const text = result.content[0].text;
      expect(text).toContain("Reverted to snapshot [0]");
      expect(text).toContain('The new config sets admin.listen to "localhost:2021".');
      expect(text).toContain("CADDY_ADMIN_URL");
    });

    it("save captures current config as a snapshot", async () => {
      api.configGet.mockResolvedValue(ok({ apps: { http: {} } }));

      const result = await handler({ action: "save", index: 0, confirm: false });
      expect(result.isError).toBeFalsy();

      const { listSnapshots } = await import("../snapshots.js");
      const snaps = listSnapshots();
      expect(snaps).toHaveLength(1);
      expect(snaps[0].trigger).toBe("manual");
    });

    it("apply refuses without confirm=true", async () => {
      const { saveSnapshot } = await import("../snapshots.js");
      saveSnapshot({ apps: {} }, "caddy_load");

      const result = await handler({ action: "apply", index: 0, confirm: false });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("confirm=true");
      expect(api.loadConfig).not.toHaveBeenCalled();
    });

    it("apply errors when index is out of range", async () => {
      const result = await handler({ action: "apply", index: 5, confirm: true });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("no snapshot at index 5");
    });

    it("apply reverts by loading the snapshotted config", async () => {
      const { saveSnapshot } = await import("../snapshots.js");
      const priorConfig = { apps: { http: { servers: { srv0: {} } } } };
      saveSnapshot(priorConfig, "caddy_load");

      api.configGet.mockResolvedValue(ok({ apps: { http: {} } }));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 0, confirm: true });
      expect(result.isError).toBeFalsy();
      expect(api.loadConfig).toHaveBeenCalledWith(priorConfig, "application/json");
      expect(result.content[0].text).toContain("Reverted to snapshot");
    });

    it("apply snapshots current config before reverting", async () => {
      const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
      saveSnapshot({ apps: { a: 1 } }, "caddy_load");

      const currentBefore = { apps: { b: 2 } };
      api.configGet.mockResolvedValue(ok(currentBefore));
      api.loadConfig.mockResolvedValue(ok());

      await handler({ action: "apply", index: 0, confirm: true });

      const snaps = listSnapshots();
      // Most recent snapshot should now be the caddy_revert trigger (the current config)
      expect(snaps[0].trigger).toBe("caddy_revert");
      expect(snaps[0].config).toEqual(currentBefore);
    });

    it("apply does NOT push a snapshot when loadConfig fails", async () => {
      // Regression: a failed revert must not shift the snapshot index. If the
      // pre-revert state were pushed unconditionally, a retried `apply 0` would
      // target the failed-revert's pre-state instead of the original target.
      const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
      const target = { apps: { intended: true } };
      saveSnapshot(target, "caddy_load");

      api.configGet.mockResolvedValue(ok({ apps: { current: true } }));
      api.loadConfig.mockResolvedValue(err(500, "load failed"));

      const result = await handler({ action: "apply", index: 0, confirm: true });

      expect(result.isError).toBe(true);
      const snaps = listSnapshots();
      // Exactly one snapshot still -- the original target the user meant to apply.
      expect(snaps).toHaveLength(1);
      expect(snaps[0].trigger).toBe("caddy_load");
      expect(snaps[0].config).toEqual(target);
    });

    // The exception to the deferral above: a revert whose deadline fired may
    // have applied, and the config it replaced is recorded nowhere else. It is
    // kept, and the shift that causes is stated with the target's new index.
    describe("a revert whose outcome is unknown", () => {
      const timedOut: ApiResponse = {
        ok: false,
        status: 0,
        outcomeUnknown: true,
        error: "Request timed out after 55000ms -- the outcome is unknown: Caddy may still be applying this change.",
      };

      it("keeps the roll-forward snapshot and gives the target's new index", async () => {
        const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
        const target = { apps: { intended: true } };
        const current = { apps: { current: true } };
        saveSnapshot(target, "caddy_load");

        api.configGet.mockResolvedValue(ok(current));
        api.loadConfig.mockResolvedValue(timedOut);

        const result = await handler({ action: "apply", index: 0, confirm: true });

        expect(result.isError).toBe(true);
        const text = result.content[0].text;
        expect(text.startsWith(`Error: ${timedOut.error}`)).toBe(true);
        expect(text).toContain("The pre-revert config was kept anyway, as snapshot [0] (trigger=caddy_revert)");
        expect(text).toContain("the snapshot you asked to apply is now [1]");
        expect(text).toContain("re-running apply with index 0 would load a different snapshot");
        const snaps = listSnapshots();
        expect(snaps).toHaveLength(2);
        expect(snaps[0].trigger).toBe("caddy_revert");
        expect(snaps[0].config).toEqual(current);
        // The index the message names really does hold the target now.
        expect(snaps[1].config).toEqual(target);
      });

      it("says the target dropped out when the ring was full and it was the oldest", async () => {
        const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
        const oldest = { apps: { generation: 0 } };
        saveSnapshot(oldest, "caddy_load");
        for (let i = 1; i < 10; i++) saveSnapshot({ apps: { generation: i } }, "caddy_load");
        expect(listSnapshots()[9].config).toEqual(oldest);

        api.configGet.mockResolvedValue(ok({ apps: { current: true } }));
        api.loadConfig.mockResolvedValue(timedOut);

        const result = await handler({ action: "apply", index: 9, confirm: true });

        expect(api.loadConfig).toHaveBeenCalledWith(oldest, "application/json");
        expect(result.content[0].text).toContain("the snapshot you asked to apply ([9]) has dropped out of the ring");
        expect(listSnapshots().map((s) => s.config)).not.toContainEqual(oldest);
      });

      it("carries the admin note on a timed-out revert, as a timed-out root write does", async () => {
        // caddy_revert used to drop it: only the index-shift sentence was added.
        const { saveSnapshot } = await import("../snapshots.js");
        saveSnapshot({ admin: { listen: "localhost:2021" }, apps: {} }, "caddy_load");
        api.configGet.mockResolvedValue(ok({ apps: { current: true } }));
        api.loadConfig.mockResolvedValue(timedOut);

        const result = await handler({ action: "apply", index: 0, confirm: true });

        const text = result.content[0].text;
        expect(text).toContain("the snapshot you asked to apply is now [1]");
        expect(text).toContain('If the revert applied: The new config sets admin.listen to "localhost:2021"');
      });
    });

    it("save refuses to capture a non-object config body", async () => {
      const { listSnapshots } = await import("../snapshots.js");
      for (const bogus of ["", "raw-text", null, [], 42]) {
        api.configGet.mockResolvedValueOnce(ok(bogus));
        const result = await handler({ action: "save", index: 0, confirm: false });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("empty or not a JSON object");
      }
      expect(listSnapshots()).toHaveLength(0);
    });

    it("save surfaces the API error when the pre-save read fails", async () => {
      // An unreachable or erroring admin API is a different problem from a
      // malformed config body. Reporting "not a JSON object" for a 503 would
      // send the caller off to inspect a config they never managed to read.
      const { listSnapshots } = await import("../snapshots.js");
      api.configGet.mockResolvedValue(err(503, "down"));

      const result = await handler({ action: "save", index: 0, confirm: false });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("down");
      expect(result.content[0].text).not.toContain("empty or not a JSON object");
      expect(listSnapshots()).toHaveLength(0);
    });

    it("apply still reverts when the PRE-revert read fails, and says nothing was captured", async () => {
      // The one whole-config change that does NOT refuse on a failed pre-read:
      // the read can fail while Caddy restarts its admin listener, which is
      // exactly when an operator reaches for a rollback. The load is what
      // decides success, and a config that was never read cannot be pushed as a
      // roll-forward target -- so the ring still holds exactly the one snapshot
      // the operator was reverting to.
      const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
      const target = { apps: { intended: true } };
      saveSnapshot(target, "caddy_load");

      api.configGet.mockResolvedValue(err(0, "fetch failed"));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 0, confirm: true });

      expect(result.isError).toBeFalsy();
      expect(api.loadConfig).toHaveBeenCalledWith(target, "application/json");
      const text = result.content[0].text;
      expect(text).toContain("Reverted to snapshot [0]");
      // The success message must SAY the safety net was skipped, and blame the
      // read -- not the wording reserved for a read that succeeded with a
      // non-object body.
      expect(text).toContain(
        "the pre-revert config could not be read, so no roll-forward snapshot was captured -- this revert cannot be rolled back to the config it replaced",
      );
      expect(text).not.toContain("empty or not a JSON object");
      expect(text).not.toContain("is now snapshot [0]");
      // The replaced config's admin.listen is unknown, so the note names both
      // possibilities rather than staying silent.
      expect(text).toContain(
        "The replaced config could not be read, so this server cannot tell whether it set an admin.listen",
      );
      const snaps = listSnapshots();
      expect(snaps).toHaveLength(1);
      expect(snaps[0].config).toEqual(target);
    });

    it("apply with an unread prior config still reports a snapshot's own admin.listen", async () => {
      // The applied snapshot's admin block IS known, so an explicit listen is
      // named outright instead of the both-ways hedge.
      const { saveSnapshot } = await import("../snapshots.js");
      saveSnapshot({ admin: { listen: "localhost:2020" }, apps: {} }, "caddy_load");

      api.configGet.mockResolvedValue(err(0, "fetch failed"));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 0, confirm: true });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('The new config sets admin.listen to "localhost:2020"');
      expect(result.content[0].text).not.toContain("cannot tell whether it set an admin.listen");
    });

    it("apply that times out after an unread pre-read keeps no snapshot but still says where the endpoint may be", async () => {
      const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
      saveSnapshot({ apps: { intended: true } }, "caddy_load");

      api.configGet.mockResolvedValue(err(0, "fetch failed"));
      api.loadConfig.mockResolvedValue({ ...err(0, "timed out after 55000ms"), outcomeUnknown: true });

      const result = await handler({ action: "apply", index: 0, confirm: true });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("If the revert applied: The replaced config could not be read");
      expect(result.content[0].text).not.toContain("kept anyway");
      expect(listSnapshots()).toHaveLength(1);
    });

    it("apply names the reverted-to snapshot's NEW index, and that apply 0 undoes the revert", async () => {
      // The roll-forward snapshot becomes [0] and pushes everything down one:
      // `apply 0` straight afterwards restores the config the revert replaced,
      // and the target the operator just applied now lives one index deeper.
      const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
      const target = { apps: { intended: true } };
      const current = { apps: { current: true } };
      saveSnapshot({ apps: { newer: true } }, "manual");
      saveSnapshot(target, "caddy_load");
      saveSnapshot({ apps: { newest: true } }, "manual");
      api.configGet.mockResolvedValue(ok(current));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 1, confirm: true });

      const text = result.content[0].text;
      expect(text).toContain("Reverted to snapshot [1]");
      expect(text).toContain("The config it replaced is now snapshot [0] (trigger=caddy_revert)");
      expect(text).toContain('caddy_revert { action: "apply", index: 0, confirm: true } undoes this revert');
      expect(text).toContain("the one just applied is now [2]");
      // The indexes the message names are the ones the ring really holds.
      expect(listSnapshots()[0].config).toEqual(current);
      expect(listSnapshots()[2].config).toEqual(target);
    });

    it.each([
      ["a null body", null],
      ["a bare string", "not-a-config"],
      ["an array", []],
    ])("blames the body, not the admin API, when the pre-revert read returns %s", async (_label, body) => {
      // The snapshot is skipped for TWO distinguishable reasons and the warning
      // must not conflate them. Here the read SUCCEEDED -- Caddy answers a
      // config-less instance with HTTP 200 and a literal `null` -- so claiming it
      // "could not be read" would send the operator chasing a connectivity or
      // admin-listener fault that does not exist. Naming a cause the signal does
      // not support is the mistake that got 1.2.5 deprecated.
      const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
      saveSnapshot({ apps: { intended: true } }, "caddy_load");

      api.configGet.mockResolvedValue(ok(body));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 0, confirm: true });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("Reverted to snapshot [0]");
      expect(result.content[0].text).toContain("empty or not a JSON object");
      expect(result.content[0].text).not.toContain("could not be read");
      // Still no roll-forward snapshot -- only the wording differs.
      expect(listSnapshots()).toHaveLength(1);
      expect(listSnapshots()[0].trigger).toBe("caddy_load");
    });

    it("does not warn about the roll-forward snapshot when it was captured", async () => {
      // The other half of the pair: on the ordinary path the warning must be
      // ABSENT, or it becomes noise operators learn to scroll past.
      const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
      saveSnapshot({ apps: { intended: true } }, "caddy_load");

      api.configGet.mockResolvedValue(ok({ apps: { current: true } }));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 0, confirm: true });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("Reverted to snapshot [0]");
      expect(result.content[0].text).not.toContain("Warning");
      expect(listSnapshots()[0].trigger).toBe("caddy_revert");
    });
  });

  // ─── caddy_remove_route ───────────────────────────────────────────────

  describe("caddy_remove_route", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerRouteTools } = await import("../tools/routes.js");
      registerRouteTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_remove_route");
    });

    it("refuses to remove without confirm=true", async () => {
      const result = await handler({ id: "my-route", confirm: false });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("confirm=true");
      expect(api.configByIdDelete).not.toHaveBeenCalled();
    });

    it("errors if neither id nor index provided", async () => {
      const result = await handler({ confirm: true });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("id or index");
    });

    it("by index on a server that does not exist, answers with the create-it recipe, not Caddy's raw traversal error", async () => {
      // Same translation caddy_list_routes and caddy_add_route make.
      api.configGet.mockResolvedValue(err(400, '{"error":"invalid traversal path at: config/apps/http/servers/nope"}'));

      const result = await handler({ index: 0, server: "nope", confirm: true });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Server "nope" does not exist (caddy_remove_route)');
      expect(result.content[0].text).not.toContain("invalid traversal path");
      expect(api.configDelete).not.toHaveBeenCalled();
    });

    it("deletes by @id when id is given", async () => {
      // The @id path is now GET-then-DELETE, not a bare DELETE: the tool reads
      // the object first and only removes it once it is route-shaped (top-level
      // `handle` array). @ids are config-global in Caddy, so without that read a
      // colliding id from another subsystem would be deleted as if it were a
      // route -- and a delete, unlike a botched write, leaves nothing to inspect.
      api.configByIdGet.mockResolvedValue(
        ok({ "@id": "api-v2", match: [{ host: ["api.local"] }], handle: [{ handler: "reverse_proxy" }] }),
      );
      api.configByIdDelete.mockResolvedValue(ok({}));
      const result = await handler({ id: "api-v2", confirm: true });
      expect(api.configByIdGet).toHaveBeenCalledWith("api-v2");
      expect(result.isError).toBeFalsy();
      expect(api.configByIdDelete).toHaveBeenCalledWith("api-v2");
      expect(result.content[0].text).toContain('@id="api-v2"');
    });

    it("refuses to delete when @id resolves to a non-route object", async () => {
      // Same collision the write path guards, with worse consequences: the id
      // resolves to an @id'd TLS issuer, and deleting it would take the
      // instance's ACME configuration with it. Refuse, and name the deliberate
      // way to remove it if that is genuinely what the caller meant.
      api.configByIdGet.mockResolvedValue(ok({ "@id": "api-v2", module: "acme", email: "ops@example.com" }));

      const result = await handler({ id: "api-v2", confirm: true });

      expect(api.configByIdGet).toHaveBeenCalledWith("api-v2");
      expect(api.configByIdDelete).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("non-route config object");
      expect(result.content[0].text).toContain("config-global");
      expect(result.content[0].text).toContain("caddy_config_by_id");
    });

    it("surfaces a failing @id GET verbatim instead of the wrong-shape refusal", async () => {
      // An @id that does not resolve AT ALL is a different problem from one that
      // resolves to the wrong kind of object, and only the caller can tell which
      // they meant. The API's own error has to survive: translating a 404 into
      // "resolves to a non-route config object" would describe an object that
      // isn't there.
      api.configByIdGet.mockResolvedValue(err(404, "unknown object ID 'ghost-route'"));

      const result = await handler({ id: "ghost-route", confirm: true });

      expect(api.configByIdDelete).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("unknown object ID 'ghost-route'");
      expect(result.content[0].text).not.toContain("non-route config object");
    });

    it("rejects out-of-range index", async () => {
      api.configGet.mockResolvedValue(ok([{ match: [], handle: [] }]));
      const result = await handler({ index: 5, server: "srv0", confirm: true });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("out of range");
      expect(api.configDelete).not.toHaveBeenCalled();
    });

    it("deletes by index on named server", async () => {
      const routes = [
        { match: [], handle: [] },
        { match: [], handle: [] },
      ];
      api.configGet.mockImplementation(async (path: string) =>
        path.endsWith("/routes") ? ok(routes) : ok(routes[Number(path.split("/").pop())]),
      );
      api.configDelete.mockResolvedValue(ok({}));
      const result = await handler({ index: 1, server: "srv0", confirm: true });
      expect(result.isError).toBeFalsy();
      expect(api.configDelete).toHaveBeenCalledWith("apps/http/servers/srv0/routes/1");
    });

    it("by index, reads the exact route path right before the DELETE so the DELETE carries If-Match", async () => {
      // api.ts caches ETags per exact path: the list read arms `.../routes`, not
      // `.../routes/1`, so a DELETE straight after it went out with no If-Match
      // and a concurrent reorder removed whichever route had moved into slot 1.
      // The per-index GET must be the LAST read before the DELETE, at the SAME path.
      const routes = [
        { "@id": "a", handle: [{ handler: "static_response" }] },
        { "@id": "b", handle: [{ handler: "file_server" }] },
      ];
      const order: string[] = [];
      api.configGet.mockImplementation(async (path: string) => {
        order.push(`GET ${path}`);
        return path.endsWith("/routes") ? ok(routes) : ok({ handle: [{ handler: "file_server" }], "@id": "b" });
      });
      api.configDelete.mockImplementation(async (path: string) => {
        order.push(`DELETE ${path}`);
        return ok();
      });

      const result = await handler({ index: 1, server: "prod.1", confirm: true });

      expect(result.isError).toBeFalsy();
      // Key order differs between the two reads; that is still the same route.
      expect(order).toEqual([
        "GET apps/http/servers/prod.1/routes",
        "GET apps/http/servers/prod.1/routes/1",
        "DELETE apps/http/servers/prod.1/routes/1",
      ]);
    });

    it("by index, refuses when the slot no longer holds the route the list read showed", async () => {
      // Something inserted or reordered between the two reads: deleting now
      // would remove a route the caller never saw at that index.
      api.configGet.mockImplementation(async (path: string) =>
        path.endsWith("/routes")
          ? ok([
              { "@id": "a", handle: [] },
              { "@id": "b", handle: [] },
            ])
          : ok({ "@id": "inserted", handle: [] }),
      );

      const result = await handler({ index: 1, server: "srv0", confirm: true });

      expect(api.configDelete).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("changed while this call was running");
      expect(result.content[0].text).toContain("nothing was removed");
    });

    it("by index, surfaces a failing per-route read without deleting", async () => {
      api.configGet.mockImplementation(async (path: string) =>
        path.endsWith("/routes") ? ok([{ handle: [] }]) : err(0, "Cannot connect to Caddy admin API"),
      );

      const result = await handler({ index: 0, server: "srv0", confirm: true });

      expect(api.configDelete).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Cannot connect");
    });

    it("errors for a missing target even without confirm, before naming an undefined route", async () => {
      // The both-absent check runs on the confirm=false path too, so the refusal
      // never reads "Refusing to remove route undefined".
      const result = await handler({ server: "srv0", confirm: false });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("Error: must provide either id or index");
      expect(api.configGet).not.toHaveBeenCalled();
    });

    it("names an INDEX target in the confirm=false refusal", async () => {
      // The refusal test above passes an id, so only the @id half of the target
      // ternary ever ran. Index is the mode that is NOT idempotent -- Caddy
      // re-packs the routes array after a removal -- so its refusal has to name
      // both the index and the server the caller is about to act on.
      const result = await handler({ index: 3, server: "srv1", confirm: false });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Refusing to remove route 3 on server "srv1"');
      // Nothing may be read or deleted before the caller confirms.
      expect(api.configGet).not.toHaveBeenCalled();
      expect(api.configDelete).not.toHaveBeenCalled();
    });
  });

  // ─── formatResult ─────────────────────────────────────────────────────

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

  // ─── caddy_add_route (happy path) ─────────────────────────────────────

  describe("caddy_add_route happy path", () => {
    let handler: (...args: any[]) => Promise<any>;
    let shape: Record<string, any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerRouteTools } = await import("../tools/routes.js");
      registerRouteTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_add_route");
      // server.tool(name, description, shape, hints, handler): the raw zod shape.
      shape = mockServer.tool.mock.calls.find((c: any[]) => c[0] === "caddy_add_route")?.[2];
    });

    it("POSTs the supplied match/handle/terminal verbatim under the server's routes path", async () => {
      api.configPost.mockResolvedValue(ok());
      const result = await handler({
        match: [{ host: ["x.local"], path: ["/api/*"] }],
        handle: [{ handler: "file_server", root: "/var/www" }],
        server: "srv0",
        terminal: false,
      });
      expect(api.configPost).toHaveBeenCalledWith("apps/http/servers/srv0/routes", {
        match: [{ host: ["x.local"], path: ["/api/*"] }],
        handle: [{ handler: "file_server", root: "/var/www" }],
        terminal: false,
      });
      expect(result.isError).toBeFalsy();
    });

    it("defaults terminal to true and uses srv0 when server is omitted", async () => {
      // The defaults live in the zod shape, which a direct handler call skips, so
      // parse the caller's input through the registered shape the way the SDK does.
      const { z } = await import("zod");
      const args = z.object(shape).parse({
        match: [{ host: ["x.local"] }],
        handle: [{ handler: "static_response", status_code: 204 }],
      });
      expect(args).toMatchObject({ server: "srv0", terminal: true });

      api.configPost.mockResolvedValue(ok());
      await handler(args);
      const [path, body] = api.configPost.mock.calls[0];
      expect(path).toBe("apps/http/servers/srv0/routes");
      expect(body.terminal).toBe(true);
      // Absent options are left out, not written as empty values.
      expect("@id" in body).toBe(false);
      expect("group" in body).toBe(false);
    });

    it("writes an optional id as the route's @id and an optional group", async () => {
      api.configPost.mockResolvedValue(ok());

      const result = await handler({
        match: [{ host: ["x.local"] }],
        handle: [{ handler: "file_server" }],
        server: "srv0",
        terminal: true,
        id: "api.v2",
        group: "site-x",
      });

      expect(result.isError).toBeFalsy();
      expect(api.configPost).toHaveBeenCalledWith("apps/http/servers/srv0/routes", {
        "@id": "api.v2",
        group: "site-x",
        match: [{ host: ["x.local"] }],
        handle: [{ handler: "file_server" }],
        terminal: true,
      });
    });

    it("accepts dotted server names and @ids, and refuses all-dot ones", async () => {
      // `prod.1` / `api.v2` are valid Caddy names that caddy_list_routes shows;
      // the old ^[\w-]{1,128}$ rule left them unreachable. "." / ".." / "..."
      // are traversal or Caddy-special segments, never keys, and "/" would split
      // the one path segment each name is interpolated as.
      const { z } = await import("zod");
      const schema = z.object(shape);
      const base = { match: [], handle: [] };
      for (const name of ["prod.1", "api.v2", "a", "srv-0_x", ".hidden", "x."]) {
        expect(schema.safeParse({ ...base, server: name, id: name }).success, name).toBe(true);
      }
      for (const name of [".", "..", "...", "a/b", "", "has space", "x".repeat(129)]) {
        expect(schema.safeParse({ ...base, server: name }).success, `server ${name}`).toBe(false);
        expect(schema.safeParse({ ...base, id: name }).success, `id ${name}`).toBe(false);
      }
    });

    it("creates the routes array on a routeless server instead of failing", async () => {
      // {"listen": [":80"]} is a valid server. POST appends only to an existing
      // array; on an absent key it sets `routes` to the route OBJECT, which
      // Caddy cannot decode and rolls back. The tool then PUTs [route].
      api.configPost.mockResolvedValue(
        err(
          400,
          "loading new config: loading http app module: provision http: json: cannot unmarshal object into Go struct field Server.routes of type caddyhttp.RouteList",
        ),
      );
      api.configPut.mockResolvedValue(ok());
      const route = { match: [{ host: ["x.local"] }], handle: [{ handler: "file_server" }], terminal: true };

      const result = await handler({ ...route, server: "bare" });

      expect(result.isError).toBeFalsy();
      expect(api.configPost).toHaveBeenCalledTimes(1);
      expect(api.configPut).toHaveBeenCalledWith("apps/http/servers/bare/routes", [route]);
    });
  });

  // ─── caddy_pki ────────────────────────────────────────────────────────

  describe("caddy_pki", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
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
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerOperationalTools } = await import("../tools/operational.js");
      registerOperationalTools(mockServer as any);
      const call = mockServer.tool.mock.calls.find((c: unknown[]) => c[0] === "caddy_pki");
      const { z } = await import("zod");
      const schema = z.object(call?.[2]);
      for (const ca of ["local", "corp.v2", "intermediate-1", ".hidden"]) {
        expect(schema.safeParse({ ca }).success, ca).toBe(true);
      }
      for (const ca of [".", "..", "...", "a/b", "", "has space", "x".repeat(129)]) {
        expect(schema.safeParse({ ca }).success, ca).toBe(false);
      }
    });
  });

  // ─── caddy_tls non-object GET branch ──────────────────────────────────

  describe("caddy_tls safeFallback: GET returns non-object body", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerTlsTools } = await import("../tools/tls.js");
      registerTlsTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_tls");
    });

    it("refuses to clobber when apps/tls resolves to a string", async () => {
      api.configPatch.mockResolvedValue(err(500, "patch-failed"));
      api.configGet.mockResolvedValue(ok("not-an-object"));
      const result = await handler({ action: "set_email", email: "foo@bar.com" });
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Refusing to clobber");
      expect(result.content[0].text).toContain("non-object value");
    });

    it("refuses to clobber when apps/tls resolves to an array", async () => {
      api.configPatch.mockResolvedValue(err(500, "patch-failed"));
      api.configGet.mockResolvedValue(ok([1, 2, 3]));
      const result = await handler({ action: "set_acme_ca", ca: "https://x.example/dir" });
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPut).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Refusing to clobber");
      expect(result.content[0].text).toContain("non-object value");
    });
  });

  // ─── caddy_remove_route additional branches ──────────────────────────

  describe("caddy_remove_route additional branches", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerRouteTools } = await import("../tools/routes.js");
      registerRouteTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_remove_route");
    });

    it("errors when index path reads back a non-array routes value", async () => {
      // Defensive: a malformed server config (routes is an object or string)
      // must produce a clear error, not a crash.
      api.configGet.mockResolvedValue(ok({ not: "an array" }));
      const result = await handler({ index: 0, server: "srv0", confirm: true });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("malformed");
      expect(api.configDelete).not.toHaveBeenCalled();
    });

    it("reports no routes configured when the routes key is absent", async () => {
      // A missing routes key (empty 200 body -> data undefined) mirrors
      // caddy_list_routes, which treats it as zero routes rather than malformed.
      api.configGet.mockResolvedValue(ok(undefined));
      const result = await handler({ index: 0, server: "srv0", confirm: true });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("no routes configured");
      expect(api.configDelete).not.toHaveBeenCalled();
    });

    it("surfaces the api error verbatim when by-@id delete fails after confirm", async () => {
      // The shape guard has to pass for the DELETE to be reached at all, so the
      // GET returns a real route here -- this test is about the delete itself
      // failing (concurrency, transport, validation), not about the guard.
      api.configByIdGet.mockResolvedValue(ok({ "@id": "doomed-route", match: [], handle: [] }));
      api.configByIdDelete.mockResolvedValue(err(500, "id-delete-failed"));
      const result = await handler({ id: "doomed-route", confirm: true });
      expect(api.configByIdDelete).toHaveBeenCalledWith("doomed-route");
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("id-delete-failed");
    });

    it("surfaces the api error when the index-path delete fails after bounds-checking passes", async () => {
      // Bounds checks are well covered; the delete itself failing is not. This
      // stops a regression that reports "Route N removed" on a failed delete.
      const routes = [
        { match: [], handle: [] },
        { match: [], handle: [] },
      ];
      api.configGet.mockImplementation(async (path: string) =>
        path.endsWith("/routes") ? ok(routes) : ok(routes[Number(path.split("/").pop())]),
      );
      api.configDelete.mockResolvedValue(err(409, "config modified concurrently"));

      const result = await handler({ index: 1, server: "srv0", confirm: true });

      expect(api.configDelete).toHaveBeenCalledWith("apps/http/servers/srv0/routes/1");
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("config modified concurrently");
      expect(result.content[0].text).not.toContain("removed from server");
    });

    it("surfaces a read failure before attempting any delete", async () => {
      api.configGet.mockResolvedValue(err(0, "Cannot connect to Caddy admin API"));

      const result = await handler({ index: 0, server: "srv0", confirm: true });

      expect(api.configDelete).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Cannot connect");
    });
  });

  // ─── caddy_list_routes handler-formatter branches ────────────────────

  describe("caddy_list_routes formatter branches", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
      const { registerRouteTools } = await import("../tools/routes.js");
      registerRouteTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_list_routes");
    });

    it("caps each summary line: long host lists, long expressions, and the line as a whole", async () => {
      // The summary capped the LINE COUNT at 500 but not line length, so one
      // route fronting thousands of hosts rendered as a megabyte line.
      const hosts = Array.from({ length: 2000 }, (_, i) => `h${i}.example.com`);
      const expr = `{http.request.uri.path}.startsWith('/${"x".repeat(500)}')`;
      const manySets = Array.from({ length: 200 }, (_, i) => ({ path: [`/p${i}`] }));
      api.configGet.mockResolvedValue(
        ok({
          routes: [
            { match: [{ host: hosts }], handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "a:1" }] }] },
            { match: [{ expression: expr }], handle: [{ handler: "file_server" }] },
            { match: manySets, handle: [{ handler: "file_server" }] },
          ],
        }),
      );

      const result = await handler({ server: "srv0" });
      const lines: string[] = result.content[0].text.split("\n");
      const routeLines = lines.filter((l) => l.startsWith("  Route "));

      expect(routeLines).toHaveLength(3);
      expect(routeLines[0]).toContain(`host=[${hosts.slice(0, 5).join(",")},...(+1995 more)]`);
      expect(routeLines[0]).toContain("reverse_proxy(a:1)");
      expect(routeLines[1]).toContain(`expr(${expr.slice(0, 80)}...(+${expr.length - 80} chars))`);
      // 200 matcher sets survive the per-list caps; the line cap catches them.
      expect(routeLines[2]).toMatch(/\.\.\.\(\+\d+ chars\)$/);
      for (const line of routeLines) expect(line.length).toBeLessThan(450);
      // The JSON block still carries the full, uncut values.
      expect(result.content[1].text).toContain("h1999.example.com");
    });

    it("renders protocol, client_ip, query, header, expression, and not matchers", async () => {
      // caddy_list_routes is how an operator inspects a live config; a matcher
      // that renders wrong misrepresents what the route actually matches.
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443"],
          routes: [
            {
              match: [
                {
                  protocol: "grpc",
                  client_ip: { ranges: ["10.0.0.0/8", "192.168.0.0/16"] },
                  query: { debug: ["1"] },
                  header: { "X-Api-Key": ["secret"] },
                  expression: "{http.request.uri.path}.startsWith('/v2')",
                  not: [{ path: ["/health"] }],
                },
              ],
              handle: [{ handler: "static_response", status_code: 200 }],
            },
          ],
        }),
      );

      const text = (await handler({ server: "srv0" })).content[0].text;

      expect(text).toContain("protocol=grpc");
      expect(text).toContain("client_ip=[10.0.0.0/8,192.168.0.0/16]");
      expect(text).toContain("query=...");
      expect(text).toContain("header=...");
      expect(text).toContain("expr({http.request.uri.path}.startsWith('/v2'))");
      expect(text).toContain("not(...)");
    });

    it("falls back to a placeholder for a non-string expression and empty ip ranges", async () => {
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443"],
          routes: [
            {
              match: [{ expression: { file: "matchers.cel" }, client_ip: {}, remote_ip: {} }],
              handle: [{ handler: "encode" }],
            },
          ],
        }),
      );

      const text = (await handler({ server: "srv0" })).content[0].text;

      expect(text).toContain("expr(...)");
      expect(text).toContain("client_ip=[...]");
      expect(text).toContain("remote_ip=[...]");
    });

    it("renders a matcher object with no recognized keys as catch-all", async () => {
      api.configGet.mockResolvedValue(
        ok({ listen: [":443"], routes: [{ match: [{}], handle: [{ handler: "encode" }] }] }),
      );

      expect((await handler({ server: "srv0" })).content[0].text).toContain("catch-all");
    });

    it("renders authentication, error, encode, and headers handlers", async () => {
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443"],
          routes: [
            {
              match: [{ path: ["/protected"] }],
              handle: [{ handler: "authentication", providers: { http_basic: {}, jwt: {} } }],
            },
            {
              match: [{ path: ["/boom"] }],
              handle: [{ handler: "error", status_code: 503 }],
            },
            {
              match: [{ path: ["/static"] }],
              handle: [{ handler: "encode" }, { handler: "headers" }],
            },
          ],
        }),
      );
      const result = await handler({ server: "srv0" });
      const text = result.content[0].text;
      expect(text).toContain("auth(http_basic,jwt)");
      expect(text).toContain("error(503)");
      expect(text).toContain("encode");
      expect(text).toContain("headers");
    });

    it("renders a null entry INSIDE a route's match array as catch-all", async () => {
      // `match: [null]` passes caddy validate 2.11.4, so a live config can hold
      // one. Reading .host off it throws inside the summary loop, and that throw
      // takes the listing for every OTHER route on the server down with it.
      // Sibling tests cover a null ROUTE and a non-array match, never this.
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443"],
          routes: [{ match: [null], handle: [{ handler: "static_response", status_code: 200 }] }],
        }),
      );

      const result = await handler({ server: "srv0" });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("catch-all → static_response(200)");
    });

    it.each([[{}], [{ max_requests: 5 }]])("renders %j as ? inside reverse_proxy(...)", async (upstream) => {
      // An upstream is only required to be an object -- Caddy fills `dial` when
      // adapting a Caddyfile, but a hand-written JSON config can omit it. The
      // placeholder keeps the summary line a summary line instead of dumping
      // the raw object into it.
      // Deliberately NOT covered: upstreams: [null]. That panics Caddy at
      // provision, so the admin API can never serve the shape the sibling
      // branch guards -- it is genuinely unreachable.
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443"],
          routes: [{ match: [{ host: ["a.local"] }], handle: [{ handler: "reverse_proxy", upstreams: [upstream] }] }],
        }),
      );

      expect((await handler({ server: "srv0" })).content[0].text).toContain("reverse_proxy(?)");
    });

    it.each([
      [{ handler: "file_server", root: "/var/www" }, "file_server(/var/www)"],
      [{ handler: "file_server" }, "file_server(.)"],
    ])("renders %j as %s", async (handle, expected) => {
      // Every other handler arm has a formatter test; file_server had none,
      // which left the most common static-site route unpinned. A root-less
      // file_server is the ordinary shape, not a malformed one -- Caddy
      // defaults the root to the working directory.
      api.configGet.mockResolvedValue(
        ok({ listen: [":80"], routes: [{ match: [{ path: ["/static"] }], handle: [handle] }] }),
      );

      expect((await handler({ server: "srv0" })).content[0].text).toContain(expected);
    });

    it.each([
      [{ handler: "rewrite", strip_path_prefix: "/api" }, "rewrite(...)"],
      [{ handler: "authentication" }, "auth(...)"],
      [{ handler: "error", status_code: "{http.error.status_code}" }, "error(...)"],
    ])("falls back to a placeholder for %j", async (handle, expected) => {
      // All three pass caddy validate 2.11.4, so none is hypothetical. The
      // `error` one is the non-obvious case: status_code arrives as a JSON
      // STRING (a Caddy WeakString holding a placeholder), which is exactly why
      // that arm tests typeof === "number" rather than mere presence.
      api.configGet.mockResolvedValue(
        ok({ listen: [":443"], routes: [{ match: [{ path: ["/x"] }], handle: [handle] }] }),
      );

      expect((await handler({ server: "srv0" })).content[0].text).toContain(expected);
    });
  });

  // ─── caddy_adapt: result undefined + non-object warning ──────────────

  describe("caddy_adapt defensive branches", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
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

  // ─── caddy_status: apps.http.servers absent ──────────────────────────

  describe("caddy_status missing apps/http/servers", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { tool: vi.fn(), resource: vi.fn() };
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

    it("reports 'No HTTP servers' when apps itself is absent", async () => {
      api.configGet.mockResolvedValue(ok({}));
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

  // ─── Snapshots ring eviction ─────────────────────────────────────────

  describe("snapshots ring buffer", () => {
    it("caps at MAX_SNAPSHOTS=10 and evicts the oldest when an 11th is pushed", async () => {
      const { clearSnapshots, saveSnapshot, listSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      for (let i = 0; i < 11; i++) {
        saveSnapshot({ generation: i }, `seed-${i}`);
      }
      const snaps = listSnapshots();
      expect(snaps).toHaveLength(10);
      // Newest at index 0, oldest at index 9. Generation 0 must have been
      // evicted; generation 10 (newest) must be at the front.
      expect(snaps[0]?.trigger).toBe("seed-10");
      expect((snaps[0]?.config as { generation: number }).generation).toBe(10);
      expect(snaps[9]?.trigger).toBe("seed-1");
      expect(snaps.some((s) => s.trigger === "seed-0")).toBe(false);
    });
  });

  describe("snapshot persistence (CADDY_MCP_SNAPSHOT_DIR)", () => {
    const savedDir = process.env.CADDY_MCP_SNAPSHOT_DIR;
    let tmp: string | undefined;

    beforeEach(async () => {
      const { mkdtempSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      tmp = mkdtempSync(join(tmpdir(), "caddy-mcp-snap-"));
      process.env.CADDY_MCP_SNAPSHOT_DIR = tmp;
    });

    afterEach(async () => {
      const { rmSync } = await import("node:fs");
      if (tmp) rmSync(tmp, { recursive: true, force: true });
      if (savedDir !== undefined) process.env.CADDY_MCP_SNAPSHOT_DIR = savedDir;
      else delete process.env.CADDY_MCP_SNAPSHOT_DIR;
      vi.resetModules();
    });

    it("writes a file per snapshot and rehydrates it in a fresh module instance", async () => {
      const { readdirSync } = await import("node:fs");
      const first = await import("../snapshots.js");
      first.clearSnapshots();
      first.saveSnapshot({ apps: { http: {} } }, "caddy_load");
      first.saveSnapshot({ apps: { tls: {} } }, "manual");

      expect(readdirSync(tmp as string).filter((f) => f.endsWith(".json"))).toHaveLength(2);

      // A fresh module registry stands in for a server restart: the ring starts
      // empty in memory and must come back from disk, newest first.
      vi.resetModules();
      const restarted = await import("../snapshots.js");
      const snaps = restarted.listSnapshots();
      expect(snaps).toHaveLength(2);
      expect(snaps[0]?.trigger).toBe("manual");
      expect(snaps[1]?.trigger).toBe("caddy_load");
      expect(restarted.getSnapshot(1)?.config).toEqual({ apps: { http: {} } });
    });

    // Snapshots can hold ACME EAB keys and upstream credentials, so what persist()
    // creates is owner-only. POSIX modes only: Windows ignores `mode` and the
    // directory's ACL decides there.
    it.skipIf(process.platform === "win32")("creates the directory 0700 and each file 0600", async () => {
      const { readdirSync, statSync } = await import("node:fs");
      const { join } = await import("node:path");
      const dir = join(tmp as string, "nested");
      process.env.CADDY_MCP_SNAPSHOT_DIR = dir;
      const snapshots = await import("../snapshots.js");
      snapshots.clearSnapshots();
      snapshots.saveSnapshot({ apps: { tls: {} } }, "caddy_load");
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
      expect(files).toHaveLength(1);
      expect(statSync(join(dir, files[0] as string)).mode & 0o777).toBe(0o600);
    });

    it("prunes persisted files beyond the 10-deep ring", async () => {
      const { readdirSync } = await import("node:fs");
      const snapshots = await import("../snapshots.js");
      snapshots.clearSnapshots();
      for (let i = 0; i < 13; i++) snapshots.saveSnapshot({ generation: i }, `seed-${i}`);
      expect(readdirSync(tmp as string).filter((f) => f.endsWith(".json"))).toHaveLength(10);
    });

    it("keeps distinct files for snapshots captured in the same millisecond", async () => {
      const { readdirSync } = await import("node:fs");
      const snapshots = await import("../snapshots.js");
      snapshots.clearSnapshots();
      // Tight loop -- several of these land on the same Date.now() value.
      for (let i = 0; i < 5; i++) snapshots.saveSnapshot({ generation: i }, "caddy_load");
      expect(readdirSync(tmp as string).filter((f) => f.endsWith(".json"))).toHaveLength(5);
      expect(snapshots.listSnapshots()).toHaveLength(5);
    });

    // The in-memory save path refuses non-objects so `caddy_revert apply` can't
    // replay garbage into /load; hydration has to hold the same line.
    it.each([
      ["a bare string", '"just a string"'],
      ["an array", "[1,2,3]"],
      ["null", "null"],
      ["a number", "42"],
    ])("refuses to hydrate %s that merely parses as JSON", async (_label, contents) => {
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      writeFileSync(join(tmp as string, "snapshot-1700000000000-manual.json"), contents, "utf-8");

      vi.resetModules();
      const snapshots = await import("../snapshots.js");
      expect(snapshots.listSnapshots()).toHaveLength(0);
    });

    it("keeps valid snapshots alongside a non-object one", async () => {
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      writeFileSync(join(tmp as string, "snapshot-1700000000001-manual.json"), '"bad"', "utf-8");
      writeFileSync(join(tmp as string, "snapshot-1700000000002-manual.json"), '{"apps":{}}', "utf-8");

      vi.resetModules();
      const snapshots = await import("../snapshots.js");
      const snaps = snapshots.listSnapshots();
      expect(snaps).toHaveLength(1);
      expect(snaps[0]?.config).toEqual({ apps: {} });
    });

    it("survives a corrupt snapshot file instead of losing the whole ring", async () => {
      const { writeFileSync, mkdirSync } = await import("node:fs");
      const { join } = await import("node:path");
      const snapshots = await import("../snapshots.js");
      snapshots.clearSnapshots();
      snapshots.saveSnapshot({ good: true }, "manual");

      mkdirSync(tmp as string, { recursive: true });
      writeFileSync(join(tmp as string, "snapshot-99-corrupt.json"), "{not json", "utf-8");

      vi.resetModules();
      const restarted = await import("../snapshots.js");
      const snaps = restarted.listSnapshots();
      expect(snaps).toHaveLength(1);
      expect(snaps[0]?.config).toEqual({ good: true });
    });

    // persist() sanitizes the trigger into the filename with [^\w-] -> "_", and
    // hydrate() parses it back with ([\w-]+). If those two ever drift, snapshots
    // write files that can never be read back -- silent loss of the rollback
    // target, which is the one thing this feature exists to protect.
    it.each([
      ["caddy_load", "caddy_load"],
      ["caddy_revert", "caddy_revert"],
      ["manual", "manual"],
      ["with spaces", "with_spaces"],
      ["slash/and:colon", "slash_and_colon"],
    ])("round-trips the trigger %s through the filename", async (trigger, expected) => {
      const snapshots = await import("../snapshots.js");
      snapshots.clearSnapshots();
      snapshots.saveSnapshot({ a: 1 }, trigger);

      vi.resetModules();
      const restarted = await import("../snapshots.js");
      const snaps = restarted.listSnapshots();
      expect(snaps).toHaveLength(1);
      expect(snaps[0]?.trigger).toBe(expected);
    });

    it("ignores files that are not snapshots", async () => {
      // Pointing the dir at an existing or shared location is realistic.
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const snapshots = await import("../snapshots.js");
      snapshots.clearSnapshots();
      snapshots.saveSnapshot({ real: true }, "manual");

      writeFileSync(join(tmp as string, "notes.txt"), "hello", "utf-8");
      writeFileSync(join(tmp as string, "config.json"), '{"not":"a snapshot"}', "utf-8");
      writeFileSync(join(tmp as string, "snapshot-nope-manual.json"), "{}", "utf-8");

      vi.resetModules();
      const restarted = await import("../snapshots.js");
      const snaps = restarted.listSnapshots();
      expect(snaps).toHaveLength(1);
      expect(snaps[0]?.config).toEqual({ real: true });
    });

    it("reads only the newest MAX_SNAPSHOTS when more files exist on disk", async () => {
      // persist() prunes on write, but a directory can still hold more (older
      // version, external population). This is the read-side bound.
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      for (let i = 0; i < 25; i++) {
        // Fixed-width timestamps so the filename sort matches a numeric one.
        writeFileSync(
          join(tmp as string, `snapshot-17000000000${String(i).padStart(2, "0")}-manual.json`),
          `{"i":${i}}`,
          "utf-8",
        );
      }

      vi.resetModules();
      const snapshots = await import("../snapshots.js");
      const snaps = snapshots.listSnapshots();
      expect(snaps).toHaveLength(10);
      // Newest first: i=24 down to i=15.
      expect((snaps[0]?.config as { i: number }).i).toBe(24);
      expect((snaps[9]?.config as { i: number }).i).toBe(15);
    });

    it("validates BEFORE taking the newest ten, so a bad file does not cost a valid one its slot", async () => {
      // Hydrate used to cut to the ten newest NAMES and validate after: two
      // invalid files among them came back as an 8-deep ring while older valid
      // snapshots sat unread.
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      for (let i = 0; i < 12; i++) {
        writeFileSync(
          join(tmp as string, `snapshot-17000000000${String(i).padStart(2, "0")}-manual.json`),
          `{"i":${i}}`,
          "utf-8",
        );
      }
      // Newer than every valid one: a corrupt file and a non-object one.
      writeFileSync(join(tmp as string, "snapshot-1700000000098-manual.json"), "{not json", "utf-8");
      writeFileSync(join(tmp as string, "snapshot-1700000000099-manual.json"), "null", "utf-8");

      vi.resetModules();
      const snapshots = await import("../snapshots.js");
      const snaps = snapshots.listSnapshots();
      expect(snaps).toHaveLength(10);
      expect((snaps[0]?.config as { i: number }).i).toBe(11);
      expect((snaps[9]?.config as { i: number }).i).toBe(2);
    });

    it("prunes to the newest ten VALID snapshots: invalid files neither count nor push valid ones out", async () => {
      // persist() used to prune by name, so newer invalid files counted toward
      // the ten and older VALID snapshots were deleted in their place.
      const { readdirSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const snapshots = await import("../snapshots.js");
      snapshots.clearSnapshots();
      for (let i = 0; i < 9; i++) snapshots.saveSnapshot({ generation: i }, "caddy_load");
      // Two invalid files newer than all of those (timestamps far in the future).
      writeFileSync(join(tmp as string, "snapshot-9999999999998-manual.json"), "{not json", "utf-8");
      writeFileSync(join(tmp as string, "snapshot-9999999999999-manual.json"), '"str"', "utf-8");
      // The tenth valid one: nothing valid may be pruned yet.
      snapshots.saveSnapshot({ generation: 9 }, "caddy_load");

      const files = () => readdirSync(tmp as string).filter((f) => f.endsWith(".json"));
      // Ten valid, plus the two invalid ones left in place (not counted).
      expect(files()).toHaveLength(12);

      vi.resetModules();
      const restarted = await import("../snapshots.js");
      const configs = restarted.listSnapshots().map((s) => (s.config as { generation: number }).generation);
      expect(configs).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
    });

    it("deletes invalid files once ten newer valid snapshots sit in front of them", async () => {
      const { existsSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const stale = join(tmp as string, "snapshot-1000000000000-manual.json");
      writeFileSync(stale, "{not json", "utf-8");
      const snapshots = await import("../snapshots.js");
      snapshots.clearSnapshots();
      for (let i = 0; i < 9; i++) snapshots.saveSnapshot({ generation: i }, "caddy_load");
      expect(existsSync(stale)).toBe(true);
      snapshots.saveSnapshot({ generation: 9 }, "caddy_load");
      expect(existsSync(stale)).toBe(false);
    });

    it("clearSnapshots empties the ring without repopulating from disk", async () => {
      const snapshots = await import("../snapshots.js");
      snapshots.clearSnapshots();
      snapshots.saveSnapshot({ a: 1 }, "manual");
      expect(snapshots.listSnapshots()).toHaveLength(1);

      snapshots.clearSnapshots();
      // The persisted file is still there, but a clear must stay cleared --
      // a "clear" that refills itself on the next read would be the wrong
      // reading of the name.
      expect(snapshots.listSnapshots()).toHaveLength(0);
      expect(snapshots.getSnapshot(0)).toBeUndefined();
    });

    it("falls back to memory-only when the directory cannot be written", async () => {
      // A path whose parent is a FILE, so mkdirSync fails. The save must still
      // land in the in-memory ring.
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const blocker = join(tmp as string, "blocker");
      writeFileSync(blocker, "x", "utf-8");
      process.env.CADDY_MCP_SNAPSHOT_DIR = join(blocker, "nested");

      vi.resetModules();
      const snapshots = await import("../snapshots.js");
      snapshots.clearSnapshots();
      expect(() => snapshots.saveSnapshot({ a: 1 }, "manual")).not.toThrow();
      expect(snapshots.listSnapshots()).toHaveLength(1);
    });
  });

  // ─── Resource handler responses ──────────────────────────────────────

  describe("resource handlers", () => {
    /** Capture and invoke a registered resource handler by name. */
    async function getResourceHandler(name: string) {
      const mockServer = { tool: vi.fn(), registerResource: vi.fn() };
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
      const mockServer = { tool: vi.fn(), registerResource: vi.fn() };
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
  });
});
