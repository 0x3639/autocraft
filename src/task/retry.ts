// The one retry rule (design 3.5): infra failures retry after 1, 5, 15 minutes and do not count as tries; the third at a
// head is wait infra. Work failures start try 2 at once in a fresh session; two at one head ask failed-twice. T1.7.
import type { Tries } from "../item/contract.ts";
import type { RetryDecision, RunEnd } from "./contract.ts";
import { notBuilt } from "../item/not-built.ts";

/**
 * The rule for a run that ended without a usable outcome: `end` is the run's end (work-failed or infra), or `trigger-holds`
 * for a nothing-to-do whose trigger still holds. `tries` are the counts at the head before this run. Pure.
 */
export function retryRule(tries: Tries, end: Exclude<RunEnd, { end: "outcome" }> | { end: "trigger-holds" }, now: string): RetryDecision {
  return notBuilt("retryRule");
}

/** Counts after a new head, a new instruction or an answer: both reset. */
export function resetTries(head: string | null): Tries {
  return { head, work: 0, infra: 0 };
}
