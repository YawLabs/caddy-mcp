import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as api from "../api.js";
import { formatResult, formatWarning } from "../format.js";

interface AdaptResponse {
  result?: unknown;
  warnings?: unknown;
}

export function registerAdaptTools(server: McpServer) {
  server.tool(
    "caddy_adapt",
    "Convert a config in any registered adapter format to Caddy JSON without loading it. Useful for previewing what a Caddyfile produces, or for porting from nginx/yaml configs when Caddy is built with the matching adapter module ('caddyfile' is built-in; 'nginx', 'yaml', etc. require their adapter modules to be compiled into the Caddy binary). Returns the adapted JSON and any warnings separately. " +
      "One exception to 'without loading it': on Caddy <= 2.11.4 a Caddyfile 'order' global option is not preview-only. It mutates that Caddy process's directive order, so it carries into every later Caddyfile adapt or load there, " +
      "and an 'order' line that FAILS (unknown target, bad positional, extra arg) still removes the directive it names -- later Caddyfiles using that directive then fail with \"directive 'X' is not an ordered HTTP handler\" until another " +
      "'order' line re-places it or Caddy restarts. Fixed upstream in caddyserver/caddy#7995, released in v2.11.6.",
    {
      config: z.string().describe("The raw config text (e.g., Caddyfile contents, nginx.conf, yaml)"),
      adapter: z
        .string()
        .regex(/^[a-z0-9_-]+$/, "Adapter must be lowercase alphanumeric, hyphens, or underscores")
        .max(64)
        .optional()
        .default("caddyfile")
        .describe(
          "Config format adapter. Must match an adapter Caddy was built with. Built-in: 'caddyfile' (default). Common external adapters: 'nginx' (caddy-nginx-adapter), 'yaml' (caddy-yaml).",
        ),
    },
    // readOnly/idempotent stay TRUE on purpose, despite the 'order' side effect
    // the description admits on Caddy <= 2.11.4. That mutation is a Caddy bug
    // (fixed in v2.11.6), touches no config, and only bites a Caddyfile that
    // itself carries an 'order' line; marking the whole tool as writing would
    // have hosts gate every preview -- the tool's entire purpose -- on a
    // corner case the description already spells out for the caller.
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ config, adapter }) => {
      const res = await api.adapt<AdaptResponse>(config, adapter);
      if (!res.ok) return formatResult(res);
      const data: AdaptResponse = res.data ?? {};
      const warnings: unknown[] = Array.isArray(data.warnings) ? data.warnings : [];
      const result = data.result;
      const content: { type: "text"; text: string }[] = [];
      if (warnings.length > 0) {
        // The same rendering caddy_load gives its adapter warnings (format.ts):
        // `file:line (directive): message`, each part only when Caddy sent it,
        // and anything off that shape as its JSON.
        const warnLines = warnings.map(formatWarning);
        content.push({ type: "text" as const, text: `Warnings:\n${warnLines.join("\n")}` });
      }
      content.push({
        type: "text" as const,
        text: result !== undefined ? JSON.stringify(result, null, 2) : "OK (no output)",
      });
      return { content };
    },
  );
}
