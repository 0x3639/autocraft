// The end of a build task as a signal. Every write that moves a build task to a terminal state (a worker's or pod's finish,
// a cancel, a queued task no environment can run, a lost task) calls taskEnded after it: this process's waiters wake at once,
// and on Postgres every other process's waiters through NOTIFY. A waiter reads the task again on each wake, so a wake is a
// hint, never the data. The runner's tick also wakes this process's waiters (wakeWaiters), for an end written by another
// process on SQLite, which has no NOTIFY.
import type { Db } from "../../db/index.ts";

export const ENDED_CHANNEL = "build-task-ended";

/** A waiter, called with the id of a task that ended, or null when any may have. */
type Waiter = (id: number | null) => void;
const waiters = new Set<Waiter>();

/** Signals that tasks `ids` ended. Called after the write that ended them; inside a transaction the NOTIFY goes out at commit. */
export async function taskEnded(db: Db, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  // After the current turn, so a waiter that reads the task at once sees the write that ended it.
  setImmediate(() => { for (const id of ids) for (const w of [...waiters]) w(id); });
  for (const id of ids) await db.notify(ENDED_CHANNEL, String(id)).catch(() => { /* this process's waiters woke; another process's wake on the runner's tick */ });
}

/** Wakes every waiter of this process to read its task again. */
export function wakeWaiters(): void {
  for (const w of [...waiters]) w(null);
}

/** Calls `fn` on each end signal until the returned function is called. */
export function onTaskEnded(db: Db, fn: Waiter): () => void {
  waiters.add(fn);
  const sub = db.listen(ENDED_CHANNEL, (p) => {
    const id = p === null ? null : Number(p);
    fn(id !== null && Number.isInteger(id) ? id : null);
  });
  return () => {
    waiters.delete(fn);
    sub?.off();
  };
}
