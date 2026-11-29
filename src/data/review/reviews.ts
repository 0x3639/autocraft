// Loaders of the stored Opus reviews (M13 review), kept for history and read by the merge and duplicate checks.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import type { KeySource } from "../keys.ts";
import { headRef, headTuples, latestRows, parseReview, reviewSelect } from "./rows.ts";
import type { HeadKey, HeadRef, RefKey, ReviewRow } from "./types.ts";

/** Window `row_number() OVER (PARTITION BY repo, number ORDER BY at DESC, rowid DESC) = 1` over the rows with a verdict. 1 statement. */
export async function loadLatestReviews(db: Db, keys: KeySource): Promise<Map<RefKey, ReviewRow>> {
  return await latestRows(db, keys);
}

/** The review at each head (tuple key); replaces every point read by `(repo, number, head)`. 1 statement. */
export async function loadReviewsAt(db: Db, heads: HeadKey[]): Promise<Map<HeadRef, ReviewRow>> {
  const out = new Map<HeadRef, ReviewRow>();
  if (!heads.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(heads)) {
    const rows = await q.all(q.k.selectFrom("main.opus_reviews as o").select((eb) => reviewSelect(db, eb, "o") as any).where("o.verdict", "is not", null)
      .where(kx.tupleIn(db, ["o.repo", "o.number", "o.head_oid"], headTuples(part), ["text", "bigint", "text"])) as any) as any[];
    for (const r of rows) out.set(headRef(r.repo, r.number, r.head_oid), parseReview(r));
  }
  return out;
}
