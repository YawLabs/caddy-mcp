import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerPrompts } from "./prompts.js";
import { warnIfInvalidReadOnlyFlag } from "./readonly.js";
import { registerResources } from "./resources.js";
import { registerAdaptTools } from "./tools/adapt.js";
import { registerConfigTools } from "./tools/config.js";
import { registerOperationalTools } from "./tools/operational.js";
import { registerRouteTools } from "./tools/routes.js";
import { registerTlsTools } from "./tools/tls.js";

// __VERSION__ is substituted at build time by the single-binary esbuild build
// (scripts/build-binary-oam.mjs defines it). The oam bundle is CJS, where
// `import.meta.url` is empty -- so calling `createRequire(import.meta.url)` at
// load time would throw ERR_INVALID_ARG_VALUE and crash the binary. Prefer the
// define when present; fall back to the createRequire+package.json read only
// when unbundled (ESM/dist or running from source), where `import.meta.url` is
// a real URL.
declare const __VERSION__: string;
function resolveVersion(): string {
  if (typeof __VERSION__ !== "undefined") return __VERSION__;
  return createRequire(import.meta.url)("../package.json").version;
}
export const version = resolveVersion();

/**
 * Server-level instructions returned in the MCP handshake. A host surfaces
 * these once per session instead of charging every tool description for the
 * same ground rules.
 */
export const SERVER_INSTRUCTIONS =
  "Manage Caddy through its admin API. Config paths address the Caddy JSON config tree ('' is the root). " +
  "Destructive actions (caddy_load, caddy_config_delete, caddy_config_by_id delete, caddy_remove_route, root writes, " +
  "caddy_revert apply, caddy_stop) require confirm=true. caddy_config_by_id and the route tools read through the same " +
  "path they write, so a write after one of those reads carries If-Match; a 412 means the config changed -- re-read and " +
  "retry. Whole-config changes snapshot the prior config (last 10) for caddy_revert. " +
  "When CADDY_MCP_READONLY is set the server is read-only: every mutating tool and action refuses without " +
  "contacting Caddy -- use the read tools (caddy_status, caddy_list_servers, caddy_list_routes, caddy_upstreams, " +
  "caddy_pki, caddy_metrics, caddy_tls status/ech_status, caddy_revert list/diff) for diagnosis.";

export function createCaddyServer(): McpServer {
  warnIfInvalidReadOnlyFlag();
  const server = new McpServer({ name: "caddy-mcp", version }, { instructions: SERVER_INSTRUCTIONS });
  registerConfigTools(server);
  registerRouteTools(server);
  registerAdaptTools(server);
  registerTlsTools(server);
  registerOperationalTools(server);
  registerResources(server);
  registerPrompts(server);
  return server;
}

export async function startServer(): Promise<void> {
  const server = createCaddyServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
