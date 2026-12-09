import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Snapshot {
  config: unknown;
  timestamp: number;
  trigger: string;
}

const MAX_SNAPSHOTS = 10;
const store: Snapshot[] = [];

/**
 * A snapshot must be re-applyable via /load, which requires a JSON object root.
 * Strings, arrays, null, and primitives are not valid Caddy configs -- refuse to
 * capture them so a later `caddy_revert apply` can't replay garbage.
 *
 * Exported because both entry points into the ring have to agree: the in-memory
 * save path in tools/config.ts, and the rehydration path below. A file on disk
 * that merely parses as JSON is not automatically a config.
 */
export function isSnapshotableConfig(data: unknown): data is Record<string, unknown> {
  return data !== null && typeof data === "object" && !Array.isArray(data);
}

/** Matches the filenames persist() writes: snapshot-<epoch-ms>-<trigger>.json */
const SNAPSHOT_FILE_RE = /^snapshot-(\d+)-([\w-]+)\.json$/;

/**
 * Optional on-disk backing for the snapshot ring.
 *
 * Default (env unset) is the original behavior: an in-memory ring, per-process,
 * lost on restart. That is fine for a single interactive session but makes
 * `caddy_revert` read as more durable than it is -- the rollback target for a
 * bad `caddy_load` disappears if the MCP server is restarted in between.
 *
 * Setting CADDY_MCP_SNAPSHOT_DIR persists each snapshot as its own JSON file
 * and rehydrates the ring on first access, so rollback survives a restart.
 * Opt-in rather than default because it writes whole Caddy configs to disk,
 * and those can carry secrets (ACME EAB keys, upstream credentials) that the
 * operator should choose to place deliberately.
 *
 * ONE DIRECTORY BELONGS TO ONE PROCESS. The directory is read once, at the
 * first access, and from then on the in-memory ring is the truth this process
 * serves `list` and `apply` from; nothing locks the directory or re-reads it.
 * Two caddy-mcp processes pointed at the same directory each prune it down to
 * their own newest snapshots -- deleting files the other still lists -- and
 * neither sees the other's saves until it restarts. Give each server its own.
 */
function snapshotDir(): string | undefined {
  const dir = process.env.CADDY_MCP_SNAPSHOT_DIR?.trim();
  return dir ? dir : undefined;
}

let hydrated = false;

/** Read and validate one persisted snapshot; undefined when it is not one this ring may replay. */
function readSnapshotFile(dir: string, name: string): Snapshot | undefined {
  const m = SNAPSHOT_FILE_RE.exec(name);
  if (!m) return undefined;
  try {
    const config = JSON.parse(readFileSync(join(dir, name), "utf-8")) as unknown;
    // Same invariant the in-memory save path enforces. Without it, a
    // hand-edited or truncated-but-still-valid file ("str", [1,2], null)
    // would enter the ring and get POSTed to /load by `caddy_revert apply`.
    if (!isSnapshotableConfig(config)) return undefined;
    return { config, timestamp: Number(m[1]), trigger: m[2] };
  } catch {
    // A corrupt or half-written snapshot must not take out the whole ring;
    // it is skipped, and the ones that parse are kept.
    return undefined;
  }
}

/**
 * The newest MAX_SNAPSHOTS VALID snapshots in `dir`, newest first, plus the
 * snapshot-named files older than the last of them.
 *
 * Validity is decided BEFORE the cut, not after: taking the ten newest NAMES
 * first and validating them second let a corrupt or non-object file take one
 * of the ten slots, so a ring with a bad file in its newest ten came back
 * short while older, valid snapshots sat unread. Files are read newest-first
 * only until ten valid ones are found, so the I/O stays bounded by the ring
 * size plus however many invalid files sit among the newest -- not by what the
 * directory happens to hold. Timestamps are fixed-width epoch millis, so a
 * lexicographic sort of the names matches a numeric one.
 *
 * `older` is every snapshot-named file past the tenth valid one, valid or not
 * and unread: with ten newer valid snapshots in front of it, none of them can
 * ever be loaded into the ring again.
 */
function scanDir(dir: string): { kept: Snapshot[]; older: string[] } {
  const names = readdirSync(dir)
    .filter((n) => SNAPSHOT_FILE_RE.test(n))
    .sort()
    .reverse();
  const kept: Snapshot[] = [];
  let i = 0;
  for (; i < names.length && kept.length < MAX_SNAPSHOTS; i++) {
    const snap = readSnapshotFile(dir, names[i]);
    if (snap) kept.push(snap);
  }
  return { kept, older: names.slice(i) };
}

/** Read persisted snapshots into the ring once per process, newest first. */
function hydrate(): void {
  if (hydrated) return;
  hydrated = true;
  const dir = snapshotDir();
  if (!dir || !existsSync(dir)) return;
  try {
    const { kept } = scanDir(dir);
    kept.sort((a, b) => b.timestamp - a.timestamp);
    store.push(...kept);
  } catch {
    // An unreadable directory degrades to in-memory rather than failing the
    // tool call -- persistence is a convenience, not a correctness requirement.
  }
}

/**
 * Mirror the in-memory ring to disk, pruning so what stays is the newest
 * MAX_SNAPSHOTS VALID snapshots -- the same set hydrate() would load.
 *
 * Pruning used to go by name alone, so a newer corrupt or non-object file
 * counted toward the ten and an older valid snapshot was deleted in its place:
 * the next restart then came back with fewer rollback targets than the ring
 * held. Now an invalid file never counts toward the ten. One that sits AMONG
 * the newest ten valid ones is left alone rather than deleted -- it may be a
 * file an operator is in the middle of editing, and deleting what this server
 * cannot read is not its call while it is that recent -- and it is removed
 * along with everything else once ten newer valid snapshots have been saved
 * past it (scanDir's `older`), so invalid files cannot accumulate.
 */
function persist(snap: Snapshot): void {
  const dir = snapshotDir();
  if (!dir) return;
  try {
    // Owner-only: the files are whole Caddy configs and can carry ACME EAB keys
    // and upstream credentials (see the header). `mode` applies only to what this
    // call creates -- an existing directory keeps its permissions, so an operator
    // who placed it deliberately keeps that choice -- and is ignored on Windows,
    // where the directory's ACL decides.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The trigger is embedded in the filename, so keep it filename-safe. It is
    // always one of our own literals today ("caddy_load", "manual",
    // "caddy_revert", "caddy_config_set", "caddy_config_delete",
    // "caddy_config_by_id"); the sanitize keeps it filename-safe if a caller
    // passes another.
    const safeTrigger = snap.trigger.replace(/[^\w-]/g, "_");
    writeFileSync(join(dir, `snapshot-${snap.timestamp}-${safeTrigger}.json`), JSON.stringify(snap.config, null, 2), {
      encoding: "utf-8",
      mode: 0o600,
    });
    for (const stale of scanDir(dir).older) {
      rmSync(join(dir, stale), { force: true });
    }
  } catch {
    // Disk full, read-only mount, bad path -- the in-memory ring already holds
    // the snapshot, so the revert path still works for this process.
  }
}

export function saveSnapshot(config: unknown, trigger: string): void {
  hydrate();
  // Two snapshots inside the same millisecond would collide on the filename and
  // silently overwrite. Nudge forward so each keeps its own file and the ring's
  // ordering stays strict.
  let timestamp = Date.now();
  if (store.length > 0 && timestamp <= store[0].timestamp) {
    timestamp = store[0].timestamp + 1;
  }
  const snap: Snapshot = { config, timestamp, trigger };
  store.unshift(snap);
  if (store.length > MAX_SNAPSHOTS) {
    store.length = MAX_SNAPSHOTS;
  }
  persist(snap);
}

export function listSnapshots(): readonly Snapshot[] {
  hydrate();
  return store;
}

export function getSnapshot(index: number): Snapshot | undefined {
  hydrate();
  return store[index];
}

/**
 * TEST HOOK: no tool calls this. The ring is module-level, so tests use it to
 * start each case from an empty ring instead of inheriting the last test's
 * snapshots (index 0 would otherwise be whatever ran before).
 *
 * It empties the in-memory ring only; persisted files are left alone, and a
 * fresh process (or a re-imported module) loads them again. It sets
 * `hydrated = true` so the next read does NOT pull the persisted set back in:
 * a test that clears and then counts snapshots must see zero even when
 * CADDY_MCP_SNAPSHOT_DIR points at a directory holding some, and a "clear"
 * that refilled itself from disk on the next call would defeat the hook.
 */
export function clearSnapshots(): void {
  store.length = 0;
  hydrated = true;
}
