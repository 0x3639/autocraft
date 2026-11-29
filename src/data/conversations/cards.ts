// Action cards and the Act queue (M12 conversations), read for item history; nothing writes them.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import * as control from "../control/index.ts";
import { rankLevel } from "../triage/fragments.ts";
import type { CardRow, Queue, QueuedCard } from "./types.ts";

/** The columns of a card as `CardRow` has them (the retired `choice_id` and dispute columns are never read). */
export const CARD_COLS = ["id", "turn_id", "repo", "number", "kind", "params", "text", "description", "state", "result", "result_url", "error", "acted_by", "acted_at", "edited_by", "edited_at", "seen", "queued_at", "queue_args"] as const;

const cardOf = (r: Record<string, unknown>): CardRow => ({ ...r, id: Number(r.id), turn_id: Number(r.turn_id), number: Number(r.number) }) as unknown as CardRow;
const selectCards = (db: Db) => queryDb(db).k.selectFrom("main.conversation_cards as c").select(CARD_COLS.map((c) => `c.${c}` as const));

/** Cards by id. 1 statement. */
export async function loadCards(db: Db, ids: number[]): Promise<Map<number, CardRow>> {
  const out = new Map<number, CardRow>();
  if (!ids.length) return out;
  for (const r of await queryDb(db).all(selectCards(db).where(kx.inList(db, "c.id", [...new Set(ids)], "bigint")))) out.set(Number(r.id), cardOf(r));
  return out;
}

/**
 * Queued cards ordered by rank level (`triage.fragments.rankLevel`), `queued_at` (earlier first, none first), id. Unless `all`, rows of repos Act
 * cannot run for (`control.loadActBlocked`) are left out and `place` counts the rows that remain; with `all` every row stays, no blocked
 * read is made (`blocked` is empty) and `place` counts all rows. 2 statements.
 */
export async function loadQueue(db: Db, o?: { all?: boolean }): Promise<Queue> {
  const q = queryDb(db);
  const rows = (await q.all(selectCards(db).where("c.state", "=", "queued").orderBy((eb) => rankLevel(eb, "c.repo", "c.number"), "desc")
    .orderBy("c.queued_at", (ob) => ob.asc().nullsFirst()).orderBy("c.id"))).map(cardOf);
  const blocked = new Set<string>();
  if (!o?.all && rows.length) for (const [repo, why] of await control.loadActBlocked(db, [...new Set(rows.map((r) => r.repo))])) if (why !== null) blocked.add(repo);
  const run = rows.filter((r) => !blocked.has(r.repo));
  return { rows: run.map((r, i): QueuedCard => ({ ...r, place: i + 1 })), blocked };
}
