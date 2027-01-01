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

  describe("caddy_tls", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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

    // ─── structuredContent (outputSchema) ─────────────────────────────────
    //
    // The MCP SDK rejects any non-isError result that lacks structuredContent
    // once an outputSchema is declared, so every success path has to carry one;
    // error results carry isError and are skipped by output validation.

    it("status (configured) carries email/ca/profile from policies[0].issuers[0]", async () => {
      const policies = [
        {
          subjects: ["example.com"],
          issuers: [
            { module: "acme", email: "ops@example.com", ca: "https://acme.example/dir", profile: "shortlived" },
          ],
        },
      ];
      api.configGet.mockResolvedValue(ok({ automation: { policies } }));

      const result = await handler({ action: "status" });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("automation");
      expect(result.structuredContent).toEqual({
        action: "status",
        ok: true,
        configured: true,
        policies,
        email: "ops@example.com",
        ca: "https://acme.example/dir",
        profile: "shortlived",
      });
    });

    it("status (configured) omits email/ca/profile when the first issuer has none", async () => {
      const policies = [{ issuers: [{ module: "internal" }] }];
      api.configGet.mockResolvedValue(ok({ automation: { policies } }));

      const result = await handler({ action: "status" });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        action: "status",
        ok: true,
        configured: true,
        policies,
      });
      expect("email" in result.structuredContent).toBe(false);
      expect("ca" in result.structuredContent).toBe(false);
      expect("profile" in result.structuredContent).toBe(false);
    });

    it("status (configured) survives a tls body whose policies is not an array", async () => {
      api.configGet.mockResolvedValue(ok({ automation: { policies: "broken" } }));

      const result = await handler({ action: "status" });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        action: "status",
        ok: true,
        configured: true,
        policies: [],
      });
    });

    it.each([
      ["a null config", err(400, '{"error":"invalid traversal path at: config/apps"}')],
      ["`apps` present without tls (200 null)", ok(null)],
    ])("status (absent: %s) carries configured: false and empty policies", async (_label, getRes) => {
      api.configGet.mockResolvedValue(getRes);

      const result = await handler({ action: "status" });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        action: "status",
        ok: true,
        configured: false,
        policies: [],
      });
    });

    it("ech_status (configured) carries the raw ECH config", async () => {
      const ech = { configs: [{ public_name: "ech.example.test" }] };
      api.configGet.mockResolvedValue(ok(ech));

      const result = await handler({ action: "ech_status" });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        action: "ech_status",
        ok: true,
        configured: true,
        ech,
      });
    });

    it("ech_status (absent) carries configured: false and ech: null", async () => {
      api.configGet.mockResolvedValue(ok(null));

      const result = await handler({ action: "ech_status" });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        action: "ech_status",
        ok: true,
        configured: false,
        ech: null,
      });
    });

    it("ech_status error path has no structuredContent", async () => {
      api.configGet.mockResolvedValue(err(500, "internal error"));

      const result = await handler({ action: "ech_status" });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
    });

    it.each([
      ["set_email", { email: "test@example.com" }],
      ["set_acme_ca", { ca: "https://ca.example/dir" }],
      ["set_acme_profile", { profile: "shortlived" }],
    ])("%s (PATCH success) attaches structuredContent { action, ok: true }", async (action, args) => {
      api.configPatch.mockResolvedValue(ok());

      const result = await handler({ action, ...(args as Record<string, string>) });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ action, ok: true });
    });

    it("set_email through the create-PUT fallback attaches structuredContent", async () => {
      api.configPatch.mockResolvedValue(err(500, '{"error":"invalid traversal path at: config/apps"}'));
      api.configGet.mockResolvedValue(err(400, '{"error":"invalid traversal path at: config/apps"}'));
      api.configPut.mockResolvedValue(ok());

      const result = await handler({ action: "set_email", email: "test@example.com" });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ action: "set_email", ok: true });
    });

    it("set_acme_profile through the merge fallback attaches structuredContent", async () => {
      subpathPatchFails();
      api.configGet.mockResolvedValue(ok({ automation: { policies: [{ issuers: [{ module: "acme" }] }] } }));

      const result = await handler({ action: "set_acme_profile", profile: "shortlived" });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ action: "set_acme_profile", ok: true });
    });

    it("set_* error and refusal results carry no structuredContent", async () => {
      const missing = await handler({ action: "set_email" });
      expect(missing.isError).toBe(true);
      expect(missing.structuredContent).toBeUndefined();

      api.configPatch.mockResolvedValue(err(500, "patch-fail"));
      api.configGet.mockResolvedValue(ok([1, 2, 3]));
      const refused = await handler({ action: "set_acme_ca", ca: "https://x.example/dir" });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toBeUndefined();
    });

    it("add_tailscale_policy attaches structuredContent on a write and on the no-op repeat", async () => {
      const subjects = ["node.tailnet.ts.net"];
      const policy = { subjects, get_certificate: [{ via: "tailscale" }] };
      // Write: apps/tls absent -> PUT.
      api.configGet.mockResolvedValue(ok(null));
      api.configPut.mockResolvedValue(ok());
      const written = await handler({ action: "add_tailscale_policy", subjects });
      expect(written.isError).toBeFalsy();
      expect(api.configPut).toHaveBeenCalledWith("apps/tls", { automation: { policies: [policy] } });
      expect(written.structuredContent).toEqual({ action: "add_tailscale_policy", ok: true });

      // Repeat: the exact policy is already there -> no-op message, still structuredContent.
      api.configGet.mockResolvedValue(ok({ automation: { policies: [policy] } }));
      const repeat = await handler({ action: "add_tailscale_policy", subjects });
      expect(repeat.isError).toBeFalsy();
      expect(repeat.content[0].text).toContain("already in apps/tls.automation.policies[0]");
      expect(repeat.structuredContent).toEqual({ action: "add_tailscale_policy", ok: true });

      // Refusal (subject claimed elsewhere) is an error -> no structuredContent.
      api.configGet.mockResolvedValue(
        ok({ automation: { policies: [{ subjects: ["node.tailnet.ts.net"], get_certificate: [{ via: "other" }] }] } }),
      );
      const refused = await handler({ action: "add_tailscale_policy", subjects });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toBeUndefined();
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

  describe("caddy_tls safeFallback: GET returns non-object body", () => {
    let handler: (...args: any[]) => Promise<any>;

    beforeEach(async () => {
      const mockServer = { registerTool: vi.fn(), resource: vi.fn() };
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
});
