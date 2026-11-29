// Core v2 jobs (T2.7): the runner steps that run the reducer, tasks, the outbox and the sweep. Each does nothing while
// the core_v2 setting is off. Registered as steps item, task, effects and sweep.
import type { Db } from "../db/index.ts";
import { notBuilt } from "../item/not-built.ts";

export type StepReport = { did: number; note?: string };

/** Applies pending events and re-checks (the reducer's job). */
export async function itemStep(db: Db, now: string): Promise<StepReport> {
  return notBuilt("itemStep");
}

/** Dispatches queued tasks to Task Runners and the harness, and records run ends as events. */
export async function taskStep(db: Db, now: string): Promise<StepReport> {
  return notBuilt("taskStep");
}

/** Sends due effects (src/effects/outbox.ts). */
export async function effectsStep(db: Db, now: string): Promise<StepReport> {
  return notBuilt("effectsStep");
}

/** The 10-minute sweep (src/item/sweep.ts). */
export async function sweepStep(db: Db, now: string): Promise<StepReport> {
  return notBuilt("sweepStep");
}
