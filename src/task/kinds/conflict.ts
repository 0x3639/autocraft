// Task kind `conflict` (design 3.3): the harness merges the default branch into the PR in AutoCraft's clone, commits the tree
// with its conflict markers (parents head and default head) as the seed, and the item session resolves the markers in a
// workspace seeded there. The change the session makes is read from the pod against that seed and pushed as the merge
// commit: the resolved tree with parents head and default head, so the markers never reach the branch. Before the gate the
// harness refuses markers left behind, and compares the PR's own change before and after the merge (the own-diff check):
// when it is the same, the scope sentence holds by construction and the push check runs no model; otherwise the push check
// judges the resolution with the PR's changed hunks in front of it.
import type { Db } from "../../db/index.ts";
import { changedHunks, sameOwnDiff } from "../review/own-diff.ts";
import {
  SCOPE_SENTENCES,
  type GateInput, type GateProblem, type GateResult, type KindModule, type RunEnd, type SessionInput, type Task, type TaskRun,
} from "../contract.ts";
import { changeContext, gate, gateDeps, lease, mechanical } from "../gate.ts";
import { runTask, type SessionDeps } from "../session.ts";
import { workspaceDeps, type WorkspaceDeps } from "../workspace.ts";
import { defaultIdentity, harnessError, mergeDefault, mergeSource, mergeTitle, pushCleanMerge, reportEnd, type MergeDeps, type MergeSide } from "./update.ts";

const SCOPE = SCOPE_SENTENCES.conflict!;
/** The most of the PR's changed hunks the push check is shown beside the scope sentence. */
export const OWN_DELTA_CAP = 60_000;
/** A conflict marker line as `git merge-tree` writes it (conflict style merge). */
const MARKER = /^(<{7}|>{7})( |$)/gm;
/** Fixed author, committer and dates: the same merge of the same two commits is the same seed commit at every try. */
const SEED_ENV = {
  GIT_AUTHOR_NAME: "AutoCraft", GIT_AUTHOR_EMAIL: "autocraft@invalid", GIT_COMMITTER_NAME: "AutoCraft", GIT_COMMITTER_EMAIL: "autocraft@invalid",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00+0000", GIT_COMMITTER_DATE: "2000-01-01T00:00:00+0000",
};
const short = (sha: string): string => sha.slice(0, 8);

/** The ref that keeps an item's conflict seed in AutoCraft's clone, so the workspace can be seeded from it. */
export const conflictSeedRef = (number: number): string => `refs/item-session/conflict/${number}`;

/** What the conflict prompt names beyond the session's inputs. */
export type ConflictContext = { number: number; defaultBranch: string; head: string; defaultHead: string; files: string[] };

/** The instruction of a conflict task; `c` names the merge when the harness made it. */
export function conflictPrompt(input: SessionInput, c: ConflictContext | null): string {
  const lines = [
    `# Resolve the merge conflicts of pull request ${input.task.item.repo}#${input.task.item.number}: ${input.item.title}`,
    "",
    c
      ? `/work/src holds the merge of ${c.defaultBranch} (${short(c.defaultHead)}) into the pull request's head (${short(c.head)}). These files have conflict markers:`
      : "/work/src holds the merge of the default branch into the pull request's head, with conflict markers in the conflicted files.",
    ...(c ? c.files.map((f) => `- ${f}`) : []),
    "",
    `The pull request's diff before the merge is ${input.diff !== null ? "/work/inputs/pr.diff" : "not available; read it with git in /work/src (first parent of HEAD)"}.`,
    "",
    "Resolve every conflict so that the pull request's own change is the same as before the merge, applied on top of what the default branch changed. Keep both sides where they do not contradict; where the default branch renamed, moved or rewrote code the pull request changes, carry the pull request's change over to the new code.",
    "- Remove every conflict marker.",
    "- A generated file (a lock file, generated code) is rewritten by running its generator, not merged by hand.",
    "- Change nothing the merge does not need: no fixes, refactors or formatting outside the resolution.",
    "- Build and run the tests in the shell where you can, and fix what the resolution broke.",
    "",
    "Report `pushed` when the merge is resolved. When it cannot be resolved without changing what the pull request does, report `needs-decision` with the question and its options, or `failed` with why.",
  ];
  if (input.instruction) lines.push("", "## Instruction", input.instruction);
  if (input.earlier) lines.push("", "## Earlier", input.earlier);
  return `${lines.join("\n")}\n`;
}

export const conflictKind: KindModule = {
  kind: "conflict",
  // The seed is the merge commit with markers only runConflict makes; through the session path alone the run fails with this message.
  seed: () => { throw new Error("a conflict task runs through runConflict, which makes the merge commit it is seeded at"); },
  prompt: (input) => conflictPrompt(input, null),
  scopeSentence: () => SCOPE,
  end: (task, report) => reportEnd(report, task.item.repo),
  run: (db, task, run, deps) => runConflict(db, task, run, { session: deps.session, gate: deps.gate }),
};

/** What a conflict task needs: the item session's seams, and the harness merge's (gate seams, source, identity). */
export type ConflictDeps = MergeDeps & { session: SessionDeps };

/** Conflict markers in the merge's conflicted files that the resolved commit still has (more than the head's own file has). */
export async function markersLeft(side: MergeSide, commit: string, files: string[]): Promise<GateProblem[]> {
  const count = async (rev: string, path: string): Promise<number> => {
    const r = await side.git.git(["cat-file", "blob", `${rev}:${path}`]);
    return r.code === 0 ? (r.stdout.match(MARKER) ?? []).length : 0;
  };
  const out: GateProblem[] = [];
  for (const path of files) {
    const left = await count(commit, path);
    if (left > await count(side.head, path)) out.push({ step: "mechanical", code: "blocking", path, detail: `${path} still has ${left} conflict marker line${left === 1 ? "" : "s"}` });
  }
  return out;
}

/**
 * Runs one try of a conflict task. The harness merges the default branch: when it is already in the branch the task has
 * nothing to do; when the merge is clean now (the default branch moved on), it is pushed as the update kind pushes it, with no
 * model. Otherwise the item session resolves the markers in a workspace seeded at the merge commit, and its change is pushed
 * as the merge commit through the gate, after the marker and own-diff checks.
 */
export async function runConflict(db: Db, task: Task, run: TaskRun, deps: ConflictDeps): Promise<RunEnd> {
  let side: MergeSide, seed: string, files: string[], before: string;
  try {
    side = await (deps.source ?? mergeSource)(db, task);
    const m = await mergeDefault(side);
    if (m.state === "up-to-date") return reportEnd({ outcome: "nothing-to-do", summary: `The branch already holds ${side.defaultBranch} at ${short(side.defaultHead)}.` }, task.item.repo);
    if (m.state === "clean") return await pushCleanMerge(db, task, run, side, m.tree, deps);
    files = m.files;
    seed = (await side.git.must(["commit-tree", m.tree, "-p", side.head, "-p", side.defaultHead, "-F", "-"], { input: `Conflicts of ${mergeTitle(side)}\n`, env: SEED_ENV })).trim();
    await side.git.must(["update-ref", conflictSeedRef(task.item.number), seed]);
    before = await side.git.diffText(m.base, side.head);
  } catch (e) {
    return harnessError(e);
  }
  const s = side;
  const context: ConflictContext = { number: task.item.number, defaultBranch: s.defaultBranch, head: s.head, defaultHead: s.defaultHead, files };
  const kind: KindModule = { ...conflictKind, seed: () => ({ at: "merge-commit", ref: seed }), prompt: (input) => conflictPrompt(input, context) };
  const identity = deps.identity ?? defaultIdentity;
  const w: WorkspaceDeps = deps.session.workspace ?? workspaceDeps;
  const workspace: WorkspaceDeps = {
    ...w,
    // The session's change against the seed, made into the merge commit: the resolved tree with parents head and default head.
    async readChange(d, ws, base, message) {
      const change = await w.readChange(d, ws, base, message);
      if (!change || "unusable" in change) return change;
      const tree = (await s.git.must(["rev-parse", `${change.commit}^{tree}`])).trim();
      const commit = await s.git.commitMerge(tree, [s.head, s.defaultHead], `${mergeTitle(s)}\n\n${message.trim()}\n`, await identity(d, task.item.repo));
      return { commit, diff: change.diff };
    },
  };
  const gd = deps.gate ?? gateDeps;
  const gateOf = async (d: Db, input: GateInput): Promise<GateResult> => {
    const markers = await markersLeft(s, input.commit, files);
    if (markers.length) {
      const held = await lease(d, input);
      const ctx = await changeContext(await gd.tree(input), input);
      return { pass: false, step: held.length ? "lease" : "mechanical", problems: [...held, ...mechanical(input, ctx), ...markers] };
    }
    const after = await s.git.diffText(s.defaultHead, input.commit);
    if (sameOwnDiff(before, after)) {
      return deps.session.gate ? await deps.session.gate(d, input) : await gate(d, input, { ...gd, pushCheck: async () => [] });
    }
    const delta = changedHunks(before, after, files);
    const shown = delta.length > OWN_DELTA_CAP ? `${delta.slice(0, OWN_DELTA_CAP)}\n(cut at ${OWN_DELTA_CAP} characters)\n` : delta;
    const judged: GateInput = {
      ...input,
      scopeSentence: `${input.scopeSentence}\n\nHow the pull request's own change differs after the merge (its diff against the merge base before, against ${s.defaultBranch} after):\n${shown}`,
    };
    return deps.session.gate ? await deps.session.gate(d, judged) : await gate(d, judged, gd);
  };
  return await runTask(db, task, run, kind, { ...deps.session, workspace, gate: gateOf });
}
