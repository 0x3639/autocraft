// Who broke a red car: the no-model blame trace first (merge/batch-blame.ts), then one queued model call (merge.culprit). The call is
// recorded on the car (culprit_call) and looked at once per pass until it ends, so nothing else in the repo waits behind it.
// Every attribution goes to merge_ejections with its outcome, so each source's accuracy is known.
import type { Db } from "../../db/index.ts";
import type { CiFailure } from "../../task/ci-logs.ts";
import type { BatchGit } from "../batch-git.ts";
import type { CulpritAnswer, CulpritAsk } from "./culprit-ask.ts";
import { notBuilt, type Car, type Culprit } from "./types.ts";

export const CULPRIT_PROMPT = "merge.culprit";

/** Where a queued read stands: `waiting` while queued or running; `done` with its answer (null when the reply did not parse); `failed`. */
export type CulpritRead = { state: "waiting" } | { state: "done"; answer: CulpritAnswer | null } | { state: "failed"; error: string };

/** Queues a read and looks at it; tests replace both. */
export type CulpritCalls = {
  ask: (db: Db, ask: CulpritAsk) => Promise<number>;
  read: (db: Db, callId: number, members: readonly number[]) => Promise<CulpritRead>;
};

export const modelCulpritCalls: CulpritCalls = {
  ask: async () => notBuilt("the culprit call"),
  read: async () => notBuilt("the culprit call"),
};

/** The PRs the failure's locations trace to in red car `car` (no model); none when the trace names none surely. */
export async function traceCulprits(git: BatchGit, car: Car, failure: CiFailure): Promise<Culprit[]> {
  return notBuilt("the culprit trace");
}

/**
 * The read's input for red car `car` and the cars stacked above it that failed too (`above`), or null when the failure has no log to
 * read. Each PR's diff is its change against its own car's base.
 */
export async function culpritAsk(db: Db, git: BatchGit, car: Car, above: readonly Car[], failure: CiFailure): Promise<CulpritAsk | null> {
  return notBuilt("the culprit read input");
}
