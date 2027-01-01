import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResponse } from "../api.js";

// Same wholesale api mock pattern as the handler suites: every request function
// is a vi.fn() so a refusal can be proven to have sent nothing.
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

/** Register every tool family against a mock server and return name -> handler. */
async function allHandlers(): Promise<Record<string, (...args: any[]) => Promise<any>>> {
  const handlers: Record<string, (...args: any[]) => Promise<any>> = {};
  const mockServer = {
    registerTool: vi.fn((name: string, _cfg: any, handler: any) => {
      handlers[name] = handler;
    }),
    registerResource: vi.fn(),
  };
  const { registerConfigTools } = await import("../tools/config.js");
  const { registerRouteTools } = await import("../tools/routes.js");
  const { registerTlsTools } = await import("../tools/tls.js");
  const { registerOperationalTools } = await import("../tools/operational.js");
  const { registerAdaptTools } = await import("../tools/adapt.js");
  registerConfigTools(mockServer as any);
  registerRouteTools(mockServer as any);
  registerTlsTools(mockServer as any);
  registerOperationalTools(mockServer as any);
  registerAdaptTools(mockServer as any);
  return handlers;
}

describe("CADDY_MCP_READONLY", () => {
  let api: any;
  let h: Record<string, (...args: any[]) => Promise<any>>;

  beforeEach(async () => {
    api = await import("../api.js");
    h = await allHandlers();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe("parseReadOnlyFlag", () => {
    it("is on for 1 and true (any case, trimmed) and off for the falsy spellings", async () => {
      const { parseReadOnlyFlag } = await import("../readonly.js");
      for (const on of ["1", "true", "TRUE", " True ", "1\n"]) {
        expect(parseReadOnlyFlag(on), JSON.stringify(on)).toEqual({ enabled: true, invalid: false });
      }
      for (const off of [undefined, "", "0", "false", "FALSE", "off", "no", "  "]) {
        expect(parseReadOnlyFlag(off), JSON.stringify(off)).toEqual({ enabled: false, invalid: false });
      }
    });

    it("flags a value it cannot read as invalid (mode stays off) rather than guessing", async () => {
      const { parseReadOnlyFlag } = await import("../readonly.js");
      for (const bad of ["yes", "on", "2", "readonly"]) {
        expect(parseReadOnlyFlag(bad), bad).toEqual({ enabled: false, invalid: true });
      }
    });
  });

  describe("mutating tools refuse without contacting Caddy", () => {
    const cases: Array<{ name: string; args: Record<string, unknown> }> = [
      {
        name: "caddy_config_set",
        args: { path: "apps/http/servers/srv0/routes", value: [], mode: "overwrite", confirm: false },
      },
      { name: "caddy_config_delete", args: { path: "apps/http/servers/srv0", confirm: true } },
      { name: "caddy_load", args: { config: { apps: {} }, format: "json", confirm: true } },
      { name: "caddy_reverse_proxy", args: { from: "api.local", to: ["localhost:3000"], server: "srv0" } },
      { name: "caddy_add_route", args: { match: [], handle: [], server: "srv0", terminal: true } },
      { name: "caddy_remove_route", args: { id: "x", server: "srv0", confirm: true } },
      { name: "caddy_stop", args: { confirm: true } },
    ];

    it.each(cases)("$name is refused", async ({ name, args }) => {
      process.env.CADDY_MCP_READONLY = "1";
      const result = await h[name](args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("CADDY_MCP_READONLY");
      expect(result.content[0].text).toContain(name);
      expect(result.content[0].text).toContain("read-only mode");
      for (const fn of [
        api.configGet,
        api.configPost,
        api.configPut,
        api.configPatch,
        api.configDelete,
        api.loadConfig,
        api.configByIdGet,
        api.configByIdSet,
        api.configByIdDelete,
        api.stop,
      ]) {
        expect(fn, `${name} must send nothing`).not.toHaveBeenCalled();
      }
    });

    it("does not take a snapshot either (remove_route and the root paths)", async () => {
      process.env.CADDY_MCP_READONLY = "true";
      const { listSnapshots, clearSnapshots } = await import("../snapshots.js");
      clearSnapshots();
      await h.caddy_remove_route({ id: "x", confirm: true });
      await h.caddy_config_delete({ path: "", confirm: true });
      await h.caddy_load({ config: { apps: {} }, confirm: true });
      expect(listSnapshots()).toHaveLength(0);
    });
  });

  describe("mixed tools allow read actions and refuse write actions", () => {
    it("caddy_revert allows list and diff, refuses save and apply", async () => {
      process.env.CADDY_MCP_READONLY = "1";
      api.configGet.mockResolvedValue(ok({ apps: {} }));
      const list = await h.caddy_revert({ action: "list", index: 0, confirm: false });
      expect(list.isError).toBeFalsy();
      const diff = await h.caddy_revert({ action: "diff", index: 0, confirm: false });
      // No snapshot at 0 is an ordinary error, NOT a read-only refusal.
      expect(diff.isError).toBe(true);
      expect(diff.content[0].text).toContain("no snapshot at index 0");

      for (const action of ["save", "apply"]) {
        api.configGet.mockClear();
        api.loadConfig.mockClear();
        const res = await h.caddy_revert({ action, index: 0, confirm: true });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain("CADDY_MCP_READONLY");
        expect(res.content[0].text).toContain('"list", "diff"');
        expect(api.configGet).not.toHaveBeenCalled();
        expect(api.loadConfig).not.toHaveBeenCalled();
      }
    });

    it("caddy_config_by_id allows get, refuses set and delete", async () => {
      process.env.CADDY_MCP_READONLY = "1";
      api.configByIdGet.mockResolvedValue(ok({ "@id": "r" }));
      const got = await h.caddy_config_by_id({ id: "r", action: "get", subpath: "" });
      expect(got.isError).toBeFalsy();

      for (const action of ["set", "delete"]) {
        api.configByIdGet.mockClear();
        api.configByIdSet.mockClear();
        api.configByIdDelete.mockClear();
        const res = await h.caddy_config_by_id({
          id: "r",
          action,
          value: {},
          subpath: "",
          mode: "overwrite",
          confirm: true,
        });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain("CADDY_MCP_READONLY");
        expect(api.configByIdGet).not.toHaveBeenCalled();
        expect(api.configByIdSet).not.toHaveBeenCalled();
        expect(api.configByIdDelete).not.toHaveBeenCalled();
      }
    });

    it("caddy_tls allows status and ech_status, refuses the set actions", async () => {
      process.env.CADDY_MCP_READONLY = "1";
      api.configGet.mockResolvedValue(ok({ automation: { policies: [] } }));
      const status = await h.caddy_tls({ action: "status" });
      expect(status.isError).toBeFalsy();

      // ech_status is the other read action: it must reach the read, never the
      // read-only refusal (a 200 null is an ordinary "not configured").
      api.configGet.mockResolvedValue(ok(null));
      const ech = await h.caddy_tls({ action: "ech_status" });
      expect(ech.isError).toBeFalsy();
      expect(ech.content[0].text).not.toContain("CADDY_MCP_READONLY");

      api.configPatch.mockClear();
      api.configPut.mockClear();
      for (const action of ["set_email", "set_acme_ca", "set_acme_profile", "add_tailscale_policy"]) {
        const res = await h.caddy_tls({
          action,
          email: "a@b.c",
          ca: "https://ca",
          profile: "shortlived",
          subjects: ["a.ts.net"],
        });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain("CADDY_MCP_READONLY");
        expect(res.content[0].text).toContain('"status", "ech_status"');
        expect(api.configPatch).not.toHaveBeenCalled();
        expect(api.configPut).not.toHaveBeenCalled();
      }
    });
  });

  describe("read-only tools stay available", () => {
    it("caddy_status, caddy_list_routes, caddy_adapt and friends still work", async () => {
      process.env.CADDY_MCP_READONLY = "1";
      api.configGet.mockResolvedValue(ok({ apps: { http: { servers: {} } } }));
      api.adapt.mockResolvedValue(ok({ result: { apps: {} }, warnings: [] }));
      expect((await h.caddy_status({})).isError).toBeFalsy();
      expect((await h.caddy_list_routes({ server: "srv0" })).isError).toBeFalsy();
      expect((await h.caddy_adapt({ config: "example.com {}", adapter: "caddyfile" })).isError).toBeFalsy();
    });
  });

  describe("the flag off keeps today's behavior", () => {
    it("a mutating call reaches the confirm gate, not the read-only refusal", async () => {
      const res = await h.caddy_load({ config: { apps: {} }, format: "json", confirm: false });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("confirm=true");
      expect(res.content[0].text).not.toContain("CADDY_MCP_READONLY");
    });
  });

  describe("warnIfInvalidReadOnlyFlag", () => {
    it("warns once on stderr for an unreadable value and stays silent for on/off", async () => {
      const { warnIfInvalidReadOnlyFlag, __testing } = await import("../readonly.js");
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        __testing.resetReadOnlyWarning();
        process.env.CADDY_MCP_READONLY = "yes";
        warnIfInvalidReadOnlyFlag();
        warnIfInvalidReadOnlyFlag();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(String(spy.mock.calls[0][0])).toContain("not 1 or true");

        spy.mockClear();
        __testing.resetReadOnlyWarning();
        for (const clean of ["1", "true", "0", ""]) {
          process.env.CADDY_MCP_READONLY = clean;
          __testing.resetReadOnlyWarning();
          warnIfInvalidReadOnlyFlag();
        }
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        __testing.resetReadOnlyWarning();
      }
    });
  });
});
