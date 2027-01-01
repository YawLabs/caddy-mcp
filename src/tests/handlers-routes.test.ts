import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResponse } from "../api.js";
import { resetConfigWriteCount } from "../configwrites.js";
import { clearSnapshots, listSnapshots, saveSnapshot } from "../snapshots.js";
import { __testing as routesTesting } from "../tools/routes.js";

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
  //
  // The snapshot ring is module-level, so it is emptied around every test too:
  // caddy_remove_route coalesces against snapshot [0], and a leftover snapshot
  // from an earlier test would make a "saved" case read as "coalesced".
  afterEach(() => {
    vi.resetAllMocks();
    clearSnapshots();
    // The removal-snapshot coalescing also keys on module-level state: the
    // write counter and the count recorded after the last removal snapshot.
    // Leaving them behind made a case pass only when an earlier case happened
    // to prime them, and fail when run alone with -t.
    resetConfigWriteCount();
    routesTesting.resetRemovalSnapshotAnchor();
  });

  // ─── caddy_reverse_proxy ──────────────────────────────────────────────

  describe("caddy_reverse_proxy", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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

    // ─── load balancing and active health checks ──────────────────────────

    it("leaves both load_balancing and health_checks out when none of their params are given", async () => {
      // Caddy's Handler fields are `omitempty`, so an absent block and an empty
      // one are different configs -- a plain call must keep the handler JSON it
      // has always produced.
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: ["localhost:3000"], server: "srv0" });

      const handleArg = api.configPost.mock.calls[0][1].handle[0];
      expect("load_balancing" in handleArg).toBe(false);
      expect("health_checks" in handleArg).toBe(false);
    });

    it("writes selection_policy and the retry knobs into load_balancing", async () => {
      // Shape from Caddy v2.11.4 reverseproxy.go (LoadBalancing):
      //   selection_policy { policy, ... }, retries, try_duration, try_interval
      // Durations are Caddy duration strings, parsed by caddy.Duration.
      api.configPost.mockResolvedValue(ok());

      await handler({
        from: "api.local",
        to: ["localhost:3000", "localhost:3001"],
        server: "srv0",
        loadBalancing: "round_robin",
        retries: 3,
        tryDuration: "3s",
        tryInterval: "250ms",
      });

      const handleArg = api.configPost.mock.calls[0][1].handle[0];
      expect(handleArg.load_balancing).toEqual({
        selection_policy: { policy: "round_robin" },
        retries: 3,
        try_duration: "3s",
        try_interval: "250ms",
      });
      // No unrelated keys invented.
      expect("health_checks" in handleArg).toBe(false);
    });

    it("writes the header name into selection_policy.field when the policy is 'header'", async () => {
      // Caddy's HeaderHashSelection.Provision refuses the config with "header
      // field is required" when `field` is empty, so the field has to be sent.
      api.configPost.mockResolvedValue(ok());

      await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        loadBalancing: "header",
        loadBalancingField: "X-Api-Key",
      });

      expect(api.configPost.mock.calls[0][1].handle[0].load_balancing).toEqual({
        selection_policy: { policy: "header", field: "X-Api-Key" },
      });
    });

    it("attaches load_balancing for a retry knob alone, with no selection_policy", async () => {
      // Any one of the four knobs is enough to attach the block: retries/try_*
      // are useful without pinning a policy (Caddy defaults it to random).
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: ["localhost:3000"], server: "srv0", tryDuration: "3s" });

      expect(api.configPost.mock.calls[0][1].handle[0].load_balancing).toEqual({ try_duration: "3s" });
    });

    it("omits retries: 0 and writes no empty load_balancing block for it", async () => {
      // retries: 0 alone is a no-op: with nothing else given there is no block
      // to attach, and an empty `load_balancing: {}` would be a config change
      // that means nothing (Caddy's own field is omitempty).
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: ["localhost:3000"], server: "srv0", retries: 0 });

      const handleArg = api.configPost.mock.calls[0][1].handle[0];
      expect("load_balancing" in handleArg).toBe(false);
    });

    it("maps healthCheck.path -> active.uri and status -> expect_status", async () => {
      // Caddy's ActiveHealthChecks uses `uri` (its own `path` is deprecated and
      // warns at provision) and `expect_status`.
      api.configPost.mockResolvedValue(ok());

      await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        healthCheck: { path: "/health", interval: "10s", timeout: "2s", status: 204 },
      });

      expect(api.configPost.mock.calls[0][1].handle[0].health_checks).toEqual({
        active: { uri: "/health", interval: "10s", timeout: "2s", expect_status: 204 },
      });
    });

    it("writes health_checks.active with only uri when only a path is given", async () => {
      // Absent keys stay absent so Caddy's own defaults (interval 30s, timeout
      // 5s, 2xx) apply rather than being overridden with placeholders.
      api.configPost.mockResolvedValue(ok());

      await handler({ from: "api.local", to: ["localhost:3000"], server: "srv0", healthCheck: { path: "/health" } });

      expect(api.configPost.mock.calls[0][1].handle[0].health_checks).toEqual({ active: { uri: "/health" } });
    });

    it("applies the same handler JSON on the with-id (PATCH) path", async () => {
      // One route object, two write paths: the load-balancing / health-check
      // block must not appear on only one of them.
      api.configByIdGet.mockResolvedValue(
        ok({ "@id": "api", match: [{ host: ["old.local"] }], handle: [{ handler: "reverse_proxy" }], terminal: true }),
      );
      api.configByIdSet.mockResolvedValue(ok());

      const result = await handler({
        from: "api.local",
        to: ["localhost:3000", "localhost:3001"],
        server: "srv0",
        id: "api",
        loadBalancing: "least_conn",
        retries: 2,
        healthCheck: { path: "/healthz" },
      });

      expect(result.isError).toBeFalsy();
      const sent = api.configByIdSet.mock.calls[0][1];
      expect(sent.handle[0].load_balancing).toEqual({ selection_policy: { policy: "least_conn" }, retries: 2 });
      expect(sent.handle[0].health_checks).toEqual({ active: { uri: "/healthz" } });
    });

    it("refuses loadBalancing 'header' without loadBalancingField, before any API call", async () => {
      // Caddy would answer with "header field is required" and roll the config
      // back; refusing here names the fix instead of forwarding that error.
      const result = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        loadBalancing: "header",
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("loadBalancingField");
      expect(result.content[0].text).toContain("header field is required");
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPatch).not.toHaveBeenCalled();
    });

    it("refuses loadBalancingField when loadBalancing is not 'header', before any API call", async () => {
      // Every other selection policy ignores `field`, so writing it would make
      // the caller believe a header is being hashed when it is not.
      const withOther = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        loadBalancing: "round_robin",
        loadBalancingField: "X-Api-Key",
      });
      expect(withOther.isError).toBe(true);
      expect(withOther.content[0].text).toContain("loadBalancingField");
      expect(withOther.content[0].text).toContain("round_robin");

      // ...and without any loadBalancing at all.
      const alone = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        loadBalancingField: "X-Api-Key",
      });
      expect(alone.isError).toBe(true);
      expect(alone.content[0].text).toContain("loadBalancingField");
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPatch).not.toHaveBeenCalled();
    });

    it.each([
      {},
      { path: "" },
    ])("refuses a healthCheck without a non-empty path (%j), before any API call", async (healthCheck) => {
      // Active health checks only run when Caddy sees a uri/path/port
      // (ActiveHealthChecks.IsEnabled), and this tool writes `path` to `uri`.
      // A healthCheck with no path would be inert config that tricked the
      // caller into believing backends are being checked.
      const result = await handler({
        from: "api.local",
        to: ["localhost:3000"],
        server: "srv0",
        healthCheck,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("healthCheck");
      expect(result.content[0].text).toContain("path");
      expect(api.configPost).not.toHaveBeenCalled();
      expect(api.configPatch).not.toHaveBeenCalled();
    });
  });

  describe("caddy_add_route", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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

  describe("caddy_list_routes", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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

    // ─── structuredContent ────────────────────────────────────────────────

    it("returns structuredContent alongside the text, one row per route", async () => {
      // The SDK validates structuredContent against outputSchema over the real
      // transport and throws if a success return omits it, so every non-error
      // return has to fill it. These values come from the SAME loop that builds
      // the text summary, so the two cannot disagree.
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443", "100.64.0.5:443"],
          routes: [
            {
              "@id": "api-route",
              group: "api-group",
              match: [{ host: ["api.local"] }],
              handle: [
                { handler: "reverse_proxy", upstreams: [{ dial: "localhost:3000" }, { dial: "localhost:3001" }] },
              ],
              terminal: true,
            },
            {
              match: [{ path: ["/old"] }],
              handle: [
                { handler: "rewrite", uri: "/new" },
                { handler: "file_server", root: "/var/www" },
              ],
            },
            { match: [{ host: ["bare.local"] }], handle: [] },
          ],
        }),
      );

      const result = await handler({ server: "srv0" });

      expect(result.structuredContent).toEqual({
        server: "srv0",
        listen: [":443", "100.64.0.5:443"],
        routes: [
          {
            index: 0,
            id: "api-route",
            group: "api-group",
            match: "host=[api.local]",
            upstreams: ["localhost:3000", "localhost:3001"],
            handlerTypes: ["reverse_proxy"],
            terminal: true,
          },
          {
            index: 1,
            id: null,
            group: null,
            match: "path=[/old]",
            upstreams: [],
            handlerTypes: ["rewrite", "file_server"],
            terminal: false,
          },
          {
            index: 2,
            id: null,
            group: null,
            match: "host=[bare.local]",
            upstreams: [],
            handlerTypes: [],
            terminal: false,
          },
        ],
      });
    });

    it("reports the same matcher text the summary line carries, and keeps numeric @ids as numbers", async () => {
      // A numeric @id is as real as a string one (Caddy indexes both), and the
      // schema accepts string | number | null. The `match` string is the SAME
      // value the summary line renders (a matcher object with no recognized keys
      // -- or a non-object entry -- reads "catch-all"; an empty `match` array
      // joins to "" just as the line shows an empty matcher).
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443"],
          routes: [
            { "@id": 42, match: [{}], handle: [{ handler: "encode" }] },
            { match: [], handle: [{ handler: "static_response" }] },
          ],
        }),
      );

      const result = await handler({ server: "srv0" });
      const rows = result.structuredContent.routes;

      expect(rows[0]).toMatchObject({ index: 0, id: 42, match: "catch-all", handlerTypes: ["encode"] });
      expect(rows[1]).toMatchObject({ index: 1, id: null, match: "", terminal: false });
      // The two halves agree.
      expect(result.content[0].text).toContain("Route 0: @id=42 catch-all → encode");
      expect(result.content[0].text).toContain("Route 1:  → static_response(200)");
    });

    it("gives a server with no routes structuredContent { routes: [] } alongside the text", async () => {
      api.configGet.mockResolvedValue(ok({ listen: [":80"], routes: [] }));

      const result = await handler({ server: "srv0" });

      expect(result.content[0].text).toContain("no routes configured");
      expect(result.structuredContent).toEqual({ server: "srv0", listen: [":80"], routes: [] });
    });

    it("maps a routeless server's absent listen to an empty array", async () => {
      api.configGet.mockResolvedValue(ok({}));

      const result = await handler({ server: "srv0" });

      expect(result.structuredContent).toEqual({ server: "srv0", listen: [], routes: [] });
    });

    it("caps structuredContent.routes at the same 500-route limit as the summary", async () => {
      // The structured list is a second view of the same capped loop; it must
      // stay bounded too or a 10k-route server would ship megabytes of JSON.
      api.configGet.mockResolvedValue(ok({ listen: [":443"], routes: bulkRoutes(640) }));

      const result = await handler({ server: "srv0" });

      expect(result.structuredContent.routes).toHaveLength(500);
      expect(result.structuredContent.routes[499].index).toBe(499);
    });

    it("keeps a non-string handler name out of handlerTypes", async () => {
      // handlerTypes is string names only; a non-string `handler` field (which
      // Caddy rejects, but a hand-mutated config could carry) is skipped.
      api.configGet.mockResolvedValue(
        ok({ listen: [":443"], routes: [{ match: [], handle: [{ handler: 42 }, { handler: "encode" }] }] }),
      );

      const row = (await handler({ server: "srv0" })).structuredContent.routes[0];

      expect(row.handlerTypes).toEqual(["encode"]);
    });

    it("yields a schema-valid structuredContent row for each non-object route, matching the text route count", async () => {
      // The summary prints `Route N: <invalid>` for a non-object entry; the
      // structured view must carry a row for the same index with the empty,
      // schema-valid shape, or the real-transport outputSchema validation fails.
      api.configGet.mockResolvedValue(
        ok({
          listen: [":443"],
          routes: [null, "string-route", 42, { match: [], handle: [{ handler: "encode" }] }],
        }),
      );

      const result = await handler({ server: "srv0" });
      const rows = result.structuredContent.routes;

      expect(rows).toEqual([
        { index: 0, id: null, group: null, match: "", upstreams: [], handlerTypes: [], terminal: false },
        { index: 1, id: null, group: null, match: "", upstreams: [], handlerTypes: [], terminal: false },
        { index: 2, id: null, group: null, match: "", upstreams: [], handlerTypes: [], terminal: false },
        { index: 3, id: null, group: null, match: "", upstreams: [], handlerTypes: ["encode"], terminal: false },
      ]);
      const summary = result.content[0].text as string;
      expect(summary).toContain("Route 0: <invalid>");
      expect(summary).toContain("Route 1: <invalid>");
      expect(summary).toContain("Route 2: <invalid>");
      expect(summary).toContain("Route 3:  → encode");
      expect((summary.match(/Route \d+:/g) ?? []).length).toBe(rows.length);
    });
  });

  describe("caddy_remove_route", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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
      //
      // Since the snapshot change there is also a leading `GET ""` (the whole
      // config, taken before anything is removed). It reads a DIFFERENT path, so
      // it cannot disturb the per-index ETag the DELETE depends on.
      const routes = [
        { "@id": "a", handle: [{ handler: "static_response" }] },
        { "@id": "b", handle: [{ handler: "file_server" }] },
      ];
      const order: string[] = [];
      api.configGet.mockImplementation(async (path: string) => {
        order.push(`GET ${path}`);
        if (path === "") return ok({ apps: { http: {} } });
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
        "GET ",
        "GET apps/http/servers/prod.1/routes",
        "GET apps/http/servers/prod.1/routes/1",
        "DELETE apps/http/servers/prod.1/routes/1",
      ]);
    });

    it("by index, refuses when the slot no longer holds the route the list read showed", async () => {
      // Something inserted or reordered between the two reads: deleting now
      // would remove a route the caller never saw at that index.
      api.configGet.mockImplementation(async (path: string) => {
        // A snapshotable prior config, so the empty-ring assertion below is
        // meaningful: the refusal must leave the ring untouched.
        if (path === "") return ok({ apps: { http: {} } });
        return path.endsWith("/routes")
          ? ok([
              { "@id": "a", handle: [] },
              { "@id": "b", handle: [] },
            ])
          : ok({ "@id": "inserted", handle: [] });
      });

      const result = await handler({ index: 1, server: "srv0", confirm: true });

      expect(api.configDelete).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("changed while this call was running");
      expect(result.content[0].text).toContain("nothing was removed");
      expect(listSnapshots()).toHaveLength(0);
    });

    it("by index, surfaces a failing per-route read without deleting", async () => {
      api.configGet.mockImplementation(async (path: string) => {
        if (path === "") return ok({ apps: { http: {} } });
        return path.endsWith("/routes") ? ok([{ handle: [] }]) : err(0, "Cannot connect to Caddy admin API");
      });

      const result = await handler({ index: 0, server: "srv0", confirm: true });

      expect(api.configDelete).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Cannot connect");
      expect(listSnapshots()).toHaveLength(0);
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

    // ─── the pre-removal snapshot ─────────────────────────────────────────

    it("saves a whole-config snapshot before a successful @id removal and says so", async () => {
      // A delete is the one destructive route operation with no undo otherwise:
      // the ring used to capture only whole-config changes, so removing a route
      // was a permanent step. The snapshot holds the config read BEFORE the
      // removal, and the reply names the exact revert call.
      const prior = { apps: { http: { servers: { srv0: { listen: [":443"], routes: [{ "@id": "api-v2" }] } } } } };
      api.configGet.mockResolvedValue(ok(prior));
      api.configByIdGet.mockResolvedValue(ok({ "@id": "api-v2", match: [], handle: [] }));
      api.configByIdDelete.mockResolvedValue(ok({}));

      const result = await handler({ id: "api-v2", confirm: true });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Route @id="api-v2" removed.');
      expect(result.content[0].text).toContain("saved as snapshot [0] (trigger=caddy_remove_route)");
      expect(result.content[0].text).toContain('caddy_revert { action: "apply", index: 0, confirm: true }');
      const ring = listSnapshots();
      expect(ring).toHaveLength(1);
      expect(ring[0].trigger).toBe("caddy_remove_route");
      expect(ring[0].config).toEqual(prior);
      // The whole-config read is the ROOT, before the @id guard read.
      expect(api.configGet).toHaveBeenCalledWith("");
    });

    it("saves a whole-config snapshot before a successful index removal and says so", async () => {
      const prior = { apps: { http: { servers: { srv0: { routes: [{ handle: [{ handler: "encode" }] }] } } } } };
      const routes = [{ handle: [{ handler: "encode" }] }];
      api.configGet.mockImplementation(async (path: string) => {
        if (path === "") return ok(prior);
        return path.endsWith("/routes") ? ok(routes) : ok(routes[0]);
      });
      api.configDelete.mockResolvedValue(ok({}));

      const result = await handler({ index: 0, server: "srv0", confirm: true });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Route 0 removed from server "srv0".');
      expect(result.content[0].text).toContain("saved as snapshot [0] (trigger=caddy_remove_route)");
      expect(listSnapshots()).toHaveLength(1);
      expect(listSnapshots()[0].config).toEqual(prior);
    });

    it("coalesces consecutive removals into ONE snapshot holding the pre-burst config", async () => {
      // A burst of removals is one operator action (clearing out a site's
      // routes). Pushing a snapshot per removal would fill the 10-deep ring and
      // evict the whole-config rollback targets (caddy_load, root writes). The
      // FIRST removal stores the config; every later one finds snapshot [0]
      // already a caddy_remove_route snapshot and stores nothing, so index 0
      // restores the state before the burst.
      const beforeFirst = { apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }, { "@id": "b" }] } } } } };
      const beforeSecond = { apps: { http: { servers: { srv0: { routes: [{ "@id": "b" }] } } } } };
      const routes = [
        { "@id": "a", handle: [] },
        { "@id": "b", handle: [] },
      ];
      let call = 0;
      api.configGet.mockImplementation(async (path: string) => {
        if (path === "") return ok(call++ === 0 ? beforeFirst : beforeSecond);
        return path.endsWith("/routes") ? ok(routes) : ok(routes[Number(path.split("/").pop())]);
      });
      api.configDelete.mockResolvedValue(ok({}));

      const first = await handler({ index: 0, server: "srv0", confirm: true });
      expect(first.content[0].text).toContain("saved as snapshot [0]");
      expect(listSnapshots()).toHaveLength(1);

      const second = await handler({ index: 0, server: "srv0", confirm: true });
      const text = second.content[0].text;
      expect(text).toContain('Route 0 removed from server "srv0".');
      expect(text).toContain("already holds the config from before this run of route removals as snapshot [0]");
      expect(text).toContain("restores it together with every route removed since");
      expect(text).not.toContain("saved as snapshot [0]");

      // Still ONE slot, and it is the config from BEFORE the first removal.
      const ring = listSnapshots();
      expect(ring).toHaveLength(1);
      expect(ring[0].config).toEqual(beforeFirst);
    });

    it("keeps coalescing a burst past the second removal (anchor moves with each coalesced write)", async () => {
      // Regression: the anchor used to move only when a snapshot was SAVED, so
      // removal 2 coalesced but removal 2's own write bumped the counter, and
      // removal 3 saw a mismatch and pushed a second snapshot.
      const before = {
        apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }, { "@id": "b" }, { "@id": "c" }] } } } },
      };
      const routes = [
        { "@id": "a", handle: [] },
        { "@id": "b", handle: [] },
        { "@id": "c", handle: [] },
      ];
      api.configGet.mockImplementation(async (path: string) => {
        if (path === "") return ok(before);
        return path.endsWith("/routes") ? ok(routes) : ok(routes[Number(path.split("/").pop())]);
      });
      const { noteConfigWrite } = await import("../configwrites.js");
      // By @id: the handler reads the route first to confirm it is route-shaped.
      api.configByIdGet.mockResolvedValue(ok({ "@id": "x", match: [], handle: [] }));
      api.configByIdDelete.mockImplementation(async () => {
        noteConfigWrite(); // what the real api layer does on a 2xx write
        return ok({});
      });

      const one = await handler({ id: "a", confirm: true });
      expect(one.content[0].text).toContain("saved as snapshot [0]");
      const two = await handler({ id: "b", confirm: true });
      expect(two.content[0].text).toContain("already holds the config from before this run");
      const three = await handler({ id: "c", confirm: true });
      expect(three.content[0].text).toContain("already holds the config from before this run");
      expect(listSnapshots()).toHaveLength(1);
      expect(listSnapshots()[0].config).toEqual(before);
    });

    it("does NOT coalesce when another config write landed between two removals", async () => {
      // A leaf write (caddy_add_route, caddy_reverse_proxy, caddy_config_set at
      // a path, caddy_tls set_*) pushes no snapshot, so snapshot [0] would still
      // carry trigger=caddy_remove_route. Coalescing onto it would make apply
      // undo that intervening write too -- so the second removal pushes its own.
      const { noteConfigWrite } = await import("../configwrites.js");
      const beforeFirst = { apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }, { "@id": "b" }] } } } } };
      const beforeSecond = { apps: { http: { servers: { srv0: { routes: [{ "@id": "b" }, { "@id": "c" }] } } } } };
      const routes = [
        { "@id": "a", handle: [] },
        { "@id": "b", handle: [] },
      ];
      let call = 0;
      api.configGet.mockImplementation(async (path: string) => {
        if (path === "") return ok(call++ === 0 ? beforeFirst : beforeSecond);
        return path.endsWith("/routes") ? ok(routes) : ok(routes[Number(path.split("/").pop())]);
      });
      api.configDelete.mockResolvedValue(ok({}));

      const first = await handler({ index: 0, server: "srv0", confirm: true });
      expect(first.content[0].text).toContain("saved as snapshot [0]");
      // api is mocked here, so the test notes the write the real api layer would.
      noteConfigWrite();

      const second = await handler({ index: 0, server: "srv0", confirm: true });
      expect(second.content[0].text).toContain("saved as snapshot [0]");
      const ring = listSnapshots();
      expect(ring).toHaveLength(2);
      expect(ring[0].config).toEqual(beforeSecond);
      expect(ring[1].config).toEqual(beforeFirst);
    });

    it("does NOT coalesce into a snapshot whose trigger is something else", async () => {
      // Only a previous caddy_remove_route snapshot is the same burst. A
      // caddy_load / root-write snapshot at index 0 must not be mistaken for it:
      // that one holds the config from before a whole-config change, which is a
      // DIFFERENT state, and the removal has to push its own.
      saveSnapshot({ apps: {} }, "caddy_load");
      const prior = { apps: { http: { servers: { srv0: { routes: [{ handle: [] }] } } } } };
      api.configGet.mockResolvedValue(ok(prior));
      api.configByIdGet.mockResolvedValue(ok({ "@id": "r", handle: [] }));
      api.configByIdDelete.mockResolvedValue(ok({}));

      const result = await handler({ id: "r", confirm: true });

      expect(result.content[0].text).toContain("saved as snapshot [0]");
      expect(listSnapshots()).toHaveLength(2);
      expect(listSnapshots()[0].trigger).toBe("caddy_remove_route");
      expect(listSnapshots()[0].config).toEqual(prior);
    });

    it("stores no snapshot on a plain delete failure", async () => {
      // A plain failure (not outcomeUnknown) changed nothing server-side, so a
      // snapshot for it would only push an older rollback target one slot deeper.
      api.configGet.mockResolvedValue(ok({ apps: { http: {} } }));
      api.configByIdGet.mockResolvedValue(ok({ "@id": "doomed", match: [], handle: [] }));
      api.configByIdDelete.mockResolvedValue(err(500, "id-delete-failed"));

      const result = await handler({ id: "doomed", confirm: true });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("id-delete-failed");
      expect(result.content[0].text).not.toContain("snapshot");
      expect(result.content[0].text).not.toContain("If the removal applied");
      expect(listSnapshots()).toHaveLength(0);
    });

    it("keeps the snapshot on outcomeUnknown and hedges the error with 'If the removal applied'", async () => {
      // A timed-out config change is never replayed and Caddy goes on applying
      // it, so the removal may have landed: the prior config has to be kept, the
      // same rule keepPriorConfig follows for a timed-out whole-config change.
      const prior = { apps: { http: { servers: { srv0: { routes: [{ "@id": "slow" }] } } } } };
      api.configGet.mockResolvedValue(ok(prior));
      api.configByIdGet.mockResolvedValue(ok({ "@id": "slow", match: [], handle: [] }));
      api.configByIdDelete.mockResolvedValue({
        ok: false,
        status: 0,
        outcomeUnknown: true,
        error: "Request timed out after 55000ms -- the outcome is unknown: Caddy may still be applying this change.",
      } as ApiResponse);

      const result = await handler({ id: "slow", confirm: true });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("outcome is unknown");
      expect(result.content[0].text).toContain("If the removal applied: The prior config was saved as snapshot [0]");
      expect(listSnapshots()).toHaveLength(1);
      expect(listSnapshots()[0].config).toEqual(prior);
    });

    it("coalesces on a timed-out removal too when snapshot [0] is already a removal snapshot", async () => {
      // Drive the first removal for real: it both seeds snapshot [0] with a
      // caddy_remove_route trigger AND moves the write-count anchor past its
      // own write, which is what the second removal's coalescing check reads.
      const before = { apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }, { "@id": "slow" }] } } } } };
      api.configGet.mockResolvedValue(ok(before));
      api.configByIdGet.mockResolvedValue(ok({ "@id": "slow", match: [], handle: [] }));
      api.configByIdDelete.mockResolvedValueOnce(ok({}));
      const first = await handler({ id: "a", confirm: true });
      expect(first.content[0].text).toContain("saved as snapshot [0]");
      expect(listSnapshots()).toHaveLength(1);

      api.configByIdDelete.mockResolvedValue({
        ok: false,
        status: 0,
        outcomeUnknown: true,
        error: "timed out",
      } as ApiResponse);

      const result = await handler({ id: "slow", confirm: true });

      expect(result.content[0].text).toContain("If the removal applied:");
      expect(result.content[0].text).toContain("already holds the config from before this run of route removals");
      expect(listSnapshots()).toHaveLength(1);
    });

    it("warns that no snapshot was captured when the pre-removal config read fails", async () => {
      // The pre-read is best-effort: a transient read failure must not block the
      // removal the caller confirmed, but the reply has to say the removal is
      // not undoable through the ring -- and must not blame an empty config.
      const routes = [{ "@id": "api-v2", handle: [] }];
      api.configGet.mockImplementation(async (path: string) => {
        if (path === "") return err(0, "Cannot connect to Caddy admin API");
        return path.endsWith("/routes") ? ok(routes) : ok(routes[0]);
      });
      api.configDelete.mockResolvedValue(ok({}));

      const result = await handler({ index: 0, server: "srv0", confirm: true });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Route 0 removed from server "srv0".');
      expect(result.content[0].text).toContain("could not be read before the removal");
      expect(result.content[0].text).toContain("cannot be undone with caddy_revert");
      expect(result.content[0].text).not.toContain("empty or not a JSON object");
      expect(listSnapshots()).toHaveLength(0);
    });

    it("warns 'empty or not a JSON object' when the prior config is null", async () => {
      // Caddy answers a config-less instance with a literal `null` at HTTP 200,
      // which isSnapshotableConfig refuses (it could never be replayed through
      // /load). The read SUCCEEDED, so the wording must not call it a failure.
      const routes = [{ handle: [] }];
      api.configGet.mockImplementation(async (path: string) => {
        if (path === "") return ok(null);
        return path.endsWith("/routes") ? ok(routes) : ok(routes[0]);
      });
      api.configDelete.mockResolvedValue(ok({}));

      const result = await handler({ index: 0, server: "srv0", confirm: true });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("empty or not a JSON object");
      expect(result.content[0].text).not.toContain("could not be read");
      expect(listSnapshots()).toHaveLength(0);
    });

    it("does nothing -- no reads, no snapshot -- when confirm=false", async () => {
      const result = await handler({ id: "api-v2", confirm: false });

      expect(result.isError).toBe(true);
      expect(api.configGet).not.toHaveBeenCalled();
      expect(api.configByIdGet).not.toHaveBeenCalled();
      expect(api.configByIdDelete).not.toHaveBeenCalled();
      expect(listSnapshots()).toHaveLength(0);
    });

    it("does nothing when neither id nor index is given, even with confirm", async () => {
      const result = await handler({ confirm: true });

      expect(result.isError).toBe(true);
      expect(api.configGet).not.toHaveBeenCalled();
      expect(listSnapshots()).toHaveLength(0);
    });

    it("stores no snapshot when the @id resolves to a non-route object (refused, nothing deleted)", async () => {
      // The refusal happens after the pre-read, so the prior config IS in hand --
      // but no removal happened, so the ring must gain nothing.
      api.configGet.mockResolvedValue(ok({ apps: { http: {} } }));
      api.configByIdGet.mockResolvedValue(ok({ "@id": "tls-issuer", module: "acme" }));

      const result = await handler({ id: "tls-issuer", confirm: true });

      expect(result.isError).toBe(true);
      expect(api.configByIdDelete).not.toHaveBeenCalled();
      expect(listSnapshots()).toHaveLength(0);
    });
  });

  describe("caddy_add_route happy path", () => {
    let handler: (...args: any[]) => Promise<any>;
    let shape: Record<string, any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerRouteTools } = await import("../tools/routes.js");
      registerRouteTools(mockServer as any);
      handler = getToolHandler(mockServer, "caddy_add_route");
      // registerTool(name, config, handler): config.inputSchema is the raw zod shape.
      shape = getToolConfig(mockServer, "caddy_add_route").inputSchema;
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

  describe("caddy_remove_route additional branches", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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

  describe("caddy_list_routes formatter branches", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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
});
