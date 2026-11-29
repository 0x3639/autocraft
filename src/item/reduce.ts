// The reducer (design 2.6): for one item, in one transaction, lock the row, load its facts, apply the event, call next(),
// write the state, the event line and the effects. Idempotent. T1.3.
import type { Db } from "../db/index.ts";
import type { Event, ItemEvent, ItemKey, ItemRow, Next, Reduced, State, Wait } from "./contract.ts";
import { notBuilt } from "./not-built.ts";

/** Applies one event: an item event to its item, a re-check event to every item waiting on one of its keys. */
export async function reduce(db: Db, event: Event): Promise<Reduced[]> {
  return notBuilt("reduce");
}

/** Applies one item event to its item in one transaction. An event whose key was applied before changes nothing. */
export async function reduceItem(db: Db, event: ItemEvent): Promise<Reduced> {
  return notBuilt("reduceItem");
}

/** Re-runs next() for one item with no new event (re-checks and the sweep). */
export async function recheckItem(db: Db, item: ItemKey, at: string, cause: "recheck" | "sweep"): Promise<Reduced> {
  return notBuilt("recheckItem");
}

/** The intent an event changes on the row (commands, answers, outcomes, pushes), before next() runs. Pure. */
export function applyEvent(row: ItemRow, event: ItemEvent): ItemRow {
  return notBuilt("applyEvent");
}

/** The state and wait the row takes for a next() result. Pure. */
export function stateOf(next: Next, row: ItemRow): { state: State; wait: Wait | null } {
  return notBuilt("stateOf");
}
