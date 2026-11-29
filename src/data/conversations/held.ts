// Held follow-up issues (M12 conversations), read for item history; nothing writes them.
import type { Kysely } from "kysely";
import type { Db } from "../../db/index.ts";
import type { DB } from "../../db/types.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { HeldRow, RefKey } from "./types.ts";

/** `held_followups` as the module reads it: bound to a workflow and its merge approval (`workflow_id`, `approved_at`) instead of a decision. */
type HeldTable = Omit<DB["held_followups"], "id" | "state" | "attempts"> & { id: number; state: string; attempts: number; workflow_id: number | null; approved_at: string | null };
const hk = (db: Db) => queryDb(db).k as unknown as Kysely<{ "main.held_followups": HeldTable }>;

const HELD_COLS = ["id", "card_id", "workflow_id", "approved_at", "repo", "number", "issue_repo", "title", "body", "by", "at", "state", "issue_number", "url", "reason", "attempts", "updated_at"] as const;
const heldOf = (r: Record<string, unknown>): HeldRow => ({ ...r, id: Number(r.id), card_id: Number(r.card_id), number: Number(r.number), attempts: Number(r.attempts),
  workflow_id: r.workflow_id === null ? null : Number(r.workflow_id), issue_number: r.issue_number === null ? null : Number(r.issue_number) }) as unknown as HeldRow;
const selectHeld = (db: Db) => hk(db).selectFrom("main.held_followups as h").select(HELD_COLS.map((c) => `h.${c}` as const));

/** The items' held follow-ups, oldest first. 1 statement. */
export async function loadHeld(db: Db, refs: RefKey[]): Promise<Map<RefKey, HeldRow[]>> {
  const out = new Map<RefKey, HeldRow[]>();
  if (!refs.length) return out;
  for (const r of await queryDb(db).all(selectHeld(db).where(kx.refIn(db, "h", refs)).orderBy("h.id"))) {
    const row = heldOf(r), k = `${row.repo}#${row.number}`;
    (out.get(k) ?? out.set(k, []).get(k)!).push(row);
  }
  return out;
}
