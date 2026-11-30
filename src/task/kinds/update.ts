// Task kind `update` (design 3.3): no model. The harness merges the default branch into the PR in AutoCraft's clone and pushes
// the merge commit through the gate; a clean merge adds nothing of ours, so it needs no push check. A conflict ends the try as
// a work failure that names the files, and next() starts `conflict` (2.7 check 13). The merge machinery here is shared with
// the conflict kind, which pushes a clean merge the same way when the default branch moved on and now merges cleanly.
import type { Db } from "../../db/index.ts";
import { addGateRecord } from "../../data/task/index.ts";
import { loadItems, loadRepos, refKey } from "../../data/mirror/index.ts";
import { InfraError, infraLayerOf } from "../../effects/infra.ts";
import { exec, fixupDir, Git } from "../../github/git.ts";
import { commitIdentity, githubIdentity } from "../../github/identity.ts";
import { pipelineAccount } from "../../github/pipeline-account.ts";
import { sameRepo } from "../../github/pushable.ts";
import { ownerOf } from "../../owners.ts";
import type { GateInput, GateRecord, KindModule, RunEnd, SessionReport, Task, TaskResult, TaskRun } from "../contract.ts";
import { gate, gateDeps, type GateDeps } from "../gate.ts";
import { failedOf, followUpsOf, questionOf, unreadQuestionEnd } from "./report.ts";
import { superseded } from "../session.ts";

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
  /** Whether the PR's head branch lives outside its repository (`forkHead`). */
  fork?: ForkRead;
  now?: () => string;
};

/** Whether a task's push goes to a branch on the author's fork as the GitHub App, which may push no workflow change there. */
export type ForkRead = (db: Db, task: Task) => Promise<boolean>;

/**
 * Under the app identity, the mirror's head repository of the PR is not the repo itself; an unknown one counts as a fork. The
 * box account's token, which has the workflow scope, may push workflow changes to a fork that allows maintainer edits.
 */
export const forkHead: ForkRead = async (db, task) => {
  if ((await githubIdentity(db)) !== "app") return false;
  const { repo, number } = task.item;
  const row = (await loadItems(db, [{ repo, number }], "pr")).get(refKey(repo, number));
  return !sameRepo(row?.kind === "pr" ? row.head_repo : null, repo);
};

/**
 * Whether the PR's head branch is on a fork, whatever the identity: only a fork's refusal of AutoCraft's push (edits by maintainers
 * off) sends the merge to a batch. A refusal on a branch in the repo itself (a missing permission of the app, a protected branch)
 * asks a person, who can change it. An unknown head repository is no fork.
 */
export async function headOnFork(db: Db, task: Task): Promise<boolean> {
  const { repo, number } = task.item;
  const row = (await loadItems(db, [{ repo, number }], "pr")).get(refKey(repo, number));
  const head = row?.kind === "pr" ? row.head_repo : null;
  return !!head && !sameRepo(head, repo);
}

/** Where GitHub keeps a repository's CI workflows; only an identity with the workflows permission may push changes there. */
const WORKFLOWS_DIR = ".github/workflows";

/** The CI workflow files that differ between two commits or trees. */
export async function workflowsBetween(git: Git, from: string, to: string): Promise<string[]> {
  return (await git.must(["diff-tree", "-r", "--name-only", "--no-renames", "-z", from, to, "--", WORKFLOWS_DIR])).split("\0").filter(Boolean);
}

/**
 * The end of an update or conflict task whose merge cannot reach the branch: the head is on a fork and the merge of the default
 * branch (`tree`, clean or with markers) changes workflow files there, which GitHub lets no app push to a fork. Nothing is pushed
 * and no model runs; next() sends the PR to a merge batch, which tests it on the default branch, and, when it conflicts,
 * first has the conflict resolved for that batch (a conflict task with `batchResolve`). Null when the push is possible.
 */
export async function forkWorkflowsEnd(db: Db, task: Task, side: MergeSide, tree: string, fork: ForkRead = forkHead): Promise<RunEnd | null> {
  const files = await workflowsBetween(side.git, side.head, tree);
  if (!files.length || !await fork(db, task)) return null;
  const shown = files.length > 3 ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more` : files.join(", ");
  const summary = `Nothing was pushed: the branch is on the author's fork, and merging ${side.defaultBranch} (${short(side.defaultHead)}) into it brings in CI workflow changes (${shown}), which GitHub lets no app push to a fork.`;
  return { end: "outcome", outcome: "nothing-to-do", result: { summary, forkWorkflows: files } };
}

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
 * dependencies on an empty diff (the merge adds nothing of ours), judged against both parents, lint, and the push; the push
 * check needs no model. A push a fork's branch refuses for good ends with `pushDenied`: next() sends the PR to a batch.
 */
export async function pushCleanMerge(db: Db, task: Task, run: TaskRun, side: MergeSide, tree: string, deps: MergeDeps): Promise<RunEnd> {
  const now = deps.now ?? (() => new Date().toISOString());
  const who = await (deps.identity ?? defaultIdentity)(db, task.item.repo);
  const title = mergeTitle(side);
  const commit = await side.git.commitMerge(tree, [side.head, side.defaultHead], `${title}\n`, who);
  const input: GateInput = { task, repo: task.item.repo, base: side.head, parents: [side.defaultHead], commit, diff: [], scopeSentence: "" };
  const g = await gate(db, input, { ...(deps.gate ?? gateDeps), pushCheck: async () => [] });
  await (deps.recordGate ?? addGateRecord)(db, run.id, { at: now(), turn: 0, result: g });
  if (g.pass) return { end: "outcome", outcome: "pushed", result: { summary: `${title}.` }, pushedHead: g.head };
  if (g.infra) return { end: "infra", layer: g.infra.layer, error: g.infra.error };
  // A fork's branch refuses the push for good (it allows no edits by maintainers): the PR merges through a batch instead, which
  // merges the default branch on AutoCraft's side.
  const denied = g.step === "push" ? g.problems.filter((p) => p.code === "push-denied").map((p) => p.detail).join("; ") : "";
  if (denied && await headOnFork(db, task)) return { end: "outcome", outcome: "nothing-to-do", result: { summary: `Nothing was pushed: GitHub refused the merge on the pull request's branch (${denied}); the merge batch merges the default branch instead.`, pushDenied: denied } };
  // A moved head or GitHub's refusal of the push ends the try as a session's push does.
  if (g.step === "lease" || g.step === "push") return superseded(g);
  const why = `the gate refused the merge at ${g.step}: ${g.problems.map((p) => `${p.path ? `${p.path}: ` : ""}${p.detail}`).join("; ")}`;
  // The merge adds nothing beyond its two parents, so a mechanical or dependency refusal judged what they already hold: the
  // gate's own fault. A lint refusal is the merged tree failing its checks.
  return g.step === "mechanical" || g.step === "dependencies" ? ownFailed(why) : failed(why);
}

const failed = (why: string): RunEnd => ({ end: "outcome", outcome: "failed", why, result: { summary: why } });
/** A failed try of AutoCraft's own step, which no model made: new code may pass it (FailedEnd.own). */
const ownFailed = (why: string): RunEnd => ({ end: "outcome", outcome: "failed", why, result: { summary: why }, own: true });

/**
 * The end of a session's report for a kind whose result is only its summary, reply, follow-ups or question. The report is the
 * model's JSON: a decision is read through `questionOf`, and one with no question text fails the try with what it sent.
 */
export function reportEnd(r: SessionReport, repo: string): RunEnd {
  if (r.outcome === "failed") return failedOf(r);
  const followUps = followUpsOf(r);
  const result: TaskResult = { summary: r.summary, ...(r.reply && { reply: r.reply }), ...(followUps && { followUps }) };
  if (r.outcome !== "needs-decision") return { end: "outcome", outcome: r.outcome, result };
  const question = questionOf(r, repo);
  if (!question) return unreadQuestionEnd(r, result);
  return { end: "outcome", outcome: "needs-decision", result: { ...result, question } };
}

/** A run of a harness merge kind that ended before its end: an error a layer raised is infra; anything else fails the try as AutoCraft's own. */
export function harnessError(e: unknown): RunEnd {
  const layer = infraLayerOf(e);
  if (layer) return { end: "infra", layer, error: (e as Error).message };
  return ownFailed(`the harness failed: ${(e as Error).message}`);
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
 * branch head has nothing to do; a conflict fails the try, naming the files, so next() starts `conflict`; a fork's branch that
 * the merge would give workflow changes takes nothing (`forkWorkflowsEnd`). No model runs.
 */
export async function runUpdate(db: Db, task: Task, run: TaskRun, deps: MergeDeps = {}): Promise<RunEnd> {
  try {
    const side = await (deps.source ?? mergeSource)(db, task);
    const m = await mergeDefault(side);
    if (m.state === "up-to-date") return reportEnd({ outcome: "nothing-to-do", summary: `The branch already holds ${side.defaultBranch} at ${short(side.defaultHead)}.` }, task.item.repo);
    const blocked = await forkWorkflowsEnd(db, task, side, m.tree, deps.fork);
    if (blocked) return blocked;
    if (m.state === "conflict") return failed(`${side.defaultBranch} at ${short(side.defaultHead)} does not merge cleanly: conflicts in ${m.files.join(", ")}`);
    return await pushCleanMerge(db, task, run, side, m.tree, deps);
  } catch (e) {
    return harnessError(e);
  }
}
