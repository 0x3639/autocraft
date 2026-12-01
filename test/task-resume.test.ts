// A try a restart cut off (its job resumed, owner rule 2026-11-21) goes on from its last model call: an open call is taken again
// in the same session and tree, with no reseed and no second call; a call whose reply was read and lost asks the same harness
// session for the report again; a call that ended starts the try again in the same session. A read-only try cut off before its
// workspace was noted goes on in the session it had started, so that session does not stay live. A restart is a process that stops
// mid-await (its job's process exits, so no finally runs): here a promise that never settles.
import assert from "node:assert/strict";
import { test } from "node:test";
import { insertRun, insertTask, loadRun, loadTask, sessionsOf, updateSession } from "../src/data/task/index.ts";
import type { EarlierCall, SessionDeps, TurnRequest } from "../src/task/session.ts";
import { LOST_REPLY_MESSAGE, runTask } from "../src/task/session.ts";
import type { KindModule, SessionReport, Task } from "../src/task/contract.ts";
import type { Seed, WorkspaceDeps } from "../src/task/workspace.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 9 };
const HEAD = "1".repeat(40), PUSHED = "3".repeat(40);
const CLAIMED = "2026-01-01T00:00:00Z";

const kind: KindModule = {
  kind: "fix",
  seed: () => ({ at: "head", ref: null }),
  prompt: (input) => `task ${input.task.id}`,
  scopeSentence: () => "Fixes part 1.",
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};

test("a try cut off by a restart takes its open call, asks again for a lost reply, and starts again after an ended call", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const seeds: { session: number; seed: Seed }[] = [];
  let placed = 0;
  // Set while the job "dies" at its next await: the call resolves `entered` and never returns.
  let crash: (() => void) | null = null;
  const die = (): Promise<never> => { crash!(); crash = null; return new Promise(() => {}); };
  const dying = (): Promise<void> => new Promise((r) => { crash = r; });
  const workspace: WorkspaceDeps = {
    async workspaceFor(d, s, seed) {
      seeds.push({ session: s.id, seed });
      await updateSession(d, s.id, { workspaceId: "5", head: seed.ref });
      s.workspaceId = "5";
      s.head = seed.ref;
      return { id: "5", repo: s.item.repo, head: seed.ref! };
    },
    async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
    async placeInputs() { placed++; },
    async readChange(_d, _ws, base) { return { commit: `c${base.slice(1)}`, diff: [{ path: "src/lib.rs", status: "modified", patch: "diff --git a/src/lib.rs b/src/lib.rs\n" }] }; },
    async releaseWorkspace() {},
  };
  const turns: TurnRequest[] = [];
  let call = 10, earlier: EarlierCall = "open";
  const reply: SessionReport = { outcome: "pushed", summary: "Fix the crash" };
  const deps: SessionDeps = {
    async turn(o) {
      turns.push(o);
      if (o.adopt !== undefined) return { callId: o.adopt, report: reply, cost: 0.1 };
      const id = String(++call);
      await o.queued?.(id);
      if (crash) return await die();
      return { callId: id, report: reply, cost: 0.1 };
    },
    earlierCall: async () => earlier,
    workspace,
    gate: async () => ({ pass: true, head: PUSHED, steps: [] }),
    recordGate: async () => {},
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "Crash", body: "", comments: [] }), parts: async () => [], question: async () => null,
      isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  const spec = { item, kind: "fix" as const, scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD };
  const task = await insertTask(db, spec, CLAIMED);
  const running = async (): Promise<Task> => ({ ...(await loadTask(db, task.id))!, state: "running" });
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });

  // The job is stopped while the try waits for its first call.
  const stopped = dying();
  void runTask(db, await running(), run, kind, deps);
  await stopped;
  const cut = (await loadRun(db, run.id))!;
  assert.equal(cut.callId, "11", "the run names its call as soon as it is queued");
  assert.equal(cut.workspaceId, "5");

  // Resumed, the call still open: its reply is taken, in the tree as it is.
  const adopted = await runTask(db, await running(), cut, kind, deps);
  assert.equal(adopted.end === "outcome" && adopted.outcome, "pushed");
  assert.equal(turns.length, 2);
  assert.equal(turns[1]!.adopt, "11", "the resumed try takes the call it had queued instead of asking again");
  assert.equal(seeds.length, 1, "the workspace is not reseeded under the call");
  assert.equal(placed, 1, "the inputs are not placed again");

  // Resumed again, the reply read and lost: the same harness session is asked for the report.
  earlier = "read";
  const asked = await runTask(db, await running(), (await loadRun(db, run.id))!, kind, deps);
  assert.equal(asked.end === "outcome" && asked.outcome, "pushed");
  assert.equal(turns[2]!.adopt, undefined);
  assert.equal(turns[2]!.resume, "11");
  assert.equal(turns[2]!.prompt, LOST_REPLY_MESSAGE);
  assert.equal(seeds.length, 1);

  // Resumed after the call ended: the try starts again, in the session it had.
  earlier = "ended";
  await runTask(db, await running(), (await loadRun(db, run.id))!, kind, deps);
  assert.equal(seeds.length, 2, "the try starts again from a reseeded tree");
  assert.equal(seeds[1]!.session, seeds[0]!.session, "in the session the run bound");
  assert.equal(turns[3]!.prompt, `task ${task.id}`);
  assert.equal(turns[3]!.resume, "12", "continuing the session's last call");
  assert.equal((await sessionsOf(db, item)).length, 1);

  // A read-only try cut off while its workspace was made goes on in the session it had started.
  const review = await insertTask(db, { ...spec, kind: "review", pushes: false }, CLAIMED);
  const reviewRun = await insertRun(db, { taskId: review.id, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const reviewKind: KindModule = { ...kind, kind: "review" };
  const made = workspace.workspaceFor;
  const reviewStopped = dying();
  workspace.workspaceFor = async () => await die();
  void runTask(db, { ...(await loadTask(db, review.id))!, state: "running" }, reviewRun, reviewKind, deps);
  await reviewStopped;
  workspace.workspaceFor = made;
  await runTask(db, { ...(await loadTask(db, review.id))!, state: "running" }, (await loadRun(db, reviewRun.id))!, reviewKind, deps);
  const readOnly = (await sessionsOf(db, item)).filter((s) => s.form === "read-only");
  assert.equal(readOnly.length, 1, "the resumed review reuses the session it had started");
  assert.equal(readOnly[0]!.state, "ended");
  await t.close();
});

test("a try cut off in a workspace seeded at a merge goes on only when the kind makes that merge again, else starts again at the new one", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const MERGE = "4".repeat(40), MOVED = "5".repeat(40), MAIN = "6".repeat(40);
  const seeds: string[] = [], bases: string[] = [], turns: TurnRequest[] = [];
  let crash: (() => void) | null = null, seedAt = MERGE;
  const workspace: WorkspaceDeps = {
    async workspaceFor(d, s, seed) {
      seeds.push(seed.ref!);
      await updateSession(d, s.id, { workspaceId: "5", head: seed.ref });
      s.workspaceId = "5";
      s.head = seed.ref;
      return { id: "5", repo: s.item.repo, head: seed.ref! };
    },
    async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
    async placeInputs() {},
    async readChange(_d, _ws, base) { bases.push(base); return { commit: PUSHED, diff: [{ path: "src/lib.rs", status: "modified", patch: "diff --git a/src/lib.rs b/src/lib.rs\n" }] }; },
    async releaseWorkspace() {},
  };
  let call = 10;
  const deps: SessionDeps = {
    async turn(o) {
      turns.push(o);
      if (o.adopt !== undefined) return { callId: o.adopt, report: { outcome: "pushed", summary: "Fix CI" }, cost: 0.1 };
      const id = String(++call);
      await o.queued?.(id);
      if (crash) { crash(); crash = null; return await new Promise<never>(() => {}); }
      return { callId: id, report: { outcome: "pushed", summary: "Fix CI" }, cost: 0.1 };
    },
    earlierCall: async () => "open",
    workspace,
    gate: async () => ({ pass: true, head: PUSHED, steps: [] }),
    recordGate: async () => {},
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "CI", body: "", comments: [] }), parts: async () => [], question: async () => null,
      isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  // The kind makes its merge seed at every try, as ci-fix and conflict do; the test sets which commit it comes out as.
  const merge: KindModule = { ...kind, seed: () => ({ at: "merge-commit", ref: seedAt, parents: [MAIN] }) };
  const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  const running = async (): Promise<Task> => ({ ...(await loadTask(db, task.id))!, state: "running" });
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const stopped = new Promise<void>((r) => { crash = r; });
  void runTask(db, await running(), run, merge, deps);
  await stopped;

  // The same merge made again: the open call's reply is taken in the tree as it is.
  await runTask(db, await running(), (await loadRun(db, run.id))!, merge, deps);
  assert.equal(turns[1]!.adopt, "11");
  assert.deepEqual(seeds, [MERGE], "no reseed");
  assert.equal(bases[0], MERGE);

  // Another merge (the clone never held the tree's commit, which was never pushed): the try starts again at the new merge.
  seedAt = MOVED;
  await runTask(db, await running(), (await loadRun(db, run.id))!, merge, deps);
  assert.equal(turns[2]!.adopt, undefined, "the open call is not taken in a tree whose seed cannot be made again");
  assert.equal(turns[2]!.prompt, `task ${task.id}`);
  assert.deepEqual(seeds, [MERGE, MOVED]);
  assert.equal(bases[1], MOVED, "the change is read against the new seed, never the commit only the old clone held");
  await t.close();
});
