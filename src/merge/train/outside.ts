// A default branch head the train did not put there invalidates every car built on the old one: cancel the runs, close the
// integration PRs and rebuild the whole train on the new head as one layered batch, started at once.
import { notBuilt, type PassCtx, type Train } from "./types.ts";

/** Whether `mainHead` is an outside push: not the head the train accepted, and not one of AutoCraft's own writes. */
export async function isOutsidePush(ctx: PassCtx, train: Train, mainHead: string): Promise<boolean> {
  return notBuilt("the outside-push check");
}

/** Invalidates and rebuilds the train on `mainHead`, and records the head as accepted (by `outside`). Returns the train after. */
export async function handleOutside(ctx: PassCtx, train: Train, mainHead: string): Promise<Train> {
  return notBuilt("the outside-push handling");
}
