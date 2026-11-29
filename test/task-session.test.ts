// The item session (design 3.1) driven by a stubbed runner: a pushing try whose first change the gate refuses goes back to the
// same harness session as a follow-up and is pushed on the second; the next pushing task resumes that session and reseeds its
// workspace at the new head; a read-only review runs in a session and workspace of its own that end with it, and one that reports a
// push never reaches the change or the gate; a task cancelled between turns stops before its next turn. An issue's task gets no
// PR diff; a delta review of commits that leave the PR's own diff as it was ends accepted before any model turn; a lint step the
// change made fail goes back to the model as a finding, and only a lint task that ran no step is infra.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEnv, hello } from "../src/build/envs.ts";
import { appendLog, claim, createTask, finishTask } from "../src/build/tasks.ts";
import { sessionsOf } from "../src/data/task/sessions.ts";
import type { GateInput, GateResult, KindModule, SessionReport, Task, TaskRun } from "../src/task/contract.ts";
import { lintPlan, readLint } from "../src/task/lint/index.ts";
import { reviewBeforeRun, type ReviewContextDeps } from "../src/task/review/context.ts";
import { runTask, sessionInput, sessionFor, TaskStoppedError, type SessionDeps, type TurnRequest } from "../src/task/session.ts";
import type { InputFile, Seed, WorkspaceDeps } from "../src/task/workspace.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 7 };
const HEAD1 = "1".repeat(40), HEAD2 = "2".repeat(40), PUSHED = "3".repeat(40);

const task = (id: number, o: Partial<Task>): Task => ({
  id, item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD1,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null,
  createdAt: "2026-01-01T00:00:00Z", endedAt: null, ...o,
});
const run = (id: number, taskId: number): TaskRun => ({
  id, taskId, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: "2026-01-01T00:00:00Z",
  endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null,
});

const kind = (k: KindModule["kind"]): KindModule => ({
  kind: k,
  seed: () => ({ at: "head", ref: null }),
  prompt: (input) => `task ${input.task.id}: ${input.ciLogs.map((l) => l.path).join(",")}`,
  scopeSentence: () => "Fixes parts 1 and nothing else.",
  end: (_t, r) => r.outcome === "failed" ? { end: "outcome", outcome: "failed", why: r.summary }
    : { end: "outcome", outcome: r.outcome, result: { summary: r.summary, ...(r.findings && { findings: r.findings }) } },
});

test("a stubbed runner drives a pushing turn through a gate refusal, a resumed task, and a read-only review", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  let wsN = 0;
  const seeds: { session: number; seed: Seed }[] = [], placed: InputFile[] = [], released: string[] = [];
  let reads = 0;
  const workspace: WorkspaceDeps = {
    async workspaceFor(_db, s, seed) {
      seeds.push({ session: s.id, seed });
      return { id: s.workspaceId ?? String(++wsN), repo: s.item.repo, head: seed.ref! };
    },
    async placeInputs(_db, _ws, _input, files) { placed.push(...files); },
    async readChange(_db, _ws, base) {
      reads++;
      return { commit: `c${base.slice(1)}`, diff: [{ path: "src/lib.rs", status: "modified", patch: "diff --git a/src/lib.rs b/src/lib.rs\n" }] };
    },
    async releaseWorkspace(_db, ws) { released.push(ws.id); },
  };
  const turns: TurnRequest[] = [];
  const replies: SessionReport[] = [];
  let call = 0;
  const gates: GateInput[] = [];
  let refuse = 1;
  const cancelled = new Set<number>();
  let cancelAfterTurn: number | null = null;
  const deps: SessionDeps = {
    async turn(o) {
      turns.push(o);
      if (cancelAfterTurn === o.task.id) cancelled.add(o.task.id);
      return { callId: String(++call), report: replies.shift()!, cost: 0.5 };
    },
    workspace,
    async gate(_db, input): Promise<GateResult> {
      gates.push(input);
      if (refuse-- > 0) return { pass: false, step: "mechanical", problems: [{ step: "mechanical", code: "test-deleted", path: "tests/a.rs", detail: "a test was deleted" }] };
      return { pass: true, head: PUSHED, steps: [] };
    },
    recordGate: async () => {},
    taskState: async (_db, id) => (cancelled.has(id) ? "cancelled" : "running"),
    inputs: {
      item: async () => ({ title: "Crash on empty input", body: "", comments: [] }),
      parts: async () => [],
      question: async () => null,
      prDiff: async () => "diff --git a/src/lib.rs b/src/lib.rs\n",
      ciLogs: async () => [{ check: "test (ubuntu)", text: "thread panicked" }],
      ownerStatements: async () => [],
      quiet: async () => false,
    },
  };

  // A pushing try: the first change is refused, the follow-up goes to the same harness session and passes.
  replies.push({ outcome: "pushed", summary: "Fix the crash" }, { outcome: "pushed", summary: "Fix the crash, test kept" });
  const first = await runTask(db, task(1, {}), run(1, 1), kind("fix"), deps);
  assert.equal(first.end === "outcome" && first.outcome, "pushed");
  assert.equal(first.end === "outcome" && first.outcome === "pushed" && first.pushedHead, PUSHED);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]!.readOnly, false);
  assert.equal(turns[1]!.resume, "1", "the follow-up continues the first turn's harness session");
  assert.match(turns[1]!.prompt, /tests\/a\.rs.*a test was deleted/, "the follow-up names the refused problem");
  assert.ok(placed.some((f) => f.path.startsWith("/work/inputs/") && turns[0]!.prompt.includes(f.path)), "the CI log is a file in the pod the task names");
  assert.ok(gates.every((g) => g.base === HEAD1), "the gate's lease is the head the task started from");

  // The next pushing task resumes the live session and reseeds its workspace at the new head.
  replies.push({ outcome: "pushed", summary: "Fix part 2" });
  const second = await runTask(db, task(2, { headAtStart: HEAD2, trigger: { parts: [2] } }), run(2, 2), kind("fix"), deps);
  assert.equal(second.end === "outcome" && second.outcome, "pushed");
  assert.equal(turns[2]!.resume, "2", "a new task continues the session's last call");
  assert.equal(seeds[1]!.session, seeds[0]!.session, "one pushing session serves both tasks");
  assert.equal(seeds[1]!.seed.ref, HEAD2);

  // A read-only review: its own session, no resume, ended with its workspace afterwards.
  replies.push({ outcome: "replied", summary: "No blocking problem", findings: [{ title: "Name", detail: "rename x", blocking: false }] });
  const review = await runTask(db, task(3, { kind: "review", scope: "full", pushes: false, headAtStart: HEAD2, trigger: {} }), run(3, 3), kind("review"), deps);
  assert.equal(review.end === "outcome" && review.outcome, "replied");
  assert.equal(review.end === "outcome" && review.outcome === "replied" && review.result.findings?.length, 1);
  const last = turns.at(-1)!;
  assert.equal(last.readOnly, true);
  assert.equal(last.resume, null);
  assert.notEqual(last.session.id, turns[0]!.session.id, "the review does not share the pushing session");
  assert.equal(gates.length, 3, "a read-only task never reaches the gate");

  const sessions = await sessionsOf(db, item);
  const push = sessions.find((s) => s.form === "push")!, ro = sessions.find((s) => s.form === "read-only")!;
  assert.equal(push.state, "live");
  assert.equal(push.turns, 3);
  assert.equal(ro.state, "ended");
  assert.deepEqual(released, [ro.workspaceId ?? last.workspace.id], "only the review's workspace is released");

  // A read-only task that reports a push fails without reading a change or reaching the gate.
  const readsBefore = reads;
  replies.push({ outcome: "pushed", summary: "Renamed x" });
  const roPush = await runTask(db, task(4, { kind: "review", scope: "full", pushes: false, headAtStart: HEAD2, trigger: {} }), run(4, 4), kind("review"), deps);
  assert.equal(roPush.end === "outcome" && roPush.outcome, "failed");
  assert.equal(gates.length, 3, "a read-only push report never reaches the gate");
  assert.equal(reads, readsBefore, "a read-only push report never reads a change");

  // A pushing task cancelled while its turn ran stops before the gate: no outcome, no try.
  const turnsBefore = turns.length;
  cancelAfterTurn = 5;
  replies.push({ outcome: "pushed", summary: "Fix part 3" });
  await assert.rejects(runTask(db, task(5, { headAtStart: HEAD2, trigger: { parts: [3] } }), run(5, 5), kind("fix"), deps), TaskStoppedError);
  assert.equal(turns.length, turnsBefore + 1, "no further turn is sent");
  assert.equal(gates.length, 3, "a cancelled task never reaches the gate");

  await t.close();
});

test("an issue's task gets no PR diff, and a delta review of an unchanged own diff ends accepted before any turn", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const inputs = {
    item: async () => ({ title: "Crash", body: "", comments: [] }), parts: async () => [], question: async () => null,
    ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false, isPr: async () => false,
    prDiff: async (): Promise<string> => { throw new Error("an issue has no PR diff"); },
  };
  const session = await sessionFor(db, item, "read-only", "2026-01-01T00:00:00Z");
  // An issue review and a do task on an issue both start at the default branch head.
  for (const o of [{ kind: "review", scope: "issue", pushes: false }, { kind: "do", scope: "read-only", pushes: false }] as const) {
    const { input, files } = await sessionInput(db, task(10, { ...o, trigger: {} }), session, { run: run(10, 10), inputs });
    assert.equal(input.diff, null);
    assert.equal(files.length, 0);
  }

  const diff = (line: string) => `diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-x\n+${line}\n`;
  let after = diff("y");
  const deps: ReviewContextDeps = {
    ownDiffs: async () => ({ ok: true, before: diff("y").replace("@@ -1 +1 @@", "@@ -4 +4 @@"), after }),
    merged: async () => ({ ok: false, tooLarge: false, error: "unused" }),
    prDiff: async () => ({ ok: false, tooLarge: false, error: "unused" }),
    baseRef: async () => "main",
  };
  const delta = task(11, { kind: "review", scope: "delta", pushes: false, headAtStart: HEAD2, trigger: { from: HEAD1 } });
  const same = await reviewBeforeRun(db, delta, deps);
  assert.ok("end" in same && same.end.end === "outcome" && same.end.outcome === "replied" && same.end.result?.accepted === true, "a merge of main that moved the PR's lines is accepted without a turn");
  after = diff("z");
  assert.ok("task" in await reviewBeforeRun(db, delta, deps), "a changed own diff goes to the model");
  await t.close();
});

test("a lint step the change made fail is a finding for the model; a fetch the change did not break and a task that ran no step are infra", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "demo", pipeline: 1 }]));
  await putRepos(db, [{ name: "demo", visibility: "public" }]);
  const env = "lint-env";
  await createEnv(db, { id: env, label: env, kind: "local-sandbox", slots: 2 }, "op");
  await hello(db, env, { version: "1.0", capabilities: { os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 200, display: false, gpu: false, toolchains: ["rust-stable"] }, slots: 8 });
  const lintTask = async (patch?: string) => {
    const id = await createTask(db, { step: "gate-lint", repo: "demo", number: 7, headSha: HEAD1, baseSha: HEAD2, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: lintPlan(["src/lib.rs"])!, ...(patch && { patch }) });
    await claim(db, env, 1);
    return id;
  };
  const failFetch = async (id: number, log: string) => {
    await appendLog(db, env, id, "fetch deps", log);
    await finishTask(db, env, id, { results: [{ step: "fetch deps", exitCode: 101, durationMs: 5, timedOut: false }], summary: "fetch deps failed" });
  };
  const STALE = "error: the lock file needs to be updated but --locked was passed\n";
  const manifest = "diff --git a/Cargo.toml b/Cargo.toml\n--- a/Cargo.toml\n+++ b/Cargo.toml\n@@ -1 +1,2 @@\n [dependencies]\n+serde = \"1\"\n";
  const stale = await lintTask(manifest);
  await failFetch(stale, STALE);
  const r = await readLint(db, stale);
  assert.equal(r.kind, "result");
  assert.ok(r.kind === "result" && r.findings.some((f) => /lock file needs to be updated/.test(f.rendered)), "the step's output reaches the model");

  const source = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-fn a() {}\n+fn b() {}\n";
  const unreachable = await lintTask(source);
  await failFetch(unreachable, "error: failed to download from `https://index.crates.io/config.json`\n");
  const u = await readLint(db, unreachable);
  assert.ok(u.kind === "infra-failed" && u.infra === "network", "an unreachable registry is no finding for the model");
  const staleOnBase = await lintTask(source);
  await failFetch(staleOnBase, STALE);
  assert.equal((await readLint(db, staleOnBase)).kind, "infra-failed", "a lock file the change did not touch is not the change's failure");

  const lost = await lintTask();
  await finishTask(db, env, lost, { results: [], summary: "the pod was evicted", failed: true });
  assert.equal((await readLint(db, lost)).kind, "infra-failed");
  await t.close();
});
