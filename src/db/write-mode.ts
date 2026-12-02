// How write transactions keep each other apart on Postgres (setting `pg_write_mode`). SQLite runs every write alone and
// ignores it.
//
// - `lock` (the default): a write takes the one writer lock, exclusive, or shared with its domains' locks
//   (src/db/domains.ts), and runs READ COMMITTED, so writes see each other's commits in order as on SQLite.
// - `serializable`: an undeclared write runs SERIALIZABLE with no writer lock; Postgres fails one of two writes whose reads
//   and writes would not fit one after the other (40001), or that deadlock (40P01), and the handle runs that write's whole
//   function again (src/db/handle.ts), up to SERIAL_TRIES times in all. A write function therefore makes no effect outside
//   the database before its commit: it queues it with Db.afterCommit. A declared write (WriteOptions.locks) runs SERIALIZABLE
//   as well, and takes only its stream locks, unless it names a counted domain (countedDomain): then it runs READ COMMITTED
//   under its domains' locks alone, whatever classes `writer_lock_domains` enables, so the checks that count shared state
//   queue on their domain instead of failing on each other. A serializable transaction that joins a write under a counted
//   domain takes that domain's lock (see countedDomain for why that is safe). A counted write that reaches state outside its
//   domains (Db.requireWriter) runs again as a serializable write.
//
// Writes that take only their row locks (WriteOptions.rows) or a named lock (WriteOptions.lock) run as before in both modes.
// Truly global writes (WriteOptions.global: the leader takeover) run READ COMMITTED under the writer lock exclusive in both.
//
// The gate. Advisory locks are taken by SELECT statements, and a SERIALIZABLE transaction takes its snapshot at its first
// one, before it waits: a write that waited behind a global one would read the state from before it. LOCK TABLE takes no
// snapshot, so the modes meet at the empty table `write_gate`: a serializable-mode write takes it ROW EXCLUSIVE first (a weak
// lock, which never waits for another and takes Postgres's fast path), a lock-mode write SHARE (declared) or EXCLUSIVE
// (undeclared), and a global write EXCLUSIVE. So writes of the two modes never run at once while processes switch, and a
// serializable write that waited for a global write, the leader takeover included, sees its commit and its new epoch
// (src/db/fence.ts). A database made from a schema of its own, as some tests make, has no gate table: its writes take none.
import { envVar } from "../env.ts";
import { JOBS_DOMAIN, WORKSPACE_SLOTS } from "./domains.ts";

/** The setting that picks the mode; absent means `lock`. */
export const WRITE_MODE_SETTING = "pg_write_mode";

export type WriteMode = "lock" | "serializable";

/** The mode a stored value names: `serializable`, else `lock` (also when absent). */
export const parseWriteMode = (raw: string | null | undefined): WriteMode => (raw?.trim().toLowerCase() === "serializable" ? "serializable" : "lock");

/**
 * The mode of a database that stores no setting: `AUTOCRAFT_PG_WRITE_MODE`, else `lock`. For test runs, whose databases
 * start without settings (`AUTOCRAFT_PG_WRITE_MODE=serializable pnpm test:pg:suite`); an install sets the setting.
 */
export const defaultWriteMode = (): WriteMode => parseWriteMode(envVar("PG_WRITE_MODE"));

/** The gate's table. */
export const WRITE_GATE = "write_gate";

/** The gate statement of each kind of write, for the BEGIN round trip. */
export const gateSql = (mode: "ROW EXCLUSIVE" | "SHARE" | "EXCLUSIVE"): string => `LOCK TABLE ${WRITE_GATE} IN ${mode} MODE`;

/**
 * Whether `key` is a counted domain: one whose writes check a count of shared rows and add to it, and run READ COMMITTED
 * under the domain's lock in serializable mode, where SERIALIZABLE would fail most of the writes that queue on a busy count.
 * They are the job queue (JOBS_DOMAIN: claims count running jobs across steps, repos and lanes; enqueues check for a queued
 * copy), the workspace slots (WORKSPACE_SLOTS), a GitHub write budget (`gh-pace:`) and a login's picks (`calls:picks:`).
 *
 * Postgres checks only serializable transactions against each other, so these writes rely on two things, which an audit of
 * their writers found:
 * - Every write that adds to a counted state is declared with its domain: job claims, enqueues, parks and resumes
 *   (src/data/jobs, src/runner/lifecycle.ts), slot claims (src/runner/core-steps.ts claim, src/build/workspaces.ts,
 *   src/build/agent-workspaces.ts), budget bookings (src/data/control/audit.ts) and picks (src/data/runners/picks.ts). The
 *   other writers of those rows only lower the count or end the rows (job ends and prunes, cancels when the pipeline is
 *   switched off, wakes of parked jobs, which already count as live; workspace and call ends), so a check that misses
 *   them is more conservative, never less.
 * - A serializable write that joins a counted write takes the domain's lock when it joins, after its snapshot. What it
 *   writes to rows a counted write changed meanwhile fails it with 40001, and it runs again. What it only reads stays as
 *   of its snapshot: the joined writes that count (job claims, slot claims, budget bookings, picks) run outermost, not
 *   inside another write. The ones that join are job ends, which only lower the count, and enqueues from an item's write (a
 *   command's reading job), whose copy check names the message, which only that item's writes enqueue, and those conflict
 *   with each other on the item's rows.
 */
export const countedDomain = (key: string): boolean =>
  key === JOBS_DOMAIN || key === WORKSPACE_SLOTS || key.startsWith("gh-pace:") || key.startsWith("calls:picks:");

/** Tries of a serializable write in all, the first included, before it gives up (SerializationGaveUp). */
export const SERIAL_TRIES = 8;

/** Pause before try `attempt + 1`: doubling from about 10 ms up to about 640 ms, with jitter, so writes that collided spread out. */
export const serialBackoffMs = (attempt: number): number => {
  const base = 10 * 2 ** Math.min(attempt - 1, 6);
  return Math.floor(base / 2 + Math.random() * base);
};

/**
 * A serializable write that failed SERIAL_TRIES times on a conflict. It carries the code of a lock wait that ran out
 * (55P03, errors.ts isLockTimeout), so callers treat it as they treat a write that waited too long for the writer lock.
 */
export class SerializationGaveUp extends Error {
  readonly code = "55P03";
  override readonly name = "SerializationGaveUp";
  constructor(tries: number, cause: unknown, site?: string) {
    super(`db: a serializable write failed on a conflict ${tries} times: ${(cause as Error | null)?.message ?? String(cause)}`, { cause });
    // Logged where it happens, so a job process's give-ups reach its log (the load test counts them) as well as the runner's mark.
    console.warn(`db: serializable write gave up after ${tries} tries${site ? ` at ${site}` : ""}: ${(cause as Error | null)?.message ?? String(cause)}`);
  }
}
