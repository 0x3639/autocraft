// Ended cars leave nothing behind: integration PRs still open are closed, and branches of merged, superseded and failed cars are
// deleted through the write wrapper (branch_gone records it).
import { notBuilt, type PassCtx, type Train } from "./types.ts";

export async function sweep(ctx: PassCtx, train: Train): Promise<void> {
  return notBuilt("the car sweep");
}
