// Parking: a task run whose job only waits gives up its job process. The wait throws ParkedError from a park point after
// PARK_AFTER_MS in memory (at its next look when the process is stopping); the job's host writes the park (parkJob): the job is
// `waiting` with the wait's keys and the time its next check is due, holds no process and counts against no job ceiling. The
// event the wait was for wakes it inside its own transaction (src/data/jobs/park.ts wakeJobs: a call taken, ended or given back,
// a workspace that left its start, a task that stopped), and the runner tick wakes it at `wake_at`. A woken job is queued like a
// resumed one and its next run goes on through the restart-resume path: a task run adopts its open call (src/task/session.ts
// cutOff) or finds its workspace (src/task/workspace.ts), with a fresh deadline. The park state is per job (AsyncLocalStorage
// inside the job's scope, src/runner/job-scope.ts): in a pool worker (src/runner/pool.ts) one job's stop parks that job's waits
// alone, and a parked job ends in its worker like a job whose step returned. Setting `runner_park` (read at the job's start) turns it on.
import { AsyncLocalStorage } from "node:async_hooks";
import { scoped } from "./job-scope.ts";
import type { Db } from "../db/index.ts";
import { SETTINGS, type SettingsSnapshot } from "../data/control/index.ts";
import { parkJob as writePark, wakeDue, wakeKey, wakeKeysOf } from "../data/jobs/index.ts";
import { startingWorkspacesOf } from "../data/build/index.ts";
import { jobHasLeasedCall, markCallersSeen, openCallsOfJob, queuedCallsOf } from "../data/runners/index.ts";
import { runningTasksOf } from "../data/task/index.ts";
import { scaled } from "../remote/time-scale.ts";

export { wakeKey } from "../data/jobs/index.ts";

/** How long a wait runs in the job's process before it parks. */
export const PARK_AFTER_MS = scaled(60_000);
/** The longest a parked call wait sleeps before the tick wakes it to look again (a Task Runner that went away is noticed in memory). */
export const PARK_RECHECK_MS = scaled(10 * 60_000);
/** A job parks at most this many times; past that its waits stay in its process. */
export const WAITS_MAX = 40;
/** A parked job's process exits with this code once its park is written; the runner's endJob finds the job no longer running. */
export const PARKED_EXIT = 76;
/** Least time between two looks of one park point for a leased call of its job, once it may park. */
const LOOK_MS = scaled(15_000);
/** The steps whose runs park: task runs only; every other wait stays in its process. */
const PARKING_STEPS = new Set(["task"]);

/** What a parked job waits for: its wake keys, and when the tick wakes it anyway (ms). */
export type ParkRequest = { on: string[]; until: number };

/** Thrown by a park point: the run unwinds without ending, and its job's host writes the park. */
export class ParkedError extends Error {
  readonly req: ParkRequest;
  constructor(req: ParkRequest) {
    super(`parked on ${req.on.join(", ")} until ${new Date(req.until).toISOString()}`);
    this.req = req;
  }
}

type Scope = { db: Db; jobId: number; waits: number; stopping: boolean; also: string[] };
const scopes = new AsyncLocalStorage<Scope>();
/** The job's parking scopes now open, and whether its host is stopping it: a scope opened after the stop starts stopping. */
const jobParking = scoped(() => ({ open: new Set<Scope>(), stopping: false }));

/**
 * Whether parking is on under `settings`: `runner_park` on and workspace tool calls served by the pool-wide host
 * (`workspace_tool_host` pool, src/build/workspace-host.ts). A job that serves its own calls' tools must hold its process: a woken
 * job may wait behind the job ceiling while a Task Runner already runs its call.
 */
export const parkingOn = (settings: SettingsSnapshot): boolean => SETTINGS.runnerPark.read(settings.get(SETTINGS.runnerPark.name) ?? undefined)
  && SETTINGS.workspaceToolHost.read(settings.get(SETTINGS.workspaceToolHost.name) ?? undefined) === "pool";

/** Whether job `step` parks under `settings` (the job's settings snapshot). */
export const parksIn = (step: string, settings: SettingsSnapshot): boolean => PARKING_STEPS.has(step) && parkingOn(settings);

/** Runs a job's step with its waits parkable. `waits`: the times the job parked before. */
export async function withParking<T>(o: { db: Db; jobId: number; waits: number }, fn: () => Promise<T>): Promise<T> {
  const job = jobParking();
  const s: Scope = { ...o, stopping: job.stopping, also: [] };
  job.open.add(s);
  try {
    return await scopes.run(s, fn);
  } finally {
    job.open.delete(s);
  }
}

/** Keys every park point of the job's run waits for besides its own: a task job adds its task's, so the task's stop wakes it. */
export function parkAlso(keys: readonly string[]): void {
  const s = scopes.getStore();
  if (s) s.also.push(...keys.filter((k) => !s.also.includes(k)));
}

/**
 * The job's host is stopping the running job (a deploy's SIGTERM, the pool's stop of one job): every parkable wait of that job parks
 * at its next look. Called in the job's scope; other jobs of the process wait on.
 */
export function stopParking(): boolean {
  const job = jobParking();
  job.stopping = true;
  for (const s of job.open) s.stopping = true;
  return job.open.size > 0;
}

/** A wait's park check: it throws ParkedError when the wait should park now, with `until` as the time its next check is due. */
export type ParkCheck = (until: number) => Promise<void>;

/**
 * A park point for a wait on the events `on`, or null when the run cannot park (no parking scope, or the job parked WAITS_MAX
 * times). The check parks once the wait ran PARK_AFTER_MS in memory and its `until` is at least that far off, or at once when the
 * job is stopping; never while a Task Runner holds one of the job's calls, whose workspace tools this process serves.
 */
export function parkPoint(on: readonly string[]): ParkCheck | null {
  const s = scopes.getStore();
  if (!s || s.waits >= WAITS_MAX) return null;
  const opened = Date.now();
  let lookedAt = -Infinity;
  return async (until) => {
    const now = Date.now();
    if (!s.stopping && (now - opened < PARK_AFTER_MS || until - now < PARK_AFTER_MS || now - lookedAt < LOOK_MS)) return;
    lookedAt = now;
    if (await jobHasLeasedCall(s.db, s.jobId)) return;
    throw new ParkedError({ on: [...new Set([...on, ...s.also])], until: Math.max(until, now) });
  };
}

const idsOf = (keys: readonly string[], cls: string): number[] => keys.filter((k) => k.startsWith(`${cls}:`)).map((k) => Number(k.slice(cls.length + 1)));

/**
 * Writes the park of running job `jobId` (src/data/jobs/park.ts parkJob): `waiting` on `req` and on every call of the job still
 * queued (parallel waits, such as a review's passes, each throw with their own call, and only the first reaches the host), or
 * `queued` at once when its wait ended meanwhile (a call no longer queued, a workspace no longer starting, a task no longer
 * running, or a call of the job leased); null when the job may not park now (it no longer runs, a cancel or deadline stop was
 * asked, WAITS_MAX reached).
 */
export async function parkJob(db: Db, jobId: number, req: ParkRequest): Promise<"waiting" | "queued" | null> {
  const named = idsOf(req.on, "call"), workspaces = idsOf(req.on, "workspace"), tasks = idsOf(req.on, "task");
  return await writePark(db, jobId, {
    wakeAt: req.until, maxWaits: WAITS_MAX,
    stampCalls: (ids, at) => markCallersSeen(db, ids, at),
    look: async () => {
      const open = await openCallsOfJob(db, jobId);
      const queued = open.filter((c) => c.state === "queued").map((c) => c.id);
      const calls = [...new Set([...named, ...queued])];
      const ready = open.some((c) => c.state === "leased") || (await queuedCallsOf(db, named)).length < named.length
        || (await startingWorkspacesOf(db, workspaces)).length < workspaces.length || (await runningTasksOf(db, tasks)).length < tasks.length;
      return { ready, calls, keys: [...new Set([...req.on, ...queued.map((id) => wakeKey.call(id))])] };
    },
  });
}

/** The runner tick's wake of the parked jobs whose `wake_at` has come; their ids. */
export const wakeDueJobs = (db: Db, nowMs: number = Date.now()): Promise<number[]> => wakeDue(db, { now: new Date(nowMs).toISOString() });

/** `autocraft-server runner unpark`: wakes every parked job now (the rollback of `runner_park`); their ids. */
export const unparkAll = (db: Db): Promise<number[]> => wakeDue(db, { all: true });

/** What a parked job waits for, for listings: `waiting for call 5, task 9; checked again at 12:30`. */
export function parkedLine(r: { wake_key: string | null; wake_at: string | null }): string {
  const keys = wakeKeysOf(r.wake_key).map((k) => k.replace(":", " "));
  const at = r.wake_at ? ` (looked at again by ${r.wake_at.slice(11, 16)} UTC)` : "";
  return `Parked, holding no process: waiting for ${keys.length ? keys.join(", ") : "its wake"}${at}`;
}
