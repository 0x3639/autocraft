// Core v2 jobs (T2.7): the runner steps that run the reducer, tasks, the outbox and the sweep. Each does nothing while
// the core_v2 setting is off. Registered as steps item, task, effects and sweep.
import type { Db } from "../db/index.ts";
import type { SessionDeps } from "../task/session.ts";
import type { GateDeps } from "../task/gate.ts";
import type { EffectSender } from "../effects/outbox.ts";
import type { MergeAdapter } from "../merge/adapter.ts";
import { notBuilt } from "../item/not-built.ts";

export type StepReport = { did: number; note?: string };

/**
 * The seams below the core steps: Task Runner turns and workspace pods (`session`), the gate's lint, push check and push
 * (`gate`), the effect sender (`send`) and the merge mechanics (`merge`). Each absent one is the real one (`sessionDeps`,
 * `gateDeps`, `sendEffect`, `mergeAdapter`); the simulator and the smoke scenario pass fakes.
 */
export type CoreDeps = { session: SessionDeps; gate: GateDeps; send: EffectSender; merge: MergeAdapter };

/** Applies pending events and re-checks (the reducer's job). */
export async function itemStep(db: Db, now: string, deps?: Partial<CoreDeps>): Promise<StepReport> {
  return notBuilt("itemStep");
}

/** Dispatches queued tasks to Task Runners and the harness, and records run ends as events (`session`, `gate`). */
export async function taskStep(db: Db, now: string, deps?: Partial<CoreDeps>): Promise<StepReport> {
  return notBuilt("taskStep");
}

/** Sends due effects (src/effects/outbox.ts) through `send`; a `request-merge` wakes the pass through `merge`. */
export async function effectsStep(db: Db, now: string, deps?: Partial<CoreDeps>): Promise<StepReport> {
  return notBuilt("effectsStep");
}

/** The 10-minute sweep (src/item/sweep.ts). */
export async function sweepStep(db: Db, now: string): Promise<StepReport> {
  return notBuilt("sweepStep");
}
