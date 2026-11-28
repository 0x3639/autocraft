// The Carry step: stores the carried review (carry.ts) for each PR whose Plan holds a `carry` action. Calls no model.
import { CLI_BY, type By } from "../core/gates.ts";
import { planned, type Planned } from "../core/select.ts";
import { filterSeq } from "../async-seq.ts";
import { leaseItem } from "../runner/leases.ts";
import { staleReviews } from "./discussion.ts";
import { carriedReviews, CARRIED } from "./carry.ts";
import { currentJobId } from "../agents/call.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { saveReviews, type SaveReviewInput } from "../data/review/index.ts";
import { jobItem } from "../runner/job-items.ts";
import type { Db } from "../db/index.ts";

/** `number`: only this PR (a per-item job). Each PR's lease keeps a job without a lane (every due PR) off the PR a PR's own job carries. */
export async function runCarry(db: Db, repo: string, log: (line: string) => void = console.log, by: By = CLI_BY, number?: number): Promise<number> {
  const stale = await staleReviews(db, repo);
  const runId = `carry-${repo}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
  const releases: (() => Promise<void>)[] = [];
  try {
    const rows = await filterSeq((await planned(db, "carry", { repo, by })).filter((p) => number === undefined || p.facts.number === number), async (p) => {
      const release = await leaseItem(db, `carry:${repo}#${p.facts.number}`, log);
      if (release) releases.push(release);
      return !!release;
    });
    return await carryRows(db, repo, rows, stale, runId, log);
  } finally { for (const release of releases) await release(); }
}

async function carryRows(db: Db, repo: string, rows: Planned[], stale: Awaited<ReturnType<typeof staleReviews>>, runId: string, log: (line: string) => void): Promise<number> {
  const carried = await carriedReviews(db, rows.map(({ facts: f, action }) => ({ repo, number: f.number, head_oid: action.head! })), stale);
  const [repos] = await Promise.all([loadRepos(db, { names: [repo] })]);
  const saves: SaveReviewInput[] = [];
  for (const { facts: f, action } of rows) {
    const k = carried.get(`${repo}#${f.number}`);
    if (!k) continue;
    saves.push({ runId, repo, number: f.number, head: action.head!, mode: CARRIED, base: k.from, baseRef: k.baseRef, defaultBranch: repos.get(repo)?.default_branch ?? null, model: CARRIED,
      review: { verdict: k.review.verdict, sure: k.review.sure, reason: k.review.reason, fixes: k.review.fixes as never, risks: k.review.risks, workflow: (k.review.workflow ?? null) as never, summary: k.review.summary, why: k.review.why, public: k.review.public, conflicts: k.review.conflicts, claims: k.review.claims },
      snap: { seen: k.seen, hash: k.hash }, blockedBy: [], jobId: currentJobId() });
  }
  await saveReviews(db, saves);
  for (const sv of saves) await jobItem(db, repo, sv.number, `carried review: ${sv.review.reason}`, log);
  return saves.length;
}
