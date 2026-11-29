// Reads and writes of tasks and task_runs (design 8.1), on SQLite and Postgres. T1.2. Sessions: ./sessions.ts (T1.5).
import type { Db } from "../../db/index.ts";
import type { ItemKey, Tries } from "../../item/contract.ts";
import type { RunEnd, Task, TaskKind, TaskResult, TaskRun, TaskSpec, TaskState, GateRecord } from "../../task/contract.ts";
import { notBuilt } from "../../item/not-built.ts";

/**
 * Inserts a queued task; the unique index refuses a second live pushing task for the item (I10). Callers never rely on the
 * refusal: a person's pushing task behind a live one waits on the row (`ItemRow.requests`, src/commands/apply.ts).
 */
export async function insertTask(db: Db, spec: TaskSpec, at: string): Promise<Task> {
  return notBuilt("insertTask");
}

export async function loadTask(db: Db, id: number): Promise<Task | null> {
  return notBuilt("loadTask");
}

/** The item's live tasks (queued or running), oldest first. */
export async function liveTasks(db: Db, item: ItemKey): Promise<Task[]> {
  return notBuilt("liveTasks");
}

export async function liveTasksMany(db: Db, items: ItemKey[]): Promise<Map<string, Task[]>> {
  return notBuilt("liveTasksMany");
}

/** Queued tasks across items, for the task worker and the runners' pick, oldest first. */
export async function queuedTasks(db: Db, o?: { repo?: string; kinds?: TaskKind[]; limit?: number }): Promise<Task[]> {
  return notBuilt("queuedTasks");
}

export async function tasksOf(db: Db, item: ItemKey, o?: { limit?: number }): Promise<Task[]> {
  return notBuilt("tasksOf");
}

/** Moves a task's state; false when it was not in `from`. */
export async function moveTask(db: Db, id: number, from: TaskState[], patch: { state: TaskState; at: string; outcome?: Task["outcome"]; result?: TaskResult | null; pushedHead?: string | null; tries?: number; infraFailures?: number; notBefore?: string | null; sessionId?: number | null }): Promise<boolean> {
  return notBuilt("moveTask");
}

/** Retry counts by kind at a head, from the item's tasks (design 3.5). */
export async function triesAt(db: Db, item: ItemKey, head: string | null): Promise<Partial<Record<TaskKind, Tries>>> {
  return notBuilt("triesAt");
}

// ---- task_runs

export async function insertRun(db: Db, run: Omit<TaskRun, "id" | "endedAt" | "end" | "gate" | "turns" | "cost" | "transcript">): Promise<TaskRun> {
  return notBuilt("insertRun");
}

/** Ends a live run once; false when it had ended. */
export async function endRun(db: Db, id: number, end: RunEnd, o: { at: string; turns: number; cost: number; transcript?: string | null }): Promise<boolean> {
  return notBuilt("endRun");
}

export async function addGateRecord(db: Db, runId: number, record: GateRecord): Promise<void> {
  return notBuilt("addGateRecord");
}

export async function loadRun(db: Db, id: number): Promise<TaskRun | null> {
  return notBuilt("loadRun");
}

export async function runsOf(db: Db, taskId: number): Promise<TaskRun[]> {
  return notBuilt("runsOf");
}

/** Runs claimed and not ended, for the sweep and the runner lease checks. */
export async function liveRuns(db: Db, o?: { runner?: string }): Promise<TaskRun[]> {
  return notBuilt("liveRuns");
}
