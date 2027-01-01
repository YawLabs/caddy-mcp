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
              `2. Call caddy_revert with action: "diff", index: 0 to preview what restoring it would change (it takes no confirm and writes nothing).\n` +
              `3. If the preview shows the change you want to undo, call caddy_revert with action: "apply", index: 0, confirm: true to restore it.\n` +
              `4. Call caddy_status to confirm the restored config is live.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "diagnose_upstream",
    {
      title: "Diagnose a failing upstream (502/503)",
      description:
        "Triage order for a reverse proxy returning 502/503 or timing out: servers, routes, upstream health, TLS.",
      argsSchema: {
        host: z.string().describe("Host or host/path whose upstream is failing, e.g. api.example.com"),
      },
    },
    async ({ host }) => ({
      description: `Diagnose the upstream behind ${host}`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `A request for ${host} is failing with a 502/503 or timing out. Diagnose it in this order, and report what each ` +
              `step shows before recommending a change:\n\n` +
              `1. Call caddy_status to confirm Caddy is reachable and to see which server and routes handle ${host}.\n` +
              `2. Call caddy_list_routes for the server holding ${host} and find the matching reverse_proxy route: note every ` +
              `configured upstream dial address.\n` +
              `3. Call caddy_upstreams with health: true to compare the configured dials against Caddy's live upstream list ` +
              `(fails, num_requests, healthy). Remember /reverse_proxy/upstreams is not the configured list on Caddy 2.11.2+: ` +
              `dynamic upstreams linger ~1 h and an in-flight backend can appear twice (do not sum num_requests).\n` +
              `4. Call caddy_metrics with filter: "caddy_http_request" to see request and error counts, and with ` +
              `filter: "reverse_proxy" for the upstreams_healthy gauge when health=true showed nothing. ` +
              `(The filter matches metric NAMES only, not labels.)\n` +
              `5. Call caddy_pki to check the local CA's certificates have not expired, and caddy_tls with action: "status" ` +
              `to see the ACME configuration.\n\n` +
              `Do not change the config while diagnosing. If the fix is clear (e.g. a stale upstream), propose it with the ` +
              `exact caddy_reverse_proxy call and wait for confirmation before writing.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "add_subdomain",
    {
      title: "Bind a subdomain to an upstream",
      description: "Create the server if needed and route a subdomain to an upstream with a stable id.",
      argsSchema: {
        host: z.string().describe("Subdomain to bind, e.g. app.example.com"),
        upstream: z.string().describe("Upstream address, e.g. localhost:3000"),
      },
    },
    async ({ host, upstream }) => ({
      description: `Bind ${host} to ${upstream}`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Route ${host} to ${upstream} on this Caddy instance.\n\n` +
              `1. Call caddy_list_servers to see which servers exist and what they listen on.\n` +
              `2. Call caddy_reverse_proxy with from: ${JSON.stringify(host)}, to: ${JSON.stringify([upstream])}, and a ` +
              `stable id derived from the host (e.g. ${JSON.stringify(`sub-${host}`)}) so repeat calls replace the route in ` +
              `place instead of duplicating it.\n` +
              `3. If the server you are targeting (default srv0) does not exist yet, add listen: [":443"] to the same ` +
              `call so it is created with this route (strictly-create, never overwrites an existing server; listen is ` +
              `ignored when the server already exists).\n` +
              `4. Call caddy_status to confirm the server carries the route and that automatic HTTPS is enabled for ` +
              `${host}. If the host is a *.ts.net name, Caddy's Tailscale certificate manager issues it instead of ACME.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "migrate_caddyfile",
    {
      title: "Migrate a Caddyfile to JSON",
      description: "Adapt a Caddyfile, review the JSON and any warnings, then load it with confirm.",
      argsSchema: {
        caddyfile: z.string().describe("The Caddyfile text to convert"),
      },
    },
    async ({ caddyfile }) => ({
      description: "Convert a Caddyfile to JSON, review it, then apply it",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Convert this Caddyfile to Caddy JSON and apply it if it looks right.\n\n` +
              `\`\`\`\n${caddyfile}\n\`\`\`\n\n` +
              `1. Call caddy_adapt with config: the Caddyfile text (format "caddyfile" is the default) and inspect the ` +
              `returned JSON and any adapter warnings. Note: on Caddy <= 2.11.4 a Caddyfile 'order' option mutates the ` +
              `process's directive order even during adapt.\n` +
              `2. Call caddy_config_get to read the running config and compare the servers/routes the adapted JSON would ` +
              `replace.\n` +
              `3. Summarize the differences and the warnings to the user, and ask for confirmation before loading.\n` +
              `4. Only after the user confirms: call caddy_load with format: "caddyfile", config: the Caddyfile text, and ` +
              `confirm: true (or pass the adapted JSON with format: "json"). The prior config is snapshotted first so ` +
              `caddy_revert can restore it.\n` +
              `5. Call caddy_status to confirm the new config is live.`,
          },
        },
      ],
    }),
  );
}
