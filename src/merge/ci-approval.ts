// The Actions runs that GitHub holds for approval (`action_required`) on pull requests from outside contributors: the checks
// sync records the waiting runs per PR head from the check suites in its query (recordRuns); a merge refused for
// `action_required` marks the head for a read of its runs (markReread). The item core approves them with its `approve-runs`
// effect, made as the person who started or approved the item.
import { ciAt } from "./ci-state.ts";
import { optionalChecks } from "../optional-checks.ts";
import { loadChecks } from "../data/mirror/index.ts";
import { loadRunApprovals, markRereads, recordRuns as saveRuns, RUNS_DENIED, runsSig, saveRunResults } from "../data/merge/index.ts";
import type { RunsInput, Suite, WaitingRun } from "../data/merge/types.ts";
import type { Db } from "../db/index.ts";

export type { Suite, WaitingRun };

const headOf = (repo: string, number: number, head: string): string => `${repo}#${number}@${head}`;

/**
 * Records the workflow runs waiting for approval at each open PR's head, from the check suites the sync read. `recheckDenied`: a mark of
 * refused permission (RUNS_DENIED) is cleared once the waiting runs differ from those it was set for, as under the box identity, where
 * no event says the permission changed.
 */
export async function recordRuns(db: Db, rows: readonly RunsInput[], at = new Date().toISOString(), o: { recheckDenied?: boolean } = {}): Promise<void> {
  await saveRuns(db, [...rows], at, o);
}

/** A merge was refused because of `action_required` runs the sync does not list: the step reads that head's runs. */
export async function markReread(db: Db, repo: string, number: number, head: string, at = new Date().toISOString()): Promise<void> {
  await markRereads(db, [{ repo, number, head }], at);
}

/** `overall` as CI reads for the PR's head (ciAt), and "pending" while runs wait for approval there, since the check rollup does not list them. */
export async function overallAt(db: Db, repo: string, number: number, head: string, overall: string): Promise<string> {
  return (await overallsAt(db, [{ repo, number, head, overall }])).get(`${repo}#${number}`)!;
}

/** overallAt for many PRs, by `repo#number`, in one wave whatever their number. */
export async function overallsAt(db: Db, prs: readonly { repo: string; number: number; head: string; overall: string }[]): Promise<Map<string, string>> {
  if (!prs.length) return new Map();
  const failed = prs.filter((p) => p.overall === "failure" || p.overall === "pending");
  const repos = [...new Set(failed.map((p) => p.repo))];
  const [checks, optional, runs] = await db.together(() => Promise.all([
    failed.length ? loadChecks(db, failed.map((p) => ({ repo: p.repo, number: p.number }))) : null,
    Promise.all(repos.map(async (repo) => [repo, await optionalChecks(db, repo)] as const)),
    loadRunApprovals(db, prs.map((p) => ({ repo: p.repo, number: p.number }))),
  ]));
  const optionalOf = new Map(optional);
  return new Map(prs.map((p) => {
    const key = `${p.repo}#${p.number}`;
    const r = runs.get(headOf(p.repo, p.number, p.head));
    if (r && (r.reread || r.runs.length)) return [key, "pending"];
    const row = checks?.get(key);
    return [key, ciAt({ head_oid: p.head, overall: p.overall, checks: row?.head_oid === p.head ? row.checks : null }, p.head, { optional: optionalOf.get(p.repo) ?? [], approvedRuns: r?.approved.length ?? 0 })];
  }));
}
