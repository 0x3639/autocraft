// The merge breaker a post-merge review trips (design 4.5, 5.1 paused). Pausing a whole repo's merges is for repo-wide danger
// only: a security or data-loss finding in what landed, or a blocking finding the review gave no class and Jev and Haiku both
// read and could not class (src/task/review/classify.ts; one they could not read pauses nothing). A regression or an
// off-purpose change pauses nothing: its follow-up issue is implemented at once (src/effects/followups.ts). The pause covers
// every merge of the repo (facts.ts pausesOf) but the merges that end it (endsMergeBreaker): the follow-up's fix, a revert of
// the paused PR, and the red-main PR. It ends by itself once each cause ended: the merged PR was reverted, or the follow-up
// issue filed for each pausing finding is fixed (closed as completed). A maintainer of the repo may resume it at any time.
// The reducer re-checks when an item of the repo merges or closes, and the sweep on every pass.
import { loadTrips, resumeTrips, rewordTrip, tripStage } from "../data/control/index.ts";
import { effectsOf } from "../data/item/index.ts";
import { loadItems, loadRevertPrs, refKey } from "../data/mirror/index.ts";
import { loadTask } from "../data/task/index.ts";
import type { Db } from "../db/index.ts";
import type { Finding, FindingClass, TaskResult } from "../task/contract.ts";
import { itemId, type ItemKey } from "./contract.ts";

/** The classes that pause a repo's merges; a blocking finding both readers could not class pauses too. */
const PAUSES: ReadonlySet<FindingClass> = new Set(["security", "data-loss"]);

/** The breaker key of a repo's merges (stage_trips.stage); its paused wait's ref is `breaker:merge:<repo>`. */
export const mergeBreakerKey = (repo: string): string => `merge:${repo}`;
export const isMergeBreakerKey = (key: string): boolean => key.startsWith("merge:") && key.length > "merge:".length;

/** The evidence of one cause: the merged PR and the post-merge review task that found it. */
const EVIDENCE = "postmerge:";
export const postMergeEvidence = (item: ItemKey, taskId: number): string => `${EVIDENCE}${itemId(item)}@${taskId}`;
export function causeOf(e: string): { item: ItemKey; taskId: number } | null {
  const m = /^postmerge:(.+)#([1-9][0-9]*)@([1-9][0-9]*)$/.exec(e);
  return m ? { item: { repo: m[1]!, number: Number(m[2]) }, taskId: Number(m[3]) } : null;
}

/** The findings of a post-merge review that pause the repo's merges, with their place in the result; an `unread` one does not. */
export const pausingFindings = (findings: readonly Finding[] | undefined): { index: number; f: Finding }[] =>
  (findings ?? []).flatMap((f, index) => (f.blocking && (f.class === undefined ? !f.unread : PAUSES.has(f.class)) ? [{ index, f }] : []));

/** The follow-up issue key of a post-merge finding (src/effects/followups.ts postMergeEffects). */
const followUpKey = (item: ItemKey, taskId: number, index: number): string => `followup:${itemId(item)}:postmerge:${taskId}:finding:${index}`;

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/**
 * The trip reason of one cause: what paused the merges and what ends the pause. `noIssue` says a pausing finding has no
 * follow-up issue (its text was refused, or the filing failed), so only a revert or a maintainer's resume ends it.
 */
export function tripReason(item: ItemKey, pausing: readonly { f: Finding }[], noIssue = false): string {
  const ref = itemId(item), n = pausing.length;
  const unclassed = pausing.filter(({ f }) => f.class === undefined).length;
  const what = unclassed
    ? `${n} blocking ${plural(n, "finding", "findings")} in ${ref} that could not be classed`
    : n === 1 ? `a ${pausing[0]!.f.class} finding in ${ref}` : `${n} ${[...new Set(pausing.map(({ f }) => f.class))].join(" and ")} findings in ${ref}`;
  const resume = `a maintainer${unclassed ? ` who has read ${plural(n, "it", "them")}` : ""} resumes the merges`;
  if (noIssue) return `merges paused: ${what}, with no follow-up issue filed, until ${ref} is reverted or ${resume}`;
  return `merges paused: ${what}, until ${plural(n, "its follow-up issue is", "their follow-up issues are")} fixed, ${ref} is reverted, or ${resume}`;
}

/**
 * Trips the repo's merge breaker for a post-merge review whose findings pause merges; a breaker already tripped gains the
 * cause. `queued` holds the keys of the follow-up issues the review's result files (postMergeEffects): a pausing finding
 * without one is named in the reason.
 */
export async function tripForPostMerge(db: Db, item: ItemKey, taskId: number, result: TaskResult, at: string, queued: ReadonlySet<string> = new Set()): Promise<boolean> {
  const pausing = pausingFindings(result.findings);
  if (!pausing.length) return false;
  const noIssue = pausing.some(({ index }) => !queued.has(followUpKey(item, taskId, index)));
  await tripStage(db, [{ key: mergeBreakerKey(item.repo), reason: tripReason(item, pausing, noIssue), evidence: [postMergeEvidence(item, taskId)], at }], { append: true });
  return true;
}

/** Whether a merged PR's title or body says it reverts `number`. */
export const reverts = (p: { title: string; body: string }, number: number): boolean => new RegExp(`#${number}(?!\\d)`).test(`${p.title}\n${p.body}`);

/** A pausing finding's follow-up issue: its number once filed, `pending` while the filing is queued, `none` when it will not be. */
type Filing = number | "pending" | "none";

/** One cause as recorded: the merged PR, its pausing findings and each one's follow-up issue. Null when the review is not on record. */
type Cause = { item: ItemKey; pausing: { index: number; f: Finding }[]; filings: Filing[] };

async function causeState(db: Db, e: string): Promise<Cause | null> {
  const c = causeOf(e);
  if (!c) return null;
  const task = await loadTask(db, c.taskId);
  if (!task?.result) return null;
  const pausing = pausingFindings(task.result.findings);
  const rows = new Map((await effectsOf(db, c.item)).flatMap((r) => (r.effect.key === null ? [] : [[r.effect.key, r] as const])));
  const filings = pausing.map(({ index }): Filing => {
    const r = rows.get(followUpKey(c.item, c.taskId, index));
    if (!r || r.state === "failed") return "none";
    if (r.state === "pending") return "pending";
    const n = (r.result as { number?: unknown } | null)?.number;
    return typeof n === "number" ? n : "none";
  });
  return { item: c.item, pausing, filings };
}

/** Whether a cause ended: its PR was reverted, or every pausing finding's follow-up issue is closed as completed. */
async function causeEnded(db: Db, e: string, c: Cause | null, reverted: (item: ItemKey) => boolean): Promise<boolean> {
  const item = c?.item ?? causeOf(e)?.item;
  if (item && reverted(item)) return true;
  if (!c) return false;
  if (!c.pausing.length) return true;
  if (c.filings.some((n) => typeof n !== "number")) return false;
  const issues = c.filings as number[];
  const items = await loadItems(db, issues.map((number) => ({ repo: c.item.repo, number })), "card");
  return issues.every((n) => {
    const i = items.get(refKey(c.item.repo, n));
    return !!i && i.state === "CLOSED" && i.state_reason === "COMPLETED";
  });
}

/**
 * Lifts each merge breaker (of `repos`, or every repo) whose every cause ended. The resume compares the evidence it judged, so
 * a cause added meanwhile keeps the trip until the next check. A breaker that stays has its reason rewritten when a follow-up
 * issue it named will not be filed, so the reason names only ends that can happen. Returns the keys lifted.
 */
export async function liftMergeBreakers(db: Db, repos?: readonly string[]): Promise<string[]> {
  const keys = repos?.map(mergeBreakerKey);
  if (keys && !keys.length) return [];
  const trips = [...(await loadTrips(db, { active: true, ...(keys ? { keys } : {}) })).values()].filter((t) => isMergeBreakerKey(t.stage));
  if (!trips.length) return [];
  const revertPrs = await loadRevertPrs(db, [...new Set(trips.map((t) => t.stage.slice("merge:".length)))]);
  const reverted = (item: ItemKey): boolean => revertPrs.some((p) => p.repo === item.repo && reverts(p, item.number));
  const lifted: string[] = [];
  for (const t of trips) {
    const causes = await Promise.all(t.evidence.map((e) => causeState(db, e)));
    let over = t.evidence.length > 0;
    for (const [i, e] of t.evidence.entries()) if (over && !(await causeEnded(db, e, causes[i]!, reverted))) over = false;
    if (!over) {
      if (causes.every((c) => c !== null && c.pausing.length > 0)) {
        await rewordTrip(db, t.stage, causes.map((c) => tripReason(c!.item, c!.pausing, c!.filings.includes("none"))), t.evidence);
      }
      continue;
    }
    const done = await db.write(async () => {
      const now = (await loadTrips(db, { active: true, keys: [t.stage] })).get(t.stage);
      if (!now || JSON.stringify(now.evidence) !== JSON.stringify(t.evidence)) return false;
      return (await resumeTrips(db, [t.stage], "pipeline")).length > 0;
    });
    if (done) lifted.push(t.stage);
  }
  return lifted;
}

/** What may merge while a repo's merges are paused: the merges that end the pause. */
export type BreakerEnds = { followUps: ReadonlySet<number>; paused: ReadonlySet<number> };

/**
 * The follow-up issues and the paused PRs of each repo's active merge breaker, from its causes. Repos with no merge breaker
 * tripped are absent.
 */
export async function mergeBreakerEnds(db: Db, trips: Iterable<{ stage: string; evidence: readonly string[] }>, repos: readonly string[]): Promise<Map<string, BreakerEnds>> {
  const want = new Set(repos.map(mergeBreakerKey));
  const out = new Map<string, BreakerEnds>();
  for (const t of trips) {
    if (!want.has(t.stage)) continue;
    const followUps = new Set<number>(), paused = new Set<number>();
    for (const e of t.evidence) {
      const c = causeOf(e);
      if (!c) continue;
      paused.add(c.item.number);
      for (const n of (await causeState(db, e))?.filings ?? []) if (typeof n === "number") followUps.add(n);
    }
    out.set(t.stage.slice("merge:".length), { followUps, paused });
  }
  return out;
}

/**
 * Whether an item's merge ends a pause of its repo's merges, so the pause does not cover it (design 5.1 paused): the follow-up
 * issue itself (an `implement` on it), a pull request that closes one, a pull request titled as a revert of a paused PR, and
 * the red-main PR. Without them only a resume or a merge by hand on GitHub would end the pause.
 */
export function endsMergeBreaker(ends: BreakerEnds, it: { number: number; kind: "pr" | "issue"; closing: readonly number[]; title: string; body: string; redMain: boolean }): boolean {
  if (it.redMain) return true;
  if (it.kind === "issue") return ends.followUps.has(it.number);
  if (it.closing.some((n) => ends.followUps.has(n))) return true;
  return /^\s*revert\b/i.test(it.title) && [...ends.paused].some((n) => reverts(it, n));
}
