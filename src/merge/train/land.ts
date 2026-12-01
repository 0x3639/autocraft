// Landing: the default branch moves only by fast-forward to a car tip whose own run is green (or has no new failures against its
// base), with a compare-and-swap on the expected head; every car below lands with it. A lone PR whose green head already descends
// from main's tip, with the train empty, lands with no new run.
import { notBuilt, type LandPlan, type PassCtx, type Train } from "./types.ts";

/** The next landing: the highest car in `green` (ids whose run counts green), or none. Pure. */
export function planLanding(train: Train, green: ReadonlySet<number>, mainHead: string): LandPlan {
  return notBuilt("the landing plan");
}

/** A car of one: the queue's first PR, when the train is empty, its head descends from `mainHead` and its CI there is green. */
export async function singleLanding(ctx: PassCtx, train: Train, mainHead: string): Promise<LandPlan> {
  return notBuilt("the car of one");
}

/** Carries out the plan: the fast-forward, the cars below cancelled and recorded merged, the member events. Returns the train after. */
export async function land(ctx: PassCtx, train: Train, plan: LandPlan): Promise<Train> {
  return notBuilt("the landing");
}
