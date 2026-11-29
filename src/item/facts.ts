// Facts (design 2.1, 2.7): everything next() reads, loaded from the mirror, checks, merges, own_pushes, tasks and
// questions. Reads only kept tables and the core's own. T1.4.
import type { Db } from "../db/index.ts";
import type { CiFacts, Facts, FailingTest, ItemKey, ItemRow } from "./contract.ts";
import { notBuilt } from "./not-built.ts";

/** The facts of one item; null when the item is not in the mirror or its repo is not tracked. */
export async function loadFacts(db: Db, item: ItemKey, now: string): Promise<Facts | null> {
  return notBuilt("loadFacts");
}

/** The facts of many items in one wave of reads (re-checks, the sweep). */
export async function loadFactsMany(db: Db, items: ItemKey[], now: string): Promise<Map<string, Facts>> {
  return notBuilt("loadFactsMany");
}

/** Whether `head` is the accepted head or reached from it by AutoCraft's own pushes (I8). */
export async function headAccepted(db: Db, row: ItemRow, head: string): Promise<boolean> {
  return notBuilt("headAccepted");
}

/** The CI summary at a head, with transient signatures and the no-new-failures reading. */
export async function ciFacts(db: Db, item: ItemKey, head: string, redMain: FailingTest[] | null): Promise<CiFacts> {
  return notBuilt("ciFacts");
}
