import { isDeepStrictEqual } from "node:util";

/**
 * Structural diff between the RUNNING Caddy config (`current`) and a snapshot
 * (`target`), for caddy_revert's read-only `diff` preview and the summary
 * appended to a successful `apply`.
 *
 * Pure and synchronous: it walks the two JSON values it is handed and never
 * touches the admin API or the snapshot ring, so it can be unit-tested directly
 * and cannot have side effects on the caller's rollback state.
 *
 * The goal is an operator-readable outline, not a line-by-line unified diff:
 * route order is not meaningful in Caddy (matching is by route order only for
 * tie-breaks, and a reorder is not an edit), so routes are compared as a
 * DEEP-EQUALITY MULTISET -- see diffRouteLists. Everything is defensive: a
 * config can be null, an array, or any JSON primitive (Caddy answers a
 * config-less instance with a literal `null`), and no shape may throw.
 */

/** How many names one added/removed/changed list prints before it is cut off. */
const MAX_LISTED_NAMES = 12;

/** How many route identifiers one added/removed route list prints before it is cut off. */
const MAX_LISTED_ROUTES = 5;

/** The message every "already the same" path returns. */
const IDENTICAL_SUMMARY = "No differences: the running config already matches the snapshot.";

type PlainObject = Record<string, unknown>;

/**
 * A JSON object (a string-keyed map), as opposed to null, an array, or a
 * primitive. `isSnapshotableConfig` in snapshots.ts is the same test; it lives
 * there for the ring's own invariant and this module is pure, so it carries its
 * own copy rather than pulling in the ring.
 */
function isPlainObject(v: unknown): v is PlainObject {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** What a value reads as in a "type changed" line. `absent` is a missing key. */
function typeName(v: unknown): string {
  if (v === undefined) return "absent";
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/** Sort a set of key names, so the summary is deterministic regardless of key insertion order. */
function sorted(names: Iterable<string>): string[] {
  return [...names].sort();
}

/** Join names for display, capped at `cap`: `a, b, ...(+N more)`. */
function joinCapped(names: string[], cap: number): string {
  if (names.length <= cap) return names.join(", ");
  return `${names.slice(0, cap).join(", ")}, ...(+${names.length - cap} more)`;
}

/**
 * Which keys under two plain objects differ, split the way the top-level
 * section reports them: present only in `b` (added in target), present only in
 * `a` (removed from target), or present in both with deep-unequal values.
 *
 * A key present in both is compared by value; a key present on one side only
 * is a difference even when its value is `undefined`.
 */
function differingKeys(a: PlainObject, b: PlainObject): { added: string[]; removed: string[]; changed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const k of Object.keys(b)) {
    if (!Object.hasOwn(a, k)) added.push(k);
  }
  for (const k of Object.keys(a)) {
    if (!Object.hasOwn(b, k)) removed.push(k);
    else if (!isDeepStrictEqual(a[k], b[k])) changed.push(k);
  }
  return { added: sorted(added), removed: sorted(removed), changed: sorted(changed) };
}

/**
 * How a route is named in an added/removed list: its "@id" when that is a
 * non-empty string or a number (Caddy accepts both), otherwise its position in
 * its own list, `route #<index>`. A route with no stable id -- most routes --
 * therefore reads as `route #3`, which is only a hint: after the revert the
 * index is whatever the target list gives it, not the running list it came
 * from.
 */
function routeId(route: unknown, index: number): string {
  if (isPlainObject(route)) {
    const id = route["@id"];
    if (typeof id === "string" && id !== "") return id;
    if (typeof id === "number") return String(id);
  }
  return `route #${index}`;
}

/**
 * Diff two route arrays as deep-equality MULTISETS rather than by position.
 *
 * For each target route, claim the first still-unclaimed route in `current`
 * that is deep-equal to it; if none is left, the route is ADDED. Whatever of
 * `current` was never claimed is REMOVED. That makes a pure reorder -- the same
 * routes in a different order -- produce zero added and zero removed, while an
 * edited route matches nothing on either side and shows up as exactly one
 * removed plus one added (the edit is a replace, not a reorder). Duplicate
 * routes are handled too: each copy needs its own match, so a second copy of a
 * route by id reads as one add or one remove.
 */
function diffRouteLists(
  current: readonly unknown[],
  target: readonly unknown[],
): { added: { route: unknown; index: number }[]; removed: { route: unknown; index: number }[] } {
  // Bucket by a canonical serialization instead of nested isDeepStrictEqual
  // scans: the pairwise version is O(n*m), and under the oam runtime the
  // per-call cost of isDeepStrictEqual is ~1000x Node's, so a 400-route server
  // took tens of seconds -- on caddy_revert apply, whose summary runs AFTER the
  // load has already succeeded, that could blow the MCP client's 60 s timeout.
  // A canonical key (keys sorted, undefined/typed values tagged) makes this
  // O(n) while keeping the same deep-equality semantics for JSON config data.
  const currentBuckets = new Map<string, number[]>();
  current.forEach((route, i) => {
    const key = canonicalKey(route);
    const bucket = currentBuckets.get(key);
    if (bucket) bucket.push(i);
    else currentBuckets.set(key, [i]);
  });
  const added: { route: unknown; index: number }[] = [];
  target.forEach((route, index) => {
    const bucket = currentBuckets.get(canonicalKey(route));
    if (bucket && bucket.length > 0) bucket.shift();
    else added.push({ route, index });
  });
  // Whatever position in each bucket was never claimed is removed.
  const remaining = new Set<number>();
  for (const bucket of currentBuckets.values()) for (const i of bucket) remaining.add(i);
  const removed: { route: unknown; index: number }[] = [];
  current.forEach((route, index) => {
    if (remaining.has(index)) removed.push({ route, index });
  });
  return { added, removed };
}

/**
 * A stable key for a JSON-ish value: object keys sorted so key order cannot
 * split otherwise-equal values, with type tags so `undefined` / `null` / `"null"`
 * / `1` / `"1"` never collide, and array order significant. Used only for
 * bucketing deep-equality in diffRouteLists; routes are plain JSON config.
 */
function canonicalKey(value: unknown): string {
  if (value === undefined) return "u";
  if (value === null) return "n";
  const t = typeof value;
  if (t === "string") return `s${JSON.stringify(value)}`;
  if (t === "number") return `d${Object.is(value, -0) ? "0" : String(value)}`;
  if (t === "boolean") return value ? "T" : "F";
  if (Array.isArray(value)) return `[${value.map(canonicalKey).join(",")}]`;
  if (t === "object") {
    const o = value as PlainObject;
    const keys = Object.keys(o).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalKey(o[k])}`).join(",")}}`;
  }
  return `x${String(value)}`;
}

/** How a non-array `routes` value reads inside a "routes changed" line. */
function routesShape(v: unknown): string {
  if (Array.isArray(v)) return `${v.length} route${v.length === 1 ? "" : "s"}`;
  return typeName(v);
}

/**
 * The "HTTP servers:" section, from apps.http.servers under both configs.
 *
 * Only rendered when apps, apps.http and apps.http.servers are plain objects on
 * BOTH sides: when one side has no such map (or it is not a map), the servers
 * are not comparable entry-by-entry and the top-level "apps" change already
 * says the tree differs. Per server present on both, the routes are compared
 * as multisets (diffRouteLists) and every other top-level field -- listen,
 * tls_connection_policies, automatic_https, logs, ... -- is compared by deep
 * equality so a settings-only edit is still reported even when routes are
 * identical (and vice versa: a route edit with identical settings reports only
 * the routes).
 */
function serverLines(current: PlainObject, target: PlainObject): string[] {
  const curApps = current.apps;
  const tgtApps = target.apps;
  if (!isPlainObject(curApps) || !isPlainObject(tgtApps)) return [];
  const curHttp = curApps.http;
  const tgtHttp = tgtApps.http;
  if (!isPlainObject(curHttp) || !isPlainObject(tgtHttp)) return [];
  const curServers = curHttp.servers;
  const tgtServers = tgtHttp.servers;
  if (!isPlainObject(curServers) || !isPlainObject(tgtServers)) return [];

  const body: string[] = [];
  const srvAdded = sorted(Object.keys(tgtServers).filter((k) => !Object.hasOwn(curServers, k)));
  const srvRemoved = sorted(Object.keys(curServers).filter((k) => !Object.hasOwn(tgtServers, k)));
  if (srvAdded.length > 0) body.push(`  added: ${joinCapped(srvAdded, MAX_LISTED_NAMES)}`);
  if (srvRemoved.length > 0) body.push(`  removed: ${joinCapped(srvRemoved, MAX_LISTED_NAMES)}`);

  for (const name of sorted(Object.keys(curServers).filter((k) => Object.hasOwn(tgtServers, k)))) {
    const a = curServers[name];
    const b = tgtServers[name];
    if (!isPlainObject(a) || !isPlainObject(b)) {
      // A server entry that is not an object on at least one side cannot be
      // broken down into routes and settings; report it as a whole.
      if (!isDeepStrictEqual(a, b)) {
        body.push(`  ${name}: server changed (running: ${typeName(a)}, snapshot: ${typeName(b)})`);
      }
      continue;
    }
    if (!isDeepStrictEqual(a.routes, b.routes)) {
      if (Array.isArray(a.routes) && Array.isArray(b.routes)) {
        const { added, removed } = diffRouteLists(a.routes, b.routes);
        if (added.length === 0 && removed.length === 0) {
          // Same multiset of routes, different order. A reorder is not an edit,
          // and "+0 -0" would read like a failure to compare, so say what it is.
          // The settings check below still runs: a reorder can travel with one.
          body.push(
            `  ${name}: routes reordered (same ${a.routes.length} route${a.routes.length === 1 ? "" : "s"}, none added or removed)`,
          );
        } else {
          const parts: string[] = [];
          if (added.length > 0) {
            parts.push(`added: ${joinCapped(sorted(added.map((r) => routeId(r.route, r.index))), MAX_LISTED_ROUTES)}`);
          }
          if (removed.length > 0) {
            parts.push(
              `removed: ${joinCapped(sorted(removed.map((r) => routeId(r.route, r.index))), MAX_LISTED_ROUTES)}`,
            );
          }
          body.push(`  ${name}: +${added.length} -${removed.length} routes (${parts.join("; ")})`);
        }
      } else {
        body.push(`  ${name}: routes changed (running: ${routesShape(a.routes)}, snapshot: ${routesShape(b.routes)})`);
      }
    }
    // Every field of the server object OTHER than routes; a key present on one
    // side only counts as changed even if its value is undefined.
    const settingKeys = new Set<string>([...Object.keys(a), ...Object.keys(b)]);
    settingKeys.delete("routes");
    const changed = sorted(settingKeys).filter(
      (k) => Object.hasOwn(a, k) !== Object.hasOwn(b, k) || !isDeepStrictEqual(a[k], b[k]),
    );
    if (changed.length > 0) {
      body.push(`  ${name}: server settings changed (${joinCapped(changed, MAX_LISTED_NAMES)})`);
    }
  }

  if (body.length === 0) return [];
  return ["HTTP servers:", ...body];
}

/**
 * The "TLS:" section: when apps.tls differs, name the top-level keys under it
 * that differ (automation, certificates, ...). Like serverLines it only
 * descends when apps is a plain object on both sides; a side that lacks
 * apps.tls entirely reads as "absent", so adding or dropping the TLS app is
 * reported rather than silently skipped.
 */
function tlsLines(current: PlainObject, target: PlainObject): string[] {
  const curApps = current.apps;
  const tgtApps = target.apps;
  if (!isPlainObject(curApps) || !isPlainObject(tgtApps)) return [];
  const curHas = Object.hasOwn(curApps, "tls");
  const tgtHas = Object.hasOwn(tgtApps, "tls");
  const curTls = curApps.tls;
  const tgtTls = tgtApps.tls;
  // Both absent: the top-level `apps` diff already says the two differ, and
  // there is no TLS app on either side to compare. A key present on one side
  // only IS a difference even when its value is undefined, so the has-own
  // check cannot be replaced by comparing the two values.
  if (!curHas && !tgtHas) return [];
  if (curHas === tgtHas && isDeepStrictEqual(curTls, tgtTls)) return [];

  if (isPlainObject(curTls) && isPlainObject(tgtTls)) {
    const { added, removed, changed } = differingKeys(curTls, tgtTls);
    const names = sorted([...added, ...removed, ...changed]);
    return [
      "TLS:",
      names.length > 0 ? `  apps.tls differs (${joinCapped(names, MAX_LISTED_NAMES)})` : "  apps.tls differs",
    ];
  }
  if (isDeepStrictEqual(curTls, tgtTls)) {
    // Same value (e.g. undefined) but the key sits on one side only.
    return ["TLS:", "  apps.tls differs (present on one side only)"];
  }
  return ["TLS:", `  apps.tls differs (running: ${typeName(curTls)}, snapshot: ${typeName(tgtTls)})`];
}

/**
 * Summarize what applying the snapshot `target` over the running config
 * `current` would change.
 *
 * Returns `{ summary, identical }`; when the two are deep-equal, `identical` is
 * true and `summary` is the IDENTICAL_SUMMARY line. Otherwise `summary` is a
 * deterministic multi-line block (no trailing newline) listing, in this order,
 * only the parts that differ:
 *
 *   Top-level keys:
 *     added: ...
 *     removed: ...
 *     changed: ...
 *   HTTP servers:
 *     added: ...
 *     removed: ...
 *     srv0: +1 -2 routes (added: api; removed: old-a, route #3)
 *     srv0: routes reordered (same 3 routes, none added or removed)
 *     srv0: server settings changed (listen, tls_connection_policies)
 *     srv0: server settings changed (listen, tls_connection_policies)
 *   TLS:
 *     apps.tls differs (automation, certificates)
 *
 * A section is omitted entirely when nothing in it differs. When either side
 * is not a plain object (null, an array, a primitive), there are no keys to
 * compare, so the whole summary is a single "Top-level type changed" line.
 * Never throws: a throwing getter or proxy is caught and reported as text.
 */
export function summarizeConfigDiff(current: unknown, target: unknown): { summary: string; identical: boolean } {
  try {
    if (isDeepStrictEqual(current, target)) {
      return { summary: IDENTICAL_SUMMARY, identical: true };
    }
    if (!isPlainObject(current) || !isPlainObject(target)) {
      return {
        summary: `Top-level type changed: running is ${typeName(current)}, snapshot is ${typeName(target)}.`,
        identical: false,
      };
    }
    const lines: string[] = [];
    const { added, removed, changed } = differingKeys(current, target);
    if (added.length > 0 || removed.length > 0 || changed.length > 0) {
      lines.push("Top-level keys:");
      if (added.length > 0) lines.push(`  added: ${joinCapped(added, MAX_LISTED_NAMES)}`);
      if (removed.length > 0) lines.push(`  removed: ${joinCapped(removed, MAX_LISTED_NAMES)}`);
      if (changed.length > 0) lines.push(`  changed: ${joinCapped(changed, MAX_LISTED_NAMES)}`);
    }
    lines.push(...serverLines(current, target));
    lines.push(...tlsLines(current, target));
    // Two deep-unequal plain objects always differ on some top-level key, so
    // `lines` is non-empty here; the fallback guards the contract (a non-empty
    // summary whenever identical is false) if the helpers are ever changed.
    if (lines.length === 0) {
      return { summary: "The running config and the snapshot differ.", identical: false };
    }
    return { summary: lines.join("\n"), identical: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { summary: `Could not compare the running config with the snapshot: ${message}`, identical: false };
  }
}
