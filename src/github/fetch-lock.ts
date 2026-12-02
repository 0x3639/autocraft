// One git fetch per cached clone at a time, across every process that shares the clone directory (the runner's job
// processes, the periodic container, a pod mounting the same volume). git takes no repository-wide lock for a fetch, so
// concurrent fetches into one clone each negotiate from the same refs and each download and index the history the clone
// lacks: N jobs fetching a large repository into a fresh clone do that work N times at once.
//
// The lock is a file created exclusively, kept fresh by its holder's heartbeat. Liveness is read from the heartbeat
// alone, not from a pid: the processes sharing the clone may sit in different pid namespaces (containers of one pod,
// pods on one volume). A lock whose heartbeat stopped is taken over; a holder whose event loop stalled past that point
// only lets a second fetch run beside its own, which git tolerates.
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/** The fetch lock's file name inside a clone. */
export const FETCH_LOCK = "autocraft-fetch.lock";

export type FetchLockOpts = { pollMs?: number; heartbeatMs?: number; staleMs?: number };

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** Runs `fn` while holding the lock file `path`, waiting for any other holder first. */
export async function withFileLock<T>(path: string, fn: () => Promise<T>, o: FetchLockOpts = {}): Promise<T> {
  const release = await acquire(path, o);
  try {
    return await fn();
  } finally {
    release();
  }
}

async function acquire(path: string, o: FetchLockOpts): Promise<() => void> {
  const poll = o.pollMs ?? 200, beat = o.heartbeatMs ?? 5_000, stale = o.staleMs ?? 30_000;
  mkdirSync(dirname(path), { recursive: true });
  const token = randomBytes(8).toString("hex");
  for (;;) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, token);
      closeSync(fd);
      const timer = setInterval(() => {
        try {
          const now = new Date();
          utimesSync(path, now, now);
        } catch {
          // taken over or removed: the release below finds out
        }
      }, beat);
      timer.unref();
      return () => {
        clearInterval(timer);
        try {
          if (readFileSync(path, "utf8") === token) unlinkSync(path);
        } catch {
          // already gone
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    try {
      if (Date.now() - statSync(path).mtimeMs > stale) {
        unlinkSync(path);
        continue;
      }
    } catch {
      continue; // released between the open and the stat
    }
    await sleep(poll + Math.floor(Math.random() * poll));
  }
}

/** How long a finished fetch is remembered for waiters that asked before it started. */
const REMEMBER_MS = 10 * 60_000;

/**
 * Whether a fetch with these exact arguments started after `since` and succeeded: it brought what a caller asking at
 * `since` would have got. Read under the clone's lock.
 */
export function fetchedSince(record: string, key: string, since: number): boolean {
  const at = readRecord(record)[key];
  return at !== undefined && at > since;
}

/** Notes a successful fetch with these arguments that started at `started`. Written under the clone's lock. */
export function noteFetched(record: string, key: string, started: number): void {
  const now = Date.now();
  const kept = Object.fromEntries(Object.entries(readRecord(record)).filter(([, at]) => now - at < REMEMBER_MS));
  kept[key] = started;
  try {
    const tmp = `${record}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(kept));
    renameSync(tmp, record);
  } catch {
    // only a later identical fetch is lost
  }
}

function readRecord(record: string): Record<string, number> {
  try {
    const v: unknown = JSON.parse(readFileSync(record, "utf8"));
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/**
 * Age past which a git lock file or temporary pack in a clone is a leftover of a killed git process: git holds its locks for
 * moments, and a fetch's temporary pack lives only while that fetch runs. The clones outlive the processes (a persistent
 * volume), so without this a SIGKILLed git would leave the clone refusing ref updates for good.
 */
export const LEFTOVER_MS = 2 * 60_000;

/** Removes the git lock file `path` named in an "Unable to create '…lock'" error when it is inside `dir` and a leftover. */
export function clearLeftoverLock(dir: string, path: string, now = Date.now()): boolean {
  const p = resolve(dir, path), root = resolve(dir) + sep;
  if (!p.startsWith(root) || !p.endsWith(".lock") || basename(p) === FETCH_LOCK) return false;
  try {
    if (now - statSync(p).mtimeMs <= LEFTOVER_MS) return false;
    unlinkSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes what an interrupted fetch left in the clone: its temporary pack files and the .keep file that holds its pack
 * back from repacking. Run under the clone's fetch lock, so no fetch of ours is writing them.
 */
export function sweepInterruptedFetch(dir: string, now = Date.now()): void {
  const packs = join(dir, "objects", "pack");
  let names: string[];
  try {
    names = readdirSync(packs);
  } catch {
    return;
  }
  for (const n of names) {
    const p = join(packs, n);
    try {
      if (now - statSync(p).mtimeMs <= LEFTOVER_MS) continue;
      if (/^tmp_(pack|idx|rev)_/.test(n) || (n.endsWith(".keep") && readFileSync(p, "utf8").startsWith("fetch-pack"))) unlinkSync(p);
    } catch {
      // gone already
    }
  }
}
