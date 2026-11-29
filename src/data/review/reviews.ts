// Review, history, post and pre- and post-merge loaders (M13 review).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { resolveKeys, type KeySource } from "../keys.ts";

import { headRef, headTuples, latestRows, listOf, noKeys, parseHistory, parseReview, pushTo, refKey, reviewSelect } from "./rows.ts";
import type { Filing, Finding, Followup, HeadKey, HeadRef, HistoryRow, MirrorEntry, PendingDefect, PostmergeRow, PremergeRow, RefKey, ReviewPost, ReviewRow, ReviewTexts, StoredHistory } from "./types.ts";

/** A review that failed with a `retry:` error is tried again after this long; filing retries wait 1 h after the first failed try and 6 h after the second, three tries at most. */
const FAILED_BACKOFF_MS = [3600_000, 6 * 3600_000];
const MAX_ATTEMPTS = 3;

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


/** The verdict of every reviewed head of the PRs. 1 statement. */
export async function loadReviewVerdicts(db: Db, refs: { repo: string; number: number }[]): Promise<Map<HeadRef, string>> {
  if (!refs.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.opus_reviews as o").select(["o.repo", "o.number", "o.head_oid", "o.verdict"]).where("o.verdict", "is not", null)
    .where(kx.refIn(db, "o", refs.map((r) => [r.repo, r.number] as const))));
  return new Map(rows.map((r) => [headRef(r.repo, Number(r.number), r.head_oid), r.verdict!]));
}



/** `opus_review_history` rows with a verdict (`any`: every row), oldest first; `headOnly` keeps the rows at those heads. 1 statement. */
export async function loadReviewHistory(db: Db, keys: KeySource, o: { headOnly?: HeadKey[]; any: true }): Promise<Map<RefKey, StoredHistory[]>>;
export async function loadReviewHistory(db: Db, keys: KeySource, o?: { headOnly?: HeadKey[] }): Promise<Map<RefKey, HistoryRow[]>>;
export async function loadReviewHistory(db: Db, keys: KeySource, o?: { headOnly?: HeadKey[]; any?: true }): Promise<Map<RefKey, StoredHistory[]>> {
  const out = new Map<RefKey, StoredHistory[]>();
  if (noKeys(keys) || (o?.headOnly && !o.headOnly.length)) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.opus_review_history as h")
    .innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "h.repo").onRef("kk.number", "=", "h.number"))
    .select(["h.repo", "h.number", kx.rowid("main.opus_review_history", "h").as("rowid"), "h.head_oid", "h.at", "h.model", "h.mode", "h.verdict", "h.sure", "h.reason", "h.summary", "h.risks", "h.fixes", "h.claims", "h.blocked_by", "h.trigger", "h.job_id"])
    .$if(!o?.any, (b) => b.where("h.verdict", "is not", null))
    .$if(!!o?.headOnly, (b) => b.where(kx.tupleIn(db, ["h.repo", "h.number", "h.head_oid"], headTuples(o!.headOnly!), ["text", "bigint", "text"])))
    .orderBy("h.at").orderBy(kx.rowid("main.opus_review_history", "h")));
  for (const r of rows) pushTo(out, refKey(r.repo, r.number), parseHistory(r));
  return out;
}


/** `review_posts` rows. 1 statement. */
export async function loadPosts(db: Db, keys: KeySource): Promise<Map<RefKey, ReviewPost>> {
  const out = new Map<RefKey, ReviewPost>();
  if (noKeys(keys)) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.review_posts as rp").innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "rp.repo").onRef("kk.number", "=", "rp.number"))
    .select(["rp.repo", "rp.number", "rp.review_id", "rp.head_oid", "rp.posted_at", "rp.edited_at", "rp.opus_at", "rp.posted_as"]));
  for (const r of rows) out.set(refKey(r.repo, r.number), { repo: r.repo, number: r.number, review_id: r.review_id, head: r.head_oid, posted_at: r.posted_at, edited_at: r.edited_at, opus_at: r.opus_at, posted_as: r.posted_as });
  return out;
}



export const parsePostmerge = (r: { repo: string; number: number; merge_sha: string; at: string; model: string | null; run_id: string | null; findings: string | null; error: string | null; tries: number }): PostmergeRow =>
  ({ repo: r.repo, number: r.number, merge_sha: r.merge_sha, at: r.at, model: r.model, run_id: r.run_id, findings: listOf<Finding>(r.findings), error: r.error, tries: Number(r.tries) });

/** Post-merge rows. 1 statement. */
export async function loadPostmerge(db: Db, keys: KeySource): Promise<Map<RefKey, PostmergeRow>> {
  const out = new Map<RefKey, PostmergeRow>();
  if (noKeys(keys)) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.postmerge_reviews as r").innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "r.repo").onRef("kk.number", "=", "r.number"))
    .select(["r.repo", "r.number", "r.merge_sha", "r.at", "r.model", "r.run_id", "r.findings", "r.error", "r.tries"]));
  for (const r of rows) out.set(refKey(r.repo, r.number), parsePostmerge(r));
  return out;
}

/** Ordered by `review_at`, `finding`. 1 statement. */
export async function loadFollowups(db: Db, keys: KeySource): Promise<Map<RefKey, Followup[]>> {
  const out = new Map<RefKey, Followup[]>();
  if (noKeys(keys)) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.postmerge_followups as f").innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "f.repo").onRef("kk.number", "=", "f.number"))
    .select(kx.cols("postmerge_followups", "f")).orderBy("f.repo").orderBy("f.number").orderBy("f.review_at").orderBy("f.finding"));
  for (const r of rows) pushTo(out, refKey(r.repo, r.number), r as Followup);
  return out;
}




/** A failed filing is tried again this long after its attempt. */
const retryDue = (f: Pick<Followup, "state" | "attempts" | "at">, now: number): boolean => {
  if (f.state !== "failed") return false;
  const wait = FAILED_BACKOFF_MS[f.attempts - 1];
  return wait !== undefined && f.attempts < MAX_ATTEMPTS && now - Date.parse(f.at) >= wait;
};






