// The job lifecycle's writes (src/data/jobs) as batches (QueryDb.batch): a claim, a pid, a job's outcome, its end, a park
// and a wake write the same rows on both backends; on Postgres each but the park goes out in one round trip in a fenced
// process, a write of a process whose fence moved is refused, and a batch whose statement fails commits nothing. Postgres
// parts run only against a server (AUTOCRAFT_TEST_PG_URL; scripts/pg-test.sh).
import { test } from "node:test";
import assert from "node:assert/strict";
import { takeLease } from "../src/db/leader.ts";
import { isFenced, setFence } from "../src/db/fence.ts";
import { inlineParams } from "../src/db/postgres.ts";
import { queryDb } from "../src/db/query-db.ts";
import { claimJob, recordResult, setPids, wakeDue } from "../src/data/jobs/index.ts";
import { endJob } from "../src/runner/lifecycle.ts";
import { parkJob } from "../src/runner/park.ts";
import { saveSettings } from "../src/data/control/settings.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { needsPg, testDatabase } from "./test-db.ts";

const T0 = "2026-01-01T00:00:00Z";

test("the job lifecycle's writes: one round trip each on Postgres, the same rows on both backends, refused under a stale fence", async () => {
  const t = await testDatabase();
  const pg = t.dialect === "postgres";
  try {
    const db = await t.open({ app: true });
    await saveSettings(db, [{ key: "writer_lock_domains", value: "item,jobs,calls,merge,workspace,gh-pace,stream" }], "test");
    if (pg) setFence({ role: "runner", epoch: Number((await takeLease(db, "runner", "me", 60_000))!.epoch) });
    const trips = async (fn: () => Promise<unknown>): Promise<number> => (await db.meter(fn)).stats.roundTrips;
    const tasks = new Map<number, number>();
    const job = async (state: string, task: number) => {
      const id = Number((await db.get(db.k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ task }), repo: "o/r", requested_by: "core", requested_at: T0, state }).returning("id")))!.id);
      tasks.set(id, task);
      return id;
    };
    const claim = async (id: number) => await claimJob(db, { id, step: "task", repo: "o/r", number: null, task: tasks.get(id)!, lane: null, cap: null, mutexSteps: [], logPath: `/tmp/job-${id}.log` });
    // The domain setting's read, once per 5 s, goes before the first declared write.
    await claim(await job("queued", -1));

    const a = await job("queued", 1);
    await db.run(db.k.insertInto("work_leases").values({ key: "pr:o/r#1", job_id: a, step: "task", taken_at: T0 }));
    const rt = {
      claim: await trips(async () => assert.ok(await claim(a))),
      pid: await trips(() => setPids(db, [{ id: a, pid: 4242 }])),
      result: await trips(() => recordResult(db, a, { summary: "ok", usage: "{}", patch: { progress: "x" }, stats: { statements: 3, roundTrips: 2, ms: 1, effects: 0 } })),
      end: await trips(() => endJob(db, a, 0, null, null)),
    };
    const ended = (await db.get(db.k.selectFrom("jobs").select(["state", "summary", "db_round_trips", "pid", "progress", "log_path"]).where("id", "=", a)))!;
    assert.deepEqual([ended.state, ended.summary, Number(ended.db_round_trips), ended.pid, ended.progress, ended.log_path], ["done", "ok", 2, null, null, `/tmp/job-${a}.log`]);
    assert.equal((await db.all(db.k.selectFrom("work_leases").select("key").where("job_id", "=", a))).length, 0);
    // A claim the queue's rules refuse changes nothing: the same task already runs.
    const twin = await job("queued", -1);
    assert.equal(await claim(twin), false);

    const task = await insertTask(db, { item: { repo: "o/r", number: 1 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h" }, T0);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: T0 }));
    const b = await job("queued", task.id);
    assert.ok(await claim(b));
    await db.run(db.k.insertInto("work_leases").values({ key: "pr:o/r#2", job_id: b, step: "task", taken_at: T0 }));
    let to: unknown;
    const park = await trips(async () => { to = await parkJob(db, b, { on: [`task:${task.id}`], until: Date.now() + 60_000 }); });
    assert.equal(to, "waiting");
    const parked = (await db.get(db.k.selectFrom("jobs").select(["state", "wake_key", "waits", "resumes"]).where("id", "=", b)))!;
    assert.deepEqual([parked.state, parked.wake_key, Number(parked.waits), Number(parked.resumes)], ["waiting", `|task:${task.id}|`, 1, 1]);
    assert.equal((await db.all(db.k.selectFrom("work_leases").select("key").where("job_id", "=", b))).length, 0);
    // A job that no longer runs does not park, and keeps its leases.
    const c = await job("cancelled", 2);
    await db.run(db.k.insertInto("work_leases").values({ key: "pr:o/r#3", job_id: c, step: "task", taken_at: T0 }));
    assert.equal(await parkJob(db, c, { on: [`task:${task.id}`], until: Date.now() + 60_000 }), null);
    assert.equal((await db.all(db.k.selectFrom("work_leases").select("key").where("job_id", "=", c))).length, 1);

    await db.run(db.k.updateTable("jobs").set({ wake_at: new Date(0).toISOString() }).where("id", "=", b));
    let woken: number[] = [];
    const wake = await trips(async () => { woken = await wakeDue(db, { now: new Date().toISOString() }); });
    assert.deepEqual(woken, [b]);
    if (!pg) return;
    console.log(`round trips: ${JSON.stringify({ ...rt, park, wake })}`);
    assert.deepEqual(rt, { claim: 1, pid: 1, result: 1, end: 2 });
    assert.equal(wake, 1);
    // BEGIN, the wait's two reads, then the park with its COMMIT.
    assert.ok(park <= 4, `park took ${park} round trips`);

    // Another copy took the lease (the epoch moved): the writes of this process are refused and change nothing.
    const d = await job("queued", 3);
    await db.run(db.k.updateTable("leader_leases").set((eb) => ({ epoch: eb("epoch", "+", 1) })));
    await assert.rejects(claim(d), isFenced);
    await assert.rejects(recordResult(db, d, { summary: "late" }), isFenced);
    const left = (await db.get(db.k.selectFrom("jobs").select(["state", "summary"]).where("id", "=", d)))!;
    assert.deepEqual([left.state, left.summary], ["queued", null]);
  } finally {
    setFence(null);
    await t.close();
  }
});

test("a batch whose statement fails commits none of it, and its connection serves the next one", { skip: needsPg }, async () => {
  const t = await testDatabase("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE marks (n INTEGER PRIMARY KEY, note TEXT)");
  try {
    const db = queryDb(await t.open());
    const k = db.k as any;
    const mark = (n: number, note: string | null = null) => k.insertInto("marks").values({ n, note });
    await assert.rejects(db.batch([mark(1), mark(1)]), /duplicate key/);
    await assert.rejects(db.write(async () => { await db.batch([mark(2)]); await db.batch([mark(2)], { commit: true }); }), /duplicate key/);
    const [, r] = await db.batch([mark(3, "it's a \\ test"), k.selectFrom("marks").select(["n", "note"]).orderBy("n")]);
    assert.deepEqual(r!.rows.map((x) => [Number(x.n), x.note]), [[3, "it's a \\ test"]]);
    // Inside a write the batch joins it; with `commit` it is the transaction's end, and a statement after it is refused.
    await assert.rejects(db.write(async () => { await db.batch([mark(4)], { commit: true }); await db.run(mark(5)); }), /after its transaction's batch committed it/);
    assert.deepEqual((await db.all<{ n: unknown }>(k.selectFrom("marks").select("n").orderBy("n"))).map((x) => Number(x.n)), [3, 4]);
  } finally {
    await t.close();
  }
});

test("a batch's parameters go in as literals, outside quotes, quoted names, comments and dollar quotes", () => {
  const text = `SELECT $1, '$2', "a$2", -- $2\n /* $2 */ $x$ $2 $x$, E'\\'$2', $2::int, $3, $4, $5`;
  assert.equal(inlineParams(text, ["o'k", 7, null, true, "a\\b"]),
    `SELECT 'o''k', '$2', "a$2", -- $2\n /* $2 */ $x$ $2 $x$, E'\\'$2', '7'::int, NULL, 'true',  E'a\\\\b'`);
  assert.throws(() => inlineParams("SELECT $2", [1]), /no value for \$2/);
  assert.throws(() => inlineParams("SELECT $1", [new Date()]), /cannot be inlined/);
});
