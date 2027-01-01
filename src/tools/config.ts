import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ApiResponse } from "../api.js";
import * as api from "../api.js";
import { summarizeConfigDiff } from "../configdiff.js";
import { errorMessage, formatResult } from "../format.js";
import { isReadOnly, readOnlyActionRefusal, readOnlyToolRefusal } from "../readonly.js";
import { getSnapshot, isSnapshotableConfig, listSnapshots, saveSnapshot } from "../snapshots.js";
import { NAME_PATTERN } from "./routes.js";

// Whether a path addresses the config ROOT is decided by api.isRootConfigPath,
// which runs the SAME normalization the request functions do. It used to be a
// private copy of that regex here, with a note that the two had to stay in
// step -- and they did not: Caddy strips a trailing "..." segment before it
// picks a method, so "..." reached Caddy as the root while the copy here called
// it a leaf, and a root unload went through caddy_config_delete's leaf branch
// with no snapshot and no warning. One predicate, one place to be wrong.

/**
 * The `admin.listen` a config supplies, when it supplies one worth reporting.
 *
 * Only a NON-EMPTY string counts. Caddy substitutes DefaultAdminListen for an
 * absent or empty Listen (admin.go:398-402 and :1391-1398 at v2.11.4), so the
 * near-universal `{"admin":{"config":{"persist":false}}}`, and a block carrying
 * only origins / enforce_origin / identity / remote, bind to the same address a
 * config with no admin key does: nothing to report. Anything that is not a
 * config object -- Caddy answers a config-less instance with a literal `null`,
 * and a caller may hand caddy_config_set any JSON value -- yields undefined.
 */
function adminListenOf(config: unknown): string | undefined {
  if (!isSnapshotableConfig(config)) return undefined;
  const adm = config.admin;
  if (adm === null || typeof adm !== "object" || Array.isArray(adm)) return undefined;
  const listen = (adm as { listen?: unknown }).listen;
  return typeof listen === "string" && listen !== "" ? listen : undefined;
}

/** Does the config disable Caddy's admin endpoint outright (`admin.disabled: true`)? */
function adminDisabledIn(config: unknown): boolean {
  if (!isSnapshotableConfig(config)) return false;
  const adm = config.admin;
  return (
    adm !== null && typeof adm === "object" && !Array.isArray(adm) && (adm as { disabled?: unknown }).disabled === true
  );
}

/**
 * What a whole-config change says about the snapshot it did or did not take.
 * Shared by the root branches of caddy_config_delete and caddy_config_set so
 * the two report the same outcomes in the same words.
 *
 * Only two outcomes reach here: every whole-config change now refuses to run
 * when its pre-read fails (priorReadRefusal), so "nothing was captured" can
 * only mean the read SUCCEEDED with a body that is not a JSON object -- Caddy
 * answers a config-less instance with a literal `null` -- and the wording must
 * not blame a read failure that did not happen.
 */
function priorConfigNote(kept: boolean, trigger: string): string {
  if (kept) {
    return ` The prior config was saved as snapshot [0] (trigger=${trigger}): caddy_revert { action: "apply", index: 0, confirm: true } restores it.`;
  }
  return " Warning: the prior config was empty or not a JSON object, so no snapshot was captured -- there was nothing to restore.";
}

/**
 * The refusal for a whole-config change whose pre-read failed. Every such
 * change (caddy_load, and the root branches of caddy_config_set /
 * caddy_config_delete / caddy_config_by_id) reads the
 * current config first so it can snapshot it, and every one of their confirm
 * texts promises that snapshot. Going ahead without it would replace a config
 * that is then recorded nowhere, which is the one outcome the snapshot ring
 * exists to prevent -- so nothing is sent, and the read's own error is passed
 * through. A read can fail transiently (Caddy restarts its admin listener on
 * every config change), so a retry is the usual way out.
 */
function priorReadRefusal(current: ApiResponse, change: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Error: could not read the current config before ${change}, so it could not be snapshotted and the change ` +
          `could not be reverted. Nothing was changed. Retry once the config can be read (caddy_config_get shows the ` +
          `same error).\n${errorMessage(current)}`,
      },
    ],
  };
}

/**
 * Where the admin endpoint went in a sentence, the tail every address note
 * shares. The address cases stay hedged for the reasons the delete branch
 * gives -- $CADDY_ADMIN lives in Caddy's environment, and a listen of
 * "{env.X}" can expand to empty and mean the default too.
 */
function adminUrlTail(): string {
  return `CADDY_ADMIN_URL (${api.getBaseUrl()}) may no longer reach it.`;
}

/**
 * What a whole-config write did to Caddy's admin endpoint, as far as this
 * client can tell. Empty only when nothing can have moved.
 *
 * Unlike a root delete, a root caddy_config_set holds BOTH sides: the replaced
 * config and the value that replaced it. The endpoint moves when the two
 * resolve to different addresses, in either direction -- a new config that ADDS
 * an admin.listen moves it away from the address CADDY_ADMIN_URL was pointed at
 * just as surely as one that drops it. And a value with `admin.disabled` leaves
 * no endpoint at all: Caddy stops the old listener and returns before binding a
 * new one (admin.go:383-408 at v2.11.4). `disabled` is a plain bool, so that
 * case is stated flatly; the address cases stay hedged (adminUrlTail).
 *
 * `prior` is the replaced config as read. Every caller but one only gets here
 * after a read that succeeded (priorReadRefusal), so a non-object `prior` is a
 * config-less instance, known to set no admin.listen. The exception is a
 * caddy_revert apply whose read failed, which goes through
 * unreadPriorRevertAdminNote and adds the "could not be read" hedge.
 */
function rootWriteAdminNote(prior: unknown, value: unknown): string {
  if (adminDisabledIn(value)) {
    return " The new config sets admin.disabled, so Caddy no longer answers on ANY admin address: neither this server nor caddy_revert can reach it until Caddy is restarted with a config that does not disable the admin endpoint.";
  }
  const before = adminListenOf(prior);
  const after = adminListenOf(value);
  if (before !== undefined && after !== before) {
    return (
      ` The replaced config set admin.listen to "${before}"` +
      (after !== undefined ? ` and the new one sets it to "${after}".` : " and the new one sets none.") +
      ` Unless those resolve to the same address, the admin endpoint has moved (to the new value, or back to the default: ` +
      `localhost:2019 unless $CADDY_ADMIN is set in Caddy's environment) and ${adminUrlTail()}`
    );
  }
  if (before === undefined && after !== undefined) {
    return ` The new config sets admin.listen to "${after}". If that is not the address Caddy was already on, the admin endpoint has moved there and ${adminUrlTail()}`;
  }
  return "";
}

/**
 * The admin note for a caddy_revert apply whose pre-read FAILED -- the one
 * whole-config change that goes ahead without it (see the apply branch). The
 * applied snapshot's own admin block is known, so a disabled or explicit
 * admin.listen is reported as rootWriteAdminNote would. Otherwise the replaced
 * config may have set an admin.listen of its own, in which case the endpoint
 * has moved back to the default -- or it may not have, and nothing moved. This
 * client cannot tell which, so the note names both rather than picking one:
 * silence would read as "nothing moved", which is only one of the two
 * possibilities.
 */
function unreadPriorRevertAdminNote(value: unknown): string {
  const known = rootWriteAdminNote(undefined, value);
  if (known !== "") return known;
  return (
    " The replaced config could not be read, so this server cannot tell whether it set an admin.listen of its own. " +
    "If it did, and that was not Caddy's default admin address, the endpoint has moved back to the default " +
    `(localhost:2019, unless $CADDY_ADMIN is set in Caddy's environment) and ${adminUrlTail()}`
  );
}

/**
 * What a successful `caddy_revert apply` adds about the change it just made:
 * the same structural summary `action: "diff"` would have shown before the
 * revert, computed from the config read just before the load and the snapshot
 * applied. Empty in exactly the cases where there is nothing trustworthy to
 * compare:
 *
 * - the pre-revert read failed (`!current.ok`), so the "before" side is
 *   unknown -- the success message already warns that the replaced config went
 *   unrecorded, and a summary built from nothing would be fiction;
 * - the read returned a non-object body (Caddy's literal `null` on a
 *   config-less instance), which `isSnapshotableConfig` rejects, and which the
 *   summary's top-level-type line would only dress up as a diff.
 *
 * A config that deep-equals the snapshot is still reported, as one plain
 * "none" line rather than an empty block after the lead.
 */
function revertDiffNote(current: ApiResponse, target: unknown): string {
  if (!current.ok || !isSnapshotableConfig(current.data)) return "";
  const { summary, identical } = summarizeConfigDiff(current.data, target);
  if (identical) return `\n\nChanges this revert makes: none -- ${summary}`;
  return `\n\nChanges this revert makes:\n${summary}`;
}

/**
 * The admin note for a Caddyfile load: the "before" half of rootWriteAdminNote.
 * A Caddyfile is adapted inside Caddy, so this client never sees the
 * admin.listen it produces -- judging the Caddyfile string as a config object
 * would wrongly say the new config "sets none". What it CAN see is the replaced
 * config: when that set an admin.listen, the endpoint moves unless the
 * Caddyfile's global `admin` option names the same address, and the operator
 * needs to hear that. A replaced config that set none leaves only the
 * Caddyfile's own `admin` option to move it, which caddy_adapt shows.
 */
function caddyfileLoadAdminNote(prior: unknown): string {
  const before = adminListenOf(prior);
  if (before === undefined) return "";
  return (
    ` The replaced config set admin.listen to "${before}", and this server cannot see the admin address the Caddyfile ` +
    `adapts to (caddy_adapt shows it). Unless its global 'admin' option names the same address, the admin endpoint has ` +
    `moved (to that address, or back to the default: localhost:2019 unless $CADDY_ADMIN is set in Caddy's environment) ` +
    `and ${adminUrlTail()}`
  );
}

/**
 * The admin note for a whole-config delete. The endpoint only MOVES when the
 * unloaded block supplied a `listen` that differs from DefaultAdminListen --
 * NOT on the mere presence of an 'admin' key (adminListenOf spells out why).
 * Hedged because this client cannot resolve the two things that decide it:
 * $CADDY_ADMIN lives in Caddy's environment, not ours, and Caddy runs `listen`
 * through the Replacer before the empty test (admin.go:1392-1398), so "{env.X}"
 * can expand to empty and mean the default too.
 */
function rootDeleteAdminNote(prior: unknown): string {
  const listen = adminListenOf(prior);
  if (listen === undefined) return "";
  return ` The unloaded config set admin.listen to "${listen}". If that was not already Caddy's default admin address, the endpoint has moved back to the default (localhost:2019, unless $CADDY_ADMIN is set in Caddy's environment) and ${adminUrlTail()}`;
}

/**
 * The one snapshot rule every whole-config change follows (caddy_load,
 * caddy_revert apply, and the root branches of caddy_config_set /
 * caddy_config_delete / caddy_config_by_id): push the config read just before
 * the change, once the change has come back, and only when it may have applied
 * -- a success, or a deadline that fired (`outcomeUnknown`). Caddy goes on
 * applying a config change after the client hangs up and a timed-out change is
 * never replayed, so that config is recorded nowhere else. A plain failure
 * changed nothing server-side, and a snapshot for it would only push the
 * operator's older rollback targets one slot deeper. Returns whether the prior
 * config is held as snapshot [0].
 *
 * `dedupe` (caddy_load) skips the push when the prior config deep-equals the
 * newest snapshot's: re-loading the same config pushes the same config each
 * time, and ten such loads would otherwise flush every older rollback target
 * out of the 10-deep ring. Snapshot [0] already holds exactly that config, so
 * the result is still "kept".
 */
function keepPriorConfig(res: ApiResponse, current: ApiResponse, trigger: string, dedupe = false): boolean {
  const kept = (res.ok || res.outcomeUnknown === true) && current.ok && isSnapshotableConfig(current.data);
  if (!kept) return false;
  const newest = listSnapshots()[0];
  if (dedupe && newest !== undefined && isDeepStrictEqual(newest.config, current.data)) return true;
  saveSnapshot(current.data, trigger);
  return true;
}

/** The opening of every "the change timed out, but the prior config was kept" error; `change` is "write", "load", ... */
function keptAnywayLead(change: string, trigger: string): string {
  return `The pre-${change} config was kept anyway, as snapshot [0] (trigger=${trigger})`;
}

/**
 * The result for a whole-config change whose deadline fired (`outcomeUnknown`).
 * One builder for every such change, so none of them drops a part the others
 * carry -- caddy_load and caddy_revert used to omit the admin note that a root
 * caddy_config_set gave:
 *
 * - the snapshot part, when the prior config was kept: what restores it
 *   (`keptPart` replaces the default wording, for caddy_revert's index shift);
 * - the admin part, whenever the admin note is non-empty, kept or not: its
 *   admin.disabled and new-listen cases depend only on the new config, and an
 *   operator whose change disabled or moved the endpoint needs to hear it most
 *   when the next re-read fails;
 * - the tail, when kept: a change that did not apply leaves that snapshot as
 *   simply the config read just before it.
 *
 * With neither a snapshot nor a note there is nothing to add, and the timeout
 * is passed through as the api layer worded it.
 */
function timedOutChange(
  res: ApiResponse,
  o: { change: string; trigger: string; kept: boolean; adminNote: string; undid: string; keptPart?: string },
) {
  const snapshotPart = o.kept
    ? (o.keptPart ??
      `${keptAnywayLead(o.change, o.trigger)}: if this ${o.change} did apply, caddy_revert { action: "apply", index: 0, ` +
        `confirm: true } restores what it ${o.undid}, as long as this server can still reach Caddy's admin endpoint.`)
    : "";
  const adminPart = o.adminNote ? `If the ${o.change} applied:${o.adminNote}` : "";
  if (!snapshotPart && !adminPart) return formatResult(res);
  const tail = o.kept ? "If it did not apply, that snapshot is simply the config read just before it was sent." : "";
  return formatResult({
    ...res,
    error: `${res.error}\n${[snapshotPart, adminPart, tail].filter(Boolean).join(" ")}`,
  });
}

/** Which Caddy verb each write mode sends: PATCH, POST or PUT. */
type WriteMode = "overwrite" | "append" | "insert";

/**
 * Send a write in `mode`. PATCH is the default for anything that is not
 * 'append' or 'insert' -- the same default zod gives the schema and
 * caddy_config_by_id's own verb pick -- so a mode that reaches here undefined
 * (a handler called without zod) is the idempotent overwrite, never a POST.
 */
function writeAt(mode: WriteMode, path: string, value: unknown): Promise<ApiResponse> {
  return mode === "append"
    ? api.configPost(path, value)
    : mode === "insert"
      ? api.configPut(path, value)
      : api.configPatch(path, value);
}

/**
 * The refusal for a whole-config write sent without confirm=true. `target` is
 * one sentence saying why this call addresses the root; `narrower` says how to
 * change one part of the config instead. Shared by caddy_config_set (a root
 * path) and caddy_config_by_id (an @id that names the root), so the two warn
 * in the same words.
 */
function rootWriteRefusal(target: string, narrower: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Refusing to write the ENTIRE config without confirm=true. ${target} This call REPLACES the whole configuration ` +
          `with \`value\` ('overwrite' and 'append' both do, and Caddy runs it exactly as caddy_load would; after a root ` +
          `caddy_config_delete 'overwrite' answers 404 instead, while 'insert' succeeds only then and answers 409 otherwise): ` +
          `every app, server and route not in \`value\` is discarded, and so is the 'admin' block unless \`value\` carries ` +
          `one. Caddy then re-binds its admin endpoint to the new config's admin.listen, or to its default address ` +
          `(localhost:2019, or $CADDY_ADMIN in Caddy's environment) when it sets none, or to no address at all when it sets ` +
          `admin.disabled; and if CADDY_ADMIN_URL points anywhere else neither this server nor caddy_revert can reach Caddy ` +
          `afterwards. The current config is snapshotted first, so caddy_revert can restore it while Caddy is still ` +
          `reachable. To change one part of the config, ${narrower}; to replace all of it deliberately, caddy_load does the ` +
          `same behind the same gate. Re-run with confirm:true to proceed.`,
      },
    ],
  };
}

/**
 * A confirmed whole-config write: PATCH, POST or PUT at the config root.
 *
 * Caddy never distinguishes the root from a leaf: PATCH and POST at `/config/`
 * set `rawCfg["config"]` to the body (admin.go:1279 and :1296 at v2.11.4) and
 * run it -- the same full replace as `POST /load`. It takes the 'admin' block
 * with it unless the new value carries one, after which Caddy re-binds its
 * admin endpoint to the new config's admin.listen or to DefaultAdminListen
 * (admin.go:398-402 and :411). So this has to leave something to revert to and
 * say where the endpoint went. `/id/<id>` for an @id that names the root is the
 * same request (Caddy resolves it to `/config`; verified against 2.11.4 for
 * PATCH, POST, PUT and DELETE), which is why caddy_config_by_id comes here too.
 *
 * Same pattern as rootConfigDelete, and for the same reasons (see there): read
 * first, so the write carries the If-Match for exactly the config being
 * snapshotted; send the CANONICAL "" rather than the caller's spelling, so the
 * request hits the same cache key the read filled and never the `/config//`
 * redirect; and defer the snapshot push until the write has come back, keeping
 * it only for a success or a deadline that fired -- Caddy goes on applying a
 * config change after the client hangs up, and a timed-out change is never
 * replayed. `trigger` names the calling tool on the snapshot and in the reply.
 */
async function rootConfigWrite(mode: WriteMode, value: unknown, trigger: string) {
  const current = await api.configGet();
  if (!current.ok) return priorReadRefusal(current, "replacing it");
  const res = await writeAt(mode, "", value);
  const kept = keepPriorConfig(res, current, trigger);
  // Computed once, from the same evidence, for both the success message and
  // the timed-out one below -- so the two can never make different claims
  // about where the admin endpoint went.
  const adminNote = rootWriteAdminNote(current.data, value);
  if (!res.ok) {
    if (res.outcomeUnknown) {
      return timedOutChange(res, { change: "write", trigger, kept, adminNote, undid: "replaced" });
    }
    return formatResult(res);
  }
  const note = priorConfigNote(kept, trigger);
  return {
    content: [
      {
        type: "text" as const,
        text: `Replaced the entire config (every app and server, and the 'admin' block).${note}${adminNote}`,
      },
    ],
  };
}

/** The refusal for a whole-config delete sent without confirm=true; `target` as for rootWriteRefusal. */
function rootDeleteRefusal(target: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Refusing to delete the ENTIRE config without confirm=true. ${target} This unloads every app and server, and ` +
          `the 'admin' block with them: Caddy then re-binds its admin endpoint to its default address (localhost:2019, or ` +
          `$CADDY_ADMIN in Caddy's environment), and if CADDY_ADMIN_URL points anywhere else neither this server nor ` +
          `caddy_revert can reach Caddy afterwards. The current config is snapshotted first, so caddy_revert can restore it ` +
          `while Caddy is still reachable. To REPLACE the config rather than unload it, use caddy_load. Re-run with ` +
          `confirm:true to proceed.`,
      },
    ],
  };
}

/**
 * A confirmed whole-config delete: DELETE at the config root.
 *
 * Caddy deletes the "config" key itself, marshals the result to null and runs
 * it, which unloads every app AND drops the admin block -- the admin endpoint
 * then falls back to DefaultAdminListen (localhost:2019, or $CADDY_ADMIN in
 * Caddy's environment). Verified against Caddy 2.11.4: after DELETE /config/ on
 * an instance whose config set admin.listen, the configured port closed and the
 * admin API answered on the default address instead.
 *
 * Snapshot ONLY a root delete, and mirror caddy_load's pattern exactly: read
 * first, then defer the push until the delete has come back, because a delete
 * that failed changed nothing server-side and a snapshot for it would just
 * consume a slot in the 10-deep ring and shift the user's older rollback
 * targets one position deeper. Routine leaf deletes stay unsnapshotted for the
 * same reason -- one route removal per snapshot would evict the caddy_load
 * rollback targets that the ring exists for.
 *
 * The read is also what makes the snapshot trustworthy: it refreshes the cached
 * ETag for "/config/", so the DELETE carries If-Match and Caddy either deletes
 * exactly the config that was just read or answers 412 (passed through
 * verbatim). The DELETE therefore has to go out under the SAME cache key the
 * GET just filled, which is why it is sent to "" rather than the caller's
 * spelling: api.ts would encode "//" into `/config//` -- a different key, so
 * the If-Match would be dropped and the guarantee would quietly not hold.
 */
async function rootConfigDelete(trigger: string) {
  const current = await api.configGet();
  if (!current.ok) return priorReadRefusal(current, "unloading it");
  const res = await api.configDelete("");
  // Same exception as caddy_load: a deadline that fired (`res.outcomeUnknown`)
  // is not "nothing happened" -- Caddy goes on applying a config change it has
  // read after the client hangs up, and a timed-out change is never replayed,
  // so the config this delete may have unloaded is recorded nowhere else.
  const kept = keepPriorConfig(res, current, trigger);
  // One note for the success and the timeout alike (rootDeleteAdminNote).
  const adminNote = rootDeleteAdminNote(current.data);
  if (!res.ok) {
    if (res.outcomeUnknown) {
      return timedOutChange(res, { change: "delete", trigger, kept, adminNote, undid: "unloaded" });
    }
    return formatResult(res);
  }
  const note = priorConfigNote(kept, trigger);
  return {
    content: [
      {
        type: "text" as const,
        text: `Unloaded the entire config (every app and server, and the 'admin' block).${note}${adminNote}`,
      },
    ],
  };
}

/**
 * Does a caddy_config_by_id subpath leave the request AT the identified object?
 * Empty, slashes only, or a lone trailing "..." (which Caddy strips before it
 * picks a method, as for isRootConfigPath). Unlike a config path there is no
 * "config/" prefix to strip: under `/id/<id>/` a subpath of "config" is a key
 * named "config" inside the identified object, a leaf.
 */
function isAtIdentifiedObject(subpath: string): boolean {
  return /^\/*(\.\.\.\/*)?$/.test(subpath);
}

export function registerConfigTools(server: McpServer) {
  server.registerTool(
    "caddy_config_get",
    {
      title: "Get Caddy config",
      description:
        "Read Caddy config at any JSON path. Returns the full config when path is empty, or a subtree at a specific path (e.g., 'apps/http/servers/srv0/routes').",
      inputSchema: { path: z.string().optional().default("").describe("Config path (e.g., 'apps/http/servers/srv0')") },
      outputSchema: { data: z.unknown() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path }) => {
      const res = await api.configGet(path);
      if (!res.ok) return formatResult(res);
      return { ...formatResult(res), structuredContent: { data: res.data === undefined ? null : res.data } };
    },
  );

  server.registerTool(
    "caddy_config_set",
    {
      title: "Set Caddy config",
      description:
        "Write config at a JSON path. 'overwrite' (PATCH) replaces the whole subtree there; 'append' (POST) appends to arrays but REPLACES a non-array key; 'insert' (PUT) inserts at an array index or strictly creates an object key with any missing parents (409 if it exists). " +
        "A path addressing the config ROOT ('', '/', 'config', '/config/', slash-only variants, or any of those plus a lone '...' segment) addresses the ENTIRE config and requires confirm=true: 'overwrite' and 'append' there REPLACE the whole configuration with `value` (Caddy runs it exactly as caddy_load would), discarding every app/server/route not in `value` and the 'admin' block unless `value` carries one. Caddy then re-binds its admin endpoint to the new config's admin.listen, or its default (localhost:2019, or $CADDY_ADMIN) when unset, or to no address when admin.disabled is set; if CADDY_ADMIN_URL points elsewhere, neither this server nor caddy_revert can reach Caddy afterwards. A root write is snapshotted first (caddy_revert restores it); no other path is. 'insert' at the root succeeds only after a root caddy_config_delete (409 otherwise), and after a root caddy_config_delete it answers 404 until 'append', 'insert' or caddy_load re-creates the config. To replace the whole config deliberately, use caddy_load (same gate, also accepts a Caddyfile).",
      inputSchema: {
        path: z.string().describe("Config path to write to (e.g., 'apps/http/servers/srv0/routes')"),
        value: z.any().describe("The JSON value to set at the path"),
        mode: z
          .enum(["append", "overwrite", "insert"])
          .optional()
          .default("overwrite")
          .describe(
            "'overwrite' = PATCH (replace existing, default, idempotent; 404 if the key does not exist), 'append' = POST (appends to arrays, NOT idempotent; REPLACES an existing non-array key; cannot create missing parents), 'insert' = PUT (inserts at an array index, or strictly creates an object key and any missing parents; 409 if the key exists)",
          ),
        confirm: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Must be true when `path` addresses the config root ('', '/', 'config', '/config/', slash-only variants, or a lone '...' segment): that write replaces the ENTIRE config (safety). Ignored for every other path.",
          ),
      },
      annotations:
        // destructiveHint is TRUE because the hint covers the whole tool and a host
        // gates on it before it can see the path or the mode: the default mode is a
        // PATCH that replaces whatever subtree the path names -- a route list, a
        // server, all of `apps` -- and at the root it replaces the entire config
        // (below). MCP defines destructiveHint:false as "only additive updates".
        // Appending to an array or strictly creating a key is additive; the
        // default mode is not, and neither is 'append' on a non-array key, which
        // replaces it. idempotentHint stays false for 'append', which is a POST: a
        // repeated call appends a second copy.
        { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ path, value, mode, confirm }) => {
      if (isReadOnly()) {
        return readOnlyToolRefusal("caddy_config_set", "It writes config at a path.");
      }
      // z.any() accepts an omitted value, which would go out as a bodiless
      // write: Caddy's raw decode error at a leaf, and at the root (with
      // confirm) a whole-config write that runs anyway. Same guard as
      // caddy_config_by_id's 'set'.
      if (value === undefined) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Error: value is required for caddy_config_set" }],
        };
      }
      // A root path is a different operation wearing the same tool. Caddy never
      // distinguishes the root from a leaf: PATCH and POST at `/config/` set
      // `rawCfg["config"]` to the body (admin.go:1279 and :1296 at v2.11.4) and
      // run it -- the same full replace as `POST /load`, minus caddy_load's
      // confirm gate and snapshot. It takes the 'admin' block with it unless the
      // new value carries one, after which Caddy re-binds its admin endpoint to
      // the new config's admin.listen or to DefaultAdminListen (admin.go:398-402
      // and :411). Verified against Caddy 2.11.4: `PATCH /config/` with a value
      // lacking an admin block replaced every server and moved the admin
      // endpoint back to the default address, on which this server -- still
      // pointed at the old one -- could no longer reach it. So this branch has to
      // (a) say that before the fact and (b) leave something to revert to.
      if (!api.isRootConfigPath(path)) return formatResult(await writeAt(mode, path, value));
      if (!confirm) {
        return rootWriteRefusal(
          `The path "${path}" addresses the config root.`,
          "pass its path instead (e.g. 'apps/http/servers/srv0')",
        );
      }
      return rootConfigWrite(mode, value, "caddy_config_set");
    },
  );

  server.registerTool(
    "caddy_config_delete",
    {
      title: "Delete Caddy config",
      description:
        "Delete config at a JSON path. Removes the config node at the specified path. Deleting a parent node also deletes every descendant -- e.g. deleting 'apps/http/servers/srv0' removes that server and all of its routes. Requires confirm=true. " +
        "Any path that addresses the config ROOT ('', '/', 'config', '/config/', slash-only variants of those, or any of those followed by a lone '...' segment) addresses the ENTIRE config and unloads it: every app and server goes, and so does the 'admin' block, after which Caddy re-binds its admin endpoint to its default address " +
        "(localhost:2019, or $CADDY_ADMIN in Caddy's environment). If CADDY_ADMIN_URL points anywhere else, neither this server nor caddy_revert can reach Caddy afterwards. A root delete is snapshotted first, so caddy_revert can " +
        "restore it while Caddy is still reachable; no other path is snapshotted. To REPLACE the config rather than unload it, use caddy_load.",
      inputSchema: {
        path: z.string().describe("Config path to delete (e.g., 'apps/http/servers/srv0/routes/0')"),
        confirm: z
          .boolean()
          .optional()
          .default(false)
          .describe("Must be true to actually delete the config node (safety)"),
      },
      annotations:
        // idempotentHint is FALSE because the hint covers the whole tool and cannot see
        // the path it is called with. This tool's own documented example ends in an
        // array index -- 'apps/http/servers/srv0/routes/0' -- and Caddy re-packs an
        // array after a delete, so repeating that call removes a DIFFERENT route each
        // time. caddy_remove_route carries the same correction for the byte-identical
        // underlying request; the two must agree. Nothing here is auto-recoverable
        // either: apart from a root delete (below), only whole-config changes
        // capture a snapshot -- caddy_load, a caddy_revert apply, and a root
        // caddy_config_set -- so a spurious repeat cannot be undone with
        // caddy_revert.
        { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ path, confirm }) => {
      if (isReadOnly()) {
        return readOnlyToolRefusal("caddy_config_delete", "It deletes config at a path.");
      }
      // A root path is a different operation wearing the same tool: Caddy deletes
      // the "config" key itself, marshals the result to null and runs it, which
      // unloads every app AND drops the admin block -- the admin endpoint then
      // falls back to DefaultAdminListen (localhost:2019, or $CADDY_ADMIN in
      // Caddy's environment). Verified against Caddy 2.11.4: after DELETE /config/
      // on an instance whose config set admin.listen, the configured port closed
      // and the admin API answered on the default address instead. So this branch
      // has to (a) say that before the fact and (b) leave something to revert to.
      const root = api.isRootConfigPath(path);
      if (!confirm) {
        if (root) return rootDeleteRefusal(`The path "${path}" addresses the config root.`);
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Refusing to delete "${path}" without confirm=true. Deleting a parent path also removes all descendants. Re-run with confirm:true to proceed.`,
            },
          ],
        };
      }
      if (!root) return formatResult(await api.configDelete(path));
      return rootConfigDelete("caddy_config_delete");
    },
  );

  server.registerTool(
    "caddy_load",
    {
      title: "Load Caddy config",
      description:
        "Replace the entire Caddy configuration atomically. Accepts a JSON config object, or a Caddyfile string with format='caddyfile'. This is the safest way to make large config changes. Runs on CADDY_LOAD_TIMEOUT (55 s by default), like every config change; a load that times out is not retried and may still apply, so re-read the config before loading again. Requires confirm=true: this DISCARDS the entire running config, including servers and routes not present in the supplied config. The prior config is snapshotted first and can be restored with caddy_revert.",
      inputSchema: {
        config: z
          .union([z.record(z.string(), z.any()), z.string()])
          .describe("Full config — JSON object or Caddyfile text string"),
        format: z
          .enum(["json", "caddyfile"])
          .optional()
          .default("json")
          .describe("Config format: 'json' (default) or 'caddyfile'"),
        confirm: z
          .boolean()
          .optional()
          .default(false)
          .describe("Must be true to replace the running configuration (safety)"),
      },
      annotations:
        // idempotentHint is TRUE because loading the same config twice leaves Caddy
        // in the same state, and the snapshot ring is kept that way too: a repeat
        // whose prior config deep-equals snapshot [0] pushes nothing
        // (keepPriorConfig's `dedupe`), so ten identical loads cannot flush the
        // rollback targets out of the 10-deep ring.
        { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ config, format, confirm }) => {
      if (isReadOnly()) {
        return readOnlyToolRefusal("caddy_load", "It replaces the entire running configuration.");
      }
      // A Caddyfile is text. An object with format 'caddyfile' would go out as
      // "[object Object]" under text/caddyfile -- or, serialized, as JSON Caddy
      // then tries to parse as a Caddyfile -- and fail inside Caddy with an
      // adapter error that never names the real mistake. Checked before the
      // confirm gate: it is an input error whatever confirm says.
      if (format === "caddyfile" && typeof config !== "string") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Error: format 'caddyfile' takes the Caddyfile text as a string, but `config` is a JSON object. Pass format 'json' to load a JSON config, or the Caddyfile text as a string. Nothing was changed.",
            },
          ],
        };
      }
      // Every other destructive tool here gates on confirm; this one replaces
      // ALL configuration, so it gets the same gate rather than the weakest one.
      if (!confirm) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Refusing to replace the running configuration without confirm=true. caddy_load discards every server and route not present in the supplied config. Re-run with confirm:true to proceed (the prior config is snapshotted and restorable via caddy_revert).",
            },
          ],
        };
      }
      const contentType = format === "caddyfile" ? "text/caddyfile" : "application/json";
      // Capture the pre-load state but defer the snapshot push until AFTER the
      // load returns ok. Mirrors the deferral in caddy_revert apply: a failed
      // load did not change anything server-side, so pushing a "pre-load"
      // snapshot would just consume a slot in the 10-deep ring and shift the
      // user's earlier rollback targets one position deeper for no gain.
      //
      // "Failed" is api.loadConfig's verdict, not the HTTP status: Caddy answers
      // 200 for a Caddyfile load that adapted with warnings and then failed, and
      // the api layer reports that as ok:false (see readLoadBody in api.ts). It
      // used to arrive here as a success and burn a ring slot on a config that
      // had not been replaced -- so this guard must keep keying on `res.ok` and
      // never on `res.status`. Adapter warnings ride on the response either way
      // and formatResult prints them.
      //
      // The one failure that DOES keep the snapshot is a load whose deadline
      // fired (`res.outcomeUnknown`). A timed-out config change is never
      // replayed (shouldRetry rule 3 in api.ts), and Caddy goes on applying a
      // load it has read after the client hangs up -- so this load may have
      // replaced the running config after all. Dropping the pre-load config
      // already read into `current` would leave nothing to revert to in exactly
      // the case where the old config may be gone. If the load never applied,
      // the cost is the one this deferral otherwise avoids: a ring slot, holding
      // the config read just before the load was sent.
      const current = await api.configGet();
      if (!current.ok) return priorReadRefusal(current, "loading the new one");
      const res = await api.loadConfig(config, contentType);
      const kept = keepPriorConfig(res, current, "caddy_load", true);
      // A load is the same whole-config replace as a root caddy_config_set, so
      // it says where the admin endpoint went in the same words. A JSON config
      // passed as a string is parsed first, so it is judged by its admin block
      // rather than as a non-object that "sets none"; one that does not parse
      // gets no note (Caddy will reject it anyway). A Caddyfile is adapted inside
      // Caddy, so only the "before" half can be said (caddyfileLoadAdminNote).
      let adminNote = "";
      if (contentType === "application/json") {
        let loaded: unknown = config;
        if (typeof config === "string") {
          try {
            loaded = JSON.parse(config);
          } catch {
            loaded = undefined;
          }
        }
        if (loaded !== undefined) adminNote = rootWriteAdminNote(current.data, loaded);
      } else {
        adminNote = caddyfileLoadAdminNote(current.data);
      }
      if (!res.ok) {
        if (res.outcomeUnknown) {
          return timedOutChange(res, { change: "load", trigger: "caddy_load", kept, adminNote, undid: "replaced" });
        }
        return formatResult(res);
      }
      const result = formatResult(res);
      if (adminNote) result.content[0].text += `\n\n${adminNote.trim()}`;
      return result;
    },
  );

  server.registerTool(
    "caddy_revert",
    {
      title: "Revert Caddy config",
      description:
        "Config snapshot ring (last 10) for rollback. Auto-captured before caddy_load; before caddy_config_delete/caddy_config_set at the config root; " +
        "before caddy_config_by_id set/delete resolving to the root with no subpath; and before caddy_remove_route (one snapshot per consecutive run of removals). " +
        "Nothing else is snapshotted: other config paths and route additions/edits are not. " +
        "In memory by default (LOST on server restart) -- set CADDY_MCP_SNAPSHOT_DIR to persist (they hold full configs). " +
        "Actions: 'list' (timestamps), 'save' (capture now), 'diff' (preview what applying a snapshot would change, no confirm needed), 'apply' (restore; confirm=true). " +
        "A successful 'apply' snapshots the replaced config as new [0] (older snapshots shift down one index), so index 0 straight afterwards UNDOES the revert; re-read 'list' before applying any other index. " +
        "If the pre-change read fails, the change is refused -- except 'apply', which still reverts and reports the replaced config went unrecorded.",
      inputSchema: {
        action: z.enum(["list", "save", "diff", "apply"]).describe("Action to perform"),
        index: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .default(0)
          .describe("Snapshot index for 'diff' and 'apply' (0 = most recent, default)"),
        confirm: z.boolean().optional().default(false).describe("Must be true to actually apply a snapshot (safety)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ action, index, confirm }) => {
      // 'list' and 'diff' touch nothing in Caddy and are allowed in read-only
      // mode; 'save' reads the config into the snapshot ring and 'apply' loads a
      // snapshot, so both are refused before any request is sent.
      if (isReadOnly() && action !== "list" && action !== "diff") {
        return readOnlyActionRefusal("caddy_revert", action, ["list", "diff"]);
      }
      if (action === "list") {
        const snaps = listSnapshots();
        if (snaps.length === 0) {
          return { content: [{ type: "text" as const, text: "No snapshots available" }] };
        }
        const lines = snaps.map((s, i) => {
          const when = new Date(s.timestamp).toISOString();
          const size = JSON.stringify(s.config).length;
          return `  [${i}] ${when} trigger=${s.trigger} size=${size}B`;
        });
        return { content: [{ type: "text" as const, text: `Snapshots:\n${lines.join("\n")}` }] };
      }
      if (action === "save") {
        const current = await api.configGet();
        if (!current.ok) return formatResult(current);
        if (!isSnapshotableConfig(current.data)) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: "Error: cannot snapshot -- config response is empty or not a JSON object",
              },
            ],
          };
        }
        saveSnapshot(current.data, "manual");
        return { content: [{ type: "text" as const, text: "Snapshot saved." }] };
      }
      if (action === "diff") {
        // Read-only preview: handled BEFORE the confirm gate, because nothing is
        // written and there is nothing to confirm. It reads the running config and
        // the chosen snapshot and calls nothing else -- no loadConfig, no
        // saveSnapshot -- so merely asking what a revert would do never moves the
        // ring (an apply pushes a roll-forward snapshot and shifts every index).
        const current = await api.configGet();
        if (!current.ok) return formatResult(current);
        const snap = getSnapshot(index);
        if (!snap) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `Error: no snapshot at index ${index}. Use action='list' to see available snapshots.`,
              },
            ],
          };
        }
        const { summary } = summarizeConfigDiff(current.data, snap.config);
        const when = new Date(snap.timestamp).toISOString();
        return {
          content: [
            {
              type: "text" as const,
              text: `Diff: running config -> snapshot [${index}] (${when}, trigger=${snap.trigger})\n\n${summary}`,
            },
          ],
        };
      }
      // apply
      if (!confirm) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Refusing to apply snapshot [${index}] without confirm=true. Re-run with confirm:true to proceed.`,
            },
          ],
        };
      }
      const snap = getSnapshot(index);
      if (!snap) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Error: no snapshot at index ${index}. Use action='list' to see available snapshots.`,
            },
          ],
        };
      }
      // Capture pre-revert state but defer the snapshot push until AFTER the
      // load returns ok. If we pushed unconditionally and the load failed, the
      // pre-revert snapshot would sit at index 0 -- a retried `apply 0` would
      // then target the failed-revert's pre-state instead of the original
      // snapshot the user meant to apply, silently shifting the target by one.
      //
      // Unlike every other whole-config change, a FAILED pre-read does not stop
      // a revert (priorReadRefusal is deliberately not used here). The read can
      // fail while Caddy restarts its admin listener, and a revert is the
      // recovery action an operator reaches for in exactly that kind of moment;
      // refusing it would block the rollback when it is needed most. The cost is
      // that the replaced config goes unrecorded, and the reply says so.
      const current = await api.configGet();
      const res = await api.loadConfig(snap.config, "application/json");
      // On a success this is the roll-forward snapshot. On a failure it is kept
      // only when the load's deadline fired (`res.outcomeUnknown`): then the
      // revert may have applied (see the same exception in caddy_load), and the
      // config it replaced is recorded nowhere else.
      const kept = keepPriorConfig(res, current, "caddy_revert");
      // Keeping it moves every older snapshot down one index, the target
      // included -- so both the success and the timeout name the target's NEW
      // index rather than let a later `apply` quietly load something else.
      // Located by identity, not computed as index + 1: the ring is capped, so
      // the target can have fallen off the end.
      const now = listSnapshots().indexOf(snap);
      // A revert is a whole-config load, so it reports where the admin endpoint
      // went exactly as caddy_load and a root caddy_config_set do: a snapshot
      // taken under a different admin.listen moves the endpoint back to it.
      const adminNote = current.ok
        ? rootWriteAdminNote(current.data, snap.config)
        : unreadPriorRevertAdminNote(snap.config);
      if (!res.ok) {
        if (res.outcomeUnknown) {
          const target =
            now === -1
              ? `the snapshot you asked to apply ([${index}]) has dropped out of the ring`
              : `the snapshot you asked to apply is now [${now}]`;
          const keptPart =
            `${keptAnywayLead("revert", "caddy_revert")}, so this revert can still be rolled back if it did apply. ` +
            `That moved every older snapshot down one index: ${target}, so re-running apply with index ${index} would ` +
            `load a different snapshot. List the snapshots before retrying.`;
          return timedOutChange(res, {
            change: "revert",
            trigger: "caddy_revert",
            kept,
            adminNote,
            undid: "replaced",
            keptPart,
          });
        }
        return formatResult(res);
      }
      const when = new Date(snap.timestamp).toISOString();
      // Say so when the safety net was skipped. The load is what decides success,
      // so a skipped snapshot does NOT make this a failed revert -- but it does mean
      // the config just replaced went unrecorded, and reporting a bare success would
      // hide that at exactly the moment it matters.
      //
      // TWO distinct reasons reach here, and `current.ok` separates them, so the
      // message must not collapse them into one. A read that returned HTTP 200
      // with a body that simply is not a JSON object (Caddy answers a config-less
      // instance with a literal `null`) is not a read FAILURE, and saying so would
      // send the operator after a connectivity or admin-listener problem that
      // does not exist.
      const skipped = current.ok
        ? "the pre-revert config was empty or not a JSON object"
        : "the pre-revert config could not be read";
      //
      // "cannot be rolled back to what it replaced", not "cannot be undone": other
      // snapshots may still sit in the ring, so the operator is not out of options
      // -- what is gone is specifically the state this revert overwrote.
      const note = kept
        ? ` The config it replaced is now snapshot [0] (trigger=caddy_revert): caddy_revert { action: "apply", index: 0, confirm: true } undoes this revert. ` +
          (now === -1
            ? `Every older snapshot moved down one index, and the one just applied has dropped out of the ring.`
            : `Every older snapshot moved down one index: the one just applied is now [${now}].`)
        : ` Warning: ${skipped}, so no roll-forward snapshot was captured -- this revert cannot be rolled back to the config it replaced.`;
      return {
        content: [
          {
            type: "text" as const,
            text: `Reverted to snapshot [${index}] (${when}, trigger=${snap.trigger}).${note}${adminNote}${revertDiffNote(current, snap.config)}`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "caddy_config_by_id",
    {
      title: "Caddy config by @id",
      description:
        "Read, set, or delete the config object tagged with an '@id'. Preferred way to manage individual routes/objects. 'delete' requires confirm=true. " +
        "'set'/'delete' first resolve where `id` points and refuse an id outside the config tree. If Caddy resolves `id` to the config ROOT (e.g. the config's own top-level '@id', string or number), it names the ENTIRE config: 'set'/'delete' with no subpath (or a lone '...') act as the root forms of caddy_config_set/caddy_config_delete, gated by confirm=true, snapshotted for caddy_revert, and moving the admin endpoint (CADDY_ADMIN_URL) as those do. A subpath is an ordinary write. " +
        "'set'/'delete' need Caddy 2.8.0+ (resolve reads the ETag); 'get' works on any version. Writes prime the ETag of their own path and send If-Match when available.",
      inputSchema: {
        id: z
          .string()
          // The same name rule caddy_add_route applies to the @id it writes
          // (routes.ts): dots allowed, so an @id like "api.v2" is reachable here
          // too, but never an all-dot name, which is a traversal segment.
          .regex(NAME_PATTERN)
          .describe("The @id value of the config object (letters, digits, '_', '-', '.'; not all dots)"),
        action: z.enum(["get", "set", "delete"]).optional().default("get").describe("Action to perform"),
        value: z.any().optional().describe("New value (required for 'set' action)"),
        subpath: z.string().optional().default("").describe("Optional sub-path within the identified object"),
        mode: z
          .enum(["append", "overwrite", "insert"])
          .optional()
          .default("overwrite")
          .describe(
            "For 'set' action: 'overwrite' = PATCH (replace the identified object, or the value at subpath; default). 'append' = POST and 'insert' = PUT behave as in caddy_config_set at the resolved path: with a subpath into an array, POST appends and PUT inserts at the index; PUT also strictly creates an object key (409 if it exists). With NO subpath: for an array element (a route) neither replaces it — POST adds the value as a new element at the end of that array, PUT inserts it just before the identified one, and both are rejected with 'duplicate ID' if the value carries the same @id; for an object held under a key (a server) POST REPLACES it wholesale and PUT fails with 409. Use 'overwrite' to replace in place.",
          ),
        confirm: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Must be true to actually delete, and to 'set' when Caddy resolves `id` to the config root (that replaces the ENTIRE config). Ignored for every other 'set'.",
          ),
      },
      annotations:
        // destructiveHint is keyed to the worst thing this tool can do, not the
        // default action: action='delete' removes the identified object and every
        // descendant, exactly like caddy_config_delete. Hosts gate on the hint
        // before they can see which action the call carries.
        // idempotentHint stays false for the same reason -- action='set' with
        // mode='append' is a POST, so a repeated call appends a second copy.
        { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ id, action, value, subpath, mode, confirm }) => {
      if (isReadOnly() && action !== "get") {
        return readOnlyActionRefusal("caddy_config_by_id", action, ["get"]);
      }
      if (action === "get") {
        return formatResult(await api.configByIdGet(id, subpath));
      }
      if (action === "set" && value === undefined) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Error: value is required for 'set' action" }],
        };
      }
      // Ask Caddy where this id actually goes before writing through it (issue
      // #60). An @id can resolve to the config ROOT -- a top-level "@id", string
      // or number, or a nested one under keys whose ".." collapse to it -- and
      // then `/id/<id>` (and `/id/<id>/...`, whose "..." Caddy strips before it
      // picks a method) is byte-for-byte the same request as `/config/`: PATCH
      // and POST replace the whole config, PUT answers 409, DELETE unloads it.
      // An @id can also collapse OUTSIDE the config tree, to `/` or `/load`,
      // where `/id/<id>/load` would be a whole-config load and `/id/<id>/stop`
      // would stop Caddy. Verified against Caddy 2.11.4. So every set and
      // delete resolves the id first (api.idObjectPath has the mechanism), and:
      //
      // - an id that does not resolve inside the config tree -- including an
      //   unknown id, which Caddy answers 404 -- is refused and nothing is sent;
      //   the read's own error is passed through as Caddy gave it;
      // - an id that resolves to the root, with a subpath that stays AT it,
      //   takes the whole-config branch caddy_config_set and caddy_config_delete
      //   use: gated, snapshotted, explained;
      // - anything else is the ordinary /id request it always was.
      //
      // Race: a config change between this read and the write could move the
      // id; that needs a concurrent change that re-points exactly this id.
      //
      // An UNCONFIRMED delete is refused whatever the probe says, so the probe
      // only picks the wording there: the whole-config refusal when the id
      // resolves to the root, and the ordinary one otherwise -- including when
      // the probe fails, which must not turn "re-run with confirm" into "could
      // not check where...". Nothing is sent either way.
      if (action === "delete" && !confirm) {
        const peek = await api.configByIdGet(id, "@id");
        if (peek.ok && api.idObjectPath(peek.etag) === "/config" && isAtIdentifiedObject(subpath)) {
          return rootDeleteRefusal(`Caddy resolves @id "${id}" to the config root.`);
        }
        const target = subpath ? `@id="${id}" subpath "${subpath}"` : `@id="${id}"`;
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Refusing to delete ${target} without confirm=true. Re-run with confirm:true to proceed.`,
            },
          ],
        };
      }
      const probe = await api.configByIdGet(id, "@id");
      if (!probe.ok) {
        return formatResult({
          ...probe,
          error: `Could not check where Caddy resolves @id "${id}", so nothing was changed.\n${probe.error}`,
        });
      }
      const objectPath = api.idObjectPath(probe.etag);
      if (objectPath === undefined || !(objectPath === "/config" || objectPath.startsWith("/config/"))) {
        // Keep the two signals apart. A missing ETag has more than one cause --
        // Caddy before 2.8.0 sends it as a trailer (2.5.2-2.7.x) or not at all,
        // and a proxy in front of Caddy can strip it -- so the message names
        // them all rather than picking one.
        const why = !probe.etag
          ? `Caddy's answer to a read of @id "${id}" carried no ETag header, so this tool cannot tell where Caddy resolves ` +
            `that id or what a write through it would change. Caddy sends that header from 2.8.0 on; earlier versions send ` +
            `it as a trailer or not at all, and a proxy in front of Caddy can strip it.`
          : objectPath !== undefined
            ? `Caddy resolves @id "${id}" to ${objectPath || "/"}, which is outside the config tree, so this tool will not write through it.`
            : `Caddy's answer to a read of @id "${id}" carried an ETag this tool could not read a config path from, so it ` +
              `cannot tell what a write through that id would change.`;
        return { isError: true, content: [{ type: "text" as const, text: `${why} Nothing was changed.` }] };
      }
      if (objectPath === "/config" && isAtIdentifiedObject(subpath)) {
        const target = `Caddy resolves @id "${id}" to the config root.`;
        if (action === "set") {
          return confirm
            ? rootConfigWrite(mode, value, "caddy_config_by_id")
            : rootWriteRefusal(target, "pass a subpath inside it instead (e.g. subpath 'apps/http')");
        }
        return rootConfigDelete("caddy_config_by_id");
      }
      if (action === "set" || action === "delete") {
        // Prime the ETag cache under the EXACT path this write will use, so the
        // write carries If-Match (optimistic concurrency). The resolve probe
        // above read /id/<id>/@id, whose ETag Caddy keys to that probe path and
        // hashes the expanded ".../@id" path -- never what the write hashes --
        // so without this read the recommended id-based edit path went out with
        // NO If-Match at all, silently overwriting a concurrent change. A GET
        // of the write path returns the ETag of exactly the config this write
        // replaces. A GET that fails (the target may not exist yet for a
        // strict-create PUT) caches nothing and the write proceeds as before.
        await api.configByIdGet(id, subpath);
      }
      if (action === "set") {
        const method = mode === "append" ? "POST" : mode === "insert" ? "PUT" : "PATCH";
        return formatResult(await api.configByIdSet(id, value, method, subpath));
      }
      if (action === "delete") {
        // Unconfirmed deletes were refused before the probe, above.
        return formatResult(await api.configByIdDelete(id, subpath));
      }
      // Not live error handling: the three branches above cover every member of
      // the `action` enum, so `action` is `never` here. The assignment is the
      // exhaustiveness check -- adding a fourth action to the enum without a
      // branch for it fails to compile on this line rather than silently
      // falling through. The return only exists because TypeScript requires a
      // terminal one.
      const unhandled: never = action;
      return { isError: true, content: [{ type: "text" as const, text: `Unknown action: ${String(unhandled)}` }] };
    },
  );
}
