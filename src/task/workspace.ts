// The workspace of an item session: a restricted pod at the seed, the inputs as files, the diff read back. T1.5.
import type { Db } from "../db/index.ts";
import type { GateInput, ItemSession, SessionInput } from "./contract.ts";
import { notBuilt } from "../item/not-built.ts";

export type Seed = { at: "head" | "merge-commit" | "default-head"; ref: string | null };
export type WorkspaceRef = { id: string; repo: string; head: string };

/** A workspace at the seed for the session: the live one reseeded at a new task, or a new one. */
export async function workspaceFor(db: Db, session: ItemSession, seed: Seed): Promise<WorkspaceRef> {
  return notBuilt("workspaceFor");
}

/** Writes the inputs into the pod: CI logs as files, the diff, the parts. */
export async function placeInputs(db: Db, ws: WorkspaceRef, input: SessionInput): Promise<void> {
  return notBuilt("placeInputs");
}

/** The session's change read from the pod by the harness: the commit and the diff against the base. */
export async function readChange(db: Db, ws: WorkspaceRef, base: string): Promise<{ commit: string; diff: GateInput["diff"] } | null> {
  return notBuilt("readChange");
}

export async function releaseWorkspace(db: Db, ws: WorkspaceRef): Promise<void> {
  return notBuilt("releaseWorkspace");
}

/** The workspace pod seam: the real pods by default; a fake in the simulator and the smoke scenario. */
export type WorkspaceDeps = { workspaceFor: typeof workspaceFor; placeInputs: typeof placeInputs; readChange: typeof readChange; releaseWorkspace: typeof releaseWorkspace };
export const workspaceDeps: WorkspaceDeps = { workspaceFor, placeInputs, readChange, releaseWorkspace };
