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
    if (res) {
      ids.push(res.id);
      // One status comment and one merge check per item: an older one still waiting would overwrite this state with a stale one.
      if (e.kind === "status-comment" || e.kind === "merge-check") {
        await q.run(q.k.updateTable("main.effects").set({ state: "done", done_at: at, result: JSON.stringify({ superseded: res.id }) })
          .where("repo", "=", e.item.repo).where("number", "=", e.item.number).where("kind", "=", e.kind)
          .where("state", "=", "pending").where("id", "<", res.id));
      }
    }
  }
  return ids;
}

/**
 * Pending effects due at `now`, oldest first. `ordered`: kinds of which a row is left out while an earlier row of the same kind on
 * its item is still pending and not due (backing off or leased), so it waits for that one. 1 statement.
 */
export async function dueEffects(db: Db, now: string, limit: number, o: { ordered?: readonly Effect["kind"][] } = {}): Promise<EffectRow[]> {
  const q = queryDb(db);
  const ordered = o.ordered ?? [];
  const rows = await q.all(q.k.selectFrom("main.effects as e").select(["e.id", "e.payload", "e.state", "e.tries", "e.next_at", "e.created_at", "e.done_at", "e.error", "e.result"])
    .where("e.state", "=", "pending").where("e.next_at", "<=", now)
    .$if(ordered.length > 0, (b) => b.where((eb) => eb.or([
      eb("e.kind", "not in", [...ordered]),
      eb.not(eb.exists(eb.selectFrom("main.effects as p").select(eb.lit(1).as("one"))
        .whereRef("p.repo", "=", "e.repo").whereRef("p.number", "=", "e.number").whereRef("p.kind", "=", "e.kind")
        .where("p.state", "=", "pending").whereRef("p.id", "<", "e.id").where("p.next_at", ">", now))),
    ])))
    .orderBy("e.id").limit(limit));
  return rows.map(rowOf);
}

/**
 * Claims a due effect before it is sent: moves its next_at to the end of a lease, only if it is still pending at the next_at the
 * caller read. False when another worker claimed or settled it first. A row whose worker died is due again when the lease ends.
 */
export async function claimEffect(db: Db, id: number, readNextAt: string, leaseUntil: string): Promise<boolean> {
  const q = queryDb(db);
  const r = await q.run(q.k.updateTable("main.effects").set({ next_at: leaseUntil }).where("id", "=", id).where("state", "=", "pending").where("next_at", "=", readNextAt));
  return r.changes > 0;
}

/** The items (`repo#number`) with a pending effect of `kind`. 1 statement. */
export async function pendingEffectItems(db: Db, kind: Effect["kind"]): Promise<Set<string>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.effects").select(["repo", "number"]).where("state", "=", "pending").where("kind", "=", kind));
  return new Set(rows.map((r) => `${r.repo}#${Number(r.number)}`));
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

/** What a retired fork-run approval's result says: GitHub refused it before the app's permissions changed. */
export const RETIRED = "permissions changed";

/**
 * Fork-run approvals GitHub refused for good in `repos`, set aside after the app's permissions changed: their key is freed, so
 * the item core may send the approval again, and the item's facts no longer read them as refused (src/item/facts.ts).
 */
export async function retireRefusedApprovals(db: Db, repos: readonly string[], at: string): Promise<number> {
  if (!repos.length) return 0;
  const q = queryDb(db);
  const r = await db.write(() => q.run(q.k.updateTable("main.effects").set({ effect_key: null, result: JSON.stringify({ retired: RETIRED, at }) })
    .where("kind", "=", "approve-runs").where("state", "=", "failed").where("repo", "in", [...repos])));
  return r.changes;
}

/** Whether an effect row was set aside by retireRefusedApprovals. */
export const retired = (row: { result: unknown }): boolean => (row.result as { retired?: unknown } | null)?.retired === RETIRED;
