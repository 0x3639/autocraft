// Parked jobs (state `waiting`, src/runner/park.ts): the park, the wakes and the rollback (M07 jobs).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically } from "../../db/rows.ts";
import * as kx from "../../db/kx.ts";
import { releaseLeases } from "./leases.ts";
import { jobsWrite } from "./queue.ts";
import type { JobRow } from "./types.ts";

/** A wake key: a class and an id (`call:5`, `workspace:7`, `task:9`, `build:3`). */
const KEY = /^[a-z]+:\d+$/;

/** The wake keys of the events parked jobs wait for. */
export const wakeKey = {
  /** A model call that ended, was given back or went back to the queue (not its lease: a running call needs nothing of its job). */
  call: (id: number | string): string => `call:${id}`,
  /** A workspace that left its start: ready, parked, ended or failed. */
  workspace: (id: number | string): string => `workspace:${id}`,
  /** A task that stopped running (cancelled, superseded, ended). */
  task: (id: number | string): string => `task:${id}`,
  /** A build task that ended: done, failed, cancelled or lost. */
  build: (id: number | string): string => `build:${id}`,
};

/** The keys as jobs.wake_key holds them: each between bars, so one LIKE finds a key. */
export function wakeKeyText(keys: readonly string[]): string {
  for (const k of keys) if (!KEY.test(k)) throw new Error(`jobs: "${k}" is not a wake key`);
  return `|${[...new Set(keys)].join("|")}|`;
}

/** The keys of a stored wake_key. */
export const wakeKeysOf = (text: string | null): string[] => (text ?? "").split("|").filter((k) => k !== "");

const WOKEN = { state: "queued", wake_key: null, wake_at: null } as const;

/**
 * Parks running job `id`: `waiting` with its wake keys and `wakeAt`, one more wait and one more resume (its next run is a resumed
 * run: it adopts the calls this run left, src/runner/resuming.ts), its process and work leases given up. `look` runs first in the
 * same transaction and reads (Postgres: locks for share) the rows the wait is on, giving the wake keys, the open calls and
 * whether the wait already ended (an event came before the park could see it): then the job goes straight back to `queued`. An
 * event's wake updates the same row before it wakes (wakeJobs in its transaction), so it either waits for this transaction and
 * then finds the job `waiting`, or ends before it and `look` sees it. The open calls' caller stamp moves to `wakeAt`, so Task
 * Runners keep taking them while nobody polls, and a call put back in the queue while the job sleeps stays offered until the
 * woken job polls it again. Null, and nothing written, when the job no longer runs, or a cancel or a stop at its deadline was
 * asked.
 */
export async function parkJob(db: Db, id: number, o: { wakeAt: number; look: () => Promise<{ ready: boolean; keys: readonly string[]; calls: number[] }>; stampCalls?: (ids: number[], atMs: number) => Promise<void> }): Promise<"waiting" | "queued" | null> {
  const q = queryDb(db);
  // The park commits its own transaction with its last statement; one it joins commits later.
  const own = !db.inTransaction("write");
  return await jobsWrite(db, async () => {
    const { ready, keys, calls } = await o.look();
    const text = wakeKeyText(keys);
    const park = (k: typeof q.k) => k.updateTable("jobs").set((eb) => ({
      ...(ready ? WOKEN : { state: "waiting", wake_key: text, wake_at: new Date(o.wakeAt).toISOString() }),
      waits: eb("waits", "+", 1), resumes: eb("resumes", "+", 1), pid: null, progress: null,
    })).where("id", "=", id).where("state", "=", "running").where("cancel_requested_at", "is", null).where("error", "is", null)
      .returning("state");
    const stamp = !ready && calls.length > 0 && o.stampCalls ? o.stampCalls : null;
    let parked: boolean;
    if (db.dialect === "postgres") {
      // One statement: the park, and the release of the job's work leases once it parked; sent with the COMMIT when nothing follows.
      const both = q.k.with("parked", (k) => park(k as typeof q.k)).with("released", (k) => k.deleteFrom("work_leases").where("job_id", "=", id)
        .where((eb) => eb.exists(eb.selectFrom("parked").select(eb.lit(1).as("one")))).returning("key")).selectFrom("parked").select("state");
      parked = (await q.batch([both], { commit: own && !stamp }))[0]!.rows.length > 0;
    } else {
      parked = !!await q.get(park(q.k));
      if (parked) await releaseLeases(db, { jobIds: [id] });
    }
    if (!parked) return null;
    if (stamp) await stamp(calls, o.wakeAt);
    return ready ? "queued" : "waiting";
  });
}

/**
 * Wakes the parked jobs that wait for any of `keys`: back to `queued`, where the runner starts them as resumed jobs. Called inside
 * the transaction that made the event (a call ended or requeued, a workspace ready, a task stopped), after its write to the row the
 * key names, or right after that write commits (a build task's end, src/data/build/ended.ts): a park reads the row for share, so
 * the end either waits for the park and then wakes it, or commits first and the park's look sees it. Only row locks: a wake moves no job to running, and a parked job already counts as live for every enqueue rule.
 */
export async function wakeJobs(db: Db, keys: readonly string[]): Promise<number> {
  const list = [...new Set(keys)].filter((k) => KEY.test(k));
  if (!list.length) return 0;
  const q = queryDb(db);
  const parts = kx.batches(list.map((key) => ({ key })));
  return await atomically(db, parts.length, async () => {
    let n = 0;
    for (const part of parts) {
      n += Number((await q.run(q.k.updateTable("jobs").set(WOKEN).where("state", "=", "waiting")
        .where((eb) => eb.or(part.map((p) => kx.like(db, "wake_key", eb.val(`%|${p.key}|%`))))))).changes);
    }
    return n;
  });
}

/** Wakes the parked jobs whose `wake_at` has come (the runner tick), or with `all` every parked job (`runner unpark`); returns their ids. */
export async function wakeDue(db: Db, o: { now: string } | { all: true }): Promise<number[]> {
  const q = queryDb(db);
  const [r] = await q.batch([q.k.updateTable("jobs").set(WOKEN).where("state", "=", "waiting")
    .$if("now" in o, (b) => b.where("wake_at", "<=", (o as { now: string }).now)).returning("id")], { rows: true });
  return r!.rows.map((x) => Number(x.id));
}

/** Parked jobs, oldest first: what each waits for and until when. */
export async function loadWaiting(db: Db): Promise<Pick<JobRow, "id" | "step" | "params" | "wake_key" | "wake_at" | "waits">[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("jobs").select(["id", "step", "params", "wake_key", "wake_at", "waits"]).where("state", "=", "waiting").orderBy("id"));
}
