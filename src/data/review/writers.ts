// The operator "Review again" on a hold review.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { addAudit } from "../control/index.ts";
import { headTuples, refKey } from "./rows.ts";

const TUPLE = ["text", "bigint", "text"] as const;

/** The operator "Review again" on a hold: deletes the hold review at each head and audits it. Returns what it removed. */
export async function dropHoldReviews(db: Db, items: { repo: string; number: number; head: string }[], by: string): Promise<{ repo: string; number: number; reason: string }[]> {
  if (!items.length) return [];
  const q = queryDb(db);
  return await db.write(async () => {
    const gone: { repo: string; number: number; head_oid: string; reason: string | null }[] = [];
    for (const part of kx.chunks(items)) {
      gone.push(...await q.all(q.k.deleteFrom("main.opus_reviews").where(kx.tupleIn(db, ["repo", "number", "head_oid"], headTuples(part), TUPLE)).where("verdict", "=", "hold").returning(["repo", "number", "head_oid", "reason"])));
    }
    if (gone.length) await addAudit(db, gone.map((g) => ({ login: by, action: "review-again", target: refKey(g.repo, g.number), details: { head: g.head_oid, reason: g.reason } })));
    return gone.map((g) => ({ repo: g.repo, number: g.number, reason: g.reason ?? "" }));
  });
}
