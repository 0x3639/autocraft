// Writer-lock domains on Postgres (src/db/domains.ts): with `writer_lock_domains` unset a declared write takes the writer
// lock exclusive as before; with a class enabled, declared writes of different domains run at once and wait for the same
// domain and for undeclared writes; a deadlock is retried, a nested write under other domains throws, and code that reaches
// state outside its domains runs again under the writer lock. Random histories on 4 connections run the item core's write
// paths under `item` domains and check the item invariants after each round (CONCURRENT_SEED picks another history). Runs
// only against a server (AUTOCRAFT_TEST_PG_URL).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "./helpers/raw-db.ts";
import { isLockTimeout } from "../src/db/errors.ts";
import { forgetDomainSetting, itemDomain } from "../src/db/domains.ts";
import { takeWriteLockTimes } from "../src/db/lock-stats.ts";
import { tripStage, resumeTrips } from "../src/data/control/trips.ts";
import { reduceItem, recheckItem, type ReduceDeps } from "../src/item/reduce.ts";
import { reviewFacts, ownEdges } from "../src/item/facts.ts";
import { loadItemRow, openQuestion } from "../src/data/item/index.ts";
import { endRun, insertRun, moveTask, tasksOf, triesAt, runsOf } from "../src/data/task/index.ts";
import { loadCoreHealth } from "../src/runner/core-health.ts";
import type { Facts, ItemEvent, ItemKey } from "../src/item/contract.ts";
import type { Command } from "../src/commands/contract.ts";
import type { RunEnd, Task } from "../src/task/contract.ts";
import { rowViolations } from "./sim/property.ts";
import { rng } from "./sim/generate.ts";
import { needsPg, testDatabase } from "./test-db.ts";
import { enqueue, runOutbox, type EffectSender } from "../src/effects/outbox.ts";
import type { Effect } from "../src/effects/contract.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Stores the setting and drops this process's cached reading of it, which would otherwise last up to DOMAINS_TTL_MS. */
async function setDomains(db: Db, v: string | null): Promise<void> {
  await (v === null
    ? db.prepare("DELETE FROM settings WHERE key = 'writer_lock_domains'").run()
    : db.prepare("INSERT INTO settings (key, value) VALUES ('writer_lock_domains', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(v));
  forgetDomainSetting();
}

/** Holds a write on `db` (under `locks`, or the writer lock) until `release` is called. */
function hold(db: Db, locks?: string[]): { release: () => void; done: Promise<unknown> } {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; setTimeout(r, 30_000).unref(); });
  const done = db.write(async () => {
    await db.prepare("INSERT INTO t (v) VALUES ('held')").run();
    await held;
  }, locks ? { locks } : {});
  return { release, done };
}

/** The mode of the writer lock that sessions of this database hold now: ExclusiveLock or ShareLock, one entry per holder. */
async function writerModes(db: Db): Promise<string[]> {
  const rows = await db.prepare(`SELECT mode FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND classid = ${Math.floor(0x61637772 / 2 ** 32)} AND objid = ${0x61637772 % 2 ** 32}`).all();
  return rows.map((r: { mode?: unknown }) => String(r.mode));
}

const SCHEMA = "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE t (v TEXT); CREATE TABLE r (id INTEGER PRIMARY KEY, v INTEGER)";
const A = "item:org/app#1", B = "item:org/app#2";

test("writer_lock_domains unset keeps every write under the writer lock exclusive; `item` lets other items' writes run at once and `none` takes it back", { skip: needsPg }, async () => {
  const t = await testDatabase(SCHEMA);
  try {
    const [a, b] = [await t.open(), await t.open()];
    const quick = (locks?: string[]) => b.write(() => b.prepare("INSERT INTO t (v) VALUES ('b')").run(), { lockTimeoutMs: 300, ...(locks && { locks }) });

    let h = hold(a, [A]);
    await sleep(100);
    assert.deepEqual(await writerModes(b), ["ExclusiveLock"], "unset: the declared write holds the writer lock exclusive");
    await assert.rejects(quick([B]), isLockTimeout, "unset: another item's write waits");
    h.release();
    await h.done;
    await a.write(() => a.write(async () => undefined, { locks: [B] }), { locks: [A] });

    await setDomains(b, "item");
    h = hold(a, [A]);
    await sleep(100);
    assert.deepEqual(await writerModes(b), ["ShareLock"]);
    await quick([B]);
    await assert.rejects(quick([A]), isLockTimeout, "the same item's write waits");
    await assert.rejects(quick(), isLockTimeout, "an undeclared write waits for a declared one");
    await assert.rejects(quick([A, "merge:org/app"]), isLockTimeout, "a write naming a class not enabled takes the writer lock exclusive and waits");
    h.release();
    await h.done;

    h = hold(a);
    await sleep(100);
    await assert.rejects(quick([B]), isLockTimeout, "a declared write waits for an undeclared one");
    h.release();
    await h.done;

    await setDomains(b, "none");
    h = hold(a, [A]);
    await sleep(100);
    await assert.rejects(quick([B]), isLockTimeout, "none: back to one writer at a time");
    h.release();
    await h.done;
  } finally {
    await t.close();
  }
});

test("a declared write runs again after a deadlock; a nested write under other domains throws; one that reaches state outside its domains runs again under the writer lock", { skip: needsPg }, async () => {
  const t = await testDatabase(SCHEMA);
  try {
    const [a, b] = [await t.open(), await t.open()];
    await setDomains(a, "item");
    await a.prepare("INSERT INTO r (id, v) VALUES (1, 0), (2, 0)").run();
    takeWriteLockTimes();

    // Two items' writes lock two rows in opposite orders: the server ends one as a deadlock, which runs again after the other.
    let arrived = 0;
    let both!: () => void;
    const met = new Promise<void>((r) => { both = r; });
    const tries = { a: 0, b: 0 };
    const crosswise = (db: Db, name: "a" | "b", first: number, second: number, locks: string[]) => db.write(async () => {
      tries[name]++;
      await db.prepare("UPDATE r SET v = v + 1 WHERE id = ?").run(first);
      if (tries[name] === 1) {
        if (++arrived === 2) both();
        await met;
      }
      await db.prepare("UPDATE r SET v = v + 1 WHERE id = ?").run(second);
    }, { locks });
    await Promise.all([crosswise(a, "a", 1, 2, [A]), crosswise(b, "b", 2, 1, [B])]);
    assert.equal(tries.a + tries.b, 3, "one of the two ran again, once");
    assert.deepEqual((await a.prepare("SELECT v FROM r ORDER BY id").all()).map((r) => Number(r.v)), [2, 2], "both committed once");
    assert.equal(takeWriteLockTimes().domainRetries, 1);

    // The same, with the deadlock caught where it happens: the aborted transaction still runs again.
    arrived = 0;
    const met2 = new Promise<void>((r) => { both = r; });
    const tries2 = { a: 0, b: 0 };
    const caught = (db: Db, name: "a" | "b", first: number, second: number, locks: string[]) => db.write(async () => {
      tries2[name]++;
      await db.prepare("UPDATE r SET v = v + 1 WHERE id = ?").run(first);
      if (tries2[name] === 1) {
        if (++arrived === 2) both();
        await met2;
      }
      try { await db.prepare("UPDATE r SET v = v + 1 WHERE id = ?").run(second); } catch { /* caught */ }
      await db.prepare("INSERT INTO t (v) VALUES ('after')").run().catch(() => undefined);
    }, { locks });
    await Promise.all([caught(a, "a", 1, 2, [A]), caught(b, "b", 2, 1, [B])]);
    assert.equal(tries2.a + tries2.b, 3);
    assert.deepEqual((await a.prepare("SELECT v FROM r ORDER BY id").all()).map((r) => Number(r.v)), [4, 4], "both committed once, the caught deadlock's run again");
    assert.equal(takeWriteLockTimes().domainRetries, 1);

    await assert.rejects(a.write(() => a.write(async () => undefined, { locks: [B] }), { locks: [A] }), /inside a transaction under the domains/);
    await a.write(async () => {
      await a.write(() => a.prepare("INSERT INTO t (v) VALUES ('same')").run(), { locks: [A] });
      await a.write(() => a.prepare("INSERT INTO t (v) VALUES ('undeclared')").run());
    }, { locks: [A] });

    const modes: string[][] = [];
    await a.write(async () => {
      modes.push(await writerModes(b));
      await a.prepare("INSERT INTO t (v) VALUES ('restarted')").run();
      // Caught on the way, it still restarts the transaction.
      try { a.requireWriter("a test's shared state"); } catch { /* caught */ }
    }, { locks: [A] });
    assert.deepEqual(modes, [["ShareLock"], ["ExclusiveLock"]], "the second run holds the writer lock exclusive");
    assert.equal(Number((await a.prepare("SELECT count(*) AS n FROM t WHERE v = 'restarted'").get())!.n), 1, "the first run rolled back");
    assert.equal(takeWriteLockTimes().domainRestarts, 1);
  } finally {
    await t.close();
  }
});

// ---- random histories on the item core ----------------------------------------------------------------------------------

const REPO = "org/app";
const T0 = "2026-12-01T10:00:00.000Z";
const key = (n: number): ItemKey => ({ repo: REPO, number: n });
const ITEMS = 4;
const WORKERS = 4;
const ROUNDS = 8;
const MOVES = 6;

/**
 * Facts from the real item, task and question tables, with GitHub, CI and resources fixed (an open PR at h1, green CI, a ready
 * runner, free pods), so the real next() and the real writes run with no mirror.
 */
const deps: Partial<ReduceDeps> = {
  itemKindOf: async () => "pr",
  emit: async () => {},
  loadFacts: async (db, item, now) => {
    const row = await loadItemRow(db, item);
    if (!row) return null;
    const head = "h1";
    const tasks = await tasksOf(db, item);
    const live = tasks.filter((x) => x.state === "queued" || x.state === "running");
    const pushing = live.find((x) => x.pushes);
    const released = (await loadCoreHealth(db)).releasedAt;
    const route = { first: null, ready: true };
    return {
      kind: "pr", item, row, now, question: await openQuestion(db, item), ...(released !== undefined && { released }),
      live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((x) => !x.pushes).map((x) => ({ task: x, claimed: x.state === "running" })) },
      tries: await triesAt(db, item, head, row.triesSince, released ?? null),
      runner: { review: route, fix: route, "ci-fix": route, conflict: route, implement: route, do: route }, ownRunners: {}, repins: {},
      pods: { workspace: true, build: true }, paused: {}, infra: {},
      github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
      landing: { to: "branch", why: null, resolution: null },
      redMain: null,
      ci: { head, state: "green", total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
      review: reviewFacts(row, head, tasks, ownEdges([], tasks)),
      merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
    } satisfies Facts;
  },
};

/** A task step's claim (src/runner/core-steps.ts claim), undeclared as there: the task running, its run, and the item working. */
async function claim(db: Db, task: Task, at: string): Promise<boolean> {
  return await db.write(async () => {
    if (!(await moveTask(db, task.id, ["queued"], { state: "running", at }))) return false;
    const r = await insertRun(db, { taskId: task.id, try: task.tries + 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at });
    await reduceItem(db, { item: task.item, at, kind: "run-claimed", taskId: task.id, runId: r.id, runner: "mira" }, deps);
    return true;
  });
}

/** A run's end applied with it (core-steps finish), under the item's domain. */
async function finish(db: Db, task: Task, runId: number, end: RunEnd, at: string): Promise<boolean> {
  const event: ItemEvent = end.end === "infra"
    ? { item: task.item, at, kind: "run-lost", taskId: task.id, runId, layer: end.layer, error: end.error }
    : { item: task.item, at, kind: "run-ended", taskId: task.id, runId };
  return await db.write(async () => {
    // A pause before the writes, so transactions of different items overlap.
    await sleep(Math.random() * 4);
    if (!(await endRun(db, runId, end, { at }))) return false;
    await reduceItem(db, event, deps);
    return true;
  }, { locks: [itemDomain(task.item)] });
}

const COMMANDS: { text: string; commands: Command[] }[] = [
  { text: "review", commands: [{ word: "review" }] },
  { text: "merge", commands: [{ word: "merge", fullReview: false }] },
  { text: "hold", commands: [{ word: "hold" }] },
  { text: "resume", commands: [{ word: "resume" }] },
  { text: "ask why", commands: [{ word: "do", form: "read-only", instructions: "why?" }] },
  { text: "weight 8", commands: [{ word: "weight", weight: 8 }] },
];

type Row = Parameters<typeof rowViolations>[0];

/** The item invariants (test/sim/property.ts): the row's own, and I2, I4, I5, I10 and one open run per running task across tables. */
async function violations(db: Db): Promise<string[]> {
  const out: string[] = [];
  const rows = await db.prepare("SELECT repo, number, kind, state, goal, wait_kind, wait_ref, wait_since, wait_until, wait_detail, parked_kind, parked_by, parked_at, merge_started_head, red_main, updated_at FROM item_state").all() as Row[];
  const live = await db.prepare("SELECT id, repo, number, pushes, state FROM tasks WHERE state IN ('queued', 'running')").all() as { id: number; repo: string; number: number; pushes: number; state: string }[];
  const open = await db.prepare("SELECT task_id, count(*) AS n FROM task_runs WHERE ended_at IS NULL GROUP BY task_id").all() as { task_id: number; n: number }[];
  const openRuns = new Map(open.map((r) => [Number(r.task_id), Number(r.n)]));
  const questions = (await db.prepare("SELECT repo, number, cause FROM questions WHERE state = 'open'").all() as { repo: string; number: number; cause: string }[])
    .filter((x) => !(JSON.parse(x.cause) as { proposal?: unknown }).proposal);
  for (const r of rows) {
    const id = `${r.repo}#${r.number}`;
    for (const v of rowViolations(r)) out.push(`${id} ${v.invariant}: ${v.detail}`);
    const mine = live.filter((x) => x.repo === r.repo && Number(x.number) === Number(r.number));
    const claimed = mine.filter((x) => (openRuns.get(Number(x.id)) ?? 0) > 0).length;
    const qs = questions.filter((x) => x.repo === r.repo && Number(x.number) === Number(r.number)).length;
    if (r.state === "merged" || r.state === "closed") continue;
    if ((r.state === "working") !== (claimed > 0 || r.merge_started_head !== null)) out.push(`${id} I2: ${r.state} with ${claimed} claimed runs`);
    if ((r.state === "asking") !== (qs === 1)) out.push(`${id} I4: ${r.state} with ${qs} open questions`);
    if (r.state === "idle" && (mine.length > 0 || qs > 0)) out.push(`${id} I5: idle with ${mine.length} live tasks and ${qs} open questions`);
    if (mine.filter((x) => Number(x.pushes) === 1).length > 1) out.push(`${id} I10: more than one live pushing task`);
  }
  for (const x of live) {
    const n = openRuns.get(Number(x.id)) ?? 0;
    if (x.state === "queued" ? n > 0 : n > 1) out.push(`task ${x.id} ${x.state} with ${n} open runs`);
  }
  return out;
}

test("random histories on 4 connections keep the item invariants under item domains; two claims of one task make one run", { skip: needsPg, timeout: 120_000 }, async () => {
  const t = await testDatabase();
  try {
    const check = await t.open({ app: true });
    const workers: Db[] = [];
    for (let i = 0; i < WORKERS; i++) workers.push(await t.open({ app: true }));
    await check.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
    await setDomains(check, "item");
    takeWriteLockTimes();
    const g = rng(Number(process.env.CONCURRENT_SEED ?? 7));
    const random = () => g.float();
    const pick = <T>(xs: readonly T[]): T => g.pick(xs);
    let clock = Date.parse(T0);
    const now = () => new Date((clock += 1000)).toISOString();
    let moveId = 0;
    const errors: string[] = [];
    const by = (at: string) => ({ login: "mira", at, via: "github" as const });

    const move = async (db: Db): Promise<void> => {
      const item = key(1 + Math.floor(random() * ITEMS));
      const at = now();
      const r = random();
      const id = ++moveId;
      try {
        if (r < 0.3) {
          const c = pick(COMMANDS);
          await reduceItem(db, { item, at, key: `comment:${id}`, kind: "command", by: by(at), commands: c.commands, text: c.text }, deps);
        } else if (r < 0.5) {
          // As the task step's routing reads it, before the claim: a queued task of an item whose hold is the runner wait.
          const row = await loadItemRow(db, item);
          const queued = (await tasksOf(db, item)).filter((x) => x.state === "queued");
          if (row?.state === "waiting" && row.wait?.kind === "runner" && queued.length) await claim(db, pick(queued), at);
        } else if (r < 0.75) {
          const running = (await tasksOf(db, item)).filter((x) => x.state === "running");
          if (!running.length) return;
          const task = pick(running);
          const run = (await runsOf(db, task.id)).find((x) => x.endedAt === null);
          if (!run) return;
          const end: RunEnd = random() < 0.4 ? { end: "infra", layer: "runner", error: "the job that ran it ended" }
            : task.pushes ? { end: "outcome", outcome: "failed", why: "the gate refused" }
            : { end: "outcome", outcome: "replied", result: { summary: "fine" } };
          await finish(db, task, run.id, end, at);
        } else if (r < 0.85) {
          await recheckItem(db, item, at, random() < 0.5 ? "sweep" : "recheck", { deps });
        } else if (r < 0.92) {
          // Undeclared, as most writes are: it waits for the declared ones and they wait for it.
          await db.write(() => recheckItem(db, item, at, "recheck", { deps }));
        } else {
          // State outside the item's domain: the write runs again under the writer lock exclusive.
          await db.write(async () => {
            await recheckItem(db, item, at, "recheck", { deps });
            if (random() < 0.5) await tripStage(db, [{ key: `merge:${REPO}`, reason: `test ${id}`, evidence: [], at }], { append: true });
            else await resumeTrips(db, [`merge:${REPO}`], "test");
          }, { locks: [itemDomain(item)] });
        }
      } catch (e) {
        errors.push(`move ${id} on ${item.number}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };

    for (let n = 1; n <= ITEMS; n++) await reduceItem(check, { item: key(n), at: now(), key: `comment:start-${n}`, kind: "command", by: by(T0), commands: [{ word: "review" }], text: "review" }, deps);
    // The most sessions holding the writer lock shared at once, sampled while the moves run.
    let peakShared = 0;
    for (let round = 1; round <= ROUNDS; round++) {
      let running = true;
      const sampler = (async () => {
        while (running) peakShared = Math.max(peakShared, (await writerModes(check)).filter((m) => m === "ShareLock").length);
      })();
      await Promise.all(workers.map(async (db) => { for (let i = 0; i < MOVES; i++) await move(db); }));
      running = false;
      await sampler;
      assert.deepEqual(errors, [], `round ${round}: moves failed`);
      assert.deepEqual(await violations(check), [], `round ${round}: invariants`);
    }
    assert.ok(peakShared >= 2, `transactions of different items ran at once (at most ${peakShared} held the writer lock shared together)`);

    // Two task steps claim the same queued task at once: one run, the item working.
    const item = key(ITEMS + 1);
    await reduceItem(check, { item, at: now(), key: "comment:twice", kind: "command", by: by(T0), commands: [{ word: "review" }], text: "review" }, deps);
    const task = (await tasksOf(check, item)).find((x) => x.state === "queued");
    assert.ok(task, "the review is queued");
    const at = now();
    const won = await Promise.all([claim(workers[0]!, task, at), claim(workers[1]!, task, at)]);
    assert.deepEqual(won.filter(Boolean).length, 1, "one claim wins");
    assert.equal((await runsOf(check, task.id)).length, 1);
    assert.equal((await loadItemRow(check, item))?.state, "working");
    assert.deepEqual(await violations(check), []);

    const times = takeWriteLockTimes();
    assert.ok((times.shared?.writes ?? 0) > 0, "declared writes held the writer lock shared");
    assert.ok((times.domainRestarts ?? 0) > 0, "writes that reached breaker trips ran again under the writer lock");
  } finally {
    await t.close();
  }
});

// ---- effects outbox ---------------------------------------------------------------------------------------------------

/** One outbox send as the fake sender saw it. */
type Sent = { id: number; item: string; start: number; end: number };

/** A sender that records each send and takes a few milliseconds over it, as a GitHub call takes its time. */
function recorder(sent: Sent[], ms: () => number = () => 2 + Math.floor(Math.random() * 8)): EffectSender {
  return async (_db, row) => {
    const start = performance.now();
    await sleep(ms());
    sent.push({ id: row.id, item: `${row.effect.item.repo}#${row.effect.item.number}`, start, end: performance.now() });
    return { ok: true, result: null };
  };
}

/** Problems with the sends: an effect sent other than once, or an item's effects sent out of id order or two at a time. */
function sendProblems(sent: readonly Sent[], ids: readonly number[]): string[] {
  const out: string[] = [];
  const times = new Map<number, number>();
  for (const s of sent) times.set(s.id, (times.get(s.id) ?? 0) + 1);
  for (const id of ids) if (times.get(id) !== 1) out.push(`effect ${id} sent ${times.get(id) ?? 0} times`);
  const byItem = new Map<string, Sent[]>();
  for (const s of sent) (byItem.get(s.item) ?? byItem.set(s.item, []).get(s.item)!).push(s);
  for (const [item, list] of byItem) {
    list.sort((a, b) => a.start - b.start);
    for (let i = 1; i < list.length; i++) {
      if (list[i]!.id < list[i - 1]!.id) out.push(`${item}: effect ${list[i]!.id} sent after ${list[i - 1]!.id}`);
      if (list[i]!.start < list[i - 1]!.end) out.push(`${item}: effects ${list[i - 1]!.id} and ${list[i]!.id} sent at the same time`);
    }
  }
  return out;
}

const outboxEffects = (round: string, items: number, perItem: number): Effect[] =>
  Array.from({ length: items * perItem }, (_, i) => {
    const item = { repo: REPO, number: 1 + (i % items) };
    // An ordered kind among plain comments: the outbox checks an ordered kind against older ones of its kind.
    return i % 3 === 2 ? { item, as: null, key: `${round}:${i}`, kind: "comment-edit", commentId: String(i), body: "b" } : { item, as: null, key: `${round}:${i}`, kind: "comment", body: "b" };
  });

test("concurrent outbox runs send each effect once and an item's effects in order, one at a time, while another write holds the writer lock", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    const runners = [await t.open(), await t.open(), await t.open()];
    await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
    const now = () => new Date().toISOString();

    // The outbox's own writes (claims, settles, give-backs) take only their row locks: the runs end while an undeclared
    // write holds the writer lock exclusive.
    const first = await enqueue(db, outboxEffects("a", 6, 5), now());
    let release!: () => void;
    let holding = true;
    const held = db.write(async () => {
      await db.prepare("INSERT INTO settings (key, value) VALUES ('outbox_test_hold', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
      await new Promise<void>((r) => { release = r; setTimeout(r, 20_000).unref(); });
      holding = false;
    });
    await sleep(100);
    const sent: Sent[] = [];
    await Promise.all(runners.map((r) => runOutbox(r, now(), { send: recorder(sent), limit: 7 })));
    assert.ok(holding, "the runs ended only after the writer lock was free");
    release();
    await held;
    assert.deepEqual(sendProblems(sent, first), []);

    // Effects added while the runs go: an item's newer effect waits while another run holds its older one.
    sent.length = 0;
    const second = await enqueue(db, outboxEffects("b", 4, 4), now());
    const added: number[] = [];
    await Promise.all([
      ...runners.map((r) => runOutbox(r, now(), { send: recorder(sent), limit: 5 })),
      (async () => { for (let i = 0; i < 4; i++) { await sleep(15); added.push(...await enqueue(db, outboxEffects(`c${i}`, 4, 2), now())); } })(),
    ]);
    await runOutbox(runners[0]!, now(), { send: recorder(sent) });
    assert.deepEqual(sendProblems(sent, [...second, ...added]), []);

    // A run past its time gives back what it did not send; the next run sends the rest, nothing twice.
    sent.length = 0;
    const third = await enqueue(db, outboxEffects("d", 3, 4), now());
    await runOutbox(runners[1]!, now(), { send: recorder(sent, () => 30), budgetMs: 40, atOnce: 1 });
    assert.ok(sent.length > 0 && sent.length < third.length, `sent ${sent.length} of ${third.length} before the time was over`);
    await runOutbox(runners[2]!, now(), { send: recorder(sent, () => 1) });
    assert.deepEqual(sendProblems(sent, third), []);

    // A plain comment's statements: a claim per item, a settle per effect and a read per page, nothing per effect beyond.
    const fourth = await enqueue(db, outboxEffects("e", 5, 6), now());
    const { stats } = await runners[0]!.meter(() => runOutbox(runners[0]!, now(), { send: recorder([], () => 0) }));
    assert.ok(stats.statements < 2 * fourth.length, `${stats.statements} statements for ${fourth.length} effects`);

    // A final failure writes its history line under its item's domain, beside a write of another item.
    await setDomains(db, "item");
    const [failing] = await enqueue(db, [{ item: key(1), as: null, key: "f", kind: "comment", body: "b" }], now());
    let releaseOther!: () => void;
    const other = db.write(async () => {
      await db.prepare("SELECT 1").get();
      await new Promise<void>((r) => { releaseOther = r; setTimeout(r, 30_000).unref(); });
    }, { locks: [itemDomain(key(2))] });
    await sleep(100);
    const r = await runOutbox(runners[1]!, now(), { send: async () => ({ ok: false, error: "refused", retry: false }) });
    releaseOther();
    await other;
    assert.equal(r.failed, 1);
    assert.ok(await db.prepare("SELECT id FROM item_events WHERE event_key = ?").get(`effect-failed:${failing}`));
  } finally {
    await t.close();
  }
});
