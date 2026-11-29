// What a review task needs beyond the item session's inputs (design 3.1, 3.3): for a delta review, what the PR's own diff
// gained and lost since the accepted head, so a merge of the default branch shows only where it touched the PR's own lines;
// for a post-merge review, what the merge landed in place of the PR's diff at a head.
import type { Db } from "../../db/index.ts";
import type { KindContext, RunEnd, Task } from "../contract.ts";
import { loadItems, refKey } from "../../data/mirror/index.ts";
import { InfraError } from "../../effects/infra.ts";
import { ghMerged, splitDiff, type MergedFetcher } from "./diff.ts";
import { changedHunks } from "./own-diff.ts";
import { roundOwnDiffs, type OwnDiffReader } from "./own-diffs.ts";
import { DELTA_PATH } from "./prompts.ts";

export type { KindContext } from "../contract.ts";

export type ReviewContextDeps = {
  ownDiffs: OwnDiffReader;
  merged: MergedFetcher;
  /** The PR's base branch, as the mirror has it. */
  baseRef(db: Db, task: Task): Promise<string | null>;
};

export const reviewContextDeps: ReviewContextDeps = {
  ownDiffs: roundOwnDiffs,
  merged: ghMerged,
  async baseRef(db, task) {
    const row = (await loadItems(db, [task.item], "pr")).get(refKey(task.item.repo, task.item.number));
    return row?.base_ref ?? null;
  },
};

const short = (sha: string): string => sha.slice(0, 8);

type Delta = { from: string; to: string; base: string; delta: string };

/** What the commits after the accepted head changed in the PR's own diff (empty when nothing); null for a delta with no accepted head. */
async function deltaOf(db: Db, task: Task, deps: ReviewContextDeps): Promise<Delta | null> {
  const ref = `${task.item.repo}#${task.item.number}`;
  const from = task.trigger.from, to = task.headAtStart;
  if (!from || !to) return null;
  const base = await deps.baseRef(db, task);
  if (!base) throw new InfraError("github", `the base branch of ${ref} is not known yet`);
  const own = await deps.ownDiffs(task.item.repo, task.item.number, base, from, to);
  if (!own.ok) throw new InfraError("github", `the own diffs of ${ref} at ${short(from)} and ${short(to)} could not be read: ${own.error}`);
  return { from, to, base, delta: changedHunks(own.before, own.after) };
}

/**
 * Before a delta review's seed: commits that leave the PR's own diff as it was (a merge of the base branch, a rebase) are
 * accepted with no model call (owner, 11-26).
 */
export async function reviewBeforeRun(db: Db, task: Task, deps: ReviewContextDeps = reviewContextDeps): Promise<{ task: Task } | { end: RunEnd }> {
  if (task.scope !== "delta") return { task };
  const d = await deltaOf(db, task, deps);
  if (!d || d.delta) return { task };
  const summary = `The commits after ${short(d.from)} leave the pull request's own diff as it was (a merge of ${d.base} or a rebase); accepted without a review.`;
  return { end: { end: "outcome", outcome: "replied", result: { summary, accepted: true } } };
}

/** The review task's own inputs by scope. A diff GitHub or git cannot give is an infra failure of layer github. */
export async function reviewContext(db: Db, task: Task, deps: ReviewContextDeps = reviewContextDeps): Promise<KindContext> {
  const ref = `${task.item.repo}#${task.item.number}`;
  if (task.scope === "post-merge") {
    const m = await deps.merged(task.item.repo, task.item.number);
    if (!m.ok) throw new InfraError("github", `what ${ref} landed could not be read: ${m.error}`);
    return { text: null, files: [], diff: m.text };
  }
  if (task.scope !== "delta" || !task.headAtStart) return { text: null, files: [] };
  const d = await deltaOf(db, task, deps);
  if (!d) return { text: "No head of this pull request was accepted before, so the commits to judge are all of it: the pull request's diff.", files: [] };
  // An unchanged own diff ended the run before the seed (reviewBeforeRun); a delta read empty here says so rather than guess.
  if (!d.delta) return { text: `The commits after ${short(d.from)} leave the pull request's own diff as it was.`, files: [] };
  const paths = splitDiff(d.delta).map((f) => f.path);
  return {
    text: `${DELTA_PATH} holds what the commits after ${short(d.from)} up to ${short(d.to)} changed in the pull request's own diff: each head's diff against its merge base with ${d.base}, so a merge of ${d.base} shows only where it changed the pull request's lines. Lines marked "(gone)" were in the pull request before and are no longer. Files: ${paths.join(", ")}. The pull request's whole diff is there for context.`,
    files: [{ path: DELTA_PATH, text: d.delta }],
  };
}
