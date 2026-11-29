// After the merge (design 4.5): follow-up issues for listed parts, the post-merge review trigger, and the automatic fix of
// a regression on the original approver's runner. Follow-ups never hold a merge. T2.12.
import type { Db } from "../db/index.ts";
import type { Effect } from "./contract.ts";
import type { ItemKey, ItemRow } from "../item/contract.ts";
import { notBuilt } from "../item/not-built.ts";

/** The follow-up issues to file for an item that merged: its listed parts and its tasks' follow-ups. */
export async function followUpEffects(db: Db, item: ItemKey, at: string): Promise<Effect[]> {
  return notBuilt("followUpEffects");
}

/** A post-merge review is due only when AutoCraft changed code after the approval, or the automatic rule merged. */
export async function postMergeReviewDue(db: Db, row: ItemRow, mergedSha: string): Promise<boolean> {
  return notBuilt("postMergeReviewDue");
}

/** A regression the post-merge review found: its follow-up issue gets goal implement on the original approver's runner. */
export async function onRegression(db: Db, merged: ItemKey, issue: number, at: string): Promise<void> {
  return notBuilt("onRegression");
}
