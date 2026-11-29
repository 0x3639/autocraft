// Reads and writes of the effects outbox (design 3.6), on SQLite and Postgres. T1.7.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Effect, EffectRow, EffectState } from "../../effects/contract.ts";

type Raw = { id: number; payload: string; state: string; tries: number; next_at: string; created_at: string; done_at: string | null; error: string | null; result: string | null };

const rowOf = (r: Raw): EffectRow => ({
  id: r.id, effect: JSON.parse(r.payload) as Effect, state: r.state as EffectState, tries: r.tries, nextAt: r.next_at,
  createdAt: r.created_at, doneAt: r.done_at, error: r.error, result: r.result === null ? null : JSON.parse(r.result),
});

/** Inserts the effects as pending and returns the ids of those added; an effect whose key exists already is skipped (id 0 is never returned). */
export async function insertEffects(db: Db, effects: Effect[], at: string): Promise<number[]> {
  const q = queryDb(db);
  const ids: number[] = [];
  for (const e of effects) {
    const res = await q.get(q.k.insertInto("main.effects").values({
      repo: e.item.repo, number: e.item.number, kind: e.kind, effect_key: e.key, payload: JSON.stringify(e), by_login: e.as,
      state: "pending", tries: 0, next_at: at, created_at: at,
    }).onConflict((oc) => oc.doNothing()).returning("id"));
    if (res) ids.push(res.id);
  }
  return ids;
}

/** Pending effects due at `now`, oldest first. */
export async function dueEffects(db: Db, now: string, limit: number): Promise<EffectRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.effects").select(["id", "payload", "state", "tries", "next_at", "created_at", "done_at", "error", "result"])
    .where("state", "=", "pending").where("next_at", "<=", now).orderBy("id").limit(limit));
  return rows.map(rowOf);
}

/** Moves a pending effect; false when it was not pending any more (another worker took it). */
export async function settleEffect(db: Db, id: number, patch: { state: EffectState; tries: number; nextAt?: string; doneAt?: string | null; error?: string | null; result?: unknown }): Promise<boolean> {
  const q = queryDb(db);
  const set: Record<string, unknown> = { state: patch.state, tries: patch.tries, error: patch.error ?? null };
  if (patch.nextAt !== undefined) set.next_at = patch.nextAt;
  if (patch.doneAt !== undefined) set.done_at = patch.doneAt;
  if (patch.result !== undefined) set.result = JSON.stringify(patch.result);
  const r = await q.run(q.k.updateTable("main.effects").set(set).where("id", "=", id).where("state", "=", "pending"));
  return r.changes > 0;
}

/** The `effect-failed` history line of a final failure; the item's state is not touched. */
export async function recordEffectFailed(db: Db, row: EffectRow, error: string, at: string): Promise<void> {
  const q = queryDb(db);
  const { repo, number } = row.effect.item;
  const st = await q.get(q.k.selectFrom("main.item_state").select("state").where("repo", "=", repo).where("number", "=", number));
  const state = st?.state ?? "idle";
  const data = { kind: "effect-failed", effectId: row.id, effect: row.effect.kind, error };
  await q.run(q.k.insertInto("main.item_events").values({
    repo, number, at, kind: "effect-failed", event_key: `effect-failed:${row.id}`, actor: null, via: null, data: JSON.stringify(data),
    state_before: state, state_after: state, line: `A ${row.effect.kind} write failed for good: ${error}`,
  }).onConflict((oc) => oc.doNothing()));
}

/** Effects that ended failed, newest first (the health list). */
export async function failedEffects(db: Db, limit: number): Promise<EffectRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.effects").select(["id", "payload", "state", "tries", "next_at", "created_at", "done_at", "error", "result"])
    .where("state", "=", "failed").orderBy("id", "desc").limit(limit));
  return rows.map(rowOf);
}
