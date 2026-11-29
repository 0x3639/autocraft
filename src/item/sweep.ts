// The sweep (design 2.6): every 10 minutes re-run the reducer for every item that is not idle, parked or terminal, and
// check invariants I1–I5. A sweep that changes an item's state counts in health as a missed event. T1.3.
import type { Db } from "../db/index.ts";
import type { ItemKey, ItemRow, WaitKind } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import type { Question } from "./contract.ts";
import { notBuilt } from "./not-built.ts";

export const SWEEP_EVERY_MS = 10 * 60_000;

export type Violation = { item: ItemKey; invariant: "I1" | "I2" | "I3" | "I4" | "I5" | "I10"; detail: string };
export type SweepReport = { checked: number; corrected: { item: ItemKey; waitKind: WaitKind | null }[]; violations: Violation[] };

export async function sweep(db: Db, now: string): Promise<SweepReport> {
  return notBuilt("sweep");
}

/**
 * I1–I5 and I10 for one row and what is live on it. Pure. I2–I5 are checked on open rows only: a post-merge review's claimed
 * run on a `merged` row is no violation (SWEPT_STATES). `mergeInFlight` is `mergeCallLive` (src/merge/adapter.ts) of the
 * row's `mergeStarted`, never the column alone: a row left working by a lost merge call is an I2 violation.
 */
export function invariants(row: ItemRow, live: { tasks: Task[]; claimedRuns: number; mergeInFlight: boolean; questions: Question[] }): Violation[] {
  return notBuilt("invariants");
}
