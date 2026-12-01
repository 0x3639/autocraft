// The order of a closed car's PRs and its split into stacked layers: a red-main PR first and alone, then the queue's rank, clean PRs
// before resolved ones, so a failure holds back as few PRs as possible. Pure.
import { notBuilt, type CloseOn, type Waiting } from "./types.ts";

/**
 * The layers of a closed car, bottom first, each non-empty. A red-main PR is a layer of its own at the bottom. Resolved PRs go into
 * the last layer. A close on quiet time with more than 1.5 × `layer` PRs splits evenly into at most `freeSlots` layers; a close on the
 * hold limit does not split.
 */
export function orderLayers(waiting: readonly Waiting[], o: { on: CloseOn; layer: number; freeSlots: number }): Waiting[][] {
  return notBuilt("the car order");
}
