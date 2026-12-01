// The "AutoCraft merge" check run as last posted (`merge_checks`), and the instance's mark of a refused Checks permission
// (`lane_state` mark `merge-check-denied`), src/merge/check.ts.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { ItemKey } from "../../item/contract.ts";

export type MergeCheckStatus = "in_progress" | "success" | "neutral";
export type MergeCheckRow = { repo: string; number: number; head: string; checkId: string | null; status: MergeCheckStatus; text: string; final: boolean; updatedAt: string };

type Raw = { repo: string; number: number; head: string; check_id: string | null; status: string; text: string; final: number; updated_at: string };
const rowOf = (r: Raw): MergeCheckRow => ({
  repo: r.repo, number: Number(r.number), head: r.head, checkId: r.check_id, status: r.status as MergeCheckStatus, text: r.text, final: Number(r.final) === 1, updatedAt: r.updated_at,
});

/** The check as last posted on PR `number`, or null. 1 statement. */
export async function loadMergeCheck(db: Db, repo: string, number: number): Promise<MergeCheckRow | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("merge_checks").select(["repo", "number", "head", "check_id", "status", "text", "final", "updated_at"]).where("repo", "=", repo).where("number", "=", number));
  return r ? rowOf(r) : null;
}

const DENIED = { kind: "mark", step: "merge-check-denied", repo: "" } as const;

/**
 * Records the check as posted. A write that went through also clears the mark of a refused Checks permission: the app has it now.
 */
export async function saveMergeCheck(db: Db, row: MergeCheckRow): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    const values = { repo: row.repo, number: row.number, head: row.head, check_id: row.checkId, status: row.status, text: row.text, final: row.final ? 1 : 0, updated_at: row.updatedAt };
    await q.run(q.k.insertInto("merge_checks").values(values).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet({
      head: values.head, check_id: values.check_id, status: values.status, text: values.text, final: values.final, updated_at: values.updated_at,
    })));
    await q.run(q.k.deleteFrom("lane_state").where("kind", "=", DENIED.kind).where("step", "=", DENIED.step).where("repo", "=", DENIED.repo));
  });
}

/** Marks, once, when GitHub first refused a write of the check for the app's missing Checks permission (`at`). */
export async function saveMergeCheckDenied(db: Db, at: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("lane_state").values({ ...DENIED, value: at, job_id: null, at }).onConflict((oc) => oc.columns(["kind", "step", "repo"]).doNothing()));
}

/** Since when GitHub refuses the check's writes for the app's missing Checks permission; null when the last write went through. 1 statement. */
export async function mergeCheckDeniedSince(db: Db): Promise<string | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("lane_state").select("value").where("kind", "=", DENIED.kind).where("step", "=", DENIED.step).where("repo", "=", DENIED.repo));
  return r?.value ?? null;
}

const UNSEEN = { kind: "mark", step: "merge-check-unseen" } as const;

/**
 * Marks, once per repo, that GitHub kept refusing merges for the "AutoCraft merge" check AutoCraft had posted (the ruleset may
 * require it from another app, or the check name differs): `at` is when.
 */
export async function saveMergeCheckUnseen(db: Db, repo: string, at: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("lane_state").values({ ...UNSEEN, repo, value: at, job_id: null, at }).onConflict((oc) => oc.columns(["kind", "step", "repo"]).doNothing()));
}

/** Clears the repo's mark: a merge with the check went through, or the check was turned off. */
export async function clearMergeCheckUnseen(db: Db, repo: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("lane_state").where("kind", "=", UNSEEN.kind).where("step", "=", UNSEEN.step).where("repo", "=", repo));
}

/** The repos GitHub keeps refusing merges in for the check AutoCraft posted, with since when. 1 statement. */
export async function mergeCheckUnseen(db: Db): Promise<{ repo: string; since: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("lane_state").select(["repo", "value"]).where("kind", "=", UNSEEN.kind).where("step", "=", UNSEEN.step).orderBy("repo"));
  return rows.map((r) => ({ repo: r.repo, since: r.value ?? "" }));
}

/** An item whose check may need a write: its head on GitHub as the mirror has it, and the check as last posted. */
export type MergeCheckCandidate = { item: ItemKey; head: string; row: MergeCheckRow | null };

/**
 * The items whose check may need a write: open PRs approved for merge in the repos `on`, and every item with a check that is
 * not final (its repo's check may have been turned off since). `repos`, `items`: only those. 1 statement.
 */
export async function mergeCheckCandidates(db: Db, on: readonly string[], o: { repos?: readonly string[]; items?: readonly ItemKey[] } = {}): Promise<MergeCheckCandidate[]> {
  if ((o.repos && !o.repos.length) || (o.items && !o.items.length)) return [];
  const q = queryDb(db);
  const sel = q.k.selectFrom("main.item_state as s")
    .innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .leftJoin("main.merge_checks as c", (j) => j.onRef("c.repo", "=", "s.repo").onRef("c.number", "=", "s.number"))
    .select(["s.repo", "s.number", "i.head_oid", "c.head", "c.check_id", "c.status", "c.text", "c.final", "c.updated_at"])
    .where("s.kind", "=", "pr")
    .where((eb) => eb.or([
      eb.and([eb("c.repo", "is not", null), eb("c.final", "=", 0)]),
      ...(on.length ? [eb.and([kx.inList(db, "s.repo", [...on]), eb("s.goal", "=", "merge"), eb("s.approved_by", "is not", null), kx.inList(db, "s.state", ["merged", "closed"], "text", true)])] : []),
    ]))
    .$if(!!o.repos, (s) => s.where(kx.inList(db, "s.repo", [...o.repos!])))
    .$if(!!o.items, (s) => s.where(kx.refIn(db, "s", o.items!.map((i): [string, number] => [i.repo, i.number]))));
  const rows = await q.all(sel.orderBy("s.repo").orderBy("s.number"));
  return rows.flatMap((r) => {
    const head = r.head_oid ?? r.head;
    if (!head) return [];
    const row = r.head !== null && r.status !== null && r.text !== null && r.updated_at !== null
      ? rowOf({ repo: r.repo, number: r.number, head: r.head, check_id: r.check_id, status: r.status, text: r.text, final: r.final ?? 0, updated_at: r.updated_at }) : null;
    return [{ item: { repo: r.repo, number: Number(r.number) }, head, row }];
  });
}
