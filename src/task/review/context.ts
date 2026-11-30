// What a review task needs beyond the item session's inputs (design 3.1, 3.3): for a delta review, what the PR's own diff
// gained and lost since the accepted head, so a merge of the default branch shows only where it touched the PR's own lines;
// for a post-merge review, what the merge landed in place of the PR's diff at a head. Before the seed, a change too large to
// review automatically (GitHub does not serve its diff, or its code is over MAX_DIFF_CHARS) is a `cannot` question: a person
// reviews it, and a new head ends the question. Commits that cannot be told apart from the rest of the PR are judged in the
// whole diff.
import type { Db } from "../../db/index.ts";
import type { KindContext, RunEnd, Task } from "../contract.ts";
import { loadItems, refKey } from "../../data/mirror/index.ts";
import { InfraError } from "../../effects/infra.ts";
import { cachedDiff, codeDiff, ghDiff, ghMerged, MAX_DIFF_CHARS, splitDiff, type DiffResult, type MergedFetcher } from "./diff.ts";
import { changedHunks } from "./own-diff.ts";
import { roundOwnDiffs, type OwnDiffReader } from "./own-diffs.ts";
import { DELTA_PATH } from "./prompts.ts";
import { PR_DIFF_PATH } from "../workspace.ts";
import { loadRepoDeps } from "../../data/deps/index.ts";
import { loadTrackedRepos } from "../../data/control/index.ts";
import { repoGuidance } from "../../prompts/index.ts";
import { ensurePrompts } from "../../data/prompts/index.ts";
import { loadRepos } from "../../data/mirror/index.ts";

export type { KindContext } from "../contract.ts";

export type ReviewContextDeps = {
  ownDiffs: OwnDiffReader;
  merged: MergedFetcher;
  /** The PR's base branch, as the mirror has it. */
  baseRef(db: Db, task: Task): Promise<string | null>;
  /** The PR's diff at the task's head, null when it names none: the session's own read (InputDeps.prDiff), so the size judged is the diff placed. */
  prDiff(db: Db, task: Task): Promise<DiffResult | null>;
  /** The tracked repos `repo`'s default branch depends on, when the repo has guidance (which says what belongs upstream); else none. */
  upstreams(db: Db, repo: string): Promise<string[]>;
};

/**
 * The tracked repos a repo with guidance depends on (repo_deps), by name. A public repo's list leaves out upstreams that are not
 * public, so its review never names one.
 */
export async function guidedUpstreams(db: Db, repo: string): Promise<string[]> {
  await ensurePrompts(db);
  if (!repoGuidance(repo).trim()) return [];
  const names = [...new Set((await loadRepoDeps(db, { repos: [repo] })).map((d) => d.upstream))].filter((u) => u !== repo);
  if (!names.length) return [];
  const [tracked, repos] = await Promise.all([loadTrackedRepos(db, names), loadRepos(db, { names: [repo, ...names], all: true })]);
  const pub = (r: string): boolean => repos.get(r)?.visibility?.toLowerCase() === "public";
  return names.filter((n) => tracked.has(n) && (!pub(repo) || pub(n)));
}

export const reviewContextDeps: ReviewContextDeps = {
  ownDiffs: roundOwnDiffs,
  merged: ghMerged,
  async baseRef(db, task) {
    const row = (await loadItems(db, [task.item], "pr")).get(refKey(task.item.repo, task.item.number));
    return row?.base_ref ?? null;
  },
  prDiff: async (_db, task) => task.headAtStart ? await cachedDiff(task.item.repo, task.item.number, task.headAtStart, ghDiff) : null,
  upstreams: guidedUpstreams,
};

const short = (sha: string): string => sha.slice(0, 8);
const refOf = (task: Task): string => `${task.item.repo}#${task.item.number}`;

type Delta = { from: string; to: string; base: string; delta: string };
/** The commits after the accepted head could not be told apart from the PR's own diff (`error` says why). */
type Unseparated = { from: string; to: string; unseparated: string };

/**
 * What the commits after the accepted head changed in the PR's own diff (empty when nothing); null for a delta with no
 * accepted head. Own diffs neither git nor GitHub can give are `Unseparated`: the review judges the whole diff instead.
 */
async function deltaOf(db: Db, task: Task, deps: ReviewContextDeps): Promise<Delta | Unseparated | null> {
  const ref = `${task.item.repo}#${task.item.number}`;
  const from = task.trigger.from, to = task.headAtStart;
  if (!from || !to) return null;
  const base = await deps.baseRef(db, task);
  if (!base) throw new InfraError("github", `the base branch of ${ref} is not known yet`);
  const own = await deps.ownDiffs(task.item.repo, task.item.number, base, from, to);
  if (!own.ok) return { from, to, unseparated: own.error };
  return { from, to, base, delta: changedHunks(own.before, own.after) };
}

/** Why a diff is too large to review automatically, or null when it fits: GitHub does not serve it, or its code (tests kept while they fit) is over MAX_DIFF_CHARS. */
export function tooLargeWhy(d: DiffResult | string): string | null {
  if (typeof d !== "string") return d.ok ? tooLargeWhy(d.text) : d.tooLarge ? `GitHub does not serve its diff (${d.error})` : null;
  const cd = codeDiff(d, MAX_DIFF_CHARS);
  return cd.text.length > MAX_DIFF_CHARS || (!cd.files.length && cd.testsOmitted.length > 0) ? `its code diff is over ${MAX_DIFF_CHARS.toLocaleString("en")} characters` : null;
}

/** The end of a review whose change is too large to review automatically: a `cannot` question that a person reviews it. */
function tooLarge(what: string, why: string): RunEnd {
  const detail = `${what} too large to review automatically: ${why}. Review it yourself: merge it on GitHub when it is right, close it, or ask the author to split it. A new push is reviewed again.`;
  return { end: "outcome", outcome: "failed", why: detail, cannot: { rule: "too-large", detail } };
}

/** A review's change too large for the review: `null` when it fits or its size cannot be read yet (the session's read then fails on its own layer). */
async function fullTooLarge(db: Db, task: Task, deps: ReviewContextDeps, what: string): Promise<RunEnd | null> {
  const d = await deps.prDiff(db, task);
  const why = d ? tooLargeWhy(d) : null;
  return why ? tooLarge(what, why) : null;
}

/**
 * Before a review's seed: a change too large to review automatically ends the run with a `cannot` question; a post-merge
 * review of one ends with its summary saying it was not reviewed (the item is merged; nothing to ask). For a delta review,
 * commits that leave the PR's own diff as it was (a merge of the base branch, a rebase) are accepted with no model call
 * (owner, 11-26).
 */
export async function reviewBeforeRun(db: Db, task: Task, deps: ReviewContextDeps = reviewContextDeps): Promise<{ task: Task } | { end: RunEnd }> {
  const done = (end: RunEnd | null): { task: Task } | { end: RunEnd } => (end ? { end } : { task });
  switch (task.scope) {
    case "full": case "final": return done(await fullTooLarge(db, task, deps, `${refOf(task)} is`));
    case "post-merge": {
      const m = await deps.merged(task.item.repo, task.item.number);
      const why = m.ok ? tooLargeWhy(m.text) : m.tooLarge ? `GitHub does not serve its diff (${m.error})` : null;
      if (!why) return { task };
      return { end: { end: "outcome", outcome: "replied", result: { summary: `Not reviewed after the merge: what ${task.item.repo}#${task.item.number} landed is too large to review automatically (${why}). Nothing is filed.` } } };
    }
    case "delta": {
      const d = await deltaOf(db, task, deps);
      if (!d) return done(await fullTooLarge(db, task, deps, `${refOf(task)} is`));
      if ("unseparated" in d) return done(await fullTooLarge(db, task, deps, `The commits of ${refOf(task)} after ${short(d.from)} cannot be told apart from the rest of the pull request (${d.unseparated}), and the whole pull request is`));
      if (d.delta) {
        const why = tooLargeWhy(d.delta);
        return why ? { end: tooLarge(`The commits of ${refOf(task)} after ${short(d.from)} are`, why) } : { task };
      }
      const summary = `The commits after ${short(d.from)} leave the pull request's own diff as it was (a merge of ${d.base} or a rebase); accepted without a review.`;
      return { end: { end: "outcome", outcome: "replied", result: { summary, accepted: true } } };
    }
    default: return { task };
  }
}

/**
 * The review task's own inputs by scope. A diff GitHub or git cannot give is an infra failure of layer github. A full review
 * and the final check list the upstreams a placement finding may name.
 */
export async function reviewContext(db: Db, task: Task, deps: ReviewContextDeps = reviewContextDeps): Promise<KindContext> {
  const ref = `${task.item.repo}#${task.item.number}`;
  if (task.scope === "post-merge") {
    const m = await deps.merged(task.item.repo, task.item.number);
    if (!m.ok) throw new InfraError("github", `what ${ref} landed could not be read: ${m.error}`);
    return { text: null, files: [], diff: m.text };
  }
  if (task.scope === "full" || task.scope === "final") {
    const upstreams = await deps.upstreams(db, task.item.repo);
    return { text: null, files: [], ...(upstreams.length && { upstreams }) };
  }
  if (task.scope !== "delta" || !task.headAtStart) return { text: null, files: [] };
  const d = await deltaOf(db, task, deps);
  if (!d) return { text: "No head of this pull request was accepted before, so the commits to judge are all of it: the pull request's diff.", files: [] };
  if ("unseparated" in d) {
    return { text: `What the commits after ${short(d.from)} up to ${short(d.to)} changed could not be told apart from the rest of the pull request (${d.unseparated}). Judge them in the whole diff at ${PR_DIFF_PATH} and in the commits between the two heads where /work/src has them: accept them only when everything in the diff stays within what the pull request set out to do.`, files: [] };
  }
  // An unchanged own diff ended the run before the seed (reviewBeforeRun); a delta read empty here says so rather than guess.
  if (!d.delta) return { text: `The commits after ${short(d.from)} leave the pull request's own diff as it was.`, files: [] };
  const paths = splitDiff(d.delta).map((f) => f.path);
  return {
    text: `${DELTA_PATH} holds what the commits after ${short(d.from)} up to ${short(d.to)} changed in the pull request's own diff: each head's diff against its merge base with ${d.base}, so a merge of ${d.base} shows only where it changed the pull request's lines. Lines marked "(gone)" were in the pull request before and are no longer. Files: ${paths.join(", ")}. The pull request's whole diff is at ${PR_DIFF_PATH} for context when it fits.`,
    files: [{ path: DELTA_PATH, text: d.delta }],
  };
}
