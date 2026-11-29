// What a review task needs beyond the item session's inputs (design 3.1, 3.3): for a delta review, what the PR's own diff
// gained and lost since the accepted head, so a merge of the default branch shows only where it touched the PR's own lines;
// for a post-merge review, what the merge landed in place of the PR's diff at a head.
import type { Db } from "../../db/index.ts";
import type { Task } from "../contract.ts";
import { loadItems, refKey } from "../../data/mirror/index.ts";
import { InfraError } from "../../effects/infra.ts";
import { ghMerged, splitDiff, type MergedFetcher } from "./diff.ts";
import { changedHunks } from "./own-diff.ts";
import { roundOwnDiffs, type OwnDiffReader } from "./own-diffs.ts";
import { DELTA_PATH } from "./prompts.ts";

/**
 * A kind's own inputs: `text` for its prompt, `files` placed below /work/inputs, and `diff`, when set, in place of the PR's diff
 * at the task's head (null: no diff).
 */
export type KindContext = { text: string | null; files: { path: string; text: string }[]; diff?: string | null };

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

/** The review task's own inputs by scope. A diff GitHub or git cannot give is an infra failure of layer github. */
export async function reviewContext(db: Db, task: Task, deps: ReviewContextDeps = reviewContextDeps): Promise<KindContext> {
  const ref = `${task.item.repo}#${task.item.number}`;
  if (task.scope === "post-merge") {
    const m = await deps.merged(task.item.repo, task.item.number);
    if (!m.ok) throw new InfraError("github", `what ${ref} landed could not be read: ${m.error}`);
    return { text: null, files: [], diff: m.text };
  }
  if (task.scope !== "delta" || !task.headAtStart) return { text: null, files: [] };
  const from = task.trigger.from, to = task.headAtStart;
  if (!from) return { text: "No head of this pull request was accepted before, so the commits to judge are all of it: the pull request's diff.", files: [] };
  const base = await deps.baseRef(db, task);
  if (!base) throw new InfraError("github", `the base branch of ${ref} is not known yet`);
  const own = await deps.ownDiffs(task.item.repo, task.item.number, base, from, to);
  if (!own.ok) throw new InfraError("github", `the own diffs of ${ref} at ${short(from)} and ${short(to)} could not be read: ${own.error}`);
  const delta = changedHunks(own.before, own.after);
  if (!delta) {
    return {
      text: `The commits after ${short(from)} leave the pull request's own diff as it was (a merge of ${base} or a rebase): nothing the pull request changes is different.`,
      files: [],
    };
  }
  const paths = splitDiff(delta).map((f) => f.path);
  return {
    text: `${DELTA_PATH} holds what the commits after ${short(from)} up to ${short(to)} changed in the pull request's own diff: each head's diff against its merge base with ${base}, so a merge of ${base} shows only where it changed the pull request's lines. Lines marked "(gone)" were in the pull request before and are no longer. Files: ${paths.join(", ")}. The pull request's whole diff is there for context.`,
    files: [{ path: DELTA_PATH, text: delta }],
  };
}
