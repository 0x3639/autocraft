// Reads and writes of the core's item tables (design 8.1): item_state, questions, item_events and effects, on SQLite and
// Postgres. Rows come back as the contract's types; JSON columns are parsed here and nowhere else. T1.2.
import type { Db } from "../../db/index.ts";
import type { By, EventLine, ItemKey, ItemRow, Question, RecheckKey, State } from "../../item/contract.ts";
import type { Effect, EffectRow } from "../../effects/contract.ts";
import type { Command } from "../../commands/contract.ts";
import { notBuilt } from "../../item/not-built.ts";

// ---- item_state

export async function loadItemRow(db: Db, item: ItemKey): Promise<ItemRow | null> {
  return notBuilt("loadItemRow");
}

export async function loadItemRows(db: Db, items: ItemKey[]): Promise<Map<string, ItemRow>> {
  return notBuilt("loadItemRows");
}

/** Takes the row's lock for the rest of the write transaction (Postgres: SELECT … FOR UPDATE; SQLite: the writer lock). */
export async function lockItemRow(db: Db, item: ItemKey): Promise<ItemRow | null> {
  return notBuilt("lockItemRow");
}

/** Creates the row of an item the mirror sees for the first time (state idle); an existing row is left as it is. */
export async function ensureItemRow(db: Db, item: ItemKey, kind: ItemRow["kind"], at: string): Promise<ItemRow> {
  return notBuilt("ensureItemRow");
}

/** Writes the row when its version is still `version`, bumping it; false when another write came first. */
export async function writeItemRow(db: Db, row: ItemRow, version: number): Promise<boolean> {
  return notBuilt("writeItemRow");
}

/** The items waiting on any of the keys (index item_state_wait). */
export async function itemsWaitingOn(db: Db, keys: RecheckKey[]): Promise<ItemKey[]> {
  return notBuilt("itemsWaitingOn");
}

export async function itemsInStates(db: Db, states: readonly State[], o?: { repo?: string; after?: ItemKey; limit?: number }): Promise<ItemKey[]> {
  return notBuilt("itemsInStates");
}

/**
 * Waits that come due in (`after`, `now`]: backoff and paused with a limit at their `until`, and infra waits at each
 * INFRA_RECHECK_MS mark after their `wait_since`. `after` is the previous call's `now`; without it only `until` waits due by
 * `now` are returned.
 */
export async function waitsDue(db: Db, now: string, o?: { after?: string; limit?: number }): Promise<ItemKey[]> {
  return notBuilt("waitsDue");
}

// ---- questions

export async function openQuestion(db: Db, item: ItemKey): Promise<Question | null> {
  return notBuilt("openQuestion");
}

export async function loadQuestion(db: Db, id: number): Promise<Question | null> {
  return notBuilt("loadQuestion");
}

/** Inserts an open question; the unique index refuses a second open one for the item. */
export async function insertQuestion(db: Db, q: Omit<Question, "id" | "state" | "answer" | "withdrawn">): Promise<Question> {
  return notBuilt("insertQuestion");
}

/** Marks an open question answered; false when it was not open. */
export async function answerQuestion(db: Db, id: number, by: By, text: string, commands: Command[]): Promise<boolean> {
  return notBuilt("answerQuestion");
}

export async function withdrawQuestion(db: Db, id: number, why: string, at: string): Promise<boolean> {
  return notBuilt("withdrawQuestion");
}

export async function openQuestionsFor(db: Db, login: string): Promise<Question[]> {
  return notBuilt("openQuestionsFor");
}

export async function questionsOf(db: Db, item: ItemKey): Promise<Question[]> {
  return notBuilt("questionsOf");
}

// ---- item_events

/** Appends one event line; null when a line with the same event key exists for the item (the event was applied). */
export async function insertEventLine(db: Db, line: Omit<EventLine, "id">, eventKey: string | null): Promise<number | null> {
  return notBuilt("insertEventLine");
}

export async function eventApplied(db: Db, item: ItemKey, eventKey: string): Promise<boolean> {
  return notBuilt("eventApplied");
}

/** The item's history, oldest first. */
export async function eventLines(db: Db, item: ItemKey, o?: { limit?: number; before?: number }): Promise<EventLine[]> {
  return notBuilt("eventLines");
}

// ---- effects

/** Adds effects; one whose key exists is skipped. Returns the new ids. */
export async function insertEffects(db: Db, effects: Effect[], at: string): Promise<number[]> {
  return notBuilt("insertEffects");
}

export async function dueEffects(db: Db, now: string, limit: number): Promise<EffectRow[]> {
  return notBuilt("dueEffects");
}

export async function finishEffect(db: Db, id: number, o: { state: "done" | "failed" | "pending"; at: string; nextAt?: string; error?: string; result?: unknown }): Promise<void> {
  return notBuilt("finishEffect");
}

export async function effectsOf(db: Db, item: ItemKey): Promise<EffectRow[]> {
  return notBuilt("effectsOf");
}
