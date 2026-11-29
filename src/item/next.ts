// next(facts): the one pure, total decision for an item (design 2.7 for a PR, 2.8 for an issue). T1.1.
import type { Facts, IssueFacts, Next, PrFacts, Question, Wait } from "./contract.ts";
import type { Task, TaskSpec } from "../task/contract.ts";
import { notBuilt } from "./not-built.ts";

/** The next step for any item: start a task, merge, one named wait, one question, or done (invariant I6). */
export function next(facts: Facts): Next {
  return facts.kind === "pr" ? nextPr(facts) : nextIssue(facts);
}

/** Design 2.7: the first check that applies decides. */
export function nextPr(facts: PrFacts): Next {
  return notBuilt("nextPr");
}

/** Design 2.8. */
export function nextIssue(facts: IssueFacts): Next {
  return notBuilt("nextIssue");
}

/**
 * The one computation of what holds a queued task until a run is claimed (check 4 for a live task, start-task's `hold` for
 * a new one); facts only supply its inputs. In order: a pause covering the kind (`paused`); infra failures past the last
 * retry, or the layer unhealthy (`infra`); `task.notBefore` ahead (`backoff`); no pod of the pool the task needs (`pod`);
 * otherwise `runner` (the requester's own runner for a person's task, else the item's route), until a runner claims it.
 * `"harness"` for a harness kind (HARNESS_KINDS) that nothing holds: the reducer claims it at once. Pure.
 */
export function queuedHold(task: Task | TaskSpec, facts: Facts): Wait | "harness" {
  return notBuilt("queuedHold");
}

/**
 * What a queued merge waits on until the adapter reports `merge-started`: `direct` → `github` on `item:<repo>#<n>` (what
 * `mergeable`); `batch` → `ci` on `batch:<id>` once the queue placed it (MergeFacts.batch), else on `queue:<repo>`. Pure.
 */
export function mergeHold(facts: PrFacts, mode: "direct" | "batch"): Wait {
  return notBuilt("mergeHold");
}

/** Whether an open question's cause still holds at these facts (check 3); a question whose cause is gone is withdrawn. */
export function causeHolds(question: Question, facts: Facts): boolean {
  return notBuilt("causeHolds");
}
