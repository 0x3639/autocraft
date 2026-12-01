// "No new failures" for cars: a car's baseline is the failing set of the car below's tip run (or of main's tip), so a red default
// branch never pauses merging. A failure no car's PRs explain runs CI once on main's tip; failing the same way, it joins the baseline
// and starts Fix red main.
import type { FailingTest } from "../../item/contract.ts";
import { notBuilt, type Car, type PassCtx, type Train } from "./types.ts";

/** A car's baseline: the commit it is compared with and that commit's failing set (`unread` while a log is not read). */
export type Baseline = { sha: string; failing: FailingTest[] | "unread" };

export async function carBaseline(ctx: PassCtx, train: Train, car: Car): Promise<Baseline> {
  return notBuilt("the car baseline");
}

/** The tip's failures that are not in the baseline. Pure. */
export function newFailures(tip: readonly FailingTest[], baseline: readonly FailingTest[]): FailingTest[] {
  return notBuilt("the new-failure comparison");
}

/**
 * The failures that point outside the cars: the same new failure in two cars with different PRs, or one no PR of its car explains.
 * Empty when none does. Pure.
 */
export function outsideFailures(cars: readonly { car: Car; failing: readonly FailingTest[]; explained: readonly FailingTest[] }[]): FailingTest[] {
  return notBuilt("the red-main rule");
}

/** Reruns CI on main's tip for `failing`, or, once that run failed the same way, adds them to the baseline and starts Fix red main. */
export async function handleRedMain(ctx: PassCtx, train: Train, failing: readonly FailingTest[]): Promise<void> {
  return notBuilt("the red-main handling");
}
