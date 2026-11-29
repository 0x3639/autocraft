// The item session (design 3.1): one model session per item, in a workspace pod at the item's head, resumed across its
// pushing tasks; the read-only form for reviews and replies. Moved from src/fixsession and src/implement/session.ts. T1.5.
import type { Db } from "../db/index.ts";
import type { ItemKey } from "../item/contract.ts";
import type { ItemSession, KindModule, RunEnd, SessionForm, SessionInput, SessionReport, Task, TaskRun } from "./contract.ts";
import type { WorkspaceDeps } from "./workspace.ts";
import { notBuilt } from "../item/not-built.ts";

/** What a session needs from outside: the runner call and the workspace pods, so tests can stub them. */
export type SessionDeps = {
  /** One model turn on the claimed Task Runner; returns the session's report, or throws an infra-classed error. */
  turn(o: { session: ItemSession; prompt: string; resume: string | null; readOnly: boolean }): Promise<{ callId: string; report: SessionReport; cost: number }>;
  /** The workspace pods; the real ones (`workspaceDeps`) when absent. */
  workspace?: WorkspaceDeps;
};

/** The real seam: the turn on the claimed Task Runner. */
export const sessionDeps: SessionDeps = {
  turn: async () => notBuilt("sessionDeps.turn"),
};

/** Runs one try of a task to its end: seed or reseed the workspace, place the inputs, turns and gate follow-ups, push. */
export async function runTask(db: Db, task: Task, run: TaskRun, kind: KindModule, deps: SessionDeps): Promise<RunEnd> {
  return notBuilt("runTask");
}

/** The item's live session of this form, or a new one. */
export async function sessionFor(db: Db, item: ItemKey, form: SessionForm, at: string): Promise<ItemSession> {
  return notBuilt("sessionFor");
}

/** The inputs the harness places for a task (design 3.1). */
export async function sessionInput(db: Db, task: Task, session: ItemSession): Promise<SessionInput> {
  return notBuilt("sessionInput");
}

/** Ends a session and releases its workspace. */
export async function endSession(db: Db, session: ItemSession, at: string): Promise<void> {
  return notBuilt("endSession");
}
