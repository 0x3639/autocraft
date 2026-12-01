// The close rule: when the PRs waiting in a repo's queue become a car, and in what layers. Pure, so its timing (a lone PR in a quiet
// hour, a trickle, a burst) can be tested without a database or GitHub. Waits it returns are the registered train timers.
import { notBuilt, type CloseDecision, type InFlight, type Params, type Waiting } from "./types.ts";

export type CloseInput = {
  now: Date;
  /** The queue, rank order, without the PRs already in a car. */
  waiting: readonly Waiting[];
  /** The cars whose CI runs, bottom first. */
  inFlight: readonly InFlight[];
  /** When the newest car's CI started; null with none in flight. */
  lastStartAt: string | null;
  params: Params;
};

/** Whether to close a car now: the waits of the quiet time, hold limit, slots, pace and value test, then the layers (order.ts). */
export function closeRule(input: CloseInput): CloseDecision {
  return notBuilt("the close rule");
}

/** The value test: stack now when `n × L ≥ beta × C × P`, with P = 1 − exp(−rate × L) and L the newest run's CI left. */
export function valueTest(n: number, leftMs: number, params: Params): boolean {
  return notBuilt("the value test");
}
