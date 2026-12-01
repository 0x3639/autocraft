// A red car at its first failed job, without waiting for the run to end: rerun a flake once, eject named culprits and rebuild what
// was behind them, or, with no culprit, wait for a running car below, rerun a lone PR once, or split into K stacked parts.
import type { CarCiReading, CarMember, Car, FailureFacts, FailureVerdict, Params, PassCtx, Train } from "./types.ts";
import { notBuilt } from "./types.ts";

/** What to do with red car `car`. Pure. */
export function decideFailure(car: Car, reading: CarCiReading, facts: FailureFacts, params: Params): FailureVerdict {
  return notBuilt("the failure decision");
}

/** K stacked parts of a red car's members, in order, as even as the count allows; the first part that fails holds the culprit. */
export function splitParts(members: readonly CarMember[], k: number): CarMember[][] {
  return notBuilt("the K-way split");
}

/** The facts decideFailure needs about red car `car`: its new failures, known flakes, culprits, the car below, earlier ejections. */
export async function failureFacts(ctx: PassCtx, train: Train, car: Car, reading: CarCiReading): Promise<FailureFacts> {
  return notBuilt("the failure facts");
}

/** Handles every red car of the train (`readings` by car id): reruns, ejections and rebuilds, splits. Returns the train after. */
export async function handleFailures(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>): Promise<Train> {
  return notBuilt("the failure handling");
}
