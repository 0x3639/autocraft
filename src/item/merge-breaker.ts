// The merge breaker a post-merge review trips (design 4.5, 5.1 paused). Pausing a whole repo's merges is for repo-wide danger
// only: a security or data-loss finding in what landed, or a blocking finding neither the review nor Jev and Haiku could class
// (src/task/review/classify.ts). A regression or an off-purpose change pauses nothing: its follow-up issue is implemented at once
// (src/effects/followups.ts). The pause covers every merge of the repo (facts.ts pausesOf) and ends by itself once each cause
// ended: the merged PR was reverted, or the follow-up issue filed for each pausing finding is fixed (closed as completed). A
// maintainer of the repo may resume it at any time. The reducer re-checks when an item of the repo merges or closes, and the
// sweep on every pass.
import { loadTrips, resumeTrips, tripStage } from "../data/control/index.ts";
import { effectsOf } from "../data/item/index.ts";
import { loadItems, loadRevertPrs, refKey } from "../data/mirror/index.ts";
import { loadTask } from "../data/task/index.ts";
import type { Db } from "../db/index.ts";
import type { Finding, FindingClass, TaskResult } from "../task/contract.ts";
import { itemId, type ItemKey } from "./contract.ts";

/** The classes that pause a repo's merges; a blocking finding with no class pauses too. */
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

/** The findings of a post-merge review that pause the repo's merges, with their place in the result. */
export const pausingFindings = (findings: readonly Finding[] | undefined): { index: number; f: Finding }[] =>
  (findings ?? []).flatMap((f, index) => (f.blocking && (f.class === undefined || PAUSES.has(f.class)) ? [{ index, f }] : []));

/** The follow-up issue key of a post-merge finding (src/effects/followups.ts postMergeEffects). */
const followUpKey = (item: ItemKey, taskId: number, index: number): string => `followup:${itemId(item)}:postmerge:${taskId}:finding:${index}`;

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/** The trip reason: what paused the merges and what ends the pause. */
export function tripReason(item: ItemKey, pausing: readonly { f: Finding }[]): string {
  const ref = itemId(item), n = pausing.length;
  const unclassed = pausing.filter(({ f }) => f.class === undefined).length;
  const what = unclassed
    ? `${n} blocking ${plural(n, "finding", "findings")} in ${ref} that could not be classed`
    : n === 1 ? `a ${pausing[0]!.f.class} finding in ${ref}` : `${n} ${[...new Set(pausing.map(({ f }) => f.class))].join(" and ")} findings in ${ref}`;
  return `merges paused: ${what}, until ${plural(n, "its follow-up issue is", "their follow-up issues are")} fixed, ${ref} is reverted, or a maintainer${unclassed ? ` who has read ${plural(n, "it", "them")}` : ""} resumes the merges`;
}

/** Trips the repo's merge breaker for a post-merge review whose findings pause merges; a breaker already tripped gains the cause. */
export async function tripForPostMerge(db: Db, item: ItemKey, taskId: number, result: TaskResult, at: string): Promise<boolean> {
  const pausing = pausingFindings(result.findings);
  if (!pausing.length) return false;
  await tripStage(db, [{ key: mergeBreakerKey(item.repo), reason: tripReason(item, pausing), evidence: [postMergeEvidence(item, taskId)], at }], { append: true });
  return true;
}

/** Whether a merged PR's title or body says it reverts `number`. */
export const reverts = (p: { title: string; body: string }, number: number): boolean => new RegExp(`#${number}(?!\\d)`).test(`${p.title}\n${p.body}`);

/**
 * Whether one cause ended: its PR was reverted, or every pausing finding's follow-up issue is closed as completed. A cause
 * whose review is not on record, or whose follow-up was never filed, holds until a revert or a maintainer's resume.
 */
async function causeEnded(db: Db, e: string, reverted: (item: ItemKey) => boolean): Promise<boolean> {
  const c = causeOf(e);
  if (!c) return false;
  if (reverted(c.item)) return true;
  const task = await loadTask(db, c.taskId);
  if (!task?.result) return false;
  const pausing = pausingFindings(task.result.findings);
  if (!pausing.length) return true;
  const filed = new Map((await effectsOf(db, c.item)).flatMap((r) => {
    const n = (r.result as { number?: unknown } | null)?.number;
    return r.state === "done" && r.effect.key !== null && typeof n === "number" ? [[r.effect.key, n] as const] : [];
  }));
  const issues = pausing.map(({ index }) => filed.get(followUpKey(c.item, c.taskId, index)) ?? null);
  if (issues.some((n) => n === null)) return false;
  const items = await loadItems(db, issues.map((number) => ({ repo: c.item.repo, number: number! })), "card");
  return issues.every((n) => {
    const i = items.get(refKey(c.item.repo, n!));
    return !!i && i.state === "CLOSED" && i.state_reason === "COMPLETED";
  });
}

/**
 * Lifts each merge breaker (of `repos`, or every repo) whose every cause ended. The resume compares the evidence it judged, so
 * a cause added meanwhile keeps the trip until the next check. Returns the keys lifted.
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
    let over = t.evidence.length > 0;
    for (const e of t.evidence) if (over && !(await causeEnded(db, e, reverted))) over = false;
    if (!over) continue;
    const done = await db.write(async () => {
      const now = (await loadTrips(db, { active: true, keys: [t.stage] })).get(t.stage);
      if (!now || JSON.stringify(now.evidence) !== JSON.stringify(t.evidence)) return false;
      return (await resumeTrips(db, [t.stage], "pipeline")).length > 0;
    });
    if (done) lifted.push(t.stage);
  }
  return lifted;
}
