/**
 * Opt-in read-only mode, `CADDY_MCP_READONLY=1` (or `true`, any case, trimmed).
 *
 * The only guard against a config change today is the per-tool `confirm=true`
 * gate, which the MODEL has to honor -- and several mutating calls need no
 * confirm at all (`caddy_config_set` at a leaf path, `caddy_reverse_proxy`,
 * `caddy_add_route`, `caddy_config_by_id` action=set). Pointing an agent at a
 * production Caddy for diagnosis is an ordinary thing to do, and in that setup
 * the safety should not depend on prompt-level instructions. With the flag set,
 * every mutating tool and every mutating action of a mixed tool refuses BEFORE
 * any request reaches Caddy -- the tools stay registered so the model sees the
 * refusal and why, instead of wondering where the tool went.
 *
 * Anything not in TRUTHY or FALSY is off and warns once on stderr (via
 * warnIfInvalidReadOnlyFlag at server creation), matching how CADDY_MCP_SANDBOX
 * treats a value it cannot read -- a typo must not silently narrow the server
 * in a way the operator did not ask for, and must not silently widen it either.
 */

const TRUTHY = new Set(["1", "true"]);
const FALSY = new Set(["", "0", "false", "off", "no"]);

export interface ReadOnlyFlag {
  enabled: boolean;
  /** Non-empty, and neither a truthy nor a falsy spelling: treated as off. */
  invalid: boolean;
}

export function parseReadOnlyFlag(raw: string | undefined): ReadOnlyFlag {
  const value = (raw ?? "").trim().toLowerCase();
  if (TRUTHY.has(value)) return { enabled: true, invalid: false };
  if (FALSY.has(value)) return { enabled: false, invalid: false };
  return { enabled: false, invalid: true };
}

/** Whether the server is in read-only mode right now (the env var is read per call so tests can toggle it). */
export function isReadOnly(): boolean {
  return parseReadOnlyFlag(process.env.CADDY_MCP_READONLY).enabled;
}

const ALLOW_HINT = "Unset CADDY_MCP_READONLY (or set it to 0) to allow writes.";

/** The refusal for a mutating tool called in read-only mode. Never touches the API. */
export function readOnlyToolRefusal(tool: string, detail: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Error: CADDY_MCP_READONLY is set, so caddy-mcp is in read-only mode: ${tool} was refused and no change was ` +
          `sent to Caddy. ${detail} ${ALLOW_HINT}`,
      },
    ],
  };
}

/** The refusal for a mutating ACTION of a mixed read/write tool called in read-only mode. */
export function readOnlyActionRefusal(tool: string, action: string, allowed: readonly string[]) {
  const allowedText = allowed.map((a) => JSON.stringify(a)).join(", ");
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Error: CADDY_MCP_READONLY is set, so caddy-mcp is in read-only mode: ${tool} action ${JSON.stringify(action)} ` +
          `was refused and no change was sent to Caddy. Read-only mode allows only: ${allowedText}. ${ALLOW_HINT}`,
      },
    ],
  };
}

let warned = false;

/**
 * Say so once on stderr when CADDY_MCP_READONLY holds a value that is neither
 * truthy nor falsy -- the mode stays OFF, and the operator hears about it rather
 * than assuming a typo ("yes", "on") turned it on.
 */
export function warnIfInvalidReadOnlyFlag(): void {
  if (warned) return;
  const raw = process.env.CADDY_MCP_READONLY;
  if (!parseReadOnlyFlag(raw).invalid) return;
  warned = true;
  console.error(
    `caddy-mcp: CADDY_MCP_READONLY=${JSON.stringify(raw)} is not 1 or true; running with writes allowed.\n`,
  );
}

export const __testing = {
  resetReadOnlyWarning(): void {
    warned = false;
  },
};
