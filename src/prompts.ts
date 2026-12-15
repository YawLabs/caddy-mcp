import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/**
 * Server-side workflow prompts. Each one is a short recipe an MCP host can
 * surface as a slash command / template; the text names the caddy_* tools the
 * model should call and the order, nothing more. No I/O: a prompt is static
 * guidance, so a host can render it without touching Caddy.
 */
export function registerPrompts(server: McpServer) {
  server.registerPrompt(
    "add_reverse_proxy",
    {
      title: "Add a reverse proxy",
      description: "Route a host or path to one or more upstreams with caddy_reverse_proxy.",
      argsSchema: {
        from: z.string().describe("Host or host/path to match, e.g. api.example.com or example.com/api/*"),
        to: z.string().describe("Upstream address, e.g. localhost:3000 or https://backend.example.com"),
      },
    },
    async ({ from, to }) => ({
      description: `Add a reverse proxy route for ${from} -> ${to}`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Add a reverse proxy on this Caddy instance from ${from} to ${to}.\n\n` +
              `1. Call caddy_list_servers to see the configured servers.\n` +
              `2. Call caddy_reverse_proxy with from: ${JSON.stringify(from)}, to: ${JSON.stringify([to])}, ` +
              `and a stable id (e.g. a name derived from the host) so repeat calls replace the route in place.\n` +
              `3. If the server does not exist, pass listen: [":443"] to create it in the same call.\n` +
              `4. Call caddy_status afterwards to confirm the server's routes and TLS state.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "enable_https",
    {
      title: "Enable automatic HTTPS",
      description: "Configure the ACME email and check the TLS state for a site.",
      argsSchema: {
        email: z.string().describe("ACME account email address"),
      },
    },
    async ({ email }) => ({
      description: `Set the ACME email to ${email} and review TLS`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Configure automatic HTTPS on this Caddy instance with the ACME email ${email}.\n\n` +
              `1. Call caddy_tls with action: "status" to see the current TLS config.\n` +
              `2. Call caddy_tls with action: "set_email", email: ${JSON.stringify(email)}.\n` +
              `3. Call caddy_status to confirm which servers get automatic HTTPS. ` +
              `Note that *.ts.net hosts use Caddy's built-in Tailscale certificate manager instead of ACME ` +
              `(tailnet HTTPS must be enabled; Caddy needs root or TS_PERMIT_CERT_UID).`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "rollback_config",
    {
      title: "Roll back the Caddy config",
      description: "List config snapshots and restore one with caddy_revert.",
    },
    async () => ({
      description: "Roll back the most recent Caddy config change",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Roll back the last Caddy config change.\n\n` +
              `1. Call caddy_revert with action: "list" to see the snapshots (index 0 is the most recent).\n` +
              `2. Call caddy_revert with action: "apply", index: 0, confirm: true to restore it.\n` +
              `3. Call caddy_status to confirm the restored config is live.`,
          },
        },
      ],
    }),
  );
}
