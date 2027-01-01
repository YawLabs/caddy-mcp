import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResponse } from "../api.js";
import { summarizeConfigDiff } from "../configdiff.js";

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

  describe("caddy_config_get", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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
      expect(result.structuredContent).toEqual({ data: { listen: [":443"] } });
    });

    it("reads the whole config when path is the empty default", async () => {
      api.configGet.mockResolvedValue(ok({ apps: {} }));

      await handler({ path: "" });

      expect(api.configGet).toHaveBeenCalledWith("");
    });

    it("maps an undefined (empty-body) read to structuredContent.data: null", async () => {
      // An empty 200 body means the key exists with no value; `undefined` would
      // fail the SDK's outputSchema validation (data is required, nullable), so
      // the handler folds it to null explicitly.
      api.configGet.mockResolvedValue(ok(undefined));

      const result = await handler({ path: "apps/http/servers/srv0/routes" });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ data: null });
    });

    it("surfaces a read failure as a tool error", async () => {
      api.configGet.mockResolvedValue(err(0, "Cannot connect to Caddy admin API"));

      const result = await handler({ path: "" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Cannot connect");
    });
  });

  describe("caddy_config_set", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const { clearSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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

  describe("caddy_config_delete", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const { clearSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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

      it("resolves every set and delete through GET /id/<id>/@id, and primes the ETag under the write's own path", async () => {
        // Deeper subpaths too: an id that collapses to `/` would turn subpath
        // "load" into `/load`, so a deep subpath is not safe on its own.
        api.configByIdSet.mockResolvedValue(ok());
        api.configByIdDelete.mockResolvedValue(ok());

        await handler({ id: "my-route", action: "set", value: {}, subpath: "handle/0", mode: "overwrite" });
        await handler({ id: "my-route", action: "delete", subpath: "", confirm: true });

        // The resolve probe is GET /id/<id>/@id; the follow-up GET of the exact
        // write path is what puts an ETag under the key the write will look it up
        // by, so the PATCH/DELETE carries If-Match (the probe's ETag hashes the
        // expanded ".../@id" path, never what the write hashes).
        expect(api.configByIdGet.mock.calls).toEqual([
          ["my-route", "@id"],
          ["my-route", "handle/0"],
          ["my-route", "@id"],
          ["my-route", ""],
        ]);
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
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
      const { registerConfigTools } = await import("../tools/config.js");
      registerConfigTools(mockServer as any);
      const shape = getToolConfig(mockServer, "caddy_config_by_id").inputSchema;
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
  });

  describe("caddy_load", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const { clearSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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

  describe("caddy_revert", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const { clearSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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

    it("apply appends the diff summary of the change it makes", async () => {
      // The operator who ran a revert should be told what it changed, in the
      // same words `action: 'diff'` would have shown before they confirmed.
      const { saveSnapshot } = await import("../snapshots.js");
      saveSnapshot(
        {
          apps: {
            http: {
              servers: {
                srv0: { routes: [{ "@id": "api" }] },
              },
            },
          },
        },
        "caddy_load",
      );
      api.configGet.mockResolvedValue(
        ok({
          apps: {
            http: {
              servers: {
                srv0: { routes: [{ "@id": "web" }, { "@id": "old-b" }, { "@id": "old-c" }] },
              },
            },
          },
        }),
      );
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 0, confirm: true });

      expect(result.isError).toBeFalsy();
      const text = result.content[0].text;
      // Existing success text comes first and is intact.
      expect(text).toContain("Reverted to snapshot [0]");
      expect(text).toContain("The config it replaced is now snapshot [0]");
      // The summary is appended after it.
      const lead = text.indexOf("Changes this revert makes:");
      expect(lead).toBeGreaterThan(text.indexOf("Reverted to snapshot [0]"));
      expect(text).toContain("srv0: +1 -3 routes (added: api; removed: old-b, old-c, web)");
    });

    it("apply on an identical config says the revert changes nothing, not an empty block", async () => {
      const { saveSnapshot } = await import("../snapshots.js");
      const same = { apps: { http: { servers: { srv0: { routes: [] } } } } };
      saveSnapshot(same, "caddy_load");
      api.configGet.mockResolvedValue(ok(same));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 0, confirm: true });

      const text = result.content[0].text;
      expect(text).toContain("Changes this revert makes: none -- No differences:");
      expect(text.endsWith("\n\n")).toBe(false);
    });

    it("apply with an unreadable pre-revert config does NOT append a diff summary", async () => {
      // There is no "before" side to compare, so any summary would be invented.
      // The existing warning about the unrecorded snapshot is all there is.
      const { saveSnapshot } = await import("../snapshots.js");
      saveSnapshot({ apps: { intended: true } }, "caddy_load");
      api.configGet.mockResolvedValue(err(0, "fetch failed"));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 0, confirm: true });

      const text = result.content[0].text;
      expect(text).toContain("Reverted to snapshot [0]");
      expect(text).not.toContain("Changes this revert makes:");
      expect(text).not.toContain("Top-level keys:");
    });

    it("apply with a non-object pre-revert body does NOT append a diff summary", async () => {
      // A 200 with a literal `null` is a config-less instance, not a config to
      // diff against; the warning already says the snapshot was skipped.
      const { saveSnapshot } = await import("../snapshots.js");
      saveSnapshot({ apps: { intended: true } }, "caddy_load");
      api.configGet.mockResolvedValue(ok(null));
      api.loadConfig.mockResolvedValue(ok());

      const result = await handler({ action: "apply", index: 0, confirm: true });

      const text = result.content[0].text;
      expect(text).toContain("Reverted to snapshot [0]");
      expect(text).not.toContain("Changes this revert makes:");
      expect(text).not.toContain("Top-level type changed");
    });

    it("the timeout path carries no diff summary, only the existing kept-anyway error", async () => {
      const { saveSnapshot } = await import("../snapshots.js");
      saveSnapshot({ apps: { intended: true } }, "caddy_load");
      api.configGet.mockResolvedValue(ok({ apps: { current: true } }));
      api.loadConfig.mockResolvedValue({
        ok: false,
        status: 0,
        outcomeUnknown: true,
        error: "Request timed out after 55000ms -- the outcome is unknown.",
      });

      const result = await handler({ action: "apply", index: 0, confirm: true });

      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text.startsWith("Error: Request timed out after 55000ms")).toBe(true);
      expect(text).not.toContain("Changes this revert makes:");
      expect(text).not.toContain("Top-level keys:");
    });

    describe("action 'diff'", () => {
      it("previews what applying a snapshot would change, read-only and with no confirm", async () => {
        // `diff` runs BEFORE the confirm gate: it writes nothing and moves no
        // snapshot, so requiring confirm would only get in the operator's way.
        // The only API call it may make is the one read of the running config.
        const { saveSnapshot, listSnapshots } = await import("../snapshots.js");
        saveSnapshot(
          {
            apps: {
              http: {
                servers: {
                  srv0: { listen: [":80"], routes: [{ "@id": "api" }] },
                  srv1: { listen: [":443"], routes: [] },
                },
              },
            },
          },
          "caddy_load",
        );
        api.configGet.mockResolvedValue(
          ok({
            apps: {
              http: {
                servers: {
                  srv0: { listen: [":8080"], routes: [{ "@id": "web" }, { "@id": "old-b" }, { "@id": "old-c" }] },
                  srv2: { listen: [":8443"], routes: [] },
                },
              },
            },
          }),
        );

        const result = await handler({ action: "diff", index: 0, confirm: false });

        expect(result.isError).toBeFalsy();
        const text = result.content[0].text;
        // Header names the snapshot being previewed.
        expect(text.split("\n")[0]).toMatch(
          /^Diff: running config -> snapshot \[0\] \(\d{4}-\d{2}-\d{2}T[\d:.]+Z, trigger=caddy_load\)$/,
        );
        // Blank line, then the summary.
        expect(text).toContain("\n\nTop-level keys:");
        // Added/removed servers, with names on both sides of the swap.
        expect(text).toContain("HTTP servers:");
        expect(text).toContain("added: srv1");
        expect(text).toContain("removed: srv2");
        // srv0: one route added (api), three removed (old-b, old-c, web).
        expect(text).toContain("srv0: +1 -3 routes");
        expect(text).toContain("added: api");
        expect(text).toContain("removed: old-b, old-c, web");
        // srv0's listen changed too.
        expect(text).toContain("srv0: server settings changed (listen)");
        // Read-only: nothing loaded, nothing snapshotted, the ring unchanged.
        expect(api.configGet).toHaveBeenCalledTimes(1);
        expect(api.loadConfig).not.toHaveBeenCalled();
        expect(listSnapshots()).toHaveLength(1);
        expect(listSnapshots()[0].trigger).toBe("caddy_load");
      });

      it("reports no differences when the running config already matches the snapshot", async () => {
        const { saveSnapshot } = await import("../snapshots.js");
        const same = { apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }] } } } } };
        saveSnapshot(same, "manual");
        api.configGet.mockResolvedValue(ok(same));

        const result = await handler({ action: "diff", index: 0, confirm: false });

        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain("No differences: the running config already matches the snapshot.");
        expect(api.loadConfig).not.toHaveBeenCalled();
      });

      it("errors with the apply wording when the index is out of range", async () => {
        api.configGet.mockResolvedValue(ok({ apps: {} }));

        const result = await handler({ action: "diff", index: 5, confirm: false });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe(
          "Error: no snapshot at index 5. Use action='list' to see available snapshots.",
        );
        expect(api.configGet).toHaveBeenCalledTimes(1);
        expect(api.loadConfig).not.toHaveBeenCalled();
      });

      it("surfaces a failed read of the running config verbatim", async () => {
        const { saveSnapshot } = await import("../snapshots.js");
        saveSnapshot({ apps: {} }, "caddy_load");
        api.configGet.mockResolvedValue(err(503, "admin API down"));

        const result = await handler({ action: "diff", index: 0, confirm: false });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("admin API down");
        expect(api.loadConfig).not.toHaveBeenCalled();
      });
    });
  });

  describe("summarizeConfigDiff", () => {
    it("reports identical configs with identical: true", () => {
      const cfg = { apps: { http: { servers: {} } }, admin: { listen: "localhost:2019" } };
      const out = summarizeConfigDiff(cfg, structuredClone(cfg));
      expect(out.identical).toBe(true);
      expect(out.summary).toBe("No differences: the running config already matches the snapshot.");
    });

    it("lists top-level keys added, removed and changed, in sorted order", () => {
      const out = summarizeConfigDiff(
        { admin: { listen: "a" }, apps: { http: {} }, storage: {} },
        { admin: { listen: "b" }, apps: { http: {} }, logging: {}, tls: {} },
      );
      expect(out.identical).toBe(false);
      expect(out.summary).toContain("Top-level keys:");
      expect(out.summary).toContain("added: logging, tls");
      expect(out.summary).toContain("removed: storage");
      expect(out.summary).toContain("changed: admin");
    });

    it("caps a long name list at 12 with a ...(+N more) tail", () => {
      const target: Record<string, unknown> = {};
      for (let i = 0; i < 15; i++) target[`k${String(i).padStart(2, "0")}`] = i;
      const out = summarizeConfigDiff({}, target);
      expect(out.summary).toContain("added: k00, k01, k02, k03, k04, k05, k06, k07, k08, k09, k10, k11, ...(+3 more)");
    });

    it("reports servers added and removed", () => {
      const out = summarizeConfigDiff(
        { apps: { http: { servers: { old: { routes: [] } } } } },
        { apps: { http: { servers: { fresh: { routes: [] } } } } },
      );
      expect(out.summary).toContain("HTTP servers:");
      expect(out.summary).toContain("  added: fresh");
      expect(out.summary).toContain("  removed: old");
    });

    it("counts routes added and removed per server, naming them by @id or index", () => {
      const out = summarizeConfigDiff(
        {
          apps: {
            http: {
              servers: {
                srv0: { routes: [{ "@id": "old-a" }, { handle: [{ handler: "file_server" }] }, { "@id": "keep" }] },
              },
            },
          },
        },
        {
          apps: {
            http: {
              servers: {
                srv0: {
                  routes: [
                    { "@id": "keep" },
                    { "@id": "api" },
                    { handle: [{ handler: "reverse_proxy" }] },
                    { "@id": 7 },
                  ],
                },
              },
            },
          },
        },
      );
      // +3: "api" (by @id), the numeric @id 7, and the edited handler route
      // (deep-unequal to the running one, so it counts as an add, not a match).
      // -2: "old-a" and the unnamed route that sits at index 1 of the running
      // list, named "route #1".
      expect(out.summary).toContain("srv0: +3 -2 routes");
      expect(out.summary).toContain("added: 7, api, route #2");
      expect(out.summary).toContain("removed: old-a, route #1");
    });

    it("treats a reordered route list as no route change", () => {
      const a = { "@id": "a" };
      const b = { "@id": "b" };
      const c = { "@id": "c" };
      const out = summarizeConfigDiff(
        { apps: { http: { servers: { srv0: { routes: [a, b, c] } } } } },
        { apps: { http: { servers: { srv0: { routes: [c, a, b] } } } } },
      );
      expect(out.identical).toBe(false);
      expect(out.summary).toContain("srv0: routes reordered");
      expect(out.summary).not.toContain("+");
    });

    it("shows an edited route as exactly one removed and one added", () => {
      const out = summarizeConfigDiff(
        { apps: { http: { servers: { srv0: { routes: [{ "@id": "api", handle: [{ handler: "a" }] }] } } } } },
        { apps: { http: { servers: { srv0: { routes: [{ "@id": "api", handle: [{ handler: "b" }] }] } } } } },
      );
      expect(out.summary).toContain("srv0: +1 -1 routes");
      expect(out.summary).toContain("added: api");
      expect(out.summary).toContain("removed: api");
    });

    it("caps route identifiers at 5 per side", () => {
      const current = { apps: { http: { servers: { srv0: { routes: [] as unknown[] } } } } };
      const target = { apps: { http: { servers: { srv0: { routes: [] as unknown[] } } } } };
      for (let i = 0; i < 8; i++) {
        target.apps.http.servers.srv0.routes.push({ "@id": `r${i}` });
      }
      const out = summarizeConfigDiff(current, target);
      expect(out.summary).toContain("srv0: +8 -0 routes");
      expect(out.summary).toContain("added: r0, r1, r2, r3, r4, ...(+3 more)");
    });

    it("notes non-routes server fields that changed, leaving routes out of the list", () => {
      const out = summarizeConfigDiff(
        { apps: { http: { servers: { srv0: { listen: [":80"], routes: [], tls_connection_policies: [{}] } } } } },
        { apps: { http: { servers: { srv0: { listen: [":443"], routes: [], tls_connection_policies: [{}] } } } } },
      );
      expect(out.summary).toContain("srv0: server settings changed (listen)");
      // The routes are identical, so no route line is produced.
      expect(out.summary).not.toContain("routes");
    });

    it("names which keys under apps.tls differ", () => {
      const out = summarizeConfigDiff(
        { apps: { tls: { automation: { policies: [] }, certificates: { load_files: [] } } } },
        {
          apps: {
            tls: {
              automation: { policies: [{ subjects: ["a"] }] },
              certificates: { load_files: [] },
              ocsp_stapling: {},
            },
          },
        },
      );
      expect(out.summary).toContain("TLS:");
      expect(out.summary).toContain("apps.tls differs");
      expect(out.summary).toContain("automation");
      expect(out.summary).toContain("ocsp_stapling");
      expect(out.summary).not.toContain("certificates");
    });

    it("reports apps.tls added or dropped as a difference, not silence", () => {
      const added = summarizeConfigDiff({ apps: { http: {} } }, { apps: { http: {}, tls: { automation: {} } } });
      expect(added.summary).toContain("TLS:");
      expect(added.summary).toContain("apps.tls differs");

      const dropped = summarizeConfigDiff({ apps: { http: {}, tls: { automation: {} } } }, { apps: { http: {} } });
      expect(dropped.summary).toContain("TLS:");
      expect(dropped.summary).toContain("apps.tls differs");
    });

    it.each([
      ["null vs object", null, { apps: {} }, "running is null, snapshot is object"],
      ["array vs object", [], { apps: {} }, "running is array, snapshot is object"],
      ["string vs string", "a", "b", "running is string, snapshot is string"],
      ["number vs null", 42, null, "running is number, snapshot is null"],
      ["undefined vs object", undefined, {}, "running is absent, snapshot is object"],
    ])("handles a non-object config without throwing: %s", (_label, a, b, expected) => {
      let out: { summary: string; identical: boolean } | undefined;
      expect(() => {
        out = summarizeConfigDiff(a, b);
      }).not.toThrow();
      expect(out?.identical).toBe(false);
      expect(out?.summary).toContain("Top-level type changed");
      expect(out?.summary).toContain(expected);
    });

    it("handles two equal non-object configs as identical", () => {
      expect(summarizeConfigDiff(null, null).identical).toBe(true);
      expect(summarizeConfigDiff([1, 2], [1, 2]).identical).toBe(true);
    });

    it("ignores servers that are absent on one side (the top-level diff already says apps changed)", () => {
      const out = summarizeConfigDiff(
        { apps: { http: { servers: { srv0: { routes: [] } } } } },
        { apps: { http: {} } },
      );
      expect(out.summary).toContain("changed: apps");
      expect(out.summary).not.toContain("HTTP servers:");
    });

    it.each([
      ["string vs object", "not-an-object", { routes: [] }, "string", "object"],
      ["null vs object", null, { routes: [] }, "null", "object"],
      ["number vs array", 42, [], "number", "array"],
      ["object vs null", { routes: [] }, null, "object", "null"],
    ])("reports a server entry that is not an object on at least one side as a whole-server change: %s", (_label, runningEntry, snapshotEntry, runningType, snapshotType) => {
      const out = summarizeConfigDiff(
        { apps: { http: { servers: { srv0: runningEntry } } } },
        { apps: { http: { servers: { srv0: snapshotEntry } } } },
      );
      expect(out.identical).toBe(false);
      expect(out.summary).toContain(`srv0: server changed (running: ${runningType}, snapshot: ${snapshotType})`);
      expect(out.summary).not.toContain("routes changed");
      expect(out.summary).not.toContain("routes reordered");
    });

    it("says nothing about equal non-object server entries on both sides", () => {
      const out = summarizeConfigDiff(
        { apps: { http: { servers: { srv0: "same", srv1: null } } }, admin: { listen: "a" } },
        { apps: { http: { servers: { srv0: "same", srv1: null } } }, admin: { listen: "b" } },
      );
      expect(out.identical).toBe(false);
      expect(out.summary).toContain("changed: admin");
      expect(out.summary).not.toContain("srv0:");
      expect(out.summary).not.toContain("srv1:");
      expect(out.summary).not.toContain("HTTP servers:");
    });

    it.each([
      ["2 routes vs string", [{ "@id": "a" }, { "@id": "b" }], "not-array", "2 routes", "string"],
      ["1 route vs object", [{ "@id": "a" }], {}, "1 route", "object"],
      ["null vs 2 routes", null, [{ "@id": "a" }, { "@id": "b" }], "null", "2 routes"],
      ["string vs object", "not-array", {}, "string", "object"],
    ])("reports a non-array routes value as a routes shape change: %s", (_label, runningRoutes, snapshotRoutes, runningShape, snapshotShape) => {
      const out = summarizeConfigDiff(
        { apps: { http: { servers: { srv0: { routes: runningRoutes } } } } },
        { apps: { http: { servers: { srv0: { routes: snapshotRoutes } } } } },
      );
      expect(out.identical).toBe(false);
      expect(out.summary).toContain(`srv0: routes changed (running: ${runningShape}, snapshot: ${snapshotShape})`);
    });

    it("counts a duplicate route removed once when the target drops a copy", () => {
      const out = summarizeConfigDiff(
        { apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }, { "@id": "a" }] } } } } },
        { apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }] } } } } },
      );
      expect(out.summary).toContain("srv0: +0 -1 routes");
      expect(out.summary).toContain("removed: a");
      expect(out.summary).not.toContain("added:");
    });

    it("counts a duplicate route added once when the target gains a copy", () => {
      const out = summarizeConfigDiff(
        { apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }] } } } } },
        { apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }, { "@id": "a" }] } } } } },
      );
      expect(out.summary).toContain("srv0: +1 -0 routes");
      expect(out.summary).toContain("added: a");
      expect(out.summary).not.toContain("removed:");
    });

    it("reports nothing for a server whose duplicate routes match on both sides", () => {
      // Another difference keeps this out of the early deep-equal return.
      const out = summarizeConfigDiff(
        {
          apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }, { "@id": "a" }] } } } },
          admin: { listen: "a" },
        },
        {
          apps: { http: { servers: { srv0: { routes: [{ "@id": "a" }, { "@id": "a" }] } } } },
          admin: { listen: "b" },
        },
      );
      expect(out.identical).toBe(false);
      expect(out.summary).toContain("changed: admin");
      expect(out.summary).not.toContain("srv0:");
      expect(out.summary).not.toContain("routes");
    });

    it("treats a reorder of duplicate routes as no add and no remove", () => {
      const out = summarizeConfigDiff(
        {
          apps: {
            http: {
              servers: { srv0: { routes: [{ "@id": "a" }, { "@id": "a" }, { "@id": "b" }] } },
            },
          },
        },
        {
          apps: {
            http: {
              servers: { srv0: { routes: [{ "@id": "b" }, { "@id": "a" }, { "@id": "a" }] } },
            },
          },
        },
      );
      expect(out.summary).toContain("srv0: routes reordered (same 3 routes, none added or removed)");
      expect(out.summary).not.toContain("+1");
      expect(out.summary).not.toContain("-1");
    });

    it("does not report a route whose keys are reordered between the two configs", () => {
      // Same route content, different key insertion order (top level and
      // nested match object); a second server added keeps the configs unequal.
      const out = summarizeConfigDiff(
        {
          apps: {
            http: {
              servers: {
                srv0: {
                  routes: [{ "@id": "keep", match: [{ host: ["x"], path: ["/a"] }], handle: [] }],
                },
              },
            },
          },
        },
        {
          apps: {
            http: {
              servers: {
                srv0: {
                  routes: [{ handle: [], match: [{ path: ["/a"], host: ["x"] }], "@id": "keep" }],
                },
                srv1: { routes: [] },
              },
            },
          },
        },
      );
      expect(out.identical).toBe(false);
      expect(out.summary).toContain("  added: srv1");
      expect(out.summary).not.toContain("srv0:");
      expect(out.summary).not.toContain("+1");
      expect(out.summary).not.toContain("-1");
    });

    it("matches key-reordered routes by canonicalKey while diffRouteLists runs for another edit", () => {
      // The "keep" route is key-reordered, so isDeepStrictEqual on the route
      // arrays is false because of the edited route; the bucket key must still
      // pair "keep" so only the edit reads as +1 -1.
      const out = summarizeConfigDiff(
        {
          apps: {
            http: {
              servers: {
                srv0: {
                  routes: [
                    { "@id": "keep", match: [{ host: ["x"], path: ["/a"] }], handle: [] },
                    { "@id": "edit", handle: [{ handler: "a" }] },
                  ],
                },
              },
            },
          },
        },
        {
          apps: {
            http: {
              servers: {
                srv0: {
                  routes: [
                    { handle: [], match: [{ path: ["/a"], host: ["x"] }], "@id": "keep" },
                    { "@id": "edit", handle: [{ handler: "b" }] },
                  ],
                },
              },
            },
          },
        },
      );
      expect(out.summary).toContain("srv0: +1 -1 routes");
      expect(out.summary).toContain("added: edit");
      expect(out.summary).toContain("removed: edit");
      expect(out.summary).not.toContain("keep");
    });
  });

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
});
