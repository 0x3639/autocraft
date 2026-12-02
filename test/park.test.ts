// Parking (src/runner/park.ts): a task run whose model call waits for a Task Runner parks its job (`waiting`, no process); the
// call's lease wakes it in the lease's transaction, and the resumed run takes the call's reply without asking again. The runner
// tick wakes a job whose `wake_at` came; a task's stop wakes its parked job, which then loses the run, and a cancel ends a parked
// job at once. With `runner_park` off the same wait stays in the job's process. The time scale shortens the park's 60 s.
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.AUTOCRAFT_REMOTE_TIME_SCALE = "0.01";
const { insertRun, insertTask, loadRun, loadTask, moveTask, updateSession } = await import("../src/data/task/index.ts");
const { saveSettings, readSettingsSnapshot } = await import("../src/data/control/settings.ts");
const { adoptCall } = await import("../src/data/runners/index.ts");
const { allocation } = await import("../src/agents/call.ts");
const { awaitCall, claimCall, submitCall } = await import("../src/remote/calls.ts");
const { PROTOCOL_VERSION } = await import("../src/remote/protocol.ts");
const { createToken } = await import("../src/dash/mcp/tokens.ts");
const { cancelJob } = await import("../src/runner/lifecycle.ts");
const { taskStep } = await import("../src/runner/core-steps.ts");
const { runTask } = await import("../src/task/session.ts");
const { PARK_RECHECK_MS, ParkedError, parkJob, parkPoint, parksIn, wakeDueJobs, wakeKey, withParking } = await import("../src/runner/park.ts");
const { testDatabase } = await import("./test-db.ts");
type SessionDeps = import("../src/task/session.ts").SessionDeps;
type TurnRequest = import("../src/task/session.ts").TurnRequest;
type KindModule = import("../src/task/contract.ts").KindModule;
type WorkspaceDeps = import("../src/task/workspace.ts").WorkspaceDeps;

type Db = Awaited<ReturnType<Awaited<ReturnType<typeof testDatabase>>["open"]>>;

const item = { repo: "demo", number: 9 };
const HEAD = "1".repeat(40);
const CLAIMED = "2026-01-01T00:00:00Z";
const REPORT = { outcome: "replied", summary: "Looks right." };

const review: KindModule = {
  kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => null,
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};
const workspace: WorkspaceDeps = {
  async workspaceFor(d, s, seed) {
    await updateSession(d, s.id, { workspaceId: "5", head: seed.ref ?? HEAD });
    s.workspaceId = "5";
    s.head = seed.ref ?? HEAD;
    return { id: "5", repo: s.item.repo, head: s.head };
  },
  async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
  async placeInputs() {},
  async readChange() { return null; },
  async releaseWorkspace() {},
};
const inputs: SessionDeps["inputs"] = {
  item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
  reference: () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
};

/** A running review task with its claimed run and a running task job; `park` stores runner_park. */
async function setup(park: boolean) {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  allocation.pollMs = 10;
  await saveSettings(db, [{ key: "core_v2", value: "1" }, ...(park ? [{ key: "runner_park", value: "1" }] : [])], "test");
  await db.run(db.k.insertInto("access").values({ login: "bob", role: "maintainer" }));
  const bob = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" as const };
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: CLAIMED }));
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const now = new Date().toISOString();
  const jobId = Number((await db.get(db.k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ task: task.id }), requested_by: "core", requested_at: now, state: "running", started_at: now, pid: 4242 }).returning("id")))!.id);
  const calls = async () => await db.all(db.k.selectFrom("remote_calls").select(["id", "state", "consumed_at", "seen_at"]).orderBy("id"));
  const job = async () => (await db.get(db.k.selectFrom("jobs").select(["state", "wake_key", "wake_at", "waits", "resumes", "pid"]).where("id", "=", jobId)))!;
  const lease = async () => (await claimCall(db, bob, { requestId: `c-${Math.random()}`, protocol: PROTOCOL_VERSION, helperVersion: "1.2.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true)).lease!;
  return { t, db, task, run, jobId, calls, job, lease };
}

/** The first run's turn: queues the call (as turnCall does) and waits for it, parkable as turnCall's wait is. */
function firstTurn(db: Db, jobId: number): SessionDeps["turn"] {
  return async (o) => {
    const now = Date.now();
    const id = Number((await db.get(db.k.insertInto("remote_calls").values({
      job_id: jobId, step: "task", stage: 7, prompt_id: "task.review", prompt_version: "v", tier: "top", effort: "medium", asked_model: "opus",
      bundle: JSON.stringify({ promptId: "task.review", stdin: "review", system: null, mcpServers: [], hints: {}, maxTurns: null }), state: "queued",
      items: "[]", repo: item.repo, since: now, seen_at: now, queued_since: now, max_attempts: 2, timeout_ms: 1_200_000,
    }).returning("id")))!.id);
    await o.queued?.(String(id));
    const check = parkPoint([wakeKey.call(id), wakeKey.task(o.task.id)]);
    const out = await awaitCall(db, id, { log: () => {}, ...(check && { park: async (due: number) => await check(Math.min(due, Date.now() + PARK_RECHECK_MS)) }) });
    assert.equal(out.state, "done");
    return { callId: String(id), report: JSON.parse((out as { text: string }).text), cost: 0 };
  };
}

/** The job's first run, as its process runs it: parkable only when runner_park is on (exec.ts). */
async function firstRun(s: Awaited<ReturnType<typeof setup>>): Promise<unknown> {
  const task = (await loadTask(s.db, s.task.id))!;
  const go = () => runTask(s.db, task, s.run, review, { turn: firstTurn(s.db, s.jobId), workspace, inputs, taskState: async () => (await loadTask(s.db, s.task.id))!.state });
  return parksIn("task", await readSettingsSnapshot(s.db)) ? await withParking({ db: s.db, jobId: s.jobId, waits: 0 }, go) : await go();
}

/** The woken job's resumed run (the task step of a job with `resumes`), whose turns may only take the run's call. */
async function resumedRun(s: Awaited<ReturnType<typeof setup>>, asked: TurnRequest[]): Promise<void> {
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString() }).where("id", "=", s.jobId).where("state", "=", "queued"));
  const { resumes } = await s.job();
  await taskStep(s.db, new Date().toISOString(), { kinds: { review }, session: {
    async turn(o) {
      asked.push(o);
      if (o.adopt === undefined) throw new Error("the call was asked again");
      assert.ok(await adoptCall(s.db, Number(o.adopt)));
      const out = await awaitCall(s.db, Number(o.adopt));
      assert.equal(out.state, "done");
      return { callId: o.adopt, report: JSON.parse((out as { text: string }).text), cost: 0 };
    },
    workspace, inputs, taskState: async () => (await loadTask(s.db, s.task.id))!.state,
  } }, { taskId: s.task.id, job: { id: s.jobId, resumes: Number(resumes) } });
}

test("a task run waiting for a Task Runner parks its job; the lease wakes it and the resumed run takes the reply without asking again", async () => {
  const s = await setup(true);
  const thrown = await firstRun(s).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof ParkedError, `the run parked: ${String(thrown)}`);
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  const parked = await s.job();
  assert.equal(parked.state, "waiting");
  assert.equal(parked.pid, null, "a parked job holds no process");
  const [call] = await s.calls();
  assert.ok(parked.wake_key!.includes(`|call:${call!.id}|`) && parked.wake_key!.includes(`|task:${s.task.id}|`), parked.wake_key!);
  assert.equal(call!.state, "queued");
  assert.ok(Number(call!.seen_at) >= Date.parse(parked.wake_at!), "its call stays offered to Task Runners while nobody polls");
  assert.equal((await loadRun(s.db, s.run.id))!.endedAt, null, "the run stays open");

  // A Task Runner takes the call: the lease's transaction wakes the job. The Task Runner answers before the job runs again.
  const lease = await s.lease();
  assert.equal(lease.id, call!.id);
  assert.equal((await s.job()).state, "queued");
  assert.deepEqual(await submitCall(s.db, lease.secret, { ok: true, text: JSON.stringify(REPORT), model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });

  const asked: TurnRequest[] = [];
  await resumedRun(s, asked);
  assert.deepEqual(asked.map((o) => o.adopt), [String(call!.id)]);
  const after = await s.calls();
  assert.equal(after.length, 1, "no second call");
  assert.notEqual(after[0]!.consumed_at, null, "the reply was read");
  assert.equal((await loadRun(s.db, s.run.id))!.end?.end, "outcome");
  await s.t.close();
});

test("the runner tick wakes a parked job whose time came, and only that one", async () => {
  const s = await setup(true);
  const now = new Date().toISOString();
  const other = Number((await s.db.get(s.db.k.insertInto("jobs").values({ step: "task", params: "{}", requested_by: "core", requested_at: now, state: "waiting", wake_key: "|call:999|", wake_at: new Date(Date.now() + 3_600_000).toISOString() }).returning("id")))!.id);
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "waiting", wake_key: "|call:998|", wake_at: new Date(Date.now() - 1000).toISOString() }).where("id", "=", s.jobId));
  assert.deepEqual(await wakeDueJobs(s.db), [s.jobId]);
  assert.equal((await s.job()).state, "queued");
  assert.equal((await s.db.get(s.db.k.selectFrom("jobs").select("state").where("id", "=", other)))!.state, "waiting");
  await s.t.close();
});

test("a task's stop wakes its parked job, which loses the run; a cancel ends a parked job at once", async () => {
  const s = await setup(true);
  const thrown = await firstRun(s).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof ParkedError);
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  assert.ok(await moveTask(s.db, s.task.id, ["running"], { state: "cancelled", at: new Date().toISOString() }));
  assert.equal((await s.job()).state, "queued", "the task's stop woke the job");
  const asked: TurnRequest[] = [];
  await resumedRun(s, asked);
  assert.deepEqual(asked, [], "nothing goes on from a stopped task's run");
  assert.equal((await loadRun(s.db, s.run.id))!.end?.end, "infra");
  assert.equal((await s.calls())[0]!.state, "failed", "the run's call is withdrawn");

  // A parked job is cancelled like a queued one: no process to stop, its calls withdrawn.
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "waiting", wake_key: "|call:997|", wake_at: new Date(Date.now() + 60_000).toISOString() }).where("id", "=", s.jobId));
  await cancelJob(s.db, s.jobId, "mira");
  assert.equal((await s.job()).state, "cancelled");
  await s.t.close();
});

test("with runner_park off the wait stays in the job's process", async () => {
  const s = await setup(false);
  const first = firstRun(s);
  // Past the park's wait in memory, the call is still queued and the job still runs.
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await s.job()).state, "running");
  const lease = await s.lease();
  assert.deepEqual(await submitCall(s.db, lease.secret, { ok: true, text: JSON.stringify(REPORT), model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });
  assert.equal(((await first) as { end: string }).end, "outcome");
  const job = await s.job();
  assert.equal(job.state, "running");
  assert.equal(Number(job.waits), 0);
  await s.t.close();
});

/**
 * The task's workspace as the real ready wait sees it (src/task/workspace.ts workspaceFor, a pod still starting): an enabled
 * cluster environment and no cluster calls, since the wait only reads the workspace row. `made` collects the requests' log lines.
 */
async function startingWorkspace(db: Db, made: string[]): Promise<WorkspaceDeps> {
  const { workspaceFor, workspaceAsIs } = await import("../src/task/workspace.ts");
  await db.run(db.k.insertInto("repos").values({ name: item.repo, owner: "acme", visibility: "public", default_branch: "main", synced_at: new Date().toISOString() }));
  await db.run(db.k.insertInto("build_envs").values({ id: "k8s", label: "cluster", kind: "kubernetes", enabled: 1, slots: 4, key_hash: "none", created_at: new Date().toISOString(),
    settings: JSON.stringify({ image: "x", toolchainImages: { "rust-stable": "y" }, workspaceSlots: 4 }) }));
  const env = (d: import("../src/db/index.ts").Db, stop?: () => Promise<void>) => ({ db: d, api: {} as never, log: (l: string) => void made.push(l), pollMs: 10, ...(stop && { stop }) });
  return { ...workspace, workspaceFor: (d, s, seed, stop, run) => workspaceFor(d, s, seed, env(d, stop), run), workspaceAsIs: (d, s, id) => workspaceAsIs(d, s, id, env(d)) };
}

/** Runs `go` as a parking job's run and returns what it parked on. */
async function parksOn(s: Awaited<ReturnType<typeof setup>>, go: () => Promise<unknown>): Promise<string[]> {
  const { waits } = await s.job();
  const thrown = await withParking({ db: s.db, jobId: s.jobId, waits: Number(waits) }, go).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof ParkedError, `the run parked: ${String(thrown)}`);
  return thrown.req.on;
}

for (const how of ["park", "restart"] as const) {
  test(`a run resumed after a ${how} while its workspace pod starts waits for that workspace in its session, and requests no second one`, async () => {
    const s = await setup(true);
    const made: string[] = [];
    const ws = await startingWorkspace(s.db, made);
    const task = (await loadTask(s.db, s.task.id))!;
    const first = await parksOn(s, () => runTask(s.db, task, s.run, review, { turn: firstTurn(s.db, s.jobId), workspace: ws, inputs, taskState: async () => "running" }));
    const wsKey = first.find((k) => k.startsWith("workspace:"))!;
    assert.ok(wsKey, first.join(", "));
    assert.equal(`workspace:${(await loadRun(s.db, s.run.id))!.workspaceId}`, wsKey, "the run noted its workspace when it was requested");
    if (how === "park") {
      assert.equal(await parkJob(s.db, s.jobId, { on: first, until: Date.now() + 60_000 }), "waiting");
      await s.db.run(s.db.k.updateTable("jobs").set({ state: "queued", wake_key: null, wake_at: null }).where("id", "=", s.jobId));
    } else {
      const { resumeJob } = await import("../src/runner/lifecycle.ts");
      assert.ok(await resumeJob(s.db, s.jobId, "the runner stopped", "graceful"));
    }
    await s.db.run(s.db.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString() }).where("id", "=", s.jobId));
    const { resumes } = await s.job();
    const again = await parksOn(s, () => taskStep(s.db, new Date().toISOString(), { kinds: { review }, session: { turn: firstTurn(s.db, s.jobId), workspace: ws, inputs, taskState: async () => "running" } },
      { taskId: s.task.id, job: { id: s.jobId, resumes: Number(resumes) } }));
    assert.ok(again.includes(wsKey), `waits for ${wsKey} again: ${again.join(", ")}; requests: ${made.join(" | ")}`);
    assert.equal((await s.db.all(s.db.k.selectFrom("workspaces").select("id"))).length, 1, made.join(" | "));
    assert.ok(made.some((l) => l.includes("goes on for the run that requested it")), made.join(" | "));
    assert.equal((await s.db.all(s.db.k.selectFrom("item_sessions").select("id"))).length, 1, "one session");
    assert.equal((await loadRun(s.db, s.run.id))!.endedAt, null, "the same run goes on");
    await s.t.close();
  });
}
