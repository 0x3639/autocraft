// Task kind `update` (design 3.3): no model. The harness merges the default branch into the PR in AutoCraft's clone and pushes
// the merge commit through the gate; a clean merge adds nothing of ours, so it needs no push check. A conflict ends the try as
// a work failure that names the files, and next() starts `conflict` (2.7 check 13). The merge machinery here is shared with
// the conflict kind, which pushes a clean merge the same way when the default branch moved on and now merges cleanly.
import type { Db } from "../../db/index.ts";
import { addGateRecord } from "../../data/task/index.ts";
import { loadRepos } from "../../data/mirror/index.ts";
import { InfraError, infraLayerOf } from "../../effects/infra.ts";
import { NotBuiltError } from "../../item/not-built.ts";
import { exec, fixupDir, Git } from "../../github/git.ts";
import { commitIdentity } from "../../github/identity.ts";
import { pipelineAccount } from "../../github/pipeline-account.ts";
import { ownerOf } from "../../owners.ts";
import type { GateInput, GateRecord, KindModule, RunEnd, SessionReport, Task, TaskResult, TaskRun } from "../contract.ts";
import { gate, gateDeps, type GateDeps } from "../gate.ts";
import { failedOf, followUpsOf, questionOf } from "./report.ts";

/** AutoCraft's clone with the PR head and the default branch head in it. */
export type MergeSide = { git: Git; head: string; defaultBranch: string; defaultHead: string };
/** Fetches the two sides of the merge for a task: the PR at the task's head and the default branch as GitHub has it now. */
export type MergeSource = (db: Db, task: Task) => Promise<MergeSide>;
/** The harness merge of the default branch into the head: nothing to merge, a clean tree, or a tree with conflict markers. */
export type Merge =
  | { state: "up-to-date" }
  | { state: "clean"; tree: string; base: string }
  | { state: "conflict"; tree: string; base: string; files: string[] };

/** What the harness merge needs from outside; each absent seam is the real one. */
export type MergeDeps = {
  /** The gate's seams (lint, push check, push, licences); `gateDeps` when absent. */
  gate?: GateDeps;
  recordGate?: (db: Db, runId: number, record: GateRecord) => Promise<void>;
  source?: MergeSource;
  /** The author and committer of a merge commit AutoCraft pushes. */
  identity?: (db: Db, repo: string) => Promise<{ name: string; email: string }>;
  now?: () => string;
};

const short = (sha: string): string => sha.slice(0, 8);

export const mergeSource: MergeSource = async (db, task) => {
  const { repo } = task.item;
  const head = task.headAtStart;
  if (!head) throw new Error(`task ${task.id} (${task.kind}) has no head to merge into`);
  const branch = (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch;
  if (!branch) throw new InfraError("github", `the default branch of ${repo} is not in the mirror yet`);
  const org = ownerOf(repo);
  const g = new Git(exec, fixupDir(), repo);
  try {
    await g.init();
    if (!await g.fetchCommit(org, repo, head)) throw new InfraError("github", `${repo}@${short(head)} could not be fetched`);
    return { git: g, head, defaultBranch: branch, defaultHead: await g.fetchBase(org, repo, branch) };
  } catch (e) {
    if (e instanceof InfraError) throw e;
    throw new InfraError("github", (e as Error).message, { cause: e });
  }
};

/** AutoCraft's commit identity for the repo. */
export const defaultIdentity = (db: Db, repo: string) => commitIdentity(db, repo, () => pipelineAccount());

/** Merges the default branch head into the PR head in memory (`git merge-tree`, no working tree). */
export async function mergeDefault(side: MergeSide): Promise<Merge> {
  const { git, head, defaultHead } = side;
  if ((await git.git(["merge-base", "--is-ancestor", defaultHead, head])).code === 0) return { state: "up-to-date" };
  const base = (await git.must(["merge-base", head, defaultHead])).trim();
  const m = await git.mergeTreeOf(head, defaultHead);
  return m.clean ? { state: "clean", tree: m.tree, base } : { state: "conflict", tree: m.tree, base, files: m.conflicted };
}

/** The first line of every merge commit AutoCraft pushes. */
export const mergeTitle = (side: MergeSide): string => `Merge ${side.defaultBranch} (${short(side.defaultHead)}) into the pull request`;

/**
 * Pushes the clean merge `tree` as a commit with parents head and default head. Through the gate: lease, mechanical and
 * dependencies on an empty diff (the merge adds nothing of ours), lint, and the push; the push check needs no model.
 */
export async function pushCleanMerge(db: Db, task: Task, run: TaskRun, side: MergeSide, tree: string, deps: MergeDeps): Promise<RunEnd> {
  const now = deps.now ?? (() => new Date().toISOString());
  const who = await (deps.identity ?? defaultIdentity)(db, task.item.repo);
  const title = mergeTitle(side);
  const commit = await side.git.commitMerge(tree, [side.head, side.defaultHead], `${title}\n`, who);
  const input: GateInput = { task, repo: task.item.repo, base: side.head, commit, diff: [], scopeSentence: "" };
  const g = await gate(db, input, { ...(deps.gate ?? gateDeps), pushCheck: async () => [] });
  await (deps.recordGate ?? addGateRecord)(db, run.id, { at: now(), turn: 0, result: g });
  if (g.pass) return { end: "outcome", outcome: "pushed", result: { summary: `${title}.` }, pushedHead: g.head };
  if (g.infra) return { end: "infra", layer: g.infra.layer, error: g.infra.error };
  return failed(`the gate refused the merge at ${g.step}: ${g.problems.map((p) => `${p.path ? `${p.path}: ` : ""}${p.detail}`).join("; ")}`);
}

const failed = (why: string): RunEnd => ({ end: "outcome", outcome: "failed", why, result: { summary: why } });

/**
 * The end of a session's report for a kind whose result is only its summary, reply, follow-ups or question. The report is the
 * model's JSON: a decision's question must read as commands (`questionOf`), or the try fails naming why.
 */
export function reportEnd(r: SessionReport, repo: string): RunEnd {
  if (r.outcome === "failed") return failedOf(r);
  const followUps = followUpsOf(r);
  const result: TaskResult = { summary: r.summary, ...(r.reply && { reply: r.reply }), ...(followUps && { followUps }) };
  if (r.outcome !== "needs-decision") return { end: "outcome", outcome: r.outcome, result };
  const question = questionOf(r, repo);
  if (!question) return failed(`the session asked for a decision without a readable question: ${r.summary.trim()}`);
  return { end: "outcome", outcome: "needs-decision", result: { ...result, question } };
}

/**
 * A run of a harness merge kind that ended before its end: an error a layer raised is infra; a seam that is not built
 * (NotBuiltError) is rethrown, never a try; anything else fails the try.
 */
export function harnessError(e: unknown): RunEnd {
  if (e instanceof NotBuiltError) throw e;
  const layer = infraLayerOf(e);
  if (layer) return { end: "infra", layer, error: (e as Error).message };
  return failed(`the harness failed: ${(e as Error).message}`);
}

export const updateKind: KindModule = {
  kind: "update",
  // The seed is the merge commit only runUpdate makes; through the session path the run fails with this message.
  seed: () => { throw new Error("an update task runs through runUpdate, which makes the merge itself"); },
  prompt: () => { throw new Error("an update task runs no model"); },
  scopeSentence: () => null,
  end: (task, report) => reportEnd(report, task.item.repo),
  run: (db, task, run, deps) => runUpdate(db, task, run, { gate: deps.gate }),
};

/**
 * The harness merge of the default branch: a clean merge is pushed through the gate; a branch that already holds the default
 * branch head has nothing to do; a conflict fails the try, naming the files, so next() starts `conflict`. No model runs.
 */
export async function runUpdate(db: Db, task: Task, run: TaskRun, deps: MergeDeps = {}): Promise<RunEnd> {
  try {
    const side = await (deps.source ?? mergeSource)(db, task);
    const m = await mergeDefault(side);
    if (m.state === "up-to-date") return reportEnd({ outcome: "nothing-to-do", summary: `The branch already holds ${side.defaultBranch} at ${short(side.defaultHead)}.` }, task.item.repo);
    if (m.state === "conflict") return failed(`${side.defaultBranch} at ${short(side.defaultHead)} does not merge cleanly: conflicts in ${m.files.join(", ")}`);
    return await pushCleanMerge(db, task, run, side, m.tree, deps);
  } catch (e) {
    return harnessError(e);
  }
}
