// Task kind `ci-fix` (design 3.3): read the failing logs, find the cause, fix it; say so when the failure is not the PR's.
// A failure that is not the PR's ends as nothing-to-do, so while CI stays red it counts as a try and the second asks a person
// instead of the same task starting again. On a red-main PR (design 4.4) the failure is the task, never someone else's.
// The workspace holds the tree CI tested: a failing pull_request run tests the head merged with the default branch, and a merge
// batch the PR failed alone in tested its changes on the default-branch commit the batch was built on, so the harness makes
// that merge (clean only) and seeds the session there, and the push is the merge with the session's change on top; a failure
// only in push runs, or in AutoCraft's build and test, keeps the bare head.
import type { Db } from "../../db/index.ts";
import { SCOPE_SENTENCES, type KindModule, type RunEnd, type Task, type TaskRun } from "../contract.ts";
import { InfraError } from "../../effects/infra.ts";
import { loadBatches } from "../../data/merge/index.ts";
import { slugOf } from "../../owners.ts";
import { runTask, type SessionDeps } from "../session.ts";
import { gh } from "../review/diff.ts";
import { ciFixText } from "./prompt-text.ts";
import { pushingEnd } from "./report.ts";
import { defaultIdentity, harnessError, mergeDefault, mergeSource, mergeTitle, type MergeSource } from "./update.ts";

/** Whether the task fixes the default branch's failures on its red-main PR (the trigger's `redMain`, set by next() 18). */
const onRedMain = (task: Task): boolean => task.trigger.redMain === true;

export const ciFixKind: KindModule = {
  kind: "ci-fix",
  seed: () => ({ at: "head", ref: null }),
  prompt: (input) => ciFixText(input, { redMain: onRedMain(input.task) }),
  scopeSentence: () => SCOPE_SENTENCES["ci-fix"]!,
  end: (task, report) => pushingEnd(report, task.item.repo, {}, report.notThePrs === true && !onRedMain(task) ? { notThePrs: true } : {}),
  run: (db, task, run, deps) => runCiFix(db, task, run, { session: deps.session }),
};

/**
 * What the failing CI runs at a PR head tested: `merge` when one of them is a pull_request run (it tests the head merged with
 * the base branch), with the base commit GitHub names for this PR on such a run, or null when it names none.
 */
export type TestedRead = (repo: string, number: number, head: string) => Promise<{ merge: boolean; base: string | null }>;

const SHA = /^[0-9a-f]{40}$/;
const FAILED = ["failure", "timed_out", "startup_failure"];

export const readTested: TestedRead = async (repo, number, head) => {
  const jq = `[.workflow_runs[] | select(.conclusion as $c | ${JSON.stringify(FAILED)} | index($c)) | {event, base: ([.pull_requests[]? | select(.number == ${number}) | .base.sha][0])}]`;
  const r = await gh(["api", `repos/${slugOf(repo)}/actions/runs?head_sha=${head}&per_page=100`, "--jq", jq]);
  if (r.code !== 0) throw new InfraError("github", `the CI runs of ${repo}@${head.slice(0, 8)} could not be read: ${r.err.trim().split("\n")[0] || `gh exited ${r.code}`}`);
  const runs = JSON.parse(r.out || "[]") as { event?: string; base?: string | null }[];
  const pr = runs.filter((x) => x.event === "pull_request");
  return { merge: pr.length > 0, base: pr.map((x) => x.base ?? "").find((b) => SHA.test(b)) ?? null };
};

export type CiFixDeps = {
  session: SessionDeps;
  tested?: TestedRead;
  source?: MergeSource;
  identity?: (db: Db, repo: string) => Promise<{ name: string; email: string }>;
};

/** The ref that keeps an item's ci-fix seed in AutoCraft's clone while the workspace is seeded from it. */
export const ciFixSeedRef = (number: number): string => `refs/item-session/ci-fix/${number}`;

/**
 * The merge the failing CI tested, as a commit in AutoCraft's clone: the head merged with the default-branch commit the CI
 * names (GitHub's base of a failing pull_request run, or the commit a merge batch the PR failed alone in was built on) when
 * the fetched default branch holds it, else with the default branch head. Null when the head is the tree CI tested (no
 * failing pull_request run, AutoCraft's build and test in a repo with no CI, the head already holds that commit) or the merge
 * does not apply cleanly (next() check 13 sends a conflict to `update` and `conflict`).
 */
export async function mergedSeed(db: Db, task: Task, deps: Omit<CiFixDeps, "session">): Promise<{ commit: string; branch: string; sha: string; batch?: number } | null> {
  const head = task.headAtStart;
  // AutoCraft's build and test (a repo with no CI) tested the bare head.
  if (!head || task.trigger.buildTask !== undefined) return null;
  let named: string | null;
  const batch = task.trigger.ciAt !== undefined ? task.trigger.failedBatch?.id : undefined;
  if (task.trigger.ciAt !== undefined) {
    // A batch is built on the default branch, or on the cars ahead of it in the train, whose bottom stands on `root_sha`.
    const b = batch !== undefined ? (await loadBatches(db, [batch])).get(batch) : undefined;
    named = b ? b.root_sha ?? b.base_sha : null;
  } else {
    const tested = await (deps.tested ?? readTested)(task.item.repo, task.item.number, head);
    if (!tested.merge) return null;
    named = tested.base;
  }
  const side = await (deps.source ?? mergeSource)(db, task);
  const at = named && named !== side.defaultHead && (await side.git.git(["merge-base", "--is-ancestor", named, side.defaultHead])).code === 0 ? named : side.defaultHead;
  const s = { ...side, defaultHead: at };
  const m = await mergeDefault(s);
  if (m.state !== "clean") return null;
  const who = await (deps.identity ?? defaultIdentity)(db, task.item.repo);
  const commit = await s.git.commitMerge(m.tree, [s.head, at], `${mergeTitle(s)}\n`, who);
  await s.git.must(["update-ref", ciFixSeedRef(task.item.number), commit]);
  return { commit, branch: s.defaultBranch, sha: at, ...(batch !== undefined ? { batch } : {}) };
}

/** One try of a ci-fix: the item session in a workspace seeded at the tree CI tested (`mergedSeed`), or at the head. */
export async function runCiFix(db: Db, task: Task, run: TaskRun, deps: CiFixDeps): Promise<RunEnd> {
  let merged: Awaited<ReturnType<typeof mergedSeed>>;
  try {
    merged = await mergedSeed(db, task, deps);
  } catch (e) {
    return harnessError(e);
  }
  if (!merged) return await runTask(db, task, run, ciFixKind, deps.session);
  const m = merged;
  const kind: KindModule = {
    ...ciFixKind,
    seed: () => ({ at: "merge-commit", ref: m.commit, parents: [m.sha] }),
    prompt: (input) => ciFixText(input, { redMain: onRedMain(input.task), merged: { branch: m.branch, sha: m.sha, ...(m.batch !== undefined ? { batch: m.batch } : {}) } }),
  };
  return await runTask(db, task, run, kind, deps.session);
}
