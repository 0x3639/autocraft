// The one retry rule (design 3.5): infra failures 1–3 at a head retry after 1, 5, 15 minutes and do not count as tries; the
// fourth is wait infra; a fault of AutoCraft's own (layer harness) is wait infra at once and counts as neither. Work
// failures start try 2 at once in a fresh session; two at one head ask failed-twice. A session stopped at its progress limits
// goes on once per head from its workspace; the next stop at the head is a work failure. T1.7.
import type { Tries } from "../item/contract.ts";
import { INFRA_BACKOFF_MS, INFRA_FAILURES_MAX, STOPS_CONTINUED_MAX, WORK_TRIES_MAX, type FailedEnd, type InfraEnd, type RetryDecision, type StoppedEnd } from "./contract.ts";

/**
 * The rule for a run that ended without a usable outcome: `end` is the run's end (outcome `failed`, infra, or a progress
 * stop), or `trigger-holds` for a nothing-to-do whose trigger still holds. `tries` are the counts at the head before this run. Pure.
 */
export function retryRule(tries: Tries, end: FailedEnd | InfraEnd | StoppedEnd | { end: "trigger-holds" }, now: string): RetryDecision {
  if (end.end === "infra") {
    // AutoCraft's own fault: no layer failed and no retry series helps; the task waits for a deploy (queuedHold).
    if (end.layer === "harness") return { type: "infra", layer: "harness", infraFailures: tries.infra };
    const n = tries.infra + 1;
    if (n >= INFRA_FAILURES_MAX) return { type: "infra", layer: end.layer, infraFailures: n };
    return { type: "backoff", until: new Date(Date.parse(now) + INFRA_BACKOFF_MS[n - 1]).toISOString(), infraFailures: n };
  }
  if (end.end === "stopped" && (tries.stops ?? 0) < STOPS_CONTINUED_MAX) return { type: "continue" };
  const why = end.end === "trigger-holds" ? "nothing to do, but the reason it ran still holds"
    : end.end === "stopped" ? `the session was stopped again at its limits after going on from the earlier stop: ${end.error}` : end.why;
  const n = tries.work + 1;
  if (n >= WORK_TRIES_MAX) return { type: "failed-twice", tries: n, why };
  return { type: "retry-now", try: n + 1, note: `Try ${n} failed: ${why}` };
}

/** Counts after a new head, a new instruction or an answer at `since`: both reset. */
export function resetTries(head: string | null, since: string | null): Tries {
  return { head, since, work: 0, infra: 0 };
}
