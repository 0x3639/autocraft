// Which queued jobs the runner starts in a pass (src/runner/runner.ts startJobs), by the setting task_admission.
//
// `jobs`: job processes up to the job capacity (src/runner/capacity.ts); task jobs leave JOBS_OTHER of them to other work, and a
// task job whose calls a Task Runner would take starts only while one has room for them.
// `inflight`: a task job holds a process only while it runs code, since a parked one (src/runner/park.ts) has none, so the number
// that bounds task work is the task runs in flight: running, parked, or woken and queued to resume. A new task job starts while
// fewer than task_admission_limit are in flight, with no room check: it queues its call on remote_calls, whose claim order
// (src/runner/core-route.ts claimOrder) decides which call a Task Runner takes next, and parks there. A woken job is in flight
// already and starts at once. Job processes stay capped by the runner's ceiling (AUTOCRAFT_RUNNER_JOBS), with JOBS_OTHER of them
// kept for other work, so memory stays bounded whether jobs park or not.
import type { LiveJob } from "../data/jobs/index.ts";
import { JOBS_OTHER } from "./capacity.ts";

export type AdmissionMode = "jobs" | "inflight";

export type Admission = {
  mode: AdmissionMode;
  /** The most job processes at once. */
  processes: number;
  /** Task jobs start only while fewer job processes than this run: the rest is kept for other work. */
  activeCap: number;
  /** With `inflight`, the most task runs in flight; null with `jobs`. */
  limit: number | null;
  /** Task jobs running, parked, or queued to resume. */
  inFlight: number;
};

/** Task jobs in flight (running, parked, or queued to resume after a park or a restart) and those running. */
export function taskCounts(live: readonly Pick<LiveJob, "step" | "state" | "resumes">[]): { inFlight: number; active: number } {
  let inFlight = 0, active = 0;
  for (const j of live) {
    if (j.step !== "task") continue;
    if (j.state === "running") active++;
    if (j.state === "running" || j.state === "waiting" || (j.state === "queued" && j.resumes > 0)) inFlight++;
  }
  return { inFlight, active };
}

/** `capacity`: the job capacity reading's most processes; `ceiling`: AUTOCRAFT_RUNNER_JOBS. */
export function admission(mode: AdmissionMode, limit: number, capacity: number, ceiling: number, inFlight: number): Admission {
  const processes = mode === "inflight" ? ceiling : capacity;
  return { mode, processes, activeCap: Math.max(1, processes - JOBS_OTHER), limit: mode === "inflight" ? limit : null, inFlight };
}

/**
 * One queued job's verdict, `running` being the runner's job processes now: `full` ends the pass (no process left), `wait` leaves
 * this job queued, `start` lets it start. `serving`: a resumed task job that serves its leased call's workspace tools, which starts
 * past every cap. `resumed`: a task job queued again after a park or a restart, already in flight.
 */
export function admit(a: Admission, running: number, job: { task: boolean; resumed: boolean; serving: boolean }): "start" | "full" | "wait" {
  if (job.serving) return "start";
  if (running >= a.processes) return "full";
  if (!job.task) return "start";
  if (running >= a.activeCap) return "wait";
  if (a.limit !== null && !job.resumed && a.inFlight >= a.limit) return "wait";
  return "start";
}

/** Whether a job must find a Task Runner with room for its calls before it starts: every Claude job, but task jobs under `inflight`. */
export const roomGated = (a: Admission, task: boolean): boolean => a.mode === "jobs" || !task;

/** Counts a start: a task job that was not in flight is now. */
export function admitted(a: Admission, job: { task: boolean; resumed: boolean }): void {
  if (job.task && !job.resumed) a.inFlight++;
}
