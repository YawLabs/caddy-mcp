import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every vi.spyOn in this file (AbortSignal.timeout, console.error, setTimeout)
// is restored here even when the test's assertions threw before its own
// mockRestore. Vitest 4's restoreAllMocks touches only spyOn spies, so the
// vi.fn stubs assigned to globalThis.fetch are unaffected (each describe puts
// the real fetch back itself).
afterEach(() => {
  vi.restoreAllMocks();
});

describe("api", () => {
  const originalFetch = globalThis.fetch;
  const savedUrl = process.env.CADDY_ADMIN_URL;
  const savedToken = process.env.CADDY_API_TOKEN;
  const savedRetries = process.env.CADDY_MAX_RETRIES;
  const savedLoadTimeout = process.env.CADDY_LOAD_TIMEOUT;
  const savedTimeout = process.env.CADDY_TIMEOUT;

  type Api = typeof import("../api.js");
  /** One exported api call, reduced to the fields the policy tests assert on. */
  type Call = (api: Api) => Promise<{ ok: boolean; status: number; error?: string; outcomeUnknown?: boolean }>;

  beforeEach(async () => {
    delete process.env.CADDY_ADMIN_URL;
    delete process.env.CADDY_API_TOKEN;
    delete process.env.CADDY_LOAD_TIMEOUT;
    delete process.env.CADDY_TIMEOUT;
    // Disable retries by default so existing tests run in a single attempt.
    process.env.CADDY_MAX_RETRIES = "0";
    // The module instance the test is about to import: an empty ETag cache, so
    // no test depends on another having used a different path, and no real
    // backoff sleeps -- the retry tests assert order and count, not delay.
    // A test that calls vi.resetModules gets a fresh module with production
    // defaults and must set the scale again itself.
    const api = await import("../api.js");
    api.__testing.resetEtagCache();
    api.__testing.setRetryDelayScale(0);
    api.__testing.setSettleCapMs(undefined);
  });

  afterEach(async () => {
    const api = await import("../api.js");
    api.__testing.setRetryDelayScale(1);
    api.__testing.setSettleCapMs(undefined);
    globalThis.fetch = originalFetch;
    if (savedUrl !== undefined) {
      process.env.CADDY_ADMIN_URL = savedUrl;
    } else {
      delete process.env.CADDY_ADMIN_URL;
    }
    if (savedToken !== undefined) {
      process.env.CADDY_API_TOKEN = savedToken;
    } else {
      delete process.env.CADDY_API_TOKEN;
    }
    if (savedRetries !== undefined) {
      process.env.CADDY_MAX_RETRIES = savedRetries;
    } else {
      delete process.env.CADDY_MAX_RETRIES;
    }
    if (savedLoadTimeout !== undefined) {
      process.env.CADDY_LOAD_TIMEOUT = savedLoadTimeout;
    } else {
      delete process.env.CADDY_LOAD_TIMEOUT;
    }
    if (savedTimeout !== undefined) {
      process.env.CADDY_TIMEOUT = savedTimeout;
    } else {
      delete process.env.CADDY_TIMEOUT;
    }
  });

  it("uses default URL when CADDY_ADMIN_URL is not set", async () => {
    const api = await import("../api.js");
    let calledUrl = "";
    globalThis.fetch = vi.fn(async (url: any) => {
      calledUrl = url.toString();
      return new Response("{}", { status: 200 });
    }) as any;

    await api.configGet();
    expect(calledUrl).toContain("localhost:2019");
  });

  // Trimmed like CADDY_ADMIN_URL: a token read from a file or an .env line
  // often carries a trailing newline, which is not part of the token.
  it.each([
    [" test-token-123\n", "Bearer test-token-123"],
    ["\ttest-token-123  ", "Bearer test-token-123"],
    ["   ", undefined],
    ["\n", undefined],
  ])("trims CADDY_API_TOKEN=%j before sending it", async (token, expected) => {
    process.env.CADDY_API_TOKEN = token;
    const api = await import("../api.js");
    let capturedHeaders: Record<string, string> = {};
    globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
      capturedHeaders = opts.headers;
      return new Response("{}", { status: 200 });
    }) as any;

    await api.configGet();
    expect(capturedHeaders.Authorization).toBe(expected);
  });

  it("handles connection refused gracefully", async () => {
    const api = await import("../api.js");
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as any;

    const res = await api.configGet();
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Cannot connect");
  });

  it("handles HTTP errors", async () => {
    const api = await import("../api.js");
    globalThis.fetch = vi.fn(async () => {
      return new Response("Not Found", { status: 404 });
    }) as any;

    const res = await api.configGet("nonexistent/path");
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
  });

  it("hints at CADDY_API_TOKEN on an empty-body 401", async () => {
    const api = await import("../api.js");
    globalThis.fetch = vi.fn(async () => new Response("", { status: 401 })) as any;

    const res = await api.configGet();
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
    expect(res.error).toContain("CADDY_API_TOKEN");
  });

  // ORDERING IS THE POINT: the empty-body check runs BEFORE the 403 origin-allowlist branch below, so a
  // bodiless 403 -- what an auth proxy fronting the admin API returns -- is diagnosed as a token problem
  // and never reaches the Origin explanation. A 403 that DOES name an origin still gets it (see the "403
  // origin rejection" block). Swapping the two branches, or widening the hint, sends the operator after
  // the wrong cause with nothing going red.
  it("hints at CADDY_API_TOKEN on an empty-body 403 and does not reach the Origin explanation", async () => {
    const api = await import("../api.js");
    globalThis.fetch = vi.fn(async () => new Response("", { status: 403 })) as any;

    const res = await api.configGet();
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
    expect(res.error).toBe("HTTP 403 -- check CADDY_API_TOKEN");
    expect(res.error).not.toContain("Origin");
    expect(res.error).not.toContain("admin.origins");
  });

  it("gives a bare HTTP 404 on an empty body, with no token hint", async () => {
    // Only 401/403 earn the hint. A bodiless 404 means the config path is absent, not that auth failed --
    // pointing that operator at CADDY_API_TOKEN would be a wrong-cause chase.
    const api = await import("../api.js");
    globalThis.fetch = vi.fn(async () => new Response("", { status: 404 })) as any;

    const res = await api.configGet("apps/http/servers/nope");
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
    expect(res.error).toBe("HTTP 404");
  });

  it("does not add the token hint when the error body is non-empty", async () => {
    const api = await import("../api.js");
    globalThis.fetch = vi.fn(async () => new Response("forbidden by policy", { status: 403 })) as any;

    const res = await api.configGet();
    expect(res.ok).toBe(false);
    expect(res.error).toBe("forbidden by policy");
  });

  describe("retry behavior", () => {
    // 503 throughout this block, deliberately: it is a GATEWAY status, which only
    // a proxy in front of Caddy can produce. Caddy's own 500s are not retried --
    // see "which 5xx statuses are transient" below, which also holds the
    // retried-then-succeeds and gives-up-after-the-budget cases.
    it("retries network errors (fetch failed)", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls < 2) throw new TypeError("fetch failed");
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configGet();
      expect(res.ok).toBe(true);
      expect(calls).toBe(2);
    });

    it("does not retry 4xx errors", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        return new Response("bad request", { status: 400 });
      }) as any;

      const res = await api.configGet();
      expect(res.ok).toBe(false);
      expect(res.status).toBe(400);
      expect(calls).toBe(1);
    });

    it("does not retry 412 (concurrency conflict)", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        return new Response("precondition failed", { status: 412 });
      }) as any;

      const res = await api.configPatch("apps/http", {});
      expect(res.ok).toBe(false);
      expect(res.status).toBe(412);
      expect(calls).toBe(1);
    });

    it("caps retries at hard limit even if env is higher", async () => {
      process.env.CADDY_MAX_RETRIES = "1000";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        return new Response("down", { status: 503 });
      }) as any;

      await api.configGet();
      // Hard-capped at 5 retries = 6 attempts total.
      expect(calls).toBe(6);
    });

    it("warns once on stderr when CADDY_MAX_RETRIES exceeds the hard cap", async () => {
      // Fresh module so the per-process warn-once flag isn't already tripped
      // by a sibling test that ran 1000-retries earlier.
      vi.resetModules();
      process.env.CADDY_MAX_RETRIES = "999";
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const api = await import("../api.js");
        // A fresh module starts with the production backoff.
        api.__testing.setRetryDelayScale(0);
        globalThis.fetch = vi.fn(async () => new Response("down", { status: 503 })) as any;

        // Two requests -- the warning must fire only on the first.
        await api.configGet();
        await api.configGet();

        const calls = errSpy.mock.calls.map((c) => String(c[0]));
        const clampWarnings = calls.filter((c) => c.includes("CADDY_MAX_RETRIES=999"));
        expect(clampWarnings).toHaveLength(1);
        expect(clampWarnings[0]).toContain("exceeds hard cap");
      } finally {
        errSpy.mockRestore();
      }
    });

    it("does not warn when CADDY_MAX_RETRIES is within the hard cap", async () => {
      vi.resetModules();
      process.env.CADDY_MAX_RETRIES = "3";
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const api = await import("../api.js");
        globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as any;

        await api.configGet();

        const clampWarnings = errSpy.mock.calls.map((c) => String(c[0])).filter((c) => c.includes("exceeds hard cap"));
        expect(clampWarnings).toHaveLength(0);
      } finally {
        errSpy.mockRestore();
      }
    });

    it.each([
      ["empty", "", 3],
      ["whitespace-only", "   ", 3],
      ["hex", "0x2", 3],
      ["exponent", "1e1", 3],
      ["negative", "-1", 3],
      ["fractional", "1.5", 3],
      ["padded", " 1 ", 2],
      ["padded zero", "0 ", 1],
    ])("parses CADDY_MAX_RETRIES=%s strictly (trimmed digits, else 2)", async (_label, value, expected) => {
      process.env.CADDY_MAX_RETRIES = value;
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        return new Response("down", { status: 503 });
      }) as any;

      await api.configGet();
      expect(calls).toBe(expected);
    });

    // POST against /config/<path> and /id/<id> is non-idempotent: it appends
    // to arrays or creates new keys. A retry after a server-side
    // success-but-lost-response would silently duplicate the write. Skip the
    // retry loop for those paths and surface the failure verbatim.
    it("does NOT retry POST to /config/<path> on 5xx", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        return new Response("upstream down", { status: 503 });
      }) as any;

      const res = await api.configPost("apps/http/servers/srv0/routes", {});
      expect(res.ok).toBe(false);
      expect(res.status).toBe(503);
      expect(calls).toBe(1);
    });

    it("does NOT retry POST to /config/<path> on network error (status 0)", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        throw new TypeError("fetch failed");
      }) as any;

      const res = await api.configPost("apps/http/servers/srv0/routes", {});
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(calls).toBe(1);
    });

    it("does NOT retry POST to /id/<id> on 5xx (non-idempotent append/create)", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        return new Response("upstream down", { status: 503 });
      }) as any;

      const res = await api.configByIdSet("my-route", { handle: [] }, "POST");
      expect(res.ok).toBe(false);
      expect(res.status).toBe(503);
      expect(calls).toBe(1);
    });

    // POST to /load is an atomic full-config replace -- same input yields the
    // same end state. Retrying on a flaky server is safe and useful.
    it("retries POST to /load on a gateway 503 (idempotent full-config replace)", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls < 3) return new Response("upstream down", { status: 503 });
        return new Response("", { status: 200 });
      }) as any;

      const res = await api.loadConfig({ apps: {} }, "application/json");
      expect(res.ok).toBe(true);
      expect(calls).toBe(3);
    });

    // POST to /adapt is a pure transformation (Caddyfile/etc -> JSON), no side
    // effects, safe to retry.
    it("retries POST to /adapt on a gateway 503 (pure transformation)", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls < 3) return new Response("upstream down", { status: 503 });
        return new Response('{"result":{}}', { status: 200 });
      }) as any;

      const res = await api.adapt("example.com { }");
      expect(res.ok).toBe(true);
      expect(calls).toBe(3);
    });

    it("still retries PATCH on a gateway 503 (idempotent method)", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls < 3) return new Response("upstream down", { status: 503 });
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configPatch("apps/http/servers/srv0", { listen: [":443"] });
      expect(res.ok).toBe(true);
      expect(calls).toBe(3);
    });

    // A map KEY, not an array index: deleting a key twice is harmless (the
    // replay 404s), so DELETE keeps its retry here. This test used to delete
    // `.../routes/0` and so pinned the double-delete hazard as intended
    // behavior; the array-index half now lives in the DELETE block below.
    it("still retries DELETE of a key on a gateway 503 (idempotent there)", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls < 3) return new Response("upstream down", { status: 503 });
        return new Response("", { status: 200 });
      }) as any;

      const res = await api.configDelete("apps/http/servers/srv0");
      expect(res.ok).toBe(true);
      expect(calls).toBe(3);
    });

    it("still retries PUT to a non-array path on a gateway 503 (idempotent there)", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls < 3) return new Response("upstream down", { status: 503 });
        return new Response("", { status: 200 });
      }) as any;

      const res = await api.configPut("apps/http/servers/srv0", {});
      expect(res.ok).toBe(true);
      expect(calls).toBe(3);
    });

    // Caddy PUT INSERTS when the destination is a position in an array. A
    // replay after a success-but-lost-response would add a second element --
    // the same silent-duplicate hazard that excludes POST to /config/.
    it("does NOT retry PUT at an array-index path on 5xx", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        return new Response("upstream down", { status: 503 });
      }) as any;

      const res = await api.configPut("apps/http/servers/srv0/routes/0", {});
      expect(res.ok).toBe(false);
      expect(res.status).toBe(503);
      expect(calls).toBe(1);
    });

    it("does NOT retry PUT at an array-index path on a network error (status 0)", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        throw new TypeError("fetch failed");
      }) as any;

      const res = await api.configPut("apps/http/servers/srv0/routes/2", {});
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(calls).toBe(1);
    });

    it("does NOT retry PUT at an /id/ subpath array index", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        return new Response("upstream down", { status: 503 });
      }) as any;

      const res = await api.configByIdSet("my-route", {}, "PUT", "handle/0");
      expect(res.ok).toBe(false);
      expect(calls).toBe(1);
    });

    // A bare `PUT /id/<id>` carries no index in the path it SENDS, but Caddy
    // expands the id to the path it indexes -- `.../routes/2` for a route -- and
    // PUT there inserts before that element. The id index is rebuilt after the
    // write, so a replay resolves to the element's new position and inserts a
    // second copy. This used to be pinned as retried (3 sends on a 503).
    describe("PUT to a bare /id/<id>", () => {
      const reset = () =>
        new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
      const refusal = () =>
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:2019"), { code: "ECONNREFUSED" }),
        });

      // The "..." spellings are the same insert. Caddy strips a trailing "..."
      // segment BEFORE it switches on the method (admin.go:1196-1199 at
      // v2.11.4), so `PUT /id/<id>/...` expands to the identified element's own
      // path and inserts in front of it exactly as the bare id does. Verified
      // against Caddy 2.11.4: `PUT /id/p1/...` answered 200 and put a new
      // policy before p1, and sending it twice left two.
      it.each([
        ["a gateway 503", "", "/id/r2", () => new Response("upstream down", { status: 503 })],
        ["a gateway 504", "", "/id/r2", () => new Response("gateway timeout", { status: 504 })],
        [
          "a gateway 503, at the '...' spelling",
          "...",
          "/id/r2/...",
          () => new Response("upstream down", { status: 503 }),
        ],
      ])("is sent exactly once on %s", async (_label, subpath, path, respond) => {
        process.env.CADDY_MAX_RETRIES = "3";
        const api = await import("../api.js");
        const sent: string[] = [];
        globalThis.fetch = vi.fn(async (url: any, opts: any) => {
          sent.push(`${opts.method} ${new URL(String(url)).pathname}`);
          return respond();
        }) as any;

        const res = await api.configByIdSet("r2", { handle: [] }, "PUT", subpath);
        expect(res.ok).toBe(false);
        expect(sent).toEqual([`PUT ${path}`]);
      });

      it.each([
        ["/id/r2", "r2", "", "/id/r2"],
        ["/id/r2/ (trailing slash)", "r2/", "", "/id/r2/"],
        ["/id/r2/...", "r2", "...", "/id/r2/..."],
        ["/id/r2/.../ (both)", "r2", ".../", "/id/r2/.../"],
      ])("is sent exactly once when the response is lost to a reset: %s", async (_label, id, subpath, path) => {
        process.env.CADDY_MAX_RETRIES = "3";
        const api = await import("../api.js");
        const sent: string[] = [];
        globalThis.fetch = vi.fn(async (url: any, opts: any) => {
          sent.push(`${opts.method} ${new URL(String(url)).pathname}`);
          throw reset();
        }) as any;

        const res = await api.configByIdSet(id, { handle: [] }, "PUT", subpath);
        expect(res.ok).toBe(false);
        expect(res.status).toBe(0);
        expect(sent).toEqual([`PUT ${path}`]);
      });

      // Rule 2 still wins over the carve-out at the "..." spelling too.
      it("IS replayed at the '...' spelling when the connection was refused", async () => {
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        const sent: string[] = [];
        globalThis.fetch = vi.fn(async (url: any, opts: any) => {
          sent.push(`${opts.method} ${new URL(String(url)).pathname}`);
          if (sent.length === 1) throw refusal();
          return new Response("", { status: 200 });
        }) as any;

        const res = await api.configByIdSet("r2", { handle: [] }, "PUT", "...");
        expect(res.ok).toBe(true);
        expect(sent).toEqual(["PUT /id/r2/...", "PUT /id/r2/..."]);
      });

      // Rule 2 of shouldRetry runs ahead of isRetryableMethod: a refused connect
      // wrote nothing, so there is nothing to duplicate.
      it("IS replayed when the connection was refused", async () => {
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        const sent: string[] = [];
        globalThis.fetch = vi.fn(async (url: any, opts: any) => {
          sent.push(`${opts.method} ${new URL(String(url)).pathname}`);
          if (sent.length === 1) throw refusal();
          return new Response("", { status: 200 });
        }) as any;

        const res = await api.configByIdSet("r2", { handle: [] }, "PUT");
        expect(res.ok).toBe(true);
        expect(sent).toEqual(["PUT /id/r2", "PUT /id/r2"]);
      });

      // Only the BARE form is excluded: a subpath that names a key under the
      // identified object is an ordinary strictly-create PUT, as under /config.
      it("leaves a PUT to a keyed /id/ subpath retryable", async () => {
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          calls++;
          if (calls < 3) return new Response("upstream down", { status: 503 });
          return new Response("", { status: 200 });
        }) as any;

        const res = await api.configByIdSet("r2", true, "PUT", "terminal");
        expect(res.ok).toBe(true);
        expect(calls).toBe(3);
      });
    });

    // Caddy trims slashes off a config path before walking it (admin.go:1178),
    // so ".../routes/0/" is the same array position as ".../routes/0". The
    // carve-out used to anchor on a bare `$` and let that spelling through.
    //
    // A trailing "..." is the same story: Caddy strips that segment before it
    // switches on the method (admin.go:1196-1199), so ".../routes/0/..." is
    // array position 0 for a PUT, not the bulk-append POST the spelling
    // suggests. Verified against Caddy 2.11.4: `PUT .../policies/0/...`
    // answered 200 and inserted at 0.
    it.each([
      "apps/http/servers/srv0/routes/0/",
      "apps/http/servers/srv0/routes/0//",
      "apps/http/servers/srv0/routes/0/...",
      "apps/http/servers/srv0/routes/0/.../",
    ])("does NOT retry PUT at an array-index path spelled with a trailing slash or '...' (%s)", async (path) => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        return new Response("upstream down", { status: 503 });
      }) as any;

      const res = await api.configPut(path, {});
      expect(res.ok).toBe(false);
      expect(calls).toBe(1);
    });

    // The boundary: "..." WITHOUT an index in front of it is not an array
    // position. With the segment stripped, a PUT there is an ordinary
    // strictly-create write, which answers 409 `key already exists` on a replay
    // (admin.go:1281-1287), so it keeps its retry.
    it("still retries PUT at a '...' path with no array index in front of it", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls < 3) return new Response("upstream down", { status: 503 });
        return new Response("", { status: 200 });
      }) as any;

      const res = await api.configPut("apps/http/servers/srv0/routes/...", [{}]);
      expect(res.ok).toBe(true);
      expect(calls).toBe(3);
    });

    // Caddy removes an array element by RE-PACKING the array (admin.go:1251), so
    // by the time a replayed `DELETE .../routes/<n>` arrives, <n> names whatever
    // slid into the gap, and the replay removes that instead. Same carve-out as
    // PUT, for the mirror-image reason (PUT there inserts a second element).
    describe("DELETE at an array index", () => {
      const indexDeletes: Array<[string, Call, string]> = [
        [
          "a /config array index",
          (api) => api.configDelete("apps/http/servers/srv0/routes/0"),
          "/config/apps/http/servers/srv0/routes/0",
        ],
        [
          "a /config array index with a trailing slash",
          (api) => api.configDelete("apps/http/servers/srv0/routes/0/"),
          "/config/apps/http/servers/srv0/routes/0/",
        ],
        // Caddy strips a trailing "..." for every method (admin.go:1196-1199),
        // so this deletes element 0 and re-packs the array just as the bare
        // spelling does. Verified against Caddy 2.11.4: `DELETE
        // .../policies/0/...` answered 200 and removed element 0; sent twice, it
        // removed two policies.
        [
          "a /config array index spelled with '...'",
          (api) => api.configDelete("apps/http/servers/srv0/routes/0/..."),
          "/config/apps/http/servers/srv0/routes/0/...",
        ],
        ["an /id subpath array index", (api) => api.configByIdDelete("my-route", "handle/0"), "/id/my-route/handle/0"],
        [
          "an /id subpath array index spelled with '...'",
          (api) => api.configByIdDelete("my-route", "handle/0/..."),
          "/id/my-route/handle/0/...",
        ],
      ];

      /** A transport failure that is NOT a refusal: Caddy may have read the request. */
      const reset = () =>
        new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
      const refusal = () =>
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:2019"), { code: "ECONNREFUSED" }),
        });

      it.each(indexDeletes)("is NOT replayed when no response arrives (status 0): %s", async (_label, call, path) => {
        process.env.CADDY_MAX_RETRIES = "3";
        const api = await import("../api.js");
        const sent: string[] = [];
        globalThis.fetch = vi.fn(async (url: any, opts: any) => {
          sent.push(`${opts.method} ${new URL(String(url)).pathname}`);
          throw reset();
        }) as any;

        const res = await call(api);
        expect(res.ok).toBe(false);
        expect(res.status).toBe(0);
        expect(sent).toEqual([`DELETE ${path}`]);
      });

      it.each(indexDeletes)("is NOT replayed on a gateway 503: %s", async (_label, call, path) => {
        process.env.CADDY_MAX_RETRIES = "3";
        const api = await import("../api.js");
        const sent: string[] = [];
        globalThis.fetch = vi.fn(async (url: any, opts: any) => {
          sent.push(`${opts.method} ${new URL(String(url)).pathname}`);
          return new Response("upstream down", { status: 503 });
        }) as any;

        const res = await call(api);
        expect(res.ok).toBe(false);
        expect(res.status).toBe(503);
        expect(sent).toEqual([`DELETE ${path}`]);
      });

      // The one failure that PROVES the request never reached Caddy: the connect
      // was refused, so nothing was written and there is nothing to double-apply.
      it.each(indexDeletes)("IS replayed when the connection was refused: %s", async (_label, call, path) => {
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        const sent: string[] = [];
        globalThis.fetch = vi.fn(async (url: any, opts: any) => {
          sent.push(`${opts.method} ${new URL(String(url)).pathname}`);
          if (sent.length === 1) throw refusal();
          return new Response("", { status: 200 });
        }) as any;

        const res = await call(api);
        expect(res.ok).toBe(true);
        expect(sent).toEqual([`DELETE ${path}`, `DELETE ${path}`]);
      });

      // The other direction: everything that is not an array position keeps its
      // retry. A map key deleted twice 404s on the replay, and so does a bare
      // `DELETE /id/<id>` (Caddy rebuilds its id index after the first delete).
      // "srv0" and "route-10" END in digits without BEING an index -- the
      // carve-out must match a whole numeric segment, not a numeric suffix.
      it.each<[string, Call]>([
        ["a map key", (api) => api.configDelete("apps/http/servers/srv0")],
        ["a key that ends in digits", (api) => api.configDelete("apps/tls/certificates/route-10")],
        ["a bare /id/<id>", (api) => api.configByIdDelete("my-route")],
        ["an /id subpath that is a key", (api) => api.configByIdDelete("my-route", "terminal")],
      ])("still retries DELETE of %s when no response arrives", async (_label, call) => {
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          calls++;
          if (calls < 3) throw reset();
          return new Response("", { status: 200 });
        }) as any;

        const res = await call(api);
        expect(res.ok).toBe(true);
        expect(calls).toBe(3);
      });
    });

    // Caddy's admin API never emits 502 / 503 / 504 -- only a proxy in front of
    // it can -- and the 500s it DOES emit are deterministic rejections: Caddy
    // maps every non-APIError to 500, which is how a config that fails
    // validation, a bad body, an out-of-range index and a missing traversal
    // segment all arrive. None of them changes the config, so a replay gets the
    // same answer. What a replay cost depends on where Caddy refused it: a bad
    // body, an out-of-range index or a missing traversal segment is refused
    // before any load runs (nothing to roll back), so each replay was one more
    // ERROR line; a config that fails while provisioning the apps -- the body
    // below -- has already restarted the admin endpoint, so each replay was an
    // ERROR line AND an admin-endpoint restart. Verified against Caddy 2.11.4:
    // a PATCH naming an unknown handler answers 500 with the body below, and
    // 2.5.2 sent it three times (3 ERROR lines, 3 admin restarts, 378 ms) where
    // one send takes 20 ms; the traversal, index and decode 500s leave the
    // admin endpoint running.
    describe("which 5xx statuses are transient", () => {
      const caddy500 =
        '{"error":"loading new config: loading http app module: provision http: server s: setting up route ' +
        "handlers: route 0: loading handler modules: position 0: loading module 'no_such_handler': unknown " +
        'module: http.handlers.no_such_handler"}\n';

      it.each<[string, Call]>([
        ["PATCH", (api) => api.configPatch("apps/http/servers/srv0", { listen: [":443"] })],
        ["DELETE of a key", (api) => api.configDelete("apps/http/servers/srv0")],
        ["PUT to a key", (api) => api.configPut("apps/http/servers/srv0", {})],
        ["GET", (api) => api.configGet("apps/http/servers/srv0")],
        ["POST /load", (api) => api.loadConfig({ apps: {} })],
        ["POST /adapt", (api) => api.adapt("example.com { }")],
      ])("sends a %s that answers 500 exactly once and returns the body verbatim", async (_label, call) => {
        process.env.CADDY_MAX_RETRIES = "3";
        const api = await import("../api.js");
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          calls++;
          return new Response(caddy500, { status: 500 });
        }) as any;

        const res = await call(api);
        expect(res.ok).toBe(false);
        expect(res.status).toBe(500);
        expect(res.error).toBe(caddy500);
        expect(calls).toBe(1);
      });

      it.each([501, 505, 507, 599])("does not retry a %i either -- only gateway statuses are", async (status) => {
        process.env.CADDY_MAX_RETRIES = "3";
        const api = await import("../api.js");
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          calls++;
          return new Response("nope", { status });
        }) as any;

        const res = await api.configGet();
        expect(res.status).toBe(status);
        expect(calls).toBe(1);
      });

      it.each([502, 503, 504])("still retries a gateway %i on a GET", async (status) => {
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          calls++;
          if (calls < 3) return new Response("bad gateway", { status });
          return new Response("{}", { status: 200 });
        }) as any;

        const res = await api.configGet();
        expect(res.ok).toBe(true);
        expect(calls).toBe(3);
      });

      it.each([502, 504])("still retries a gateway %i on a PATCH and on POST /load", async (status) => {
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          calls++;
          if (calls % 3 !== 0) return new Response("bad gateway", { status });
          return new Response("", { status: 200 });
        }) as any;

        expect((await api.configPatch("apps/http/servers/srv0", { listen: [":443"] })).ok).toBe(true);
        expect(calls).toBe(3);
        expect((await api.loadConfig({ apps: {} })).ok).toBe(true);
        expect(calls).toBe(6);
      });

      it("gives up on a persistent gateway status with that status, after the full budget", async () => {
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          calls++;
          return new Response("gateway timeout", { status: 504 });
        }) as any;

        const res = await api.configGet();
        expect(res.ok).toBe(false);
        expect(res.status).toBe(504);
        expect(res.error).toBe("gateway timeout");
        expect(calls).toBe(3);
      });
    });
  });

  describe("path traversal rejection", () => {
    it("rejects .. in configGet path without hitting fetch", async () => {
      const api = await import("../api.js");
      let called = 0;
      globalThis.fetch = vi.fn(async () => {
        called++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configGet("../load");
      expect(res.ok).toBe(false);
      expect(res.error).toContain("'..'");
      expect(called).toBe(0);
    });

    it("rejects .. in configPost, configPut, configPatch, configDelete", async () => {
      const api = await import("../api.js");
      const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
      globalThis.fetch = fetchSpy as any;

      for (const call of [
        api.configPost("apps/../stop", {}),
        api.configPut("apps/../load", {}),
        api.configPatch("apps/../stop", {}),
        api.configDelete("apps/../config"),
      ]) {
        const res = await call;
        expect(res.ok).toBe(false);
        expect(res.error).toContain("'..'");
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    // Go's ServeMux answers any path that changes under cleaning with a 301,
    // and fetch followed a 301 on a POST as a bodiless GET -- so
    // `POST /config/apps//routes` came back 200 with the current routes, an
    // append reported as done. Refused before anything is sent.
    it.each<[string, Call]>([
      ["configGet with an interior '//'", (api) => api.configGet("apps//http")],
      ["configPost with an interior '//'", (api) => api.configPost("apps/http/servers/s//routes", {})],
      ["configPut with an interior '//'", (api) => api.configPut("apps//http/servers/s", {})],
      ["configPatch with an interior '//'", (api) => api.configPatch("apps//http", {})],
      ["configDelete with an interior '//'", (api) => api.configDelete("apps//http")],
      // normalizePath eats ONE leading "/" and one "config/"; what is left here
      // would be sent as `/config//apps`.
      ["configGet with a doubled leading slash", (api) => api.configGet("//apps")],
      ["configPatch with /config//", (api) => api.configPatch("/config//apps", {})],
      // idPath joins with "/", so a subpath that starts with one doubles it:
      // `/id/r1//handle`.
      ["configByIdSet with a subpath starting with '/'", (api) => api.configByIdSet("r1", [], "POST", "/handle")],
      ["configByIdGet with an interior '//' in the subpath", (api) => api.configByIdGet("r1", "handle//0")],
      ["configByIdDelete with an id that starts with '/'", (api) => api.configByIdDelete("/r1")],
      ["configByIdGet with an interior '//' in the id", (api) => api.configByIdGet("a//b")],
      ["a doubled slash in front of a '...' leaf", (api) => api.configPost("apps//...", [])],
    ])("refuses %s without sending it", async (_label, call) => {
      const api = await import("../api.js");
      const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
      globalThis.fetch = fetchSpy as any;

      const res = await call(api);
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(res.error).toContain("empty segments");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    // The refusal is for an empty segment with a real one AFTER it. Trailing
    // slashes are Caddy's to trim, and the root spellings isRootConfigPath
    // accepts stay sendable (tools send the canonical "" for the root anyway).
    it.each([
      ["apps/", "/config/apps/"],
      ["apps/http/servers/srv0/routes/0//", "/config/apps/http/servers/srv0/routes/0//"],
      ["//", "/config//"],
      ["/config//", "/config//"],
      ["//...", "/config//..."],
      [".../", "/config/.../"],
      ["apps/http/servers/srv0/routes/...", "/config/apps/http/servers/srv0/routes/..."],
    ])("still sends %p", async (path, sent) => {
      const api = await import("../api.js");
      let sentPath = "";
      globalThis.fetch = vi.fn(async (url: any) => {
        sentPath = new URL(String(url)).pathname;
        return new Response("{}", { status: 200 });
      }) as any;

      expect((await api.configGet(path)).ok).toBe(true);
      expect(sentPath).toBe(sent);
    });

    // The second half of the '//' fix: whatever gets past rejectTraversal (a
    // doubled TRAILING slash, a proxy that redirects http to https) is never
    // followed, on any method.
    describe("admin API redirects are never followed", () => {
      it("asks fetch not to follow, and reports a 3xx as a failure without retrying it", async () => {
        process.env.CADDY_MAX_RETRIES = "3";
        const api = await import("../api.js");
        const redirectModes: unknown[] = [];
        globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
          redirectModes.push(opts?.redirect);
          return new Response("", { status: 301, headers: { Location: "/config/apps/" } });
        }) as any;

        const res = await api.configPatch("apps//", {});
        expect(res.ok).toBe(false);
        expect(res.status).toBe(301);
        expect(res.error).toContain('redirect to "/config/apps/"');
        expect(res.error).toContain("This request changed nothing");
        expect(redirectModes).toEqual(["manual"]);
      });

      // A runtime that filters a manual redirect the browser way hands back an
      // opaque response with status 0 -- which must not read as a transport
      // failure and be replayed.
      it("treats an opaque redirect as a redirect, not as a status-0 transport failure", async () => {
        process.env.CADDY_MAX_RETRIES = "3";
        const api = await import("../api.js");
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          calls++;
          const opaque = new Response(null, { status: 200 });
          Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
          Object.defineProperty(opaque, "status", { value: 0 });
          Object.defineProperty(opaque, "ok", { value: false });
          return opaque;
        }) as any;

        const res = await api.configGet("apps/");
        expect(res.ok).toBe(false);
        expect(res.error).toContain("with a redirect for GET /config/apps/");
        expect(calls).toBe(1);
      });

      // Through the REAL fetch against a server that redirects the way Go's
      // ServeMux does (301 to the cleaned path): the POST arrives once and no
      // bodiless GET follows it. Before, fetch re-sent it as a GET and the append
      // came back ok with the current routes.
      it("does not turn a redirected POST into a GET that reports success", async () => {
        const { createServer } = await import("node:http");
        const received: string[] = [];
        const server = createServer((req, res) => {
          received.push(`${req.method} ${req.url}`);
          req.resume();
          req.on("end", () => {
            const url = req.url ?? "/";
            if (url.includes("//")) {
              res.writeHead(301, { Location: url.replace(/\/{2,}/g, "/"), "Content-Length": 0 });
              res.end();
              return;
            }
            const body = req.method === "GET" ? "[]" : "";
            res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
            res.end(body);
          });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as import("node:net").AddressInfo;
        process.env.CADDY_ADMIN_URL = `http://127.0.0.1:${port}`;
        try {
          const api = await import("../api.js");
          const res = await api.configPost("apps/http/servers/s/routes//", { handle: [] });
          expect(res.ok).toBe(false);
          expect(res.status).toBe(301);
          expect(received).toEqual(["POST /config/apps/http/servers/s/routes//"]);
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      });
    });

    it("rejects .. in configById subpath", async () => {
      const api = await import("../api.js");
      let called = 0;
      globalThis.fetch = vi.fn(async () => {
        called++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configByIdGet("my-route", "../../load");
      expect(res.ok).toBe(false);
      expect(res.error).toContain("'..'");
      expect(called).toBe(0);
    });

    it("rejects a '.' segment before encoding, so fetch cannot collapse it onto the parent", async () => {
      // The WHATWG URL parser behind fetch resolves dot segments before the
      // request leaves: "apps/." would be sent as `/config/apps/`, and "." on
      // its own as `/config/` -- the root, past any root check a tool ran on
      // the spelling it was handed. Verified against Caddy 2.11.4:
      // `PATCH /config/.` replaced the whole config. Over a unix socket the path
      // goes out verbatim and Go's ServeMux answers with a redirect node:http
      // does not follow. Neither is a key, so the segment is refused up front.
      const api = await import("../api.js");
      let called = 0;
      globalThis.fetch = vi.fn(async () => {
        called++;
        return new Response("{}", { status: 200 });
      }) as any;

      for (const path of [".", "./", "/.", "config/.", "apps/.", "apps/./http", "./apps"]) {
        const res = await api.configPatch(path, {});
        expect(res.ok, path).toBe(false);
        expect(res.error, path).toContain("'.' and '..' segments are not allowed");
      }
      expect((await api.configByIdSet("my-route", {}, "PATCH", ".")).ok).toBe(false);
      expect((await api.configByIdDelete("my-route", "handle/.")).ok).toBe(false);
      expect(called).toBe(0);

      // A key CONTAINING a dot is not a dot segment, and neither is the "..."
      // bulk-append spelling, which has to reach Caddy (see the encoding tests).
      expect((await api.configGet("apps/http/servers/my.site")).ok).toBe(true);
      expect((await api.configPost("apps/http/servers/srv0/routes/...", [{}])).ok).toBe(true);
      expect(called).toBe(2);
    });

    // Each request function carries its OWN rejectTraversal call, so each needs
    // its own pin. configDelete matters most: caddy_config_delete classifies "."
    // as a leaf (it is not a root spelling), so if this guard regressed, fetch
    // would collapse `DELETE /config/.` to `DELETE /config/` and unload the
    // entire config through the tool's leaf branch -- no snapshot, no warning.
    it.each([
      ["configGet", (a: typeof import("../api.js"), p: string) => a.configGet(p)],
      ["configPost", (a: typeof import("../api.js"), p: string) => a.configPost(p, {})],
      ["configPut", (a: typeof import("../api.js"), p: string) => a.configPut(p, {})],
      ["configPatch", (a: typeof import("../api.js"), p: string) => a.configPatch(p, {})],
      ["configDelete", (a: typeof import("../api.js"), p: string) => a.configDelete(p)],
    ])("%s refuses a '.' segment without hitting fetch", async (_name, call) => {
      const api = await import("../api.js");
      let called = 0;
      globalThis.fetch = vi.fn(async () => {
        called++;
        return new Response("{}", { status: 200 });
      }) as any;

      for (const path of [".", "/config/.", "apps/."]) {
        const res = await call(api, path);
        expect(res.ok, path).toBe(false);
        expect(res.error, path).toContain("'.' and '..' segments are not allowed");
      }
      expect(called).toBe(0);
    });

    it("rejects .. in configByIdGet id without hitting fetch", async () => {
      const api = await import("../api.js");
      let called = 0;
      globalThis.fetch = vi.fn(async () => {
        called++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configByIdGet("../load");
      expect(res.ok).toBe(false);
      expect(res.error).toContain("'..'");
      expect(called).toBe(0);
    });

    it("rejects .. in configByIdSet id without hitting fetch", async () => {
      const api = await import("../api.js");
      let called = 0;
      globalThis.fetch = vi.fn(async () => {
        called++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configByIdSet("../load", {});
      expect(res.ok).toBe(false);
      expect(res.error).toContain("'..'");
      expect(called).toBe(0);
    });

    it("rejects .. in configByIdDelete id without hitting fetch", async () => {
      const api = await import("../api.js");
      let called = 0;
      globalThis.fetch = vi.fn(async () => {
        called++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configByIdDelete("../load");
      expect(res.ok).toBe(false);
      expect(res.error).toContain("'..'");
      expect(called).toBe(0);
    });

    it("rejects .. in getPki ca arg without hitting fetch", async () => {
      const api = await import("../api.js");
      let called = 0;
      globalThis.fetch = vi.fn(async () => {
        called++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.getPki("../stop");
      expect(res.ok).toBe(false);
      expect(res.error).toContain("'..'");
      expect(called).toBe(0);
    });

    it("rejects .. in getPkiCertificates ca arg without hitting fetch", async () => {
      const api = await import("../api.js");
      let called = 0;
      globalThis.fetch = vi.fn(async () => {
        called++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.getPkiCertificates("../stop");
      expect(res.ok).toBe(false);
      expect(res.error).toContain("'..'");
      expect(called).toBe(0);
    });
  });

  describe("idObjectPath", () => {
    // The ETag of `GET /id/<id>/@id` is `"<resolved path>/@id <hash>"`, and the
    // path is where Caddy actually sends `/id/<id>` (issue #60). Shapes below
    // are the ones Caddy 2.11.4 answered live.
    it("reads the resolved object path out of Caddy's ETag", async () => {
      const api = await import("../api.js");
      expect(api.idObjectPath('"/config/@id 1f231e1f8ace40d5"')).toBe("/config");
      expect(api.idObjectPath('"/config/apps/http/servers/srv0/routes/0/@id f81fa6aca187b238"')).toBe(
        "/config/apps/http/servers/srv0/routes/0",
      );
      // A key with whitespace: the hash never contains a space, so the LAST
      // space is the separator.
      expect(api.idObjectPath('"/config/apps/http/servers/a b/@id 9f873a6030d3fbf1"')).toBe(
        "/config/apps/http/servers/a b",
      );
    });

    it("decodes a UTF-8 key that arrives as latin1 header bytes", async () => {
      const api = await import("../api.js");
      const raw = Buffer.from('"/config/apps/http/servers/café/@id abc123"', "utf8").toString("latin1");
      expect(api.idObjectPath(raw)).toBe("/config/apps/http/servers/café");
    });

    it("returns undefined for anything that is not that shape", async () => {
      const api = await import("../api.js");
      for (const etag of [undefined, "", '"', "/config/@id abc", '"/config/@id"', '"/config/apps abc"', '"nospace"']) {
        expect(api.idObjectPath(etag), String(etag)).toBeUndefined();
      }
    });
  });

  describe("isRootConfigPath", () => {
    // Every spelling that lands on Caddy's whole-config branch. The "..." family
    // is there because Caddy strips a trailing "..." segment BEFORE it switches
    // on the method (admin.go:1196-1199 at v2.11.4), so `/config/...` is
    // `/config/` for PATCH, POST, PUT and DELETE alike -- verified live: PATCH
    // and POST `/config/...` with an object body replaced the whole config, and
    // DELETE `/config/...` unloaded it. The slash-only tails are root because
    // normalizePath eats exactly one leading "/" and one "config/", and what is
    // left is still the caller asking for the root.
    it("accepts every spelling that reaches Caddy's whole-config branch", async () => {
      const api = await import("../api.js");
      const rootPaths = [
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
      for (const path of rootPaths) expect(api.isRootConfigPath(path), JSON.stringify(path)).toBe(true);
    });

    it("calls everything else a leaf, including a '...' that is not alone", async () => {
      const api = await import("../api.js");
      // Caddy strips only ONE trailing "...": ".../..." writes a key literally
      // named "...". A "." segment is a leaf here and is refused by
      // rejectTraversal before it can reach the wire. "config2" and "configs"
      // are keys that merely start with the prefix normalizePath strips.
      const leaves = [
        "apps",
        "apps/",
        "/apps",
        "config/apps",
        "/config/apps/",
        "apps/http/servers/srv0/routes/...",
        ".../...",
        "....",
        "..../",
        ".",
        "./",
        "..",
        "config/.",
        "config2",
        "configs",
        "@id",
      ];
      for (const path of leaves) expect(api.isRootConfigPath(path), JSON.stringify(path)).toBe(false);
    });
  });

  // Every mock ETag below is spelled the way Caddy spells one -- a quoted
  // `"<config path> <hex hash>"` (makeEtag, admin.go:994-996 at v2.11.4) --
  // because the client now refuses to cache anything it could not echo back as
  // an If-Match (isEchoableEtag). A synthetic unquoted token is not merely
  // unrealistic: it is a value Caddy answers 400 to, so caching it would take
  // the path out of service, and these tests would then pass vacuously against
  // an empty cache instead of exercising it.
  describe("ETag cache refresh on writes", () => {
    it("refreshes cached ETag from a successful write response and uses it on the next chained write", async () => {
      const api = await import("../api.js");
      const target = "etag-refresh-target";
      const calls: Array<{ method: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, ifMatch });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/etag-refresh-target 1f2e3d4c5b6a7988"' },
          });
        }
        if (calls.length === 2) {
          // First PATCH -- return new ETag for refresh.
          return new Response("", { status: 200, headers: { ETag: '"/config/etag-refresh-target 2a3b4c5d6e7f8091"' } });
        }
        // Subsequent writes -- echo back so we can inspect headers.
        return new Response("", { status: 200 });
      }) as any;

      // Prime cache with a GET.
      const getRes = await api.configGet(target);
      expect(getRes.ok).toBe(true);

      // First PATCH -- sends the GET's ETag (...1f2e), then caches the one it answered with (...2a3b).
      const patch1 = await api.configPatch(target, { foo: 1 });
      expect(patch1.ok).toBe(true);

      // Second PATCH -- sends the refreshed ETag (...2a3b).
      const patch2 = await api.configPatch(target, { foo: 2 });
      expect(patch2.ok).toBe(true);

      expect(calls).toHaveLength(3);
      expect(calls[0]?.method).toBe("GET");
      expect(calls[1]?.method).toBe("PATCH");
      expect(calls[1]?.ifMatch).toBe('"/config/etag-refresh-target 1f2e3d4c5b6a7988"');
      expect(calls[2]?.method).toBe("PATCH");
      expect(calls[2]?.ifMatch).toBe('"/config/etag-refresh-target 2a3b4c5d6e7f8091"');
    });

    it("refreshes cached ETag from a successful PUT and uses it on the next chained write", async () => {
      const api = await import("../api.js");
      const target = "etag-put-refresh-target";
      const calls: Array<{ method: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, ifMatch });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/etag-put-refresh-target 3c4d5e6f70819a2b"' },
          });
        }
        if (method === "PUT") {
          return new Response("", {
            status: 200,
            headers: { ETag: '"/config/etag-put-refresh-target 4d5e6f708192a3b4"' },
          });
        }
        // Follow-up PATCH -- echo back so we can inspect headers.
        return new Response("", { status: 200 });
      }) as any;

      // Prime cache with a GET.
      await api.configGet(target);

      // PUT -- sends the GET's ETag (...3c4d), then caches the one it answered with (...4d5e).
      const putRes = await api.configPut(target, { foo: 1 });
      expect(putRes.ok).toBe(true);

      // Chained PATCH -- sends the ETag refreshed from the PUT response (...4d5e).
      const patchRes = await api.configPatch(target, { foo: 2 });
      expect(patchRes.ok).toBe(true);

      expect(calls).toHaveLength(3);
      expect(calls[0]?.method).toBe("GET");
      expect(calls[1]?.method).toBe("PUT");
      expect(calls[1]?.ifMatch).toBe('"/config/etag-put-refresh-target 3c4d5e6f70819a2b"');
      expect(calls[2]?.method).toBe("PATCH");
      expect(calls[2]?.ifMatch).toBe('"/config/etag-put-refresh-target 4d5e6f708192a3b4"');
    });

    it("invalidates cache after a successful POST, even if response carries an ETag", async () => {
      const api = await import("../api.js");
      const target = "etag-post-invalidate-target";
      const calls: Array<{ method: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, ifMatch });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/etag-post-invalidate-target 5e6f708192a3b4c5"' },
          });
        }
        if (method === "POST") {
          // POST returns an ETag, but it may describe the parent/root config --
          // policy says invalidate, don't trust it for the path-resource.
          return new Response("", { status: 200, headers: { ETag: '"/config/ 6f708192a3b4c5d6"' } });
        }
        return new Response("", { status: 200 });
      }) as any;

      // Prime cache with a GET.
      await api.configGet(target);

      // POST -- sends the GET's ETag (...5e6f), then the cache is invalidated
      // regardless of the returned ETag.
      const postRes = await api.configPost(target, { foo: 1 });
      expect(postRes.ok).toBe(true);

      // Follow-up PATCH at the same path -- cache empty, no If-Match.
      const patchRes = await api.configPatch(target, { foo: 2 });
      expect(patchRes.ok).toBe(true);

      expect(calls).toHaveLength(3);
      expect(calls[0]?.method).toBe("GET");
      expect(calls[1]?.method).toBe("POST");
      expect(calls[1]?.ifMatch).toBe('"/config/etag-post-invalidate-target 5e6f708192a3b4c5"');
      expect(calls[2]?.method).toBe("PATCH");
      expect(calls[2]?.ifMatch).toBe(null);
    });

    it("invalidates cache after a successful DELETE", async () => {
      const api = await import("../api.js");
      const target = "etag-delete-invalidate-target";
      const calls: Array<{ method: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, ifMatch });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/etag-delete-invalidate-target 708192a3b4c5d6e7"' },
          });
        }
        if (method === "DELETE") {
          // Even if DELETE returns an ETag, the resource is gone -- invalidate.
          return new Response("", { status: 200, headers: { ETag: '"/config/ 8192a3b4c5d6e7f8"' } });
        }
        return new Response("", { status: 200 });
      }) as any;

      // Prime cache with a GET.
      await api.configGet(target);

      // DELETE -- sends the GET's ETag (...7081), then the cache is invalidated.
      const delRes = await api.configDelete(target);
      expect(delRes.ok).toBe(true);

      // Follow-up PATCH at the same path -- cache empty, no If-Match.
      const patchRes = await api.configPatch(target, { foo: 1 });
      expect(patchRes.ok).toBe(true);

      expect(calls).toHaveLength(3);
      expect(calls[0]?.method).toBe("GET");
      expect(calls[1]?.method).toBe("DELETE");
      expect(calls[1]?.ifMatch).toBe('"/config/etag-delete-invalidate-target 708192a3b4c5d6e7"');
      expect(calls[2]?.method).toBe("PATCH");
      expect(calls[2]?.ifMatch).toBe(null);
    });

    it("keys the root ETag on the canonical /config/, so a slashy spelling loses If-Match", async () => {
      // Why caddy_config_delete's root branch hands api.configDelete the
      // canonical "" instead of the caller's spelling: the cache key is the
      // encoded request path, and "//" encodes to `/config//`. The GET caches
      // under "/config/", the DELETE looks up "/config//", and the root unload
      // goes out unguarded -- no If-Match, so no 412 if another writer changed
      // the config in between. (Caddy's admin mux registers the config route at
      // "/config/" and answers the doubled spelling with a 301, which this
      // client no longer follows -- see "admin API redirects are never
      // followed" -- so against a real Caddy the unload now fails loudly.)
      const api = await import("../api.js");
      const calls: Array<{ method: string; path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        calls.push({
          method,
          path: new URL(String(url)).pathname,
          ifMatch: opts?.headers?.["If-Match"] ?? null,
        });
        if (method === "GET") {
          return new Response("{}", { status: 200, headers: { ETag: '"/config/ a1b2c3d4e5f60718"' } });
        }
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet();
      expect((await api.configDelete("")).ok).toBe(true);

      await api.configGet();
      expect((await api.configDelete("//")).ok).toBe(true);

      expect(calls[1]).toEqual({ method: "DELETE", path: "/config/", ifMatch: '"/config/ a1b2c3d4e5f60718"' });
      expect(calls[3]).toEqual({ method: "DELETE", path: "/config//", ifMatch: null });
    });

    it("invalidates ancestor entries on a successful child write", async () => {
      // GET parent caches its ETag. A subsequent child write invalidates the
      // parent so the next write to the parent path doesn't send a stale
      // If-Match and 412 spuriously.
      const api = await import("../api.js");
      const parent = "ancestor-parent";
      const child = "ancestor-parent/child";
      const calls: Array<{ method: string; path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, path, ifMatch });
        if (method === "GET") {
          return new Response("{}", { status: 200, headers: { ETag: '"/config/ancestor-parent 92a3b4c5d6e7f809"' } });
        }
        return new Response("", { status: 200 });
      }) as any;

      // Control: with nothing in between, the primed ETag IS echoed, so the
      // null asserted last is the invalidation, not an ETag never cached.
      await api.configGet(parent);
      await api.configPatch(parent, { foo: 0 });
      expect(calls[1]?.ifMatch).toBe('"/config/ancestor-parent 92a3b4c5d6e7f809"');

      await api.configGet(parent);
      await api.configPatch(child, { foo: 1 });
      await api.configPatch(parent, { foo: 2 });

      expect(calls).toHaveLength(5);
      expect(calls[4]?.method).toBe("PATCH");
      expect(calls[4]?.path).toBe(`/config/${parent}`);
      expect(calls[4]?.ifMatch).toBe(null);
    });

    it("invalidates descendant entries on a successful parent write", async () => {
      // GET child caches its ETag. A subsequent parent write invalidates the
      // child cache because the parent overwrote (or could have overwritten)
      // the child sub-tree.
      const api = await import("../api.js");
      const parent = "descendant-parent";
      const child = "descendant-parent/child";
      const calls: Array<{ method: string; path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, path, ifMatch });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/descendant-parent/child a3b4c5d6e7f8091a"' },
          });
        }
        return new Response("", { status: 200 });
      }) as any;

      // Control: with nothing in between, the primed ETag IS echoed.
      await api.configGet(child);
      await api.configPatch(child, { foo: 0 });
      expect(calls[1]?.ifMatch).toBe('"/config/descendant-parent/child a3b4c5d6e7f8091a"');

      await api.configGet(child);
      await api.configPatch(parent, { foo: 1 });
      await api.configPatch(child, { foo: 2 });

      expect(calls).toHaveLength(5);
      expect(calls[4]?.method).toBe("PATCH");
      expect(calls[4]?.path).toBe(`/config/${child}`);
      expect(calls[4]?.ifMatch).toBe(null);
    });

    it("invalidates /config/ entries on an /id/ write (cross-namespace)", async () => {
      // GET a /config/ path caches its ETag. A subsequent /id/ write could
      // affect any sub-tree of /config/, so all /config/ entries must drop.
      const api = await import("../api.js");
      const configPath = "cross-ns-config-path";
      const calls: Array<{ method: string; path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, path, ifMatch });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/cross-ns-config-path b4c5d6e7f8091a2b"' },
          });
        }
        return new Response("", { status: 200 });
      }) as any;

      // Control: with nothing in between, the primed ETag IS echoed.
      await api.configGet(configPath);
      await api.configPatch(configPath, { foo: 0 });
      expect(calls[1]?.ifMatch).toBe('"/config/cross-ns-config-path b4c5d6e7f8091a2b"');

      await api.configGet(configPath);
      await api.configByIdSet("some-id", { handle: [] }, "PATCH");
      await api.configPatch(configPath, { foo: 1 });

      expect(calls).toHaveLength(5);
      expect(calls[4]?.method).toBe("PATCH");
      expect(calls[4]?.path).toBe(`/config/${configPath}`);
      expect(calls[4]?.ifMatch).toBe(null);
    });

    it("invalidates /id/ entries on a /config/ write (cross-namespace)", async () => {
      // GET /id/<id> caches its ETag. A subsequent /config/ write may have
      // modified the @id-tagged resource indirectly, so drop the /id/ entry.
      const api = await import("../api.js");
      const calls: Array<{ method: string; path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, path, ifMatch });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/apps/http/servers/srv0/routes/0 c5d6e7f8091a2b3c"' },
          });
        }
        return new Response("", { status: 200 });
      }) as any;

      // Control: with nothing in between, the primed ETag IS echoed.
      await api.configByIdGet("my-id");
      await api.configByIdSet("my-id", { handle: [] }, "PATCH");
      expect(calls[1]?.ifMatch).toBe('"/config/apps/http/servers/srv0/routes/0 c5d6e7f8091a2b3c"');

      await api.configByIdGet("my-id");
      await api.configPatch("apps/http/servers/srv0", { listen: [":443"] });
      await api.configByIdSet("my-id", { handle: [] }, "PATCH");

      expect(calls).toHaveLength(5);
      expect(calls[4]?.method).toBe("PATCH");
      expect(calls[4]?.path).toBe("/id/my-id");
      expect(calls[4]?.ifMatch).toBe(null);
    });

    it("invalidates other /id/ entries on an /id/ write (id-to-id)", async () => {
      // Two ids can name nested objects -- a server and a route inside it --
      // and the id strings do not say so. A write through one therefore drops
      // the ETag cached for the other, or the next write there would echo a
      // hash taken before the nested object changed and 412 spuriously.
      const api = await import("../api.js");
      const etag = '"/config/apps/http/servers/srv0 d6e7f8091a2b3c4d"';
      const calls: Array<{ method: string; path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, path, ifMatch });
        if (method === "GET") return new Response("{}", { status: 200, headers: { ETag: etag } });
        return new Response("", { status: 200 });
      }) as any;

      // Nothing in between: the priming GET's ETag IS echoed on the /id/ write,
      // so the null asserted last is the invalidation, not an ETag never cached.
      await api.configByIdGet("id2id-srv");
      await api.configByIdSet("id2id-srv", { listen: [":443"] }, "PATCH");
      expect(calls[1]).toEqual({ method: "PATCH", path: "/id/id2id-srv", ifMatch: etag });

      await api.configByIdGet("id2id-srv");
      await api.configByIdSet("id2id-route1", { handle: [] }, "PATCH");
      await api.configByIdSet("id2id-srv", { listen: [":8443"] }, "PATCH");

      expect(calls).toHaveLength(5);
      expect(calls[4]).toEqual({ method: "PATCH", path: "/id/id2id-srv", ifMatch: null });
    });

    it("invalidates the root /config/ entry on a descendant write", async () => {
      // configGet("") caches under the key "/config/", which already ends in a
      // slash. The ancestor test must not build "/config//" -- otherwise the
      // root entry survives every child write and a later write to the root
      // path ships a stale If-Match and 412s spuriously.
      const api = await import("../api.js");
      const calls: Array<{ method: string; path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, path, ifMatch });
        if (method === "GET") {
          return new Response("{}", { status: 200, headers: { ETag: '"/config/ d6e7f8091a2b3c4d"' } });
        }
        return new Response("", { status: 200 });
      }) as any;

      // Control: with nothing in between, the primed root ETag IS echoed.
      await api.configGet();
      await api.configPatch("", { apps: {} });
      expect(calls[1]?.ifMatch).toBe('"/config/ d6e7f8091a2b3c4d"');

      // Prime the cache with a full-config read.
      await api.configGet();
      // A descendant write must drop the cached root entry.
      await api.configPatch("apps/http/servers/srv0", { listen: [":443"] });
      // Writing the root now must NOT carry the pre-child-write ETag.
      await api.configPatch("", { apps: {} });

      expect(calls).toHaveLength(5);
      expect(calls[2]?.path).toBe("/config/");
      expect(calls[4]?.method).toBe("PATCH");
      expect(calls[4]?.path).toBe("/config/");
      expect(calls[4]?.ifMatch).toBe(null);
    });

    it("does not invalidate a sibling whose path shares a prefix", async () => {
      // "/config/.../srv0" must not be dropped by a write to ".../srv01".
      const api = await import("../api.js");
      const calls: Array<{ method: string; path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, path, ifMatch });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/prefix-siblings/srv0 e7f8091a2b3c4d5e"' },
          });
        }
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet("prefix-siblings/srv0");
      await api.configPatch("prefix-siblings/srv01", { listen: [":80"] });
      await api.configPatch("prefix-siblings/srv0", { listen: [":443"] });

      expect(calls[2]?.ifMatch).toBe('"/config/prefix-siblings/srv0 e7f8091a2b3c4d5e"');
    });

    it("invalidates cache when a successful write returns no ETag", async () => {
      const api = await import("../api.js");
      const target = "etag-no-header-target";
      const calls: Array<{ method: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, ifMatch });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/etag-no-header-target f8091a2b3c4d5e6f"' },
          });
        }
        // Writes return 200 OK with no ETag header.
        return new Response("", { status: 200 });
      }) as any;

      // Prime cache.
      await api.configGet(target);

      // First PATCH -- should send If-Match: etag-only-on-get, response has no ETag -> cache cleared.
      await api.configPatch(target, { foo: 1 });

      // Second PATCH -- cache is empty, no If-Match should be sent.
      await api.configPatch(target, { foo: 2 });

      expect(calls).toHaveLength(3);
      expect(calls[0]?.method).toBe("GET");
      expect(calls[1]?.method).toBe("PATCH");
      expect(calls[1]?.ifMatch).toBe('"/config/etag-no-header-target f8091a2b3c4d5e6f"');
      expect(calls[2]?.method).toBe("PATCH");
      expect(calls[2]?.ifMatch).toBe(null);
    });
  });

  // Caddy builds an ETag from the DECODED config path -- `"<path> <hash>"` --
  // and then parses an If-Match back by splitting the quoted text with
  // strings.Fields and demanding exactly 2 parts. A config key holding
  // whitespace therefore produces an ETag Caddy itself cannot read: it answers
  // 400 `malformed If-Match header` to every write that echoes one, or 412 when
  // the key's last segment ENDS in whitespace (2 fields, but parts[0] names a
  // shorter, different key). Caching such a value is terminal for the path --
  // the next GET caches the identical ETag, so "re-read and retry" never
  // recovers -- which is why the client now declines to cache it at all.
  // Verified against Caddy 2.11.4 through this client: a route under a server
  // named "a b" fails every caddy_reverse_proxy `id` upsert with the 400.
  describe("ETags Caddy could not read back", () => {
    /** GET `target`, answering with `etag`, then PATCH it; returns the PATCH's If-Match. */
    async function ifMatchAfterGet(target: string, etag: string): Promise<string | null> {
      const api = await import("../api.js");
      const sent: Array<string | null> = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        sent.push(opts?.headers?.["If-Match"] ?? null);
        if (method === "GET") return new Response("{}", { status: 200, headers: { ETag: etag } });
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet(target);
      await api.configPatch(target, { foo: 1 });
      return sent[1] ?? null;
    }

    // The non-ASCII cases are spelled as the BYTES a header carries, because
    // that is what both transports hand back: fetch and node:http decode header
    // values latin1, so a UTF-8 space arrives as two or three latin1
    // characters. "ã" is U+3000, "Â" is U+0085
    // (NEL) and "Â " is U+00A0 (NBSP) -- none of which a JS \s test
    // over the undecoded string would catch.
    it.each([
      ["a space in a key", "unusable-etag-space", '"/config/apps/http/servers/a b/routes bb405bd5f39dead0"'],
      ["a tab in a key", "unusable-etag-tab", '"/config/apps/http/servers/a\tb/routes bb405bd5f39dead0"'],
      [
        "a key ending in a space (2 fields, wrong key)",
        "unusable-etag-trailing",
        '"/config/logging/logs/foo  5908b3541995c03c"',
      ],
      ["U+3000 in a key", "unusable-etag-u3000", '"/config/apps/http/servers/aãb 5908b3541995c03c"'],
      ["U+0085 in a key", "unusable-etag-nel", '"/config/apps/http/servers/aÂb 5908b3541995c03c"'],
      ["U+00A0 in a key", "unusable-etag-nbsp", '"/config/apps/http/servers/aÂ b 5908b3541995c03c"'],
      ["an unquoted value", "unusable-etag-unquoted", "/config/unusable-etag-unquoted 5908b3541995c03c"],
    ])("caches nothing for %s, so the next write carries no If-Match", async (_label, target, etag) => {
      expect(await ifMatchAfterGet(target, etag)).toBe(null);
    });

    // The other direction: a decoded non-ASCII key is NOT whitespace and must
    // keep its If-Match. "Ã " is U+00E0 (a-grave) as header bytes --
    // its second byte reads as U+00A0 undecoded, so a check that skipped the
    // UTF-8 decode would drop optimistic concurrency for ordinary keys.
    it.each([
      ["U+00E9 (e-acute)", "usable-etag-eacute", '"/config/apps/http/servers/cafÃ© 2eba8f8053559545"'],
      ["U+00E0 (a-grave)", "usable-etag-agrave", '"/config/apps/http/servers/Ã -key 2eba8f8053559545"'],
    ])("still echoes an ETag whose key holds %s", async (_label, target, etag) => {
      expect(await ifMatchAfterGet(target, etag)).toBe(etag);
    });

    it("drops an ETag already cached for the path when a later GET returns an unusable one", async () => {
      // The entry is DELETED rather than left alone: a key can be renamed under
      // the path, and echoing the value from before the rename would fail the
      // write for a second, unrelated reason.
      const api = await import("../api.js");
      const target = "etag-poison-replaces-good";
      const usable = '"/config/etag-poison-replaces-good 2eba8f8053559545"';
      const unusable = '"/config/etag-poison replaces-good 2eba8f8053559545"';
      let gets = 0;
      const sent: Array<string | null> = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        sent.push(opts?.headers?.["If-Match"] ?? null);
        if (method === "GET") {
          gets++;
          return new Response("{}", { status: 200, headers: { ETag: gets === 1 ? usable : unusable } });
        }
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet(target);
      await api.configGet(target);
      await api.configPatch(target, { foo: 1 });

      expect(sent[2]).toBe(null);
    });

    // The write side of the same gate: a PATCH / PUT re-caches the ETag its
    // response carries, and that value gets the same check a GET's does.
    it.each(["PATCH", "PUT"] as const)("does not re-cache an unusable ETag a %s answers with", async (method) => {
      const api = await import("../api.js");
      const target = `etag-unusable-on-${method.toLowerCase()}`;
      const usable = `"/config/${target} 2eba8f8053559545"`;
      const unusable = `"/config/${target} with space 2eba8f8053559545"`;
      const sent: Array<string | null> = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const m = opts?.method ?? "GET";
        sent.push(opts?.headers?.["If-Match"] ?? null);
        if (m === "GET") return new Response("{}", { status: 200, headers: { ETag: usable } });
        if (m === method) return new Response("", { status: 200, headers: { ETag: unusable } });
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet(target);
      const write = method === "PATCH" ? api.configPatch : api.configPut;
      await write(target, { foo: 1 });
      await api.configPatch(target, { foo: 2 });

      // Control: the primed ETag went out on the first write.
      expect(sent[1]).toBe(usable);
      expect(sent[2]).toBe(null);
    });
  });

  describe("412 handling", () => {
    it("returns the friendly Precondition Failed message on 412 and invalidates the cached ETag", async () => {
      // A 412 should: (a) surface a user-actionable message that names the
      // condition and tells the caller what to do, AND (b) clear the stale
      // cached ETag so the next attempt isn't doomed to repeat the failure.
      const api = await import("../api.js");
      const target = "412-target-path";
      const calls: Array<{ method: string; ifMatch: string | null }> = [];
      let patchCount = 0;
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, ifMatch });
        if (method === "GET") {
          return new Response("{}", { status: 200, headers: { ETag: '"/config/412-target-path 091a2b3c4d5e6f70"' } });
        }
        patchCount++;
        if (patchCount === 1) return new Response("precondition failed", { status: 412 });
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet(target);
      const first = await api.configPatch(target, { foo: 1 });
      expect(first.ok).toBe(false);
      expect(first.status).toBe(412);
      expect(first.error).toContain("Config has been modified");
      expect(first.error).toContain("HTTP 412");
      expect(first.error).toContain("Re-read");

      // Cache was cleared by the 412 path -- the retry should send no If-Match.
      const second = await api.configPatch(target, { foo: 2 });
      expect(second.ok).toBe(true);
      expect(calls).toHaveLength(3);
      expect(calls[2]?.method).toBe("PATCH");
      expect(calls[2]?.ifMatch).toBe(null);
    });
  });

  describe("loadConfig cache behavior", () => {
    it("clears the full ETag cache on a successful /load", async () => {
      // /load atomically replaces the full config, so every cached ETag (from
      // any prior GET) is now potentially stale. loadConfig must wipe the cache
      // wholesale, not just the entry for /load.
      const api = await import("../api.js");
      const target = "loadconfig-clears-cache-target";
      const calls: Array<{ method: string; path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        const ifMatch = opts?.headers?.["If-Match"] ?? null;
        calls.push({ method, path, ifMatch });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/loadconfig-clears-cache-target 1a2b3c4d5e6f7081"' },
          });
        }
        return new Response("", { status: 200 });
      }) as any;

      // Prime cache with a GET on an unrelated config path.
      await api.configGet(target);
      // Successful /load -- should clear everything.
      const loadRes = await api.loadConfig({ apps: {} });
      expect(loadRes.ok).toBe(true);
      // Next write at the same path -- no If-Match because cache was wiped.
      const patchRes = await api.configPatch(target, { foo: 1 });
      expect(patchRes.ok).toBe(true);

      expect(calls).toHaveLength(3);
      expect(calls[2]?.method).toBe("PATCH");
      expect(calls[2]?.path).toBe(`/config/${target}`);
      expect(calls[2]?.ifMatch).toBe(null);
    });
  });

  describe("non-JSON response body", () => {
    it("returns the raw text as data when the response body is not JSON", async () => {
      // /metrics returns Prometheus exposition (text/plain). The client must
      // fall through to data:text when JSON.parse throws, not error out.
      const api = await import("../api.js");
      const promBody = "# HELP foo a counter\n# TYPE foo counter\nfoo 1\n";
      globalThis.fetch = vi.fn(async () => new Response(promBody, { status: 200 })) as any;

      const res = await api.getMetrics();
      expect(res.ok).toBe(true);
      expect(typeof res.data).toBe("string");
      expect(res.data).toBe(promBody);
    });
  });

  // /stop used to be replayed as "a no-op against an already-stopped server".
  // The no-op is a refused connection, and the replay's answer is what the
  // caller saw: a stop that WORKED but lost its response was reported as
  // "Cannot connect -- is Caddy running?". Replayed now only when the first
  // attempt was refused, i.e. never reached Caddy.
  describe("POST /stop is not replayed", () => {
    const resetErr = () =>
      new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    const refusedErr = () =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:2019"), { code: "ECONNREFUSED" }),
      });

    it("reports a lost response once, instead of the refusal a replay would get from a stopped Caddy", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        // First the lost response; a replay would find the port closed.
        throw calls === 1 ? resetErr() : refusedErr();
      }) as any;

      const res = await api.stop();
      expect(calls).toBe(1);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("ECONNRESET");
      expect(res.error).not.toContain("ECONNREFUSED");
    });

    it("does not replay a /stop a proxy answered with a gateway status", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        return new Response("upstream down", { status: 503 });
      }) as any;

      const res = await api.stop();
      expect(res.status).toBe(503);
      expect(calls).toBe(1);
    });

    it("still retries a /stop whose first connection was refused", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls === 1) throw refusedErr();
        return new Response("", { status: 200 });
      }) as any;

      const res = await api.stop();
      expect(res.ok).toBe(true);
      expect(calls).toBe(2);
    });
  });

  describe("CADDY_LOAD_TIMEOUT", () => {
    // 55000, not 60000: the MCP SDK's client abandons a tool call at 60000 ms by
    // default and its timer starts first, so a 60 s deadline here meant the
    // outcome-unknown error for a timed-out config change was never delivered.
    it("defaults to 55000 when env unset -- below the MCP SDK's 60000 ms client timeout", async () => {
      const api = await import("../api.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi.fn(async () => new Response("", { status: 200 })) as any;

      await api.loadConfig({});
      expect(timeoutSpy).toHaveBeenCalledWith(55000);
      timeoutSpy.mockRestore();
    });

    it.each([
      "not-a-number",
      "0",
      "-100",
      "0.5",
      "0.999",
      // Not plain decimal integers. Number() read "0x10" as 16 and "1e3" as
      // 1000, and "" as 0; the parse now matches CADDY_MAX_RETRIES.
      "0x10",
      "1e3",
      "1.5",
      "+500",
      "",
      "   ",
    ])("falls back to 55000 for invalid value %p", async (invalid) => {
      process.env.CADDY_LOAD_TIMEOUT = invalid;
      const api = await import("../api.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi.fn(async () => new Response("", { status: 200 })) as any;

      await api.loadConfig({});
      expect(timeoutSpy).toHaveBeenCalledWith(55000);
      timeoutSpy.mockRestore();
    });
  });

  describe("CADDY_TIMEOUT", () => {
    it.each([
      "not-a-number",
      "0",
      "-100",
      "0.5",
      "0x10",
      "1e3",
      "1.5",
      "",
    ])("falls back to 10000 for invalid value %p", async (invalid) => {
      process.env.CADDY_TIMEOUT = invalid;
      const api = await import("../api.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as any;

      await api.configGet();
      expect(timeoutSpy).toHaveBeenCalledWith(10000);
      timeoutSpy.mockRestore();
    });

    it("does not affect /load, which keeps using CADDY_LOAD_TIMEOUT", async () => {
      process.env.CADDY_TIMEOUT = "5000";
      const api = await import("../api.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi.fn(async () => new Response("", { status: 200 })) as any;

      await api.loadConfig({});
      expect(timeoutSpy).toHaveBeenCalledWith(55000);
      timeoutSpy.mockRestore();
    });
  });

  // Both variables go through one parser, so each rule is pinned on both.
  describe("timeout parsing (CADDY_TIMEOUT and CADDY_LOAD_TIMEOUT)", () => {
    const both: Array<[string, (api: Api) => Promise<unknown>]> = [
      ["CADDY_TIMEOUT", (api) => api.configGet()],
      ["CADDY_LOAD_TIMEOUT", (api) => api.loadConfig({})],
    ];

    it.each(both)("trims surrounding whitespace from %s", async (name, call) => {
      process.env[name] = " 5000 \n";
      const api = await import("../api.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi.fn(async () => new Response("", { status: 200 })) as any;

      await call(api);
      expect(timeoutSpy).toHaveBeenCalledWith(5000);
      timeoutSpy.mockRestore();
    });

    // Past 2^31-1 ms a timer does not wait longer: Node's setTimeout fires after
    // ~1 ms, and AbortSignal.timeout(1e12) throws RangeError on Node 26.
    it.each(both)("clamps %s to the largest delay a timer honours", async (name, call) => {
      process.env[name] = "1000000000000";
      const api = await import("../api.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi.fn(async () => new Response("", { status: 200 })) as any;

      await call(api);
      expect(timeoutSpy).toHaveBeenCalledWith(2147483647);
      timeoutSpy.mockRestore();
    });

    it("keeps the largest value a timer honours as-is", async () => {
      process.env.CADDY_TIMEOUT = "2147483647";
      const api = await import("../api.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as any;

      await api.configGet();
      expect(timeoutSpy).toHaveBeenCalledWith(2147483647);
      timeoutSpy.mockRestore();
    });

    // The unix-socket transport arms its own setTimeout with the same value.
    // No socket is listening at this path, so the request fails at connect --
    // the timer only has to be armed for the assertion.
    it("hands the clamped value to the unix-socket transport's timer", async () => {
      process.env.CADDY_ADMIN_URL =
        process.platform === "win32" ? "unix:///nope" : "unix:///tmp/caddy-mcp-does-not-exist.sock";
      process.env.CADDY_TIMEOUT = "1000000000000";
      const api = await import("../api.js");
      const timerSpy = vi.spyOn(globalThis, "setTimeout");
      try {
        const res = await api.configGet();
        expect(res.ok).toBe(false);
        const delays = timerSpy.mock.calls.map((c) => c[1]);
        expect(delays).toContain(2147483647);
        expect(delays.every((d) => d === undefined || (d as number) <= 2147483647)).toBe(true);
      } finally {
        timerSpy.mockRestore();
      }
    });
  });

  // Every non-GET under /config or /id runs the SAME synchronous full reload
  // inside Caddy as POST /load -- one changeConfig, one lock, provision and
  // start the whole new config before the response goes out -- so they share
  // /load's budget. They used to sit on CADDY_TIMEOUT, which reported a slow
  // reload as a failure while Caddy carried on applying it.
  const configChanges: Array<[string, Call]> = [
    ["PATCH /config", (api) => api.configPatch("apps/http", {})],
    ["PUT /config", (api) => api.configPut("apps/http/servers/s", {})],
    ["POST /config", (api) => api.configPost("apps/http/servers/s/routes", {})],
    ["DELETE /config", (api) => api.configDelete("apps/http/servers/s")],
    ["PATCH /id", (api) => api.configByIdSet("r1", {})],
    ["PUT /id", (api) => api.configByIdSet("r1", {}, "PUT")],
    ["POST /id", (api) => api.configByIdSet("r1", {}, "POST")],
    ["DELETE /id", (api) => api.configByIdDelete("r1")],
    ["POST /load", (api) => api.loadConfig({ apps: {} })],
  ];
  // Nothing here makes Caddy reload, so nothing here can be left half-applied.
  const nonChanges: Array<[string, Call]> = [
    ["GET /config", (api) => api.configGet("apps")],
    ["GET /id", (api) => api.configByIdGet("r1")],
    ["POST /adapt", (api) => api.adapt("example.com { }")],
    ["POST /stop", (api) => api.stop()],
    ["GET /reverse_proxy/upstreams", (api) => api.getUpstreams()],
    ["GET /pki/ca/local", (api) => api.getPki()],
    ["GET /metrics", (api) => api.getMetrics()],
  ];

  describe("timeout budget by request kind", () => {
    it.each(configChanges)("%s runs on CADDY_LOAD_TIMEOUT", async (_label, call) => {
      process.env.CADDY_TIMEOUT = "5000";
      process.env.CADDY_LOAD_TIMEOUT = "45000";
      const api = await import("../api.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi.fn(async () => new Response("", { status: 200 })) as any;

      try {
        expect((await call(api)).ok).toBe(true);
        expect(timeoutSpy.mock.calls).toEqual([[45000]]);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it.each(nonChanges)("%s runs on CADDY_TIMEOUT", async (_label, call) => {
      process.env.CADDY_TIMEOUT = "5000";
      process.env.CADDY_LOAD_TIMEOUT = "45000";
      const api = await import("../api.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as any;

      try {
        expect((await call(api)).ok).toBe(true);
        expect(timeoutSpy.mock.calls).toEqual([[5000]]);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("gives a config write the 55000 default when neither variable is set", async () => {
      const api = await import("../api.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi.fn(async () => new Response("", { status: 200 })) as any;

      try {
        await api.configPatch("apps/http", {});
        await api.configGet("apps/http");
        expect(timeoutSpy.mock.calls).toEqual([[55000], [10000]]);
      } finally {
        timeoutSpy.mockRestore();
      }
    });
  });

  // A deadline that fires on a config change does not mean the change failed:
  // Caddy applies it synchronously inside the request, under its config lock,
  // and takes no request context -- so it carries on after the client hangs up.
  // A replay therefore cannot overtake the first request; it queues behind it
  // and then runs against a config the first request already changed (a 412 or
  // 404 for a change that in fact landed, a second removal at an array index),
  // and when the reload outlasts the deadline every replay times out too.
  describe("a fired timeout", () => {
    const timeoutError = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

    it.each(configChanges)("on %s is NOT retried", async (_label, call) => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        throw timeoutError();
      }) as any;

      const res = await call(api);
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(res.error).toContain("Request timed out after 55000ms");
      // The flag caddy_load / caddy_revert key on to keep their snapshot.
      expect(res.outcomeUnknown).toBe(true);
      expect(calls).toBe(1);
    });

    // A TimeoutError whose MESSAGE says neither "abort" nor "timeout" -- "The
    // operation timed out". The NAME is what classifies it (isTimeoutError);
    // classified by message alone it fell through to the generic transport
    // branch, so these writes were replayed up to 1 + CADDY_MAX_RETRIES times and
    // the caller got the bare runtime text. History: oam up to 0.17.x worded its
    // timeouts this way (observed under 0.16.2 with the old classifier). No
    // runtime the launcher serves on does now -- oam 0.18.0 and later, the floor among them, use
    // Node's wording -- so this pins the name-based rule, not any one runtime.
    describe("with a TimeoutError worded 'timed out'", () => {
      const timedOutError = () => new DOMException("The operation timed out", "TimeoutError");

      it.each<[string, Call]>([
        ["PATCH", (api) => api.configPatch("apps/http/servers/srv0", { listen: [":443"] })],
        ["DELETE of a key", (api) => api.configDelete("apps/http/servers/srv0")],
        ["POST /load", (api) => api.loadConfig({ apps: {} })],
      ])("a timed-out %s is delivered once and reports the outcome as unknown", async (_label, call) => {
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          calls++;
          throw timedOutError();
        }) as any;

        const res = await call(api);
        expect(calls).toBe(1);
        expect(res.ok).toBe(false);
        expect(res.status).toBe(0);
        expect(res.outcomeUnknown).toBe(true);
        expect(res.error).toMatch(/^Request timed out after 55000ms -- the outcome is unknown/);
        expect(res.error).not.toContain("The operation timed out");
      });

      // (The GET side of this wording is covered by "on a GET that never
      // answers" below, which runs both wordings.)

      // By name, wherever it sits in the chain -- node:http wraps a signal
      // abort in an AbortError whose cause is the TimeoutError, and a runtime
      // may word either however it likes.
      it.each([
        ["an AbortError with unrelated text", () => new DOMException("request cancelled", "AbortError")],
        [
          "a TimeoutError two causes down",
          () =>
            new Error("request failed", {
              cause: new Error("wrapped", { cause: new DOMException("deadline", "TimeoutError") }),
            }),
        ],
      ])("recognises %s as a timeout", async (_label, make) => {
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        let calls = 0;
        globalThis.fetch = vi.fn(async () => {
          calls++;
          throw make();
        }) as any;

        const res = await api.configPatch("apps/http", {});
        expect(calls).toBe(1);
        expect(res.outcomeUnknown).toBe(true);
        expect(res.error).toContain("the outcome is unknown");
      });
    });

    // Nothing is left running inside Caddy behind a read or a pure
    // transformation, so these keep the ordinary transient-failure retry.
    // /stop is the exception, and not because of the deadline: it is never
    // replayed once it may have reached Caddy (see "POST /stop is not
    // replayed").
    it.each(nonChanges.filter(([label]) => label !== "POST /stop"))("on %s is still retried", async (_label, call) => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls < 3) throw timeoutError();
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await call(api);
      expect(res.ok).toBe(true);
      expect(calls).toBe(3);
    });

    it("does not replay a /stop whose deadline fired", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        throw timeoutError();
      }) as any;

      const res = await api.stop();
      expect(res.error).toBe("Request timed out after 10000ms");
      expect(calls).toBe(1);
    });

    // Both wordings: Node's, and the "timed out" one oam used up to 0.17.x --
    // the budget is reported, never the runtime's own text.
    it.each([
      ["Node's wording", timeoutError],
      ["'timed out' wording", () => new DOMException("The operation timed out", "TimeoutError")],
    ])("on a GET that never answers reports the bare timeout after the full retry budget (%s)", async (_l, make) => {
      process.env.CADDY_MAX_RETRIES = "2";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        throw make();
      }) as any;

      const res = await api.configGet("apps");
      expect(res.status).toBe(0);
      expect(res.error).toBe("Request timed out after 10000ms");
      expect(res.outcomeUnknown).toBeUndefined();
      expect(calls).toBe(3);
    });

    // The rule is per attempt, not per call: a write that WAS retryable on its
    // first failure (a proxy's 503) stops the moment an attempt times out.
    it("stops a retry sequence at the first attempt that times out", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls === 1) return new Response("upstream down", { status: 503 });
        throw timeoutError();
      }) as any;

      const res = await api.configPatch("apps/http", {});
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(calls).toBe(2);
    });

    // Deliberately NOT invalidated on a timeout. If the timed-out change did
    // land, the path's hash moved, and an operator (or model) who re-issues the
    // write without re-reading gets Caddy's 412 instead of a second blind write.
    // Dropping the entry "to be safe" would remove exactly that guard.
    it("keeps the cached ETag across a timed-out write, so a blind re-issue still carries If-Match", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      const target = "timed-out-write-keeps-etag";
      const sent: Array<{ method: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        sent.push({ method, ifMatch: opts?.headers?.["If-Match"] ?? null });
        if (method === "GET") return new Response("{}", { status: 200, headers: { ETag: '"/config/x abc"' } });
        if (sent.filter((s) => s.method === "PATCH").length === 1) throw timeoutError();
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet(target);
      expect((await api.configPatch(target, { a: 1 })).ok).toBe(false);
      await api.configPatch(target, { a: 1 });

      expect(sent).toEqual([
        { method: "GET", ifMatch: null },
        { method: "PATCH", ifMatch: '"/config/x abc"' },
        { method: "PATCH", ifMatch: '"/config/x abc"' },
      ]);
    });
  });

  // The CADDY_TIMEOUT / CADDY_LOAD_TIMEOUT tests above assert only the value
  // handed to AbortSignal.timeout. These drive the abort itself, so the mapping
  // from a fired timeout to a legible message is pinned too.
  describe("error classification in the catch block", () => {
    it("maps a fired timeout to the friendly message carrying the effective ms", async () => {
      process.env.CADDY_TIMEOUT = "1234";
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }) as any;

      const res = await api.configGet();
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(res.error).toBe("Request timed out after 1234ms");
    });

    // The bare "Request timed out after Nms" this used to pin read as "it
    // failed", which is the one thing a timed-out config change does not say.
    // The message still leads with the budget that fired; what follows states
    // the ambiguity and the safe next step, and names no cause and no outcome.
    // Pinned whole, so rewording it is a deliberate act.
    it("reports the /load timeout budget, not the per-request one, when /load aborts", async () => {
      process.env.CADDY_TIMEOUT = "1000";
      process.env.CADDY_LOAD_TIMEOUT = "45000";
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }) as any;

      const res = await api.loadConfig({ apps: {} });
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(res.error).toBe(
        "Request timed out after 45000ms -- the outcome is unknown: Caddy may still be applying this change. " +
          "A config change blocks until Caddy finishes reloading, and a client timeout does not cancel it, so it " +
          "may have applied, may yet apply, or may not apply at all; caddy-mcp never replays a timed-out config " +
          "change. Re-read the config before retrying. If reloads on this instance legitimately take this long, " +
          "raise CADDY_LOAD_TIMEOUT, keeping it below your MCP client's request timeout (60 s by default in the " +
          "MCP SDK), or this error never reaches the client.",
      );
      expect(res.outcomeUnknown).toBe(true);
    });

    it.each<[string, Call]>([
      ["PATCH", (api) => api.configPatch("apps/http/servers/srv0", { listen: [":443"] })],
      ["DELETE at an array index", (api) => api.configDelete("apps/http/servers/srv0/routes/2")],
      ["POST under /id", (api) => api.configByIdSet("r1", {}, "POST")],
    ])("tells the operator a timed-out %s may still be applying, without claiming an outcome", async (_l, call) => {
      process.env.CADDY_TIMEOUT = "1000";
      process.env.CADDY_LOAD_TIMEOUT = "45000";
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }) as any;

      const res = await call(api);
      // The reload budget, not CADDY_TIMEOUT: a config write is a reload.
      expect(res.error).toMatch(/^Request timed out after 45000ms -- /);
      expect(res.error).toContain("the outcome is unknown");
      expect(res.error).toContain("Caddy may still be applying this change");
      expect(res.error).toContain("Re-read the config before retrying");
    });

    it("keeps the bare message for a request that changes nothing", async () => {
      // No hint on a read: nothing is left half-applied behind it, and "re-read
      // the config" would be advice about a change nobody made.
      process.env.CADDY_TIMEOUT = "1234";
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }) as any;

      for (const call of [() => api.adapt("example.com { }"), () => api.stop(), () => api.getMetrics()]) {
        expect((await call()).error).toBe("Request timed out after 1234ms");
      }
    });

    it("surfaces an unrecognized transport error verbatim", async () => {
      // Neither connection-refused nor abort -- the catch-all branch decides
      // whether an unexpected failure is legible or swallowed.
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => {
        throw new Error("socket hang up");
      }) as any;

      const res = await api.configGet();
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(res.error).toBe("socket hang up");
    });

    // outcomeUnknown marks this client's own deadline firing on a config change
    // and nothing else -- it is not a synonym for status 0. Other transport
    // failures keep the plain shape they always had.
    it.each([
      [
        "a reset",
        () =>
          new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }),
      ],
      ["an unrecognized transport error", () => new Error("socket hang up")],
      // node:http's shape for a response dropped mid-body. "aborted" used to
      // match a text fallback for "abort" and be reported as a deadline.
      ["a response cut off mid-body", () => Object.assign(new Error("aborted"), { code: "ECONNRESET" })],
    ])("does not set outcomeUnknown for %s on a config change", async (_label, make) => {
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => {
        throw make();
      }) as any;

      const res = await api.loadConfig({ apps: {} });
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(res.outcomeUnknown).toBeUndefined();
    });

    // undici's headersTimeout (300 s by default) rejects with the same "fetch
    // failed" text as a refused connection. Shape measured on Node 26.13.1:
    // TypeError "fetch failed", cause HeadersTimeoutError, code
    // UND_ERR_HEADERS_TIMEOUT. With CADDY_LOAD_TIMEOUT above 300000 it fires
    // first on a slow reload, which was reported unreachable and replayed.
    const headersTimeout = () =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("Headers Timeout Error"), {
          name: "HeadersTimeoutError",
          code: "UND_ERR_HEADERS_TIMEOUT",
        }),
      });

    it("treats fetch's own headers timeout on a config change as outcome-unknown and never replays it", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      process.env.CADDY_LOAD_TIMEOUT = "400000";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        throw headersTimeout();
      }) as any;

      const res = await api.loadConfig({ apps: {} });
      expect(calls).toBe(1);
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(res.outcomeUnknown).toBe(true);
      expect(res.error).toMatch(
        /^Request timed out waiting for response headers .*400000ms\) -- the outcome is unknown/,
      );
      expect(res.error).not.toContain("Cannot connect");
    });

    it("reports fetch's own headers timeout on a read as a timeout, not as unreachable", async () => {
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => {
        throw headersTimeout();
      }) as any;

      const res = await api.configGet();
      expect(res.outcomeUnknown).toBeUndefined();
      expect(res.error).toMatch(/^Request timed out waiting for response headers /);
    });

    it("stringifies a non-Error throw", async () => {
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => {
        throw "bare string failure";
      }) as any;

      const res = await api.configGet();
      expect(res.error).toBe("bare string failure");
    });

    // "fetch failed" covers a refused port, a reset, a DNS miss and a TLS
    // rejection alike; the connect message carries the underlying cause so
    // "is Caddy running?" is not the only clue. The prefix is unchanged.
    describe("the cause behind 'Cannot connect'", () => {
      const PREFIX = "Cannot connect to Caddy admin API at http://localhost:2019 — is Caddy running?";
      const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

      it.each([
        ["a reset", coded("ECONNRESET", "read ECONNRESET"), "read ECONNRESET"],
        ["a DNS miss", coded("ENOTFOUND", "getaddrinfo ENOTFOUND caddy.local"), "getaddrinfo ENOTFOUND caddy.local"],
        // A TLS error's message does not name its code, so the code is prefixed.
        [
          "a TLS rejection",
          coded("DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate"),
          "DEPTH_ZERO_SELF_SIGNED_CERT: self-signed certificate",
        ],
        // undici's own socket error, one level further down.
        [
          "undici's closed-socket error",
          new Error("wrapped", { cause: coded("UND_ERR_SOCKET", "other side closed") }),
          "UND_ERR_SOCKET: other side closed",
        ],
        // No code anywhere: the innermost message below fetch's own.
        ["an uncoded cause", new Error("unexpected redirect"), "unexpected redirect"],
        [
          "a dual-stack refusal",
          new AggregateError([
            coded("ECONNREFUSED", "connect ECONNREFUSED ::1:2019"),
            coded("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:2019"),
          ]),
          "connect ECONNREFUSED ::1:2019; connect ECONNREFUSED 127.0.0.1:2019",
        ],
      ])("appends %s", async (_label, cause, described) => {
        const api = await import("../api.js");
        globalThis.fetch = vi.fn(async () => {
          throw new TypeError("fetch failed", { cause });
        }) as any;

        const res = await api.configGet();
        expect(res.status).toBe(0);
        expect(res.error).toBe(`${PREFIX} (cause: ${described})`);
      });

      it("adds nothing when fetch gives no cause", async () => {
        const api = await import("../api.js");
        globalThis.fetch = vi.fn(async () => {
          throw new TypeError("fetch failed");
        }) as any;

        expect((await api.configGet()).error).toBe(PREFIX);
      });
    });
  });

  describe("base URL normalization", () => {
    it.each([
      "http://caddy.local:2019/",
      "http://caddy.local:2019///",
    ])("strips trailing slashes from CADDY_ADMIN_URL=%p", async (url) => {
      // A trailing slash in the env var would otherwise produce "//config/".
      process.env.CADDY_ADMIN_URL = url;
      const api = await import("../api.js");
      let calledUrl = "";
      globalThis.fetch = vi.fn(async (u: any) => {
        calledUrl = u.toString();
        return new Response("{}", { status: 200 });
      }) as any;

      await api.configGet();
      expect(calledUrl).toBe("http://caddy.local:2019/config/");
    });

    // Untrimmed, the space sat after the slashes and defeated the strip; real
    // fetch then rejected the URL and the failure came back as status 0, retried.
    it.each([
      "http://caddy.local:2019/ ",
      " http://caddy.local:2019\n",
    ])("trims whitespace before stripping, for CADDY_ADMIN_URL=%p", async (url) => {
      process.env.CADDY_ADMIN_URL = url;
      const api = await import("../api.js");
      let calledUrl = "";
      globalThis.fetch = vi.fn(async (u: any) => {
        calledUrl = u.toString();
        return new Response("{}", { status: 200 });
      }) as any;

      await api.configGet();
      expect(calledUrl).toBe("http://caddy.local:2019/config/");
    });
  });

  // A path prefix in CADDY_ADMIN_URL is PRESERVED on the wire -- intended, so
  // an admin endpoint behind a path-prefixed reverse proxy is reachable. The
  // only thing pinned before was the connect-error message (tools.test.ts),
  // which strips to the origin; the request URL itself was unpinned, so the
  // prefix could have been dropped without a single test going red.
  describe("path-prefixed CADDY_ADMIN_URL", () => {
    async function captureUrl(call: (a: typeof import("../api.js")) => Promise<unknown>) {
      const api = await import("../api.js");
      let raw = "";
      globalThis.fetch = vi.fn(async (url: any) => {
        raw = String(url);
        return new Response("{}", { status: 200 });
      }) as any;
      await call(api);
      return raw;
    }

    it("prepends the prefix to the request path", async () => {
      process.env.CADDY_ADMIN_URL = "http://caddy.local:2019/caddy-admin";
      const raw = await captureUrl((a) => a.configGet("apps"));
      expect(raw).toBe("http://caddy.local:2019/caddy-admin/config/apps");
    });

    it("strips a trailing slash from the prefix rather than doubling it", async () => {
      process.env.CADDY_ADMIN_URL = "http://caddy.local:2019/caddy-admin/";
      const raw = await captureUrl((a) => a.configGet("apps"));
      expect(raw).toBe("http://caddy.local:2019/caddy-admin/config/apps");
    });

    it("sends the bare origin as Origin, without the prefix", async () => {
      // Caddy's admin allowlist compares scheme+host+port; an Origin carrying a
      // path is not an origin and would never match.
      process.env.CADDY_ADMIN_URL = "http://caddy.local:2019/caddy-admin";
      const api = await import("../api.js");
      let headers: any = {};
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        headers = opts.headers;
        return new Response("{}", { status: 200 });
      }) as any;

      await api.configGet("apps");
      expect(headers.Origin).toBe("http://caddy.local:2019");
    });

    it("keys the retry policy on the prefix-free path", async () => {
      // POST /config/<path> is non-idempotent and must not retry. The policy
      // reads the path the exported helpers build, which never carries the
      // prefix -- if the prefix ever leaked into it, the startsWith("/config/")
      // check would miss and a failed append would be replayed.
      //
      // 503, not 500: a 500 is never retried for any method, so it would pass
      // whatever path the policy saw. A gateway status is retried unless the
      // path rule stops it -- the GET at the end shows that under this prefix.
      process.env.CADDY_ADMIN_URL = "http://caddy.local:2019/caddy-admin";
      process.env.CADDY_MAX_RETRIES = "1";
      const api = await import("../api.js");
      const methods: string[] = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        methods.push(opts?.method ?? "GET");
        return new Response("boom", { status: 503 });
      }) as any;

      const res = await api.configPost("apps/http/servers/srv0/routes", {});
      expect(res.ok).toBe(false);
      expect(res.status).toBe(503);
      expect(methods).toEqual(["POST"]);

      await api.configGet("apps/http/servers/srv0/routes");
      expect(methods).toEqual(["POST", "GET", "GET"]);
    });

    it("reports only the origin when the connection fails under a prefix", async () => {
      process.env.CADDY_ADMIN_URL = "http://caddy.local:2019/caddy-admin";
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => {
        throw new TypeError("fetch failed");
      }) as any;

      const res = await api.configGet("apps");
      expect(res.error).toContain("http://caddy.local:2019");
      expect(res.error).not.toContain("/caddy-admin");
    });

    it("lets a query string in CADDY_ADMIN_URL swallow the request path", async () => {
      // Characterization, not an endorsement: a query in the base URL is
      // operator error (no legitimate admin base URL carries one), and it
      // corrupts every request -- the path lands inside the query. Pinned so
      // that stripping it later is a deliberate change rather than a silent
      // one. The surface that mattered is already handled: the connect-error
      // message reports the origin only, so the token does not leak (see
      // tools.test.ts).
      process.env.CADDY_ADMIN_URL = "http://caddy.local:2019/some/path?token=secret";
      const url = new URL(await captureUrl((a) => a.configGet("apps")));
      expect(url.pathname).toBe("/some/path");
      expect(url.search).toBe("?token=secret/config/apps");
    });
  });

  describe("ETag cache bounds", () => {
    it("evicts the oldest entry once the cache exceeds 256 paths", async () => {
      // An agent walking a large config issues hundreds of distinct GETs in one
      // session, so the eviction fires in practice. A bug here either evicts a
      // live entry (spurious 412) or keeps a stale one (lost If-Match).
      const api = await import("../api.js");
      const calls: Array<{ path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        calls.push({ path, ifMatch: opts?.headers?.["If-Match"] ?? null });
        if (method === "GET") {
          return new Response("{}", { status: 200, headers: { ETag: `"${path} 0badc0de0badc0de"` } });
        }
        return new Response("", { status: 200 });
      }) as any;

      // 257 distinct sibling paths -- one more than MAX_ETAG_CACHE. Siblings so
      // no ancestor/descendant invalidation fires between them.
      for (let i = 0; i < 257; i++) {
        await api.configGet(`evict-probe/p${i}`);
      }
      calls.length = 0;

      await api.configPatch("evict-probe/p0", { x: 1 });
      await api.configPatch("evict-probe/p256", { x: 1 });

      // Oldest was dropped; newest survived.
      expect(calls[0]?.ifMatch).toBe(null);
      expect(calls[1]?.ifMatch).toBe('"/config/evict-probe/p256 0badc0de0badc0de"');
    });

    // Re-reading a path moves it to the back of the eviction order. A Map keeps
    // a re-set key at its FIRST position, so before the delete-then-set the
    // path an agent keeps re-reading was the next one evicted.
    it("moves a re-read path to the back of the eviction order", async () => {
      const api = await import("../api.js");
      const calls: Array<{ path: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        calls.push({ path, ifMatch: opts?.headers?.["If-Match"] ?? null });
        if (method === "GET") {
          return new Response("{}", { status: 200, headers: { ETag: `"${path} 0badc0de0badc0de"` } });
        }
        return new Response("", { status: 200 });
      }) as any;

      for (let i = 0; i < 256; i++) await api.configGet(`lru-probe/p${i}`);
      // Refresh p0, then add one more: p1 is now the oldest and goes, p0 stays.
      await api.configGet("lru-probe/p0");
      await api.configGet("lru-probe/p256");
      calls.length = 0;

      await api.configPatch("lru-probe/p0", { x: 1 });
      await api.configPatch("lru-probe/p1", { x: 1 });

      expect(calls[0]?.ifMatch).toBe('"/config/lru-probe/p0 0badc0de0badc0de"');
      expect(calls[1]?.ifMatch).toBe(null);
    });
  });

  describe("loadConfig failure does not touch the cache", () => {
    it("keeps cached ETags when /load fails", async () => {
      // loadConfig clears the whole cache on success. If that guard were ever
      // dropped, a FAILED load would silently wipe optimistic-concurrency
      // protection and the next write would go out with no If-Match -- a lost
      // update with no error surfaced anywhere.
      const api = await import("../api.js");
      const target = "load-failure-keeps-cache";
      const calls: Array<{ method: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        calls.push({ method, ifMatch: opts?.headers?.["If-Match"] ?? null });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/load-failure-keeps-cache 2b3c4d5e6f708192"' },
          });
        }
        if (String(url).endsWith("/load")) {
          return new Response("config invalid", { status: 400 });
        }
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet(target);
      const loadRes = await api.loadConfig({ apps: {} });
      expect(loadRes.ok).toBe(false);

      await api.configPatch(target, { foo: 1 });
      expect(calls[2]?.method).toBe("PATCH");
      expect(calls[2]?.ifMatch).toBe('"/config/load-failure-keeps-cache 2b3c4d5e6f708192"');
    });
  });

  // Caddy writes a Caddyfile load's adapter warnings to the response BEFORE it
  // runs the load, which commits the status at 200; a load that then fails has
  // its error object appended to a body that already went out as a success.
  // The fixtures below are the bytes Caddy 2.11.4 sent, captured live, trailing
  // newline included -- hand-simplified bodies are how this client came to
  // report a failed load as a success in the first place.
  describe("the body of a /load response", () => {
    const WARNING = {
      file: "Caddyfile",
      line: 2,
      message: "Caddyfile input is not formatted; run 'caddy fmt --overwrite' to fix inconsistencies",
    };
    const WARNINGS_JSON = JSON.stringify([WARNING]);
    const ERROR_JSON =
      '{"error":"loading config: loading new config: loading http app module: provision http: getting tls app: ' +
      "loading tls app module: provision tls: loading certificates: open C:/nonexistent-caddy-mcp/cert.pem: " +
      'The system cannot find the path specified."}';
    /** 200 OK, text/plain: warnings, then the error object, then json.Encoder's newline. */
    const FAILED_BEHIND_A_200 = `${WARNINGS_JSON}${ERROR_JSON}\n`;
    const caddyfile = 'example.test {\n  respond "hi"\n}\n';

    /** Answer every POST /load with one canned response, and count the sends. */
    function answerLoadWith(body: string, status = 200) {
      const sends: string[] = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        sends.push(`${opts?.method ?? "GET"} ${new URL(String(url)).pathname}`);
        return new Response(body, { status });
      }) as any;
      return sends;
    }

    it("reports a load that failed behind a 200 as a failure, with Caddy's error and the warnings", async () => {
      const api = await import("../api.js");
      answerLoadWith(FAILED_BEHIND_A_200);

      const res = await api.loadConfig(caddyfile, "text/caddyfile");

      expect(res.ok).toBe(false);
      // Caddy's error object, byte for byte, leads the message.
      expect(res.error?.startsWith(ERROR_JSON)).toBe(true);
      // The warnings are kept, structured, not folded away or dropped.
      expect(res.warnings).toEqual([WARNING]);
      expect(res.data).toBeUndefined();
    });

    it("keeps the 200 Caddy sent and says so, rather than reporting a status it never sent", async () => {
      const api = await import("../api.js");
      answerLoadWith(FAILED_BEHIND_A_200);

      const res = await api.loadConfig(caddyfile, "text/caddyfile");

      expect(res.status).toBe(200);
      expect(res.error).toContain("Caddy answered HTTP 200");
      expect(res.error).toContain("load error");
    });

    it("sends a load that failed behind a 200 once, whatever the retry budget", async () => {
      process.env.CADDY_MAX_RETRIES = "5";
      const api = await import("../api.js");
      const sends = answerLoadWith(FAILED_BEHIND_A_200);

      const res = await api.loadConfig(caddyfile, "text/caddyfile");

      expect(res.ok).toBe(false);
      expect(sends).toEqual(["POST /load"]);
    });

    it("keeps cached ETags when the load failed behind a 200, as it does for a 400", async () => {
      // The 200 used to read as a success and wipe the whole cache, so the next
      // write went out with no If-Match against a config that had not changed.
      const api = await import("../api.js");
      const target = "load-failed-behind-200-keeps-cache";
      const calls: Array<{ method: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        calls.push({ method, ifMatch: opts?.headers?.["If-Match"] ?? null });
        if (method === "GET")
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/load-failed-behind-200-keeps-cache 3c4d5e6f708192a3"' },
          });
        if (String(url).endsWith("/load")) return new Response(FAILED_BEHIND_A_200, { status: 200 });
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet(target);
      expect((await api.loadConfig(caddyfile, "text/caddyfile")).ok).toBe(false);
      await api.configPatch(target, { foo: 1 });

      expect(calls[2]?.method).toBe("PATCH");
      expect(calls[2]?.ifMatch).toBe('"/config/load-failed-behind-200-keeps-cache 3c4d5e6f708192a3"');
    });

    it("keeps a load that applied with warnings a success, and surfaces the warnings", async () => {
      const api = await import("../api.js");
      // Exactly what 2.11.4 sends: json.Marshal output, no trailing newline.
      answerLoadWith(WARNINGS_JSON);

      const res = await api.loadConfig(caddyfile, "text/caddyfile");

      expect(res.ok).toBe(true);
      expect(res.status).toBe(200);
      expect(res.error).toBeUndefined();
      expect(res.warnings).toEqual([WARNING]);
      // Not ALSO left in `data`, where formatResult would print them twice.
      expect(res.data).toBeUndefined();
    });

    it("still clears the ETag cache after a load that applied with warnings", async () => {
      const api = await import("../api.js");
      const target = "load-with-warnings-clears-cache";
      const calls: Array<{ method: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        calls.push({ method, ifMatch: opts?.headers?.["If-Match"] ?? null });
        if (method === "GET")
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/load-with-warnings-clears-cache 4d5e6f708192a3b4"' },
          });
        if (String(url).endsWith("/load")) return new Response(WARNINGS_JSON, { status: 200 });
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet(target);
      expect((await api.loadConfig(caddyfile, "text/caddyfile")).ok).toBe(true);
      await api.configPatch(target, { foo: 1 });

      expect(calls[2]?.ifMatch).toBe(null);
    });

    it("leaves a plain successful load -- 200, empty body -- exactly as it was", async () => {
      const api = await import("../api.js");
      answerLoadWith("");

      const res = await api.loadConfig({ apps: {} });

      expect(res).toEqual({ ok: true, status: 200, etag: undefined });
    });

    it("leaves an ordinary 400 load failure exactly as it was: Caddy's body, verbatim", async () => {
      const api = await import("../api.js");
      answerLoadWith(`${ERROR_JSON}\n`, 400);

      const res = await api.loadConfig({ apps: {} });

      expect(res).toEqual({ ok: false, status: 400, error: `${ERROR_JSON}\n` });
    });

    // caddyserver/caddy#7267 (released in v2.11.6): the failure becomes a
    // real 400 whose one JSON object carries both parts. Read from the PR's
    // diff, never run. A non-2xx needs no special handling -- the body comes
    // through verbatim -- so this pins that both parts stay visible.
    it("passes the post-#7267 failure shape through with the error and the warnings both visible", async () => {
      const api = await import("../api.js");
      const body = `{"error":"loading config: loading new config: provision tls: open cert.pem: no such file or directory","warnings":${WARNINGS_JSON}}\n`;
      answerLoadWith(body, 400);

      const res = await api.loadConfig(caddyfile, "text/caddyfile");

      expect(res.ok).toBe(false);
      expect(res.status).toBe(400);
      expect(res.error).toBe(body);
      expect(res.error).toContain("open cert.pem: no such file or directory");
      expect(res.error).toContain("Caddyfile input is not formatted");
    });

    it("reads the post-#7267 success shape, an object holding only the warnings", async () => {
      const api = await import("../api.js");
      answerLoadWith(`{"warnings":${WARNINGS_JSON}}\n`);

      const res = await api.loadConfig(caddyfile, "text/caddyfile");

      expect(res.ok).toBe(true);
      expect(res.warnings).toEqual([WARNING]);
      expect(res.data).toBeUndefined();
    });

    it("shows a success object that carries more than warnings whole, instead of trimming it", async () => {
      const api = await import("../api.js");
      answerLoadWith(`{"warnings":${WARNINGS_JSON},"reloaded":true}`);

      const res = await api.loadConfig(caddyfile, "text/caddyfile");

      expect(res.ok).toBe(true);
      expect(res.warnings).toBeUndefined();
      expect(res.data).toEqual({ warnings: [WARNING], reloaded: true });
    });

    // The split is on the JSON boundary, found by tracking string state. A
    // warning's message is free text -- it can quote the operator's own config,
    // brackets, braces and escaped quotes included.
    it("is not fooled by an error-shaped string INSIDE a warning of a load that applied", async () => {
      const api = await import("../api.js");
      const tricky = [{ file: "Caddyfile", line: 3, message: 'odd value ]{"error":"not real"} and a \\"quote\\" ]' }];
      answerLoadWith(JSON.stringify(tricky));

      const res = await api.loadConfig(caddyfile, "text/caddyfile");

      expect(res.ok).toBe(true);
      expect(res.warnings).toEqual(tricky);
    });

    it("finds the real trailing error past a warning whose message is full of brackets", async () => {
      const api = await import("../api.js");
      const tricky = [{ file: "Caddyfile", line: 3, message: 'odd value ]{"error":"not real"} [[[ {{{ \\" ]' }];
      answerLoadWith(`${JSON.stringify(tricky)}${ERROR_JSON}\n`);

      const res = await api.loadConfig(caddyfile, "text/caddyfile");

      expect(res.ok).toBe(false);
      expect(res.error?.startsWith(ERROR_JSON)).toBe(true);
      expect(res.warnings).toEqual(tricky);
    });

    // None of these is a shape Caddy sends. Each falls back to what this client
    // always did with a 2xx -- parsed JSON if it parses, the raw text if not --
    // because overriding a 200 on a guess is the failure mode in reverse.
    it.each([
      ["a warnings array followed by text that is not JSON", `${WARNINGS_JSON} load complete`],
      ["a warnings array followed by an object with no error", `${WARNINGS_JSON}{"result":"ok"}`],
      ["a warnings array followed by an error that is not a string", `${WARNINGS_JSON}{"error":42}`],
      ["a warnings array followed by a second array", `${WARNINGS_JSON}[1,2]`],
      ["an array that never closes", '[{"file":"Caddyfile"'],
      ["a bracket-balanced array that is not JSON", "[not json]"],
      ["plain text", "load complete"],
    ])("falls back to the old behaviour for %s", async (_label, body) => {
      const api = await import("../api.js");
      answerLoadWith(body);

      const res = await api.loadConfig(caddyfile, "text/caddyfile");

      expect(res.ok).toBe(true);
      expect(res.status).toBe(200);
      expect(res.warnings).toBeUndefined();
      expect(res.data).toBe(body);
    });

    it("applies only to /load: the same body from another endpoint is returned as before", async () => {
      const api = await import("../api.js");
      answerLoadWith(FAILED_BEHIND_A_200);

      const res = await api.getMetrics();

      expect(res.ok).toBe(true);
      expect(res.warnings).toBeUndefined();
      expect(res.data).toBe(FAILED_BEHIND_A_200);
    });

    // The settle wait (see settleAdminRestart) runs after ANY answered config
    // change, not only a 2xx: a load that fails while provisioning has already
    // restarted Caddy's admin endpoint before it answers -- and a load that
    // failed behind a 200 is exactly that case. Real sockets: the wait only
    // exists when fetch holds a keep-alive connection, and this server never
    // closes one, so every settle waits out the whole cap. The cap is raised
    // to 1000 ms so "waited" (>= 990) and "did not wait" (< 750, the read and
    // the redirect) sit far apart on a loaded machine.
    it("runs the settle wait after any answered config change, but not after a read or a redirect", async () => {
      const { createServer } = await import("node:http");
      let loadBody = "";
      const server = createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          if (req.url?.includes("//")) {
            res.writeHead(301, { Location: "/config/apps/", "Content-Length": 0 });
            res.end();
            return;
          }
          const status = req.method === "PATCH" ? 500 : 200;
          const body = req.method === "GET" ? "{}" : req.method === "PATCH" ? '{"error":"loading config"}' : loadBody;
          res.writeHead(status, { "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(body) });
          res.end(body);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as import("node:net").AddressInfo;
      process.env.CADDY_ADMIN_URL = `http://127.0.0.1:${port}`;
      try {
        const api = await import("../api.js");
        api.__testing.setSettleCapMs(1000);
        const timed = async <T>(call: () => Promise<T>): Promise<[T, number]> => {
          const started = performance.now();
          const result = await call();
          return [result, performance.now() - started];
        };
        // A read first, so fetch is holding a keep-alive socket to this origin.
        const [read, readMs] = await timed(() => api.configGet("apps"));

        loadBody = FAILED_BEHIND_A_200;
        const [failed, failedMs] = await timed(() => api.loadConfig(caddyfile, "text/caddyfile"));
        loadBody = WARNINGS_JSON;
        const [applied, appliedMs] = await timed(() => api.loadConfig(caddyfile, "text/caddyfile"));
        const [rejected, rejectedMs] = await timed(() => api.configPatch("apps/http", {}));
        const [redirected, redirectedMs] = await timed(() => api.configPatch("apps//", {}));

        expect(read.ok).toBe(true);
        expect(failed.ok).toBe(false);
        expect(applied.ok).toBe(true);
        expect(rejected.status).toBe(500);
        expect(redirected.status).toBe(301);
        expect(failedMs).toBeGreaterThanOrEqual(990);
        expect(appliedMs).toBeGreaterThanOrEqual(990);
        expect(rejectedMs).toBeGreaterThanOrEqual(990);
        expect(readMs).toBeLessThan(750);
        expect(redirectedMs).toBeLessThan(750);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  // The URL path IS the entire behavior of these thin wrappers. Handler tests
  // mock the api module wholesale and the traversal tests return before
  // fetching, so without these a typo'd endpoint passes the whole suite.
  describe("endpoint URL composition", () => {
    async function capture(call: (api: typeof import("../api.js")) => Promise<unknown>) {
      const api = await import("../api.js");
      let pathname = "";
      let method = "";
      let contentType: string | undefined;
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        pathname = new URL(String(url)).pathname;
        method = opts?.method ?? "GET";
        contentType = opts?.headers?.["Content-Type"];
        return new Response("{}", { status: 200 });
      }) as any;
      await call(api);
      return { pathname, method, contentType };
    }

    it("getUpstreams reads /reverse_proxy/upstreams", async () => {
      const { pathname, method } = await capture((a) => a.getUpstreams());
      expect(pathname).toBe("/reverse_proxy/upstreams");
      expect(method).toBe("GET");
    });

    it("getMetrics reads /metrics", async () => {
      expect((await capture((a) => a.getMetrics())).pathname).toBe("/metrics");
    });

    it("stop POSTs /stop", async () => {
      const { pathname, method } = await capture((a) => a.stop());
      expect(pathname).toBe("/stop");
      expect(method).toBe("POST");
    });

    it("getPki reads /pki/ca/<ca>, defaulting the CA to 'local'", async () => {
      expect((await capture((a) => a.getPki())).pathname).toBe("/pki/ca/local");
      expect((await capture((a) => a.getPki("internal"))).pathname).toBe("/pki/ca/internal");
    });

    it("getPkiCertificates appends /certificates to the CA path", async () => {
      // Segment order matters -- swapping it still returns 200 against a mock.
      expect((await capture((a) => a.getPkiCertificates())).pathname).toBe("/pki/ca/local/certificates");
      expect((await capture((a) => a.getPkiCertificates("internal"))).pathname).toBe("/pki/ca/internal/certificates");
    });

    it("adapt POSTs /adapt with a text/<adapter> content type", async () => {
      const { pathname, method, contentType } = await capture((a) => a.adapt("example.com { }", "nginx"));
      expect(pathname).toBe("/adapt");
      expect(method).toBe("POST");
      expect(contentType).toBe("text/nginx");
    });

    it("adapt defaults the adapter to caddyfile", async () => {
      expect((await capture((a) => a.adapt("example.com { }"))).contentType).toBe("text/caddyfile");
    });

    it("loadConfig POSTs /load", async () => {
      const { pathname, method } = await capture((a) => a.loadConfig({ apps: {} }));
      expect(pathname).toBe("/load");
      expect(method).toBe("POST");
    });

    it("configById* compose /id/<id> and /id/<id>/<subpath>", async () => {
      expect((await capture((a) => a.configByIdGet("my-route"))).pathname).toBe("/id/my-route");
      expect((await capture((a) => a.configByIdGet("my-route", "handle"))).pathname).toBe("/id/my-route/handle");
      const set = await capture((a) => a.configByIdSet("my-route", {}, "PUT", "terminal"));
      expect(set.pathname).toBe("/id/my-route/terminal");
      expect(set.method).toBe("PUT");
      const del = await capture((a) => a.configByIdDelete("my-route", "handle"));
      expect(del.pathname).toBe("/id/my-route/handle");
      expect(del.method).toBe("DELETE");
    });
  });

  describe("traversal rejection on the write-side subpaths", () => {
    it.each([
      ["configByIdSet", (a: typeof import("../api.js")) => a.configByIdSet("my-route", {}, "PATCH", "../../load")],
      ["configByIdDelete", (a: typeof import("../api.js")) => a.configByIdDelete("my-route", "../../stop")],
    ])("rejects .. in the %s subpath without hitting fetch", async (_name, call) => {
      // configByIdGet's subpath is already covered; these are the write and
      // delete paths, where an escape matters more than on a read.
      const api = await import("../api.js");
      let called = 0;
      globalThis.fetch = vi.fn(async () => {
        called++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await call(api);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("'..'");
      expect(called).toBe(0);
    });
  });

  // Config keys are arbitrary strings, but they are interpolated into a URL.
  // Before segment-encoding, a "#" or "?" in a key silently truncated the
  // request path at the client: caddy_config_delete on
  // "apps/http/servers/prod#1" sent DELETE /config/apps/http/servers/prod --
  // it deleted the PARENT server and reported success. Nothing in the schema
  // stops that either; config_get/set/delete take a bare string.
  describe("config path percent-encoding", () => {
    async function captureUrl(call: (a: typeof import("../api.js")) => Promise<unknown>) {
      const api = await import("../api.js");
      let raw = "";
      globalThis.fetch = vi.fn(async (url: any) => {
        raw = String(url);
        return new Response("{}", { status: 200 });
      }) as any;
      await call(api);
      return new URL(raw);
    }

    const hashKeyVerbs: Array<[string, (a: typeof import("../api.js")) => Promise<unknown>]> = [
      ["configGet", (a) => a.configGet("apps/http/servers/prod#1")],
      ["configPost", (a) => a.configPost("apps/http/servers/prod#1", {})],
      ["configPut", (a) => a.configPut("apps/http/servers/prod#1", {})],
      ["configPatch", (a) => a.configPatch("apps/http/servers/prod#1", {})],
      ["configDelete", (a) => a.configDelete("apps/http/servers/prod#1")],
    ];

    it.each(hashKeyVerbs)("%s keeps a '#' key in the path instead of addressing its parent", async (_name, call) => {
      const url = await captureUrl(call);
      expect(url.pathname).toBe("/config/apps/http/servers/prod%231");
      // The tell for the old bug: the remainder ended up here, not on the wire.
      expect(url.hash).toBe("");
    });

    it("encodes '?' so a key cannot open a query string", async () => {
      const url = await captureUrl((a) => a.configGet("apps/http/servers/a?b"));
      expect(url.pathname).toBe("/config/apps/http/servers/a%3Fb");
      expect(url.search).toBe("");
    });

    it("keeps '/' as the segment separator", async () => {
      // Whole-string encodeURIComponent would send %2F here and address one
      // top-level key whose name contains slashes.
      const url = await captureUrl((a) => a.configGet("apps/http/servers/srv0"));
      expect(url.pathname).toBe("/config/apps/http/servers/srv0");
    });

    it("still produces exactly /config/ for the root path", async () => {
      const url = await captureUrl((a) => a.configGet(""));
      expect(url.pathname).toBe("/config/");
    });

    // Caddy's bulk-append spelling: `POST .../routes/...` with an ARRAY body
    // spreads the elements into the array in one request, all or nothing
    // (admin.go:1196-1199 and 1232-1237 at v2.11.4). It has to survive this
    // client untouched -- rejectTraversal matches only a whole ".." segment and
    // encodeURIComponent("...") is "..." -- and it must never be replayed,
    // because a POST under /config appends.
    it("passes a trailing '...' through verbatim, with the array body, and never replays it", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      const sent: Array<{ method: string; pathname: string; body: unknown }> = [];
      globalThis.fetch = vi.fn(async (url: any, opts: any) => {
        sent.push({ method: opts.method, pathname: new URL(String(url)).pathname, body: opts.body });
        return new Response("upstream down", { status: 503 });
      }) as any;

      const res = await api.configPost("apps/http/servers/srv0/routes/...", [{}]);
      expect(res.ok).toBe(false);
      expect(sent).toEqual([{ method: "POST", pathname: "/config/apps/http/servers/srv0/routes/...", body: "[{}]" }]);
    });

    it("leaves unreserved characters alone, including '..' inside a segment", async () => {
      const url = await captureUrl((a) => a.configGet("apps/http/servers/my..name"));
      expect(url.pathname).toBe("/config/apps/http/servers/my..name");
    });

    it("rejects '..' before encoding, and escapes a pre-encoded '%2e%2e' rather than decoding it", async () => {
      // Order is load-bearing. rejectTraversal runs on the DECODED path, so a
      // literal ".." never reaches fetch; and because encoding comes after,
      // caller-supplied "%2e%2e" is escaped to %252e%252e -- Caddy decodes that
      // back to the literal text "%2e%2e", never to a real ".." segment.
      const api = await import("../api.js");
      let called = 0;
      let raw = "";
      globalThis.fetch = vi.fn(async (url: any) => {
        called++;
        raw = String(url);
        return new Response("{}", { status: 200 });
      }) as any;

      const rejected = await api.configGet("apps/../stop");
      expect(rejected.ok).toBe(false);
      expect(called).toBe(0);

      await api.configGet("apps/%2e%2e/stop");
      expect(new URL(raw).pathname).toBe("/config/apps/%252e%252e/stop");
    });

    it("encodes both the id and the subpath of an /id/ path", async () => {
      expect((await captureUrl((a) => a.configByIdGet("route#1"))).pathname).toBe("/id/route%231");
      expect((await captureUrl((a) => a.configByIdGet("route#1", "handle?x"))).pathname).toBe(
        "/id/route%231/handle%3Fx",
      );
      expect((await captureUrl((a) => a.configByIdSet("route#1", {}, "PATCH", "handle?x"))).pathname).toBe(
        "/id/route%231/handle%3Fx",
      );
      expect((await captureUrl((a) => a.configByIdDelete("route#1", "handle?x"))).pathname).toBe(
        "/id/route%231/handle%3Fx",
      );
    });

    it("encodes the CA id on both PKI endpoints", async () => {
      expect((await captureUrl((a) => a.getPki("ca#1"))).pathname).toBe("/pki/ca/ca%231");
      expect((await captureUrl((a) => a.getPkiCertificates("ca#1"))).pathname).toBe("/pki/ca/ca%231/certificates");
    });

    it("keys the ETag cache on the encoded path, so a read/write pair on a '#' key still sends If-Match", async () => {
      // The cache key is the composed path. Encoding on one side only would
      // silently drop optimistic concurrency for exactly these keys.
      const api = await import("../api.js");
      const calls: Array<{ method: string; ifMatch: string | null }> = [];
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const method = opts?.method ?? "GET";
        calls.push({ method, ifMatch: opts?.headers?.["If-Match"] ?? null });
        if (method === "GET") {
          return new Response("{}", {
            status: 200,
            headers: { ETag: '"/config/encode-probe/prod#1 5e6f708192a3b4c5"' },
          });
        }
        return new Response("", { status: 200 });
      }) as any;

      await api.configGet("encode-probe/prod#1");
      await api.configPatch("encode-probe/prod#1", { listen: [":443"] });

      expect(calls[1]?.method).toBe("PATCH");
      expect(calls[1]?.ifMatch).toBe('"/config/encode-probe/prod#1 5e6f708192a3b4c5"');
    });
  });

  describe("request body encoding", () => {
    async function captureBody(call: (a: typeof import("../api.js")) => Promise<unknown>) {
      const api = await import("../api.js");
      let sent: any;
      globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        sent = opts.body;
        return new Response("{}", { status: 200 });
      }) as any;
      await call(api);
      return sent;
    }

    // A config write's body is a JSON *value*, so a string has to be
    // JSON-encoded. Sending it bare made Caddy answer
    //   500 {"error":"decoding request body: invalid character 'x' ..."}
    // which broke every string-valued write: caddy_tls set_email /
    // set_acme_ca / set_acme_profile, and caddy_config_set with a string.
    it.each([
      ["configPatch", (a: typeof import("../api.js")) => a.configPatch("apps/tls/.../email", "x@y.test")],
      ["configPost", (a: typeof import("../api.js")) => a.configPost("apps/tls/.../email", "x@y.test")],
      ["configPut", (a: typeof import("../api.js")) => a.configPut("apps/tls/.../email", "x@y.test")],
    ])("%s JSON-encodes a string value", async (_label, call) => {
      const sent = await captureBody(call);
      expect(sent).toBe('"x@y.test"');
      expect(JSON.parse(sent)).toBe("x@y.test");
    });

    it("configByIdSet JSON-encodes a string value", async () => {
      const sent = await captureBody((a) => a.configByIdSet("my-id", "some-string", "PATCH"));
      expect(sent).toBe('"some-string"');
    });

    it("still JSON-encodes objects", async () => {
      const sent = await captureBody((a) => a.configPatch("apps/tls", { automation: {} }));
      expect(JSON.parse(sent)).toEqual({ automation: {} });
    });

    // The other side of the same switch: /load and /adapt take a raw document,
    // so a string body must go out untouched. Double-encoding a Caddyfile here
    // would break both endpoints.
    it("sends a Caddyfile to /load verbatim, not JSON-encoded", async () => {
      const caddyfile = ':8080 {\n  respond "hi"\n}\n';
      const sent = await captureBody((a) => a.loadConfig(caddyfile, "text/caddyfile"));
      expect(sent).toBe(caddyfile);
    });

    it("sends a JSON config string to /load verbatim", async () => {
      const raw = '{"apps":{"http":{}}}';
      const sent = await captureBody((a) => a.loadConfig(raw, "application/json"));
      expect(sent).toBe(raw);
    });

    it("sends the adapt payload verbatim", async () => {
      const caddyfile = ":8080 {\n}\n";
      const sent = await captureBody((a) => a.adapt(caddyfile));
      expect(sent).toBe(caddyfile);
    });

    it("still JSON-encodes an object passed to /load", async () => {
      const sent = await captureBody((a) => a.loadConfig({ apps: { http: {} } }, "application/json"));
      expect(JSON.parse(sent)).toEqual({ apps: { http: {} } });
    });
  });

  describe("403 origin rejection", () => {
    // This branch is the whole reason requests work against a stock Caddy:
    // Node's fetch always sends Sec-Fetch-Mode, which makes Caddy enforce its
    // admin origin allowlist. When that still fails, this message is the only
    // thing pointing the operator at the cause.
    it("explains the admin origin allowlist on a 403 naming an origin", async () => {
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(
        async () => new Response(`{"error":"client is not allowed to access from origin ''"}`, { status: 403 }),
      ) as any;

      const res = await api.configGet();
      expect(res.ok).toBe(false);
      expect(res.status).toBe(403);
      // Caddy's own body is preserved ahead of our explanation.
      expect(res.error).toContain("not allowed to access from origin");
      expect(res.error).toContain("CADDY_ADMIN_URL");
      expect(res.error).toContain("admin.origins");
    });

    it("leaves an unrelated 403 body alone", async () => {
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => new Response("forbidden: bad token", { status: 403 })) as any;

      const res = await api.configGet();
      expect(res.error).toBe("forbidden: bad token");
      expect(res.error).not.toContain("admin.origins");
    });
  });

  describe("malformed unix socket URLs", () => {
    // Both of these previously fell through to fetch and surfaced
    // "Cannot connect to Caddy admin API at null", naming neither the socket
    // nor the mistake.
    it.each([
      ["single slash after unix:", "unix:/run/caddy-admin.sock"],
      ["relative path", "unix://relative.sock"],
      ["bare scheme", "unix://"],
    ])("rejects %s with actionable guidance and never hits fetch", async (_label, adminUrl) => {
      const api = await import("../api.js");
      process.env.CADDY_ADMIN_URL = adminUrl;
      let fetchCalls = 0;
      globalThis.fetch = vi.fn(async () => {
        fetchCalls++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configGet();
      expect(res.ok).toBe(false);
      expect(res.error).toContain("looks like a unix socket address");
      expect(res.error).toContain("unix:///absolute/path.sock");
      expect(fetchCalls).toBe(0);
    });

    it("does not retry a malformed URL despite status 0", async () => {
      // status 0 is normally treated as a transient failure and replayed; a
      // static config mistake must not burn the retry budget.
      process.env.CADDY_MAX_RETRIES = "3";
      process.env.CADDY_ADMIN_URL = "unix:/run/caddy-admin.sock";
      const api = await import("../api.js");
      let fetchCalls = 0;
      globalThis.fetch = vi.fn(async () => {
        fetchCalls++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configGet();
      expect(res.ok).toBe(false);
      expect(fetchCalls).toBe(0);
    });

    it("does not mistake a real host starting with 'unix' for a socket", async () => {
      process.env.CADDY_ADMIN_URL = "http://unix.example.com:2019";
      const api = await import("../api.js");
      let calledUrl = "";
      globalThis.fetch = vi.fn(async (url: any) => {
        calledUrl = url.toString();
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configGet();
      expect(res.ok).toBe(true);
      expect(calledUrl).toContain("unix.example.com:2019");
    });
  });

  // A schemeless "localhost:2019" -- Caddy's own CADDY_ADMIN spelling -- parses
  // with "localhost:" as its scheme and "null" as its origin, so it surfaced as
  // "Cannot connect to Caddy admin API at null" after the whole retry loop.
  describe("CADDY_ADMIN_URL without an http(s) scheme", () => {
    it.each([
      ["a bare host:port", "localhost:2019"],
      ["a bare hostname:port", "caddy.local:2019"],
      ["another scheme", "ftp://localhost:2019"],
      // These three do not parse at all; fetch would throw "Failed to parse
      // URL", a status 0 that the retry loop replays.
      ["a bare IPv4:port", "127.0.0.1:2019"],
      ["a port alone", ":2019"],
      ["a bare [IPv6]:port", "[::1]:2019"],
      // Free text: exactly when the operator most needs the value echoed back
      // to spot the typo, rather than a connect failure naming an origin.
      ["an unparseable string", "not a url"],
    ])("rejects %s up front, naming the value, without retrying", async (_label, adminUrl) => {
      process.env.CADDY_ADMIN_URL = adminUrl;
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let fetchCalls = 0;
      globalThis.fetch = vi.fn(async () => {
        fetchCalls++;
        throw new TypeError("fetch failed");
      }) as any;

      const res = await api.configPatch("apps/http", {});
      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(res.error).toContain(`CADDY_ADMIN_URL="${adminUrl}"`);
      expect(res.error).toContain('"http://localhost:2019"');
      expect(res.error).not.toContain("at null");
      expect(fetchCalls).toBe(0);
    });

    it.each([
      "http://localhost:2019",
      "https://caddy.local:2019",
      "HTTP://localhost:2019",
    ])("lets %s through", async (adminUrl) => {
      process.env.CADDY_ADMIN_URL = adminUrl;
      const api = await import("../api.js");
      globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as any;

      expect((await api.configGet()).ok).toBe(true);
    });
  });

  describe("unix socket admin endpoint", () => {
    // A missing socket path is the cheapest way to prove the request was routed
    // to node:http rather than fetch: the global fetch stub stays untouched and
    // the error comes back in the socket-specific shape.
    const missingSock = process.platform === "win32" ? "/nope" : "/tmp/caddy-mcp-does-not-exist.sock";
    it.each([
      ["URL form", `unix://${missingSock}`],
      ["Caddy network-address form", `unix/${missingSock}`],
      // The scheme is case-insensitive, as getMalformedUnixUrl's test already
      // was; these used to be told to use the form they were written in.
      ["URL form with an upper-case scheme", `UNIX://${missingSock}`],
      ["Caddy form with a mixed-case scheme", `Unix/${missingSock}`],
    ])("routes %s away from fetch entirely", async (_label, adminUrl) => {
      const api = await import("../api.js");
      process.env.CADDY_ADMIN_URL = adminUrl;
      let fetchCalls = 0;
      globalThis.fetch = vi.fn(async () => {
        fetchCalls++;
        return new Response("{}", { status: 200 });
      }) as any;

      const res = await api.configGet();
      expect(res.ok).toBe(false);
      // Never fell through to the TCP transport.
      expect(fetchCalls).toBe(0);
      // Zero fetch calls is also what the malformed-URL rejection produces, so
      // pin the transport: the error is a connect failure that node:http
      // reported, and it names the PARSED socket path as its target. Anchored
      // at the start because the malformed-URL text quotes the whole
      // CADDY_ADMIN_URL, which contains the path too. Either connect failure is
      // accepted -- which one a missing path yields is the platform's call (see
      // the POSIX-only test below).
      expect(res.error).not.toContain("looks like a unix socket address");
      expect(
        res.error?.startsWith(`No socket at ${missingSock} `) ||
          res.error?.startsWith(`Cannot connect to Caddy admin API at ${missingSock} `),
      ).toBe(true);
    });

    // POSIX-only: a nonexistent path reliably yields ENOENT there. The Windows
    // named-pipe equivalent does not survive the unix:// URL form, so gating
    // keeps the assertion exact instead of loosening it to match both branches.
    it.skipIf(process.platform === "win32")(
      "reports a missing socket distinctly from a refused connection",
      async () => {
        const api = await import("../api.js");
        const sock = "/tmp/caddy-mcp-does-not-exist.sock";
        process.env.CADDY_ADMIN_URL = `unix://${sock}`;
        globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as any;

        const res = await api.configGet();
        expect(res.ok).toBe(false);
        expect(res.status).toBe(0);
        // Must be the socket-specific message, NOT the generic
        // "Cannot connect ... is Caddy running?" a refused connection gets --
        // the two point at different fixes (wrong path vs Caddy not running).
        expect(res.error).toContain("No socket at");
        expect(res.error).toContain(sock);
        expect(res.error).not.toContain("is Caddy running?");
      },
    );

    // The real round-trip. AF_UNIX is a POSIX deployment concern and Windows
    // uses named pipes with different semantics, so it runs where it matters.
    // The unix transport is the least-exercised code in this module, so these
    // drive a REAL unix socket rather than a mock. AF_UNIX is a POSIX
    // deployment concern and Caddy has no Windows named-pipe admin listener
    // (its admin address parser only knows unix/unixgram/unixpacket and fd),
    // so there is nothing to gain from a named-pipe variant here.
    // The deadline firing AFTER the response has started: destroying the
    // request then also fails the response with node:http's generic "aborted"
    // (code ECONNRESET), and sendViaUnixSocket must still reject with the
    // deadline -- otherwise a timed-out config change reads as a dropped
    // connection, loses outcomeUnknown, and a GET loses its timeout message.
    // Cross-platform: on Windows the transport is pointed at a named pipe,
    // which node:http dials through the same `socketPath` option
    // (`unix:////./pipe/<name>` parses to the socket path `//./pipe/<name>`).
    it("reports a deadline that fires mid-body as the deadline, not as the aborted response", async () => {
      const { createServer } = await import("node:http");
      const { mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const onWindows = process.platform === "win32";
      const dir = onWindows ? undefined : mkdtempSync(join(tmpdir(), "cmcp-"));
      const pipeName = `caddy-mcp-test-${process.pid}-${Date.now()}`;
      const listenPath = dir ? join(dir, "s.sock") : `\\\\.\\pipe\\${pipeName}`;
      const dialPath = dir ? listenPath : `//./pipe/${pipeName}`;
      let requests = 0;
      // Headers and part of the body go out at once; the rest never does.
      const srv = createServer((req, res) => {
        requests++;
        req.resume();
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1000" });
        res.write('{"partial":');
      });
      await new Promise<void>((ok) => srv.listen(listenPath, ok));
      try {
        process.env.CADDY_ADMIN_URL = `unix://${dialPath}`;
        process.env.CADDY_TIMEOUT = "150";
        process.env.CADDY_LOAD_TIMEOUT = "200";
        process.env.CADDY_MAX_RETRIES = "2";
        const api = await import("../api.js");
        globalThis.fetch = vi.fn(async () => {
          throw new Error("fetch must not be used when CADDY_ADMIN_URL is a unix socket");
        }) as any;

        const write = await api.configPatch("apps/http", {});
        expect(write.ok).toBe(false);
        expect(write.status).toBe(0);
        expect(write.outcomeUnknown).toBe(true);
        expect(write.error).toMatch(/^Request timed out after 200ms -- the outcome is unknown/);
        expect(requests).toBe(1);

        const read = await api.configGet("apps");
        expect(read.error).toBe("Request timed out after 150ms");
      } finally {
        srv.closeAllConnections();
        await new Promise<void>((ok) => srv.close(() => ok()));
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    }, 15000);

    describe.skipIf(process.platform === "win32")("against a live unix socket", () => {
      interface Captured {
        method?: string;
        url?: string;
        headers: Record<string, string | string[] | undefined>;
        body: string;
      }

      /**
       * Spin a unix-socket HTTP server that replies with `reply`, capturing the
       * request. A `reply` returning null accepts the connection and never
       * responds, which is what the timeout case needs.
       */
      async function withSocketServer(
        reply: (req: Captured) => { status?: number; headers?: Record<string, string>; body?: string } | null,
        run: (captured: Captured) => Promise<void>,
      ) {
        const { createServer } = await import("node:http");
        const { mkdtempSync, rmSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");

        // mkdtemp keeps the path short -- POSIX caps sun_path around 104 bytes.
        const dir = mkdtempSync(join(tmpdir(), "cmcp-"));
        const sockPath = join(dir, "s.sock");
        const captured: Captured = { headers: {}, body: "" };

        const srv = createServer((req, res) => {
          captured.method = req.method;
          captured.url = req.url;
          captured.headers = req.headers;
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            captured.body = Buffer.concat(chunks).toString("utf8");
            const r = reply(captured);
            if (r === null) return; // hang deliberately -- the timeout case
            for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
            res.statusCode = r.status ?? 200;
            res.end(r.body ?? "");
          });
        });
        await new Promise<void>((ok) => srv.listen(sockPath, ok));

        try {
          process.env.CADDY_ADMIN_URL = `unix://${sockPath}`;
          await run(captured);
        } finally {
          await new Promise<void>((ok) => srv.close(() => ok()));
          rmSync(dir, { recursive: true, force: true });
        }
      }

      /** Fetch stub that fails loudly if the unix path ever falls through to TCP. */
      function forbidFetch() {
        globalThis.fetch = vi.fn(async () => {
          throw new Error("fetch must not be used when CADDY_ADMIN_URL is a unix socket");
        }) as any;
      }

      it("completes a GET and sends NO Origin or Sec-Fetch-Mode header", async () => {
        await withSocketServer(
          () => ({ headers: { ETag: '"/config/ abc123"' }, body: JSON.stringify({ apps: { http: {} } }) }),
          async (captured) => {
            const api = await import("../api.js");
            forbidFetch();

            const res = await api.configGet<{ apps?: unknown }>();
            expect(res.ok).toBe(true);
            expect(res.data?.apps).toBeDefined();

            // The security-relevant assertion. Caddy builds NO default origin
            // allowlist for a unix admin listener and only runs its origin
            // check when the request carries Origin or Sec-Fetch-Mode -- so
            // sending either opts into a check against an empty list and 403s.
            expect(captured.headers.origin).toBeUndefined();
            expect(captured.headers["sec-fetch-mode"]).toBeUndefined();
          },
        );
      });

      it("sends a write request with its body and content type", async () => {
        // Writes are the point of this server, and req.write() plus chunked
        // encoding is a different path from the bodyless GET above.
        await withSocketServer(
          () => ({ status: 200, body: "" }),
          async (captured) => {
            const api = await import("../api.js");
            forbidFetch();

            const res = await api.configPost("apps/http/servers/srv0/routes", { handle: [{ handler: "static" }] });
            expect(res.ok).toBe(true);
            expect(captured.method).toBe("POST");
            expect(captured.url).toBe("/config/apps/http/servers/srv0/routes");
            expect(captured.headers["content-type"]).toBe("application/json");
            expect(JSON.parse(captured.body)).toEqual({ handle: [{ handler: "static" }] });
          },
        );
      });

      it("still sends Authorization when CADDY_API_TOKEN is set", async () => {
        // getHeaders returns early for the unix path; that early return sits
        // AFTER the token block. If it ever moves up, auth silently vanishes
        // on socket endpoints and only a user would notice.
        await withSocketServer(
          () => ({ body: "{}" }),
          async (captured) => {
            process.env.CADDY_API_TOKEN = "sock-token";
            const api = await import("../api.js");
            forbidFetch();

            await api.configGet();
            expect(captured.headers.authorization).toBe("Bearer sock-token");
            expect(captured.headers.origin).toBeUndefined();
          },
        );
      });

      it("maps a non-2xx socket response to the same error shape as TCP", async () => {
        // `ok` is hand-rolled here (status >= 200 && < 300) where the fetch
        // path gets res.ok for free.
        await withSocketServer(
          () => ({ status: 404, body: "key does not exist" }),
          async () => {
            const api = await import("../api.js");
            forbidFetch();

            const res = await api.configGet("apps/http/servers/nope");
            expect(res.ok).toBe(false);
            expect(res.status).toBe(404);
            expect(res.error).toBe("key does not exist");
          },
        );
      });

      it("returns an empty-body 2xx as ok with no data", async () => {
        await withSocketServer(
          () => ({ status: 200, body: "" }),
          async () => {
            const api = await import("../api.js");
            forbidFetch();

            const res = await api.configGet();
            expect(res.ok).toBe(true);
            expect(res.data).toBeUndefined();
          },
        );
      });

      it("explains enforce_origin, not CADDY_ADMIN_URL, on a 403 over a socket", async () => {
        // The TCP advice ("point CADDY_ADMIN_URL at the allowed origin") is
        // actively wrong here -- it would move the operator off the socket.
        await withSocketServer(
          () => ({ status: 403, body: `{"error":"client is not allowed to access from origin ''"}` }),
          async () => {
            const api = await import("../api.js");
            forbidFetch();

            const res = await api.configGet();
            expect(res.status).toBe(403);
            expect(res.error).toContain("enforce_origin");
            expect(res.error).not.toContain("Set CADDY_ADMIN_URL to the exact origin");
          },
        );
      });

      it("captures an ETag and replays it as If-Match on the next write", async () => {
        await withSocketServer(
          (req) => (req.method === "GET" ? { headers: { ETag: '"/config/apps 1234"' }, body: "{}" } : { body: "" }),
          async (captured) => {
            const api = await import("../api.js");
            forbidFetch();

            await api.configGet("apps");
            const res = await api.configPatch("apps", { http: {} });
            expect(res.ok).toBe(true);
            expect(captured.headers["if-match"]).toBe('"/config/apps 1234"');
          },
        );
      });

      // Node 19+ made the global http agent keep sockets alive, which exposes
      // this transport to the same stale-socket race as fetch once Caddy
      // restarts its admin endpoint after a config change. Each request must
      // therefore arrive on a connection of its own.
      it("gives every request its own connection", async () => {
        const { createServer } = await import("node:http");
        const { mkdtempSync, rmSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const dir = mkdtempSync(join(tmpdir(), "cmcp-"));
        const sockPath = join(dir, "s.sock");
        const sockets: unknown[] = [];
        const srv = createServer((req, res) => {
          sockets.push(req.socket);
          res.end(req.method === "GET" ? "{}" : "");
        });
        await new Promise<void>((ok) => srv.listen(sockPath, ok));
        try {
          process.env.CADDY_ADMIN_URL = `unix://${sockPath}`;
          const api = await import("../api.js");
          forbidFetch();
          await api.configGet("apps");
          await api.configPatch("apps/http", {});
          await api.configGet("apps");
          expect(sockets).toHaveLength(3);
          expect(new Set(sockets).size).toBe(3);
        } finally {
          srv.closeAllConnections();
          await new Promise<void>((ok) => srv.close(() => ok()));
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it("times out on an absolute deadline rather than an inactivity timer", async () => {
        // An absolute timer that destroys the request, not req.setTimeout (an
        // inactivity timer), and not node:http's `signal` option either, which
        // oam ignores. A server that accepts and never replies must still abort,
        // and the TimeoutError the timer rejects with must classify as a timeout
        // rather than falling through to the generic transport case.
        await withSocketServer(
          () => null,
          async () => {
            process.env.CADDY_TIMEOUT = "150";
            const api = await import("../api.js");
            forbidFetch();
            const started = Date.now();

            const res = await api.configGet();
            expect(res.ok).toBe(false);
            expect(res.status).toBe(0);
            expect(res.error).toContain("timed out after 150ms");
            expect(Date.now() - started).toBeLessThan(5000);
          },
        );
      }, 15000);

      // The same policy over node:http, whose deadline is sendViaUnixSocket's
      // own timer rather than fetch's AbortSignal -- a different error object
      // reaching the same classification. A config write whose deadline fired
      // is delivered once; a GET keeps its retries.
      it("does not replay a config write whose deadline fired, but still retries a GET", async () => {
        let requests = 0;
        await withSocketServer(
          () => {
            requests++;
            return null;
          },
          async () => {
            process.env.CADDY_MAX_RETRIES = "2";
            process.env.CADDY_TIMEOUT = "150";
            process.env.CADDY_LOAD_TIMEOUT = "200";
            const api = await import("../api.js");
            forbidFetch();

            const write = await api.configPatch("apps/http", {});
            expect(write.status).toBe(0);
            expect(write.error).toContain("Request timed out after 200ms");
            expect(write.error).toContain("Re-read the config before retrying");
            expect(requests).toBe(1);

            const read = await api.configGet("apps");
            expect(read.error).toBe("Request timed out after 150ms");
            expect(requests).toBe(4);
          },
        );
      }, 15000);
    });
  });

  // Caddy restarts its admin endpoint after every config change, and the old
  // endpoint's shutdown closes each idle keep-alive connection. These drive REAL
  // sockets through the real global fetch -- a stubbed fetch has no connection
  // pool, so it can never reproduce a request written to a socket the server
  // already dropped. That is why the mocked suites above never caught it.
  describe("surviving an admin endpoint restart (real sockets)", () => {
    interface Received {
      method: string;
      path: string;
      /** Which accepted connection carried it (1-based). */
      conn: number;
      /** The connection was open during an earlier config change, so Caddy was closing it. */
      stale: boolean;
      body: string;
    }

    type Behavior = "caddy" | "no-restart" | "reset-writes" | "hang";

    /**
     * A minimal HTTP/1.1 server on raw net sockets, so the test decides exactly
     * what happens to each connection.
     *
     * "caddy": every response is keep-alive. A successful non-GET is a config
     * change: the endpoint restarts, and the old one's shutdown closes every
     * connection that was open at that moment, this one included -- a moment
     * AFTER the response, as Caddy's does (measured within a millisecond of it).
     * A request that arrives on such a connection before the close lands is
     * answered with a TCP reset and no response byte: Caddy closed it before
     * reading, the exact shape measured against 2.11.4 (ECONNRESET / "other
     * side closed").
     *
     * "no-restart": a write is acknowledged but nothing is closed -- a `/load`
     * whose config was already the running one, or a proxy in front of the
     * admin API that keeps its own client connections open.
     *
     * "reset-writes": every non-GET is read in full and then reset without a
     * response, on whatever connection it arrives. Caddy has the request, and the
     * client cannot know whether it was applied.
     *
     * "hang": every request is read in full and never answered -- a reload that
     * outlasts the client's deadline. Caddy has the request and is still working
     * on it when the client gives up.
     */
    async function startServer(behavior: Behavior) {
      const net = await import("node:net");
      const received: Received[] = [];
      const sockets = new Set<import("node:net").Socket>();
      const stale = new WeakSet<import("node:net").Socket>();
      let connSeq = 0;

      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => {});
        const conn = ++connSeq;
        let buf = Buffer.alloc(0);

        socket.on("data", (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          for (;;) {
            const headerEnd = buf.indexOf("\r\n\r\n");
            if (headerEnd === -1) return;
            const head = buf.subarray(0, headerEnd).toString("latin1").split("\r\n");
            const [method, path] = (head[0] ?? "").split(" ");
            const headers = new Map<string, string>();
            for (const line of head.slice(1)) {
              const i = line.indexOf(":");
              if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
            }
            const length = Number(headers.get("content-length") ?? 0);
            if (buf.length < headerEnd + 4 + length) return;
            const body = buf.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8");
            buf = buf.subarray(headerEnd + 4 + length);

            received.push({ method, path, conn, stale: stale.has(socket), body });
            if (behavior === "hang") continue;

            const isWrite = method !== "GET";
            if (stale.has(socket) || (behavior === "reset-writes" && isWrite)) {
              socket.resetAndDestroy();
              return;
            }
            const payload = isWrite ? "" : "{}";
            const response =
              `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n` +
              payload;
            if (!(isWrite && behavior === "caddy")) {
              socket.write(response);
              continue;
            }
            // The restart: every connection open right now, this one included,
            // is doomed. Caddy closes them just after the response goes out; a
            // client that dispatches its next request before that has already
            // lost the race, so the close is deliberately a short timer away.
            const doomed = [...sockets];
            for (const s of doomed) stale.add(s);
            socket.write(response, () => {
              setTimeout(() => {
                for (const s of doomed) if (!s.destroyed) s.destroy();
              }, 2);
            });
          }
        });
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as import("node:net").AddressInfo;
      process.env.CADDY_ADMIN_URL = `http://127.0.0.1:${port}`;

      return {
        port,
        received,
        listenAgain: () => new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve)),
        stopListening: () => new Promise<void>((resolve) => server.close(() => resolve())),
        close: async () => {
          for (const s of sockets) s.destroy();
          if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    }

    const route = { handle: [{ handler: "static_response" }] };

    // What an agent does when it calls two caddy-mcp tools back to back: create a
    // server, then add a route to it. The second POST used to be written to a
    // pooled socket the restart had closed, and POST is (rightly) never replayed,
    // so the call failed with "Cannot connect ... is Caddy running?".
    it("delivers a POST that follows a config change, exactly once", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const srv = await startServer("caddy");
      try {
        const api = await import("../api.js");
        // Several reads first, so the keep-alive pool holds idle sockets.
        for (let i = 0; i < 3; i++) expect((await api.configGet("apps")).ok).toBe(true);

        const create = await api.configPost("apps/http/servers/fresh", { listen: [":1"], routes: [] });
        expect(create.ok).toBe(true);
        const added = await api.configPost("apps/http/servers/fresh/routes", route);

        expect(added.error).toBeUndefined();
        expect(added.ok).toBe(true);
        const routePosts = srv.received.filter((r) => r.path === "/config/apps/http/servers/fresh/routes");
        expect(routePosts).toHaveLength(1);
        expect(routePosts[0]?.stale).toBe(false);
      } finally {
        await srv.close();
      }
    });

    // The mechanism behind the test above, stated directly: whatever its method,
    // no request may ride a connection that was open when an earlier config
    // change went through -- Caddy is closing every one of those. Reads before
    // any change may share a connection; that pooling is what keeps the client
    // clear of Caddy's accept-loop bug on Windows (see settleAdminRestart).
    it("never writes a request to a connection that was open during an earlier config change", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const srv = await startServer("caddy");
      try {
        const api = await import("../api.js");
        await api.configGet("apps");
        await api.configPatch("apps/http", {});
        await api.configGet("apps");
        await api.configPut("apps/http/servers/s/routes/0", route);
        await api.configDelete("apps/http/servers/s/routes/0");
        await api.configPost("apps/http/servers/s/routes", route);

        // Six calls, six deliveries: nothing was reset, so nothing was retried.
        expect(srv.received.map((r) => r.method)).toEqual(["GET", "PATCH", "GET", "PUT", "DELETE", "POST"]);
        expect(srv.received.map((r) => r.stale)).toEqual([false, false, false, false, false, false]);
        // And every request after a change is on a connection the change did not touch.
        for (let i = 1; i < srv.received.length; i++) {
          if (srv.received[i - 1]?.method !== "GET") expect(srv.received[i]?.conn).not.toBe(srv.received[i - 1]?.conn);
        }
      } finally {
        await srv.close();
      }
    });

    // (a) An idempotent read after a config change succeeds on its FIRST attempt:
    // it no longer depends on the retry budget to get past a dead socket.
    it("answers a GET that follows a config change without spending a retry", async () => {
      process.env.CADDY_MAX_RETRIES = "0";
      const srv = await startServer("caddy");
      try {
        const api = await import("../api.js");
        for (let i = 0; i < 3; i++) await api.configGet("apps");
        expect((await api.configPatch("apps/http", {})).ok).toBe(true);

        const res = await api.configGet("apps/http");
        expect(res.error).toBeUndefined();
        expect(res.ok).toBe(true);
      } finally {
        await srv.close();
      }
    });

    // The wait is for an event -- Caddy closing the pooled sockets -- not a
    // fixed delay. The server here closes them a couple of milliseconds after
    // the response; a change must come back well before the cap. The cap is
    // raised to 1000 ms for this test so a run that waited it out (>= 1000 ms)
    // and one that woke on the close (a few ms) are 250 ms of headroom apart
    // even on a loaded machine.
    it("reports a config change complete as soon as the pooled sockets are closed", async () => {
      process.env.CADDY_MAX_RETRIES = "0";
      const srv = await startServer("caddy");
      try {
        const api = await import("../api.js");
        api.__testing.setSettleCapMs(1000);
        await api.configGet("apps");

        const started = performance.now();
        expect((await api.configPatch("apps/http", {})).ok).toBe(true);
        const elapsed = performance.now() - started;

        expect(elapsed).toBeLessThan(750);
        expect((await api.configGet("apps")).ok).toBe(true);
        expect(srv.received.map((r) => r.stale)).toEqual([false, false, false]);
      } finally {
        await srv.close();
      }
    });

    // A write that closes nothing -- a /load of the config already running, or
    // a proxy that keeps its connections -- waits out the cap and then carries
    // on over the connection it has: the pre-fix behavior, never anything worse.
    it("stops waiting after the cap when the server keeps its sockets open", async () => {
      process.env.CADDY_MAX_RETRIES = "0";
      const srv = await startServer("no-restart");
      try {
        const api = await import("../api.js");
        // Raised from 250 ms so the lower bound (waited the cap) and the upper
        // one (stopped AT the cap rather than hanging) are both far from noise.
        api.__testing.setSettleCapMs(1000);
        await api.configGet("apps");

        const started = performance.now();
        expect((await api.loadConfig({ apps: {} })).ok).toBe(true);
        const elapsed = performance.now() - started;

        expect(elapsed).toBeGreaterThanOrEqual(990);
        expect(elapsed).toBeLessThan(3000);
        expect((await api.configGet("apps")).ok).toBe(true);
        expect(srv.received.map((r) => r.method)).toEqual(["GET", "POST", "GET"]);
      } finally {
        await srv.close();
      }
    });

    /**
     * Wrap the real fetch so the admin port refuses the first `refusals`
     * connection attempts and accepts after that. The listener comes back from
     * inside the failed attempt, so the timing is deterministic: the first try
     * is refused, the retry finds the port open.
     */
    function refuseFirst(srv: Awaited<ReturnType<typeof startServer>>, refusals: number) {
      let attempts = 0;
      let refused = 0;
      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
        attempts++;
        try {
          return await originalFetch(...args);
        } catch (err) {
          const code = (err as { cause?: { code?: string } }).cause?.code;
          if (code === "ECONNREFUSED" && ++refused === refusals) await srv.listenAgain();
          throw err;
        }
      }) as typeof fetch;
      return { attempts: () => attempts };
    }

    // (a) A read that lands while the port refuses connections is retried.
    it("retries a GET whose connection was refused, then succeeds", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      const srv = await startServer("caddy");
      try {
        await srv.stopListening();
        const counter = refuseFirst(srv, 1);
        const api = await import("../api.js");

        const res = await api.configGet("apps");
        expect(res.error).toBeUndefined();
        expect(res.ok).toBe(true);
        expect(counter.attempts()).toBe(2);
      } finally {
        await srv.close();
      }
    });

    // (b) A refused connect never sent a byte, so even an appending POST -- which
    // no other failure may replay -- is retried, and lands exactly once.
    it.each([
      ["POST under /config", (api: typeof import("../api.js")) => api.configPost("apps/http/servers/s/routes", route)],
      ["POST under /id", (api: typeof import("../api.js")) => api.configByIdSet("r1", route, "POST")],
      [
        "PUT at an array index",
        (api: typeof import("../api.js")) => api.configPut("apps/http/servers/s/routes/0", route),
      ],
      [
        "DELETE at an array index",
        (api: typeof import("../api.js")) => api.configDelete("apps/http/servers/s/routes/0"),
      ],
    ])("retries a %s whose connection was refused, and sends it once", async (_label, write) => {
      process.env.CADDY_MAX_RETRIES = "2";
      const srv = await startServer("caddy");
      try {
        await srv.stopListening();
        const counter = refuseFirst(srv, 1);
        const api = await import("../api.js");

        const res = await write(api);
        expect(res.error).toBeUndefined();
        expect(res.ok).toBe(true);
        expect(counter.attempts()).toBe(2);
        expect(srv.received).toHaveLength(1);
      } finally {
        await srv.close();
      }
    });

    // (b) A reset after Caddy read the request proves nothing about whether it was
    // applied, so a non-idempotent write is surfaced, never replayed -- even with
    // the maximum retry budget.
    it.each([
      ["POST under /config", (api: typeof import("../api.js")) => api.configPost("apps/http/servers/s/routes", route)],
      ["POST under /id", (api: typeof import("../api.js")) => api.configByIdSet("r1", route, "POST")],
      [
        "PUT at an array index",
        (api: typeof import("../api.js")) => api.configPut("apps/http/servers/s/routes/0", route),
      ],
      [
        "DELETE at an array index",
        (api: typeof import("../api.js")) => api.configDelete("apps/http/servers/s/routes/0"),
      ],
    ])("sends a %s that was reset after delivery exactly once", async (_label, write) => {
      process.env.CADDY_MAX_RETRIES = "5";
      const srv = await startServer("reset-writes");
      try {
        const api = await import("../api.js");

        const res = await write(api);
        expect(res.ok).toBe(false);
        expect(res.status).toBe(0);
        // The prefix is the contract; the cause after it is whatever undici
        // reports for the dropped socket.
        expect(res.error).toMatch(
          new RegExp(
            `^Cannot connect to Caddy admin API at http://127\\.0\\.0\\.1:${srv.port} — is Caddy running\\? \\(cause: .+\\)$`,
          ),
        );
        expect(srv.received).toHaveLength(1);
      } finally {
        await srv.close();
      }
    });

    // (c) A Caddy that is genuinely down: every method gives up within the bound,
    // after exactly 1 + CADDY_MAX_RETRIES attempts, with the unchanged message.
    it.each([
      ["GET", (api: typeof import("../api.js")) => api.configGet("apps")],
      ["POST under /config", (api: typeof import("../api.js")) => api.configPost("apps/http/servers/s/routes", route)],
    ])("gives up on a %s to a Caddy that stays down, fast", async (_label, call) => {
      delete process.env.CADDY_MAX_RETRIES; // the default budget: 2 retries
      const srv = await startServer("caddy");
      const { port } = srv;
      await srv.close();
      let attempts = 0;
      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
        attempts++;
        return originalFetch(...args);
      }) as typeof fetch;
      const api = await import("../api.js");

      const started = Date.now();
      const res = await call(api);
      const elapsed = Date.now() - started;

      expect(res.ok).toBe(false);
      expect(res.status).toBe(0);
      expect(res.error).toBe(
        `Cannot connect to Caddy admin API at http://127.0.0.1:${port} — is Caddy running? (cause: connect ECONNREFUSED 127.0.0.1:${port})`,
      );
      expect(attempts).toBe(3);
      // Backoff is 100 ms then 200 ms, plus at most 50 ms jitter each: ~400 ms of
      // sleeping. 2 s leaves room for slow connects on a loaded machine.
      expect(elapsed).toBeLessThan(2000);
    });

    // fetch reports a refusal to a dual-stack name like `localhost` as an
    // AggregateError holding one ECONNREFUSED per address, with no code of its own.
    it("treats an AggregateError of refusals as a refusal", async () => {
      process.env.CADDY_MAX_RETRIES = "1";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        if (calls === 1) {
          const refusal = (address: string) =>
            Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED" });
          throw new TypeError("fetch failed", {
            cause: new AggregateError([refusal("::1:2019"), refusal("127.0.0.1:2019")]),
          });
        }
        return new Response("", { status: 200 });
      }) as any;

      const res = await api.configPost("apps/http/servers/s/routes", route);
      expect(res.ok).toBe(true);
      expect(calls).toBe(2);
    });

    // The other half of that classification: a transport failure that is NOT a
    // refusal (here a reset) keeps a POST out of the retry loop.
    it("does not treat a reset as a refusal", async () => {
      process.env.CADDY_MAX_RETRIES = "3";
      const api = await import("../api.js");
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls++;
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        });
      }) as any;

      const res = await api.configPost("apps/http/servers/s/routes", route);
      expect(res.ok).toBe(false);
      expect(calls).toBe(1);
    });

    // The deadline, driven through the REAL fetch rather than a thrown
    // DOMException: what matters is that the error undici actually produces is
    // the one the policy recognizes. The server has the request and never
    // answers -- a reload that outlasts the client -- so a replay could only
    // queue behind it inside Caddy.
    it.each([
      ["PATCH", (api: typeof import("../api.js")) => api.configPatch("apps/http", {})],
      ["DELETE of a key", (api: typeof import("../api.js")) => api.configDelete("apps/http/servers/s")],
      ["POST /load", (api: typeof import("../api.js")) => api.loadConfig({ apps: {} })],
    ])("delivers a %s whose deadline fired exactly once", async (_label, write) => {
      process.env.CADDY_MAX_RETRIES = "5";
      process.env.CADDY_LOAD_TIMEOUT = "150";
      const srv = await startServer("hang");
      try {
        const api = await import("../api.js");

        const res = await write(api);
        expect(res.ok).toBe(false);
        expect(res.status).toBe(0);
        expect(res.error).toContain("Request timed out after 150ms");
        expect(res.error).toContain("Re-read the config before retrying");
        expect(srv.received).toHaveLength(1);
      } finally {
        await srv.close();
      }
    });

    it("still retries a GET whose deadline fired", async () => {
      process.env.CADDY_MAX_RETRIES = "2";
      process.env.CADDY_TIMEOUT = "150";
      const srv = await startServer("hang");
      try {
        const api = await import("../api.js");

        const res = await api.configGet("apps");
        expect(res.ok).toBe(false);
        expect(res.error).toBe("Request timed out after 150ms");
        expect(srv.received.map((r) => r.method)).toEqual(["GET", "GET", "GET"]);
      } finally {
        await srv.close();
      }
    });

    // The same deadline through the real fetch, against a server that holds the
    // request and never answers: the outcome is unknown, so the write counts.
    it("notes a config write whose deadline fired against a hanging server", async () => {
      process.env.CADDY_LOAD_TIMEOUT = "150";
      const cw = await import("../configwrites.js");
      cw.resetConfigWriteCount();
      const srv = await startServer("hang");
      try {
        const api = await import("../api.js");

        const res = await api.configPatch("apps/http", {});
        expect(res.ok).toBe(false);
        expect(res.outcomeUnknown).toBe(true);
        expect(cw.configWriteCount()).toBe(1);
      } finally {
        await srv.close();
        cw.resetConfigWriteCount();
      }
    });
  });
});

// The coalescing tests in handlers-routes.test.ts mock ../api.js and call
// noteConfigWrite() by hand, so they pin what caddy_remove_route does with the
// counter but not that the REAL api layer ever moves it. These drive the real
// module against a fetch stub and read the count back out.
//
// configwrites.js is imported dynamically in every test, never once at the top:
// this file calls vi.resetModules() in earlier tests, so a static import would
// hold the pre-reset module while api.js writes to a fresh one -- the count
// would read 0 for everything.
describe("the config-write counter the real api layer notes", () => {
  const originalFetch = globalThis.fetch;
  const savedUrl = process.env.CADDY_ADMIN_URL;
  const savedRetries = process.env.CADDY_MAX_RETRIES;
  const savedLoadTimeout = process.env.CADDY_LOAD_TIMEOUT;

  /** The real api module and the counter module it writes to, from one registry. */
  async function real() {
    const api = await import("../api.js");
    const cw = await import("../configwrites.js");
    return { api, count: () => cw.configWriteCount() };
  }

  beforeEach(async () => {
    delete process.env.CADDY_ADMIN_URL;
    delete process.env.CADDY_LOAD_TIMEOUT;
    // One attempt, so a test that fails the write gets no retry to count.
    process.env.CADDY_MAX_RETRIES = "0";
    const { api } = await real();
    api.__testing.resetEtagCache();
    api.__testing.setRetryDelayScale(0);
    api.__testing.setSettleCapMs(undefined);
    (await import("../configwrites.js")).resetConfigWriteCount();
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    (await import("../configwrites.js")).resetConfigWriteCount();
    if (savedUrl !== undefined) process.env.CADDY_ADMIN_URL = savedUrl;
    else delete process.env.CADDY_ADMIN_URL;
    if (savedRetries !== undefined) process.env.CADDY_MAX_RETRIES = savedRetries;
    else delete process.env.CADDY_MAX_RETRIES;
    if (savedLoadTimeout !== undefined) process.env.CADDY_LOAD_TIMEOUT = savedLoadTimeout;
    else delete process.env.CADDY_LOAD_TIMEOUT;
  });

  const respond = (status: number, body = "") =>
    vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;

  it("counts a successful POST under /config/... and a successful POST /load, one each", async () => {
    const { api, count } = await real();
    globalThis.fetch = respond(200);

    expect((await api.configPost("apps/http/servers/srv0/routes", {})).ok).toBe(true);
    expect(count()).toBe(1);

    expect((await api.loadConfig({ apps: {} })).ok).toBe(true);
    expect(count()).toBe(2);
  });

  it("counts a PATCH under /config and a DELETE under /id", async () => {
    const { api, count } = await real();
    globalThis.fetch = respond(200);

    expect((await api.configPatch("apps/tls", {})).ok).toBe(true);
    expect(count()).toBe(1);

    expect((await api.configByIdDelete("r1")).ok).toBe(true);
    expect(count()).toBe(2);
  });

  it("does not count a GET, nor a POST that changes nothing (/adapt, /stop)", async () => {
    const { api, count } = await real();
    globalThis.fetch = respond(200, "{}");

    expect((await api.configGet("apps/http")).ok).toBe(true);
    expect((await api.adapt("example.com {}")).ok).toBe(true);
    expect((await api.stop()).ok).toBe(true);
    expect(count()).toBe(0);
  });

  it.each([
    ["a 400 rejected write", 400],
    ["a 500 rejected write", 500],
  ])("does not count %s (res.ok false)", async (_label, status) => {
    const { api, count } = await real();
    globalThis.fetch = respond(status, '{"error":"nope"}');

    expect((await api.configPost("apps/http/servers/srv0/routes", {})).ok).toBe(false);
    expect((await api.loadConfig({ apps: {} })).ok).toBe(false);
    expect(count()).toBe(0);
  });

  // A load that Caddy answered 200 to but whose body carries a load error is a
  // failure (readLoadBody), so it is not a write that landed either.
  it("does not count a /load that answered 200 with a load error in the body", async () => {
    const { api, count } = await real();
    globalThis.fetch = respond(200, '[]{"error":"loading new config: unknown module"}');

    const res = await api.loadConfig({ apps: {} });
    expect(res.ok).toBe(false);
    expect(count()).toBe(0);
  });

  // A deadline on a config change does not prove the change failed -- Caddy
  // applies it under its own lock and ignores the client hanging up -- so it
  // counts as a write, or caddy_remove_route would coalesce a later snapshot
  // onto one that predates it.
  it.each([
    ["PATCH under /config", (api: typeof import("../api.js")) => api.configPatch("apps/http", {})],
    ["POST /load", (api: typeof import("../api.js")) => api.loadConfig({ apps: {} })],
  ])("counts a timed-out %s (outcomeUnknown) as a write", async (_label, write) => {
    const { api, count } = await real();
    globalThis.fetch = vi.fn(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }) as any;

    const res = await write(api);
    expect(res.ok).toBe(false);
    expect(res.outcomeUnknown).toBe(true);
    expect(count()).toBe(1);
  });

  it("does not count a timed-out GET", async () => {
    const { api, count } = await real();
    globalThis.fetch = vi.fn(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }) as any;

    const res = await api.configGet("apps/http");
    expect(res.ok).toBe(false);
    expect(res.outcomeUnknown).toBeUndefined();
    expect(count()).toBe(0);
  });
});

// On oam the global-dispatcher hook finds nothing (oam's fetch pool is its own
// and emits no socket events), so settleAdminRestart has no sockets to count and
// waits the fixed ADMIN_RESTART_SETTLE_MS instead. It used to return at once
// there, which let the reused-socket reset and Caddy's Windows accept-loop wedge
// back in. Simulated here: no dispatcher at the well-known symbol, and
// process.versions.oam defined, against a fresh module so no earlier real fetch
// has hooked the Node dispatcher. Both symbols are cleared: api.ts tries `.2`
// (undici 8, Node 26) before `.1`, and would hook whichever this Node set.
describe("settleAdminRestart when no dispatcher can be hooked", () => {
  const KEYS = [Symbol.for("undici.globalDispatcher.2"), Symbol.for("undici.globalDispatcher.1")];
  const originalFetch = globalThis.fetch;
  const savedUrl = process.env.CADDY_ADMIN_URL;
  const savedRetries = process.env.CADDY_MAX_RETRIES;
  // Property DESCRIPTORS, not values: a symbol this Node never set must be
  // deleted again afterwards, not left behind as an own `undefined`, and a
  // suite that itself runs under oam must get its real process.versions.oam
  // back rather than lose it. Node defines the dispatcher symbols it does set
  // as writable but NON-configurable, so those can only be written over (to
  // undefined, then back to the saved value), never deleted.
  let savedDispatchers: Array<PropertyDescriptor | undefined> = [];
  let savedOam: PropertyDescriptor | undefined;
  // The settle cap is raised from 250 ms so "waited the window" (>= 990) and
  // "did not wait" (< 750) sit far apart under a loaded worker pool.
  const CAP_MS = 1000;

  const globals = globalThis as Record<symbol, unknown>;
  const versions = process.versions as Record<string, string | undefined>;
  function setOam(value: string | undefined): void {
    if (value === undefined) delete versions.oam;
    else Object.defineProperty(process.versions, "oam", { value, configurable: true, enumerable: true });
  }

  beforeEach(() => {
    savedDispatchers = KEYS.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
    savedOam = Object.getOwnPropertyDescriptor(process.versions, "oam");
    KEYS.forEach((key, i) => {
      if (savedDispatchers[i]?.configurable === false) globals[key] = undefined;
      else delete globals[key];
    });
    // Every test starts as plain Node; the oam ones opt in.
    setOam(undefined);
    process.env.CADDY_ADMIN_URL = "http://localhost:2019";
    process.env.CADDY_MAX_RETRIES = "0";
    globalThis.fetch = vi.fn(async () => new Response("", { status: 200 })) as unknown as typeof fetch;
    vi.resetModules();
  });

  afterEach(() => {
    KEYS.forEach((key, i) => {
      const descriptor = savedDispatchers[i];
      if (!descriptor) delete globals[key];
      else if (descriptor.configurable) Object.defineProperty(globalThis, key, descriptor);
      else globals[key] = descriptor.value;
    });
    if (savedOam) Object.defineProperty(process.versions, "oam", savedOam);
    else delete versions.oam;
    globalThis.fetch = originalFetch;
    if (savedUrl !== undefined) process.env.CADDY_ADMIN_URL = savedUrl;
    else delete process.env.CADDY_ADMIN_URL;
    if (savedRetries !== undefined) process.env.CADDY_MAX_RETRIES = savedRetries;
    else delete process.env.CADDY_MAX_RETRIES;
    vi.resetModules();
  });

  async function timed(call: (api: typeof import("../api.js")) => Promise<{ ok: boolean }>): Promise<number> {
    const api = await import("../api.js");
    api.__testing.setSettleCapMs(CAP_MS);
    const started = performance.now();
    await call(api);
    return performance.now() - started;
  }
  const configChange = (api: typeof import("../api.js")) => api.configPost("apps/http/servers/srv0/routes", {});

  it("waits the fixed settle window after a config change on oam", async () => {
    setOam("0.18.0");
    expect(await timed(configChange)).toBeGreaterThanOrEqual(CAP_MS - 10);
  });

  // A load that fails while provisioning has already restarted the admin
  // endpoint before Caddy answers, so a failure settles like a success.
  it("waits the fixed settle window after a config change Caddy rejected, on oam", async () => {
    setOam("0.18.0");
    globalThis.fetch = vi.fn(
      async () => new Response('{"error":"loading new config: unknown module"}', { status: 500 }),
    ) as unknown as typeof fetch;
    expect(await timed(configChange)).toBeGreaterThanOrEqual(CAP_MS - 10);
  });

  it("does not wait on a non-oam runtime whose dispatcher cannot be hooked", async () => {
    expect(await timed(configChange)).toBeLessThan(750);
  });

  it("does not wait after a read, even on oam", async () => {
    setOam("0.18.0");
    expect(await timed((api) => api.configGet("apps"))).toBeLessThan(750);
  });
});
