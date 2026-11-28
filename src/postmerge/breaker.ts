// The merge breaker a post-merge review trips: only a blocking defect pauses the repo's merges, and the pause lifts by itself
// once what caused it is fixed on the default branch (src/mainci/index.ts calls liftPostmergeTrips on its poll).
import { loadTrips, resumeTripsIf } from "../data/control/index.ts";
import { loadItems, loadRevertPrs } from "../data/mirror/index.ts";
import { loadFollowups, loadPostmerge, type Followup } from "../data/review/index.ts";
import type { Db } from "../db/index.ts";
import { parseTripKey } from "../core/push-outcome.ts";
import { blockingOf, type BlockingClass } from "../premerge/types.ts";

/** A finding as a fresh reply or a stored review row holds it. */
type Defect = { severity?: unknown; blocking?: unknown; duplicate_of?: unknown };

/** Marks the evidence a post-merge defect trips a merge breaker with: `postmerge:<repo>#<n>`. */
export const POSTMERGE_EVIDENCE = "postmerge:";
export const postmergeEvidence = (repo: string, number: number): string => `${POSTMERGE_EVIDENCE}${repo}#${number}`;

/** Blocking classes whose pause ends once the fix of the defect merges. A security problem or data loss, and a defect with no valid class, need a person to judge the fix. */
const LIFTS_ON_FIX: ReadonlySet<BlockingClass> = new Set(["regression", "off-purpose"]);

/** The defects of a review that pause merges: every defect except one classed as not blocking (class null). */
export const blockingDefects = <F extends Defect>(findings: readonly F[] | null): { index: number; f: F }[] =>
  (findings ?? []).flatMap((f, index) => (f.severity === "defect" && blockingOf(f.blocking)?.class !== null ? [{ index, f }] : []));

const classOf = (f: Defect): BlockingClass | null => blockingOf(f.blocking)?.class ?? null;
const liftsOnFix = (f: Defect): boolean => { const c = classOf(f); return c !== null && LIFTS_ON_FIX.has(c); };
const trackerOf = (f: Defect): number | null => (typeof f.duplicate_of === "number" ? f.duplicate_of : null);

/** The trip reason of a review's blocking defects: what they are and what ends the pause. */
export function tripReason(ref: string, defects: readonly { f: Defect }[]): string {
  const classes = [...new Set(defects.map(({ f }) => classOf(f) ?? "unclassified"))];
  const what = `${defects.length} blocking defect${defects.length === 1 ? "" : "s"} (${classes.join(", ")})`;
  const end = defects.every(({ f }) => liftsOnFix(f))
    ? `lifts when the fix of its follow-up merges or ${ref} is reverted`
    : `lifts when ${ref} is reverted, or when a maintainer resumes it after checking the fix`;
  return `the post-merge review of ${ref} found ${what}; ${end}`;
}

/** The PR number a post-merge cause of `repo` names (`postmerge:<repo>#<n>`, or the bare `<repo>#<n>` of a trip stored before the marker), or null. */
export function postmergeCauseOf(e: string, repo: string): number | null {
  const body = e.startsWith(POSTMERGE_EVIDENCE) ? e.slice(POSTMERGE_EVIDENCE.length) : e;
  if (!body.startsWith(`${repo}#`)) return null;
  const n = Number(body.slice(repo.length + 1));
  return Number.isInteger(n) && n > 0 ? n : null;
}

type Closed = { kind: string; state: string; state_reason: string | null };
/** A follow-up item that carries the fix: an issue closed as completed, or a merged PR. */
const fixed = (i: Closed | undefined): boolean => !!i && (i.state === "MERGED" || (i.kind === "issue" && i.state === "CLOSED" && i.state_reason === "COMPLETED"));

/**
 * Whether the pause one post-merge review put on its repo is over: the PR was reverted, its latest review has no blocking defect
 * (also a review stored with classes after the trip), or each blocking defect is of a class that lifts on its fix and the item
 * that tracks it (the follow-up issue filed for it, or the item it duplicates) is fixed. Pure.
 */
export function causeEnded(o: { findings: readonly Defect[] | null; reviewAt: string | null; followups: readonly Followup[]; items: ReadonlyMap<number, Closed>; reverted: boolean }): boolean {
  if (o.reverted) return true;
  const defects = blockingDefects(o.findings);
  return defects.every(({ index, f }) => {
    if (!liftsOnFix(f)) return false;
    const row = o.followups.find((r) => r.review_at === o.reviewAt && r.finding === index);
    const tracker = row?.issue_number ?? row?.duplicate_of ?? trackerOf(f);
    return tracker != null && fixed(o.items.get(Number(tracker)));
  });
}

/** Whether a merged PR's title or body says it reverts `number`. */
const reverts = (p: { title: string; body: string }, number: number): boolean => new RegExp(`#${number}(?!\\d)`).test(`${p.title}\n${p.body}`);

/**
 * Lifts, as the pipeline, each merge breaker of a post-merge review whose every cause ended: each post-merge cause by causeEnded,
 * each red-main cause by `mainEnded` (src/mainci/index.ts). Any other cause keeps the trip. The clear compares the evidence it judged,
 * so a cause added meanwhile keeps the trip until the next poll. Returns the keys lifted.
 */
export async function liftPostmergeTrips(db: Db, mainEnded: (repo: string, evidence: string) => boolean | null, log: (line: string) => void = () => {}): Promise<string[]> {
  const trips = [...(await loadTrips(db)).values()].flatMap((t) => { const k = parseTripKey(t.stage); return k?.stage === "merge" ? [{ t, repo: k.repo }] : []; });
  const causes = trips.map(({ t, repo }) => ({ t, repo, prs: t.evidence.map((e) => postmergeCauseOf(e, repo)) }));
  const judged = causes.filter((c) => c.prs.some((n) => n !== null));
  if (!judged.length) return [];
  const refs = judged.flatMap((c) => c.prs.flatMap((n) => (n === null ? [] : [{ repo: c.repo, number: n }])));
  const [reviews, followups, revertPrs] = await db.together(() => Promise.all([loadPostmerge(db, refs), loadFollowups(db, refs), loadRevertPrs(db, [...new Set(judged.map((c) => c.repo))])]));
  const trackers = refs.flatMap((r) => {
    const rv = reviews.get(`${r.repo}#${r.number}`), rows = followups.get(`${r.repo}#${r.number}`) ?? [];
    return blockingDefects(rv?.findings ?? null).flatMap(({ index, f }) => {
      const row = rows.find((x) => x.review_at === rv?.at && x.finding === index);
      const n = row?.issue_number ?? row?.duplicate_of ?? trackerOf(f);
      return n == null ? [] : [{ repo: r.repo, number: Number(n) }];
    });
  });
  const items = await loadItems(db, trackers, "card");
  const byRepo = new Map<string, Map<number, Closed>>();
  for (const x of items.values()) (byRepo.get(x.repo) ?? byRepo.set(x.repo, new Map()).get(x.repo)!).set(Number(x.number), x);
  const due = judged.filter(({ t, repo, prs }) => t.evidence.every((e, i) => {
    const n = prs[i];
    if (n === null || n === undefined) return mainEnded(repo, e) === true;
    const rv = reviews.get(`${repo}#${n}`);
    return causeEnded({ findings: rv?.findings ?? null, reviewAt: rv?.at ?? null, followups: followups.get(`${repo}#${n}`) ?? [], items: byRepo.get(repo) ?? new Map(), reverted: revertPrs.some((p) => p.repo === repo && reverts(p, n)) });
  }));
  if (!due.length) return [];
  const judgedEvidence = new Map(due.map(({ t }) => [t.stage, JSON.stringify(t.evidence)]));
  const lifted = await resumeTripsIf(db, [...judgedEvidence.keys()], "pipeline", (t) => JSON.stringify(t.evidence) === judgedEvidence.get(t.stage));
  for (const t of lifted) log(`post-merge: lifted ${t.key}: what paused it is fixed or reverted (${t.reason})`);
  return lifted.map((t) => t.key);
}
