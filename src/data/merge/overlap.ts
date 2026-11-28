// Tries at combining a PR with the overlapping PRs before it in an integration batch (`overlap_tries`, src/merge/overlap.ts).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import { headOf } from "./read.ts";

/**
 * Records one try at a PR head: a failure adds `count` (2 for a refusal that holds at every try), a success clears the failures and keeps
 * how many of the PR's own lines it `changed`. One statement.
 */
export async function recordOverlapTry(db: Db, t: { repo: string; number: number; head: string; failed: boolean; count?: number; changed?: number; reason: string | null; at: string }): Promise<void> {
  const q = queryDb(db);
  const add = t.failed ? (t.count ?? 1) : 0;
  await db.write(async () => {
    await q.run(q.k.insertInto("overlap_tries").values({ repo: t.repo, number: t.number, head: t.head, failures: add, reason: t.reason, changed: t.changed ?? 0, at: t.at })
      .onConflict((oc) => oc.columns(["repo", "number", "head"]).doUpdateSet((eb) => ({
        failures: t.failed ? eb("overlap_tries.failures", "+", add) : eb.val(0), reason: eb.ref("excluded.reason"), at: eb.ref("excluded.at"),
        ...(t.failed ? {} : { changed: eb.ref("excluded.changed") }),
      }))));
  });
}

/** The heads of `keys` whose combination in a batch changed lines of their own diff ("repo#number@head"). One statement. */
export async function loadCombinedHeads(db: Db, keys: KeySource): Promise<Set<string>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("overlap_tries as o").innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "o.repo").onRef("kk.number", "=", "o.number"))
    .where("o.changed", ">", 0).select(["o.repo", "o.number", "o.head"]));
  return new Set(rows.map((r) => headOf(r.repo, r.number, r.head)));
}
