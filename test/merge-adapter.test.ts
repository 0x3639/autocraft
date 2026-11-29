// The merge adapter over the item core's queue (src/merge/adapter.ts): a PR with fresh CI merges at once and joins no batch, and the
// stale ones share one batch, whose CI runs once for all of them. GitHub and git are faked (test/world-db.ts), and so is the freshness
// rule the reducer reads when a pass's own checks reading is emitted to it.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { runQueue } from "../src/merge/adapter.ts";
import type { MergeEvent, MergeQueue } from "../src/merge/adapter.ts";
import { AUTO_RULE, type FailingTest } from "../src/item/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { CHECK, T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); installFactsDeps({}); });

/**
 * Tracked repo "app" with open green PRs, each queued by next() at its head and holding the facts that keep it there: it targets
 * the default branch, its head is accepted and a final review read it. A pass's own checks reading reaches the reducer, which runs
 * next() again. `fresh`: the PRs whose CI the freshness rule finds fresh, the others stale. The item core is on unless `on` is false.
 */
async function setup(numbers: number[], o: { on?: boolean; fresh?: number[] } = {}) {
  const w = (current = await (await world()).repo());
  const fresh = new Set(o.fresh ?? []);
  installFactsDeps({ freshness: async (_repo, n) => (fresh.has(n) ? { fresh: true } : { fresh: false, why: "main moved" }), sensitive: async () => [] });
  for (const n of numbers) {
    await w.pr(n);
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, ?, ?, ?)`).run(n, AUTO_RULE, T0, `sha${n}`, T0, `sha${n}`, fresh.has(n) ? "direct" : "batch", T0, T0);
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, `sha${n}`, T0, T0);
  }
  if (o.on ?? true) await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  return w;
}

const queueOf = (fresh: number[], stale: number[], redMain: FailingTest[] | null = null): MergeQueue => ({
  repo: "app",
  entries: [...fresh.map((n) => [n, true] as const), ...stale.map((n) => [n, false] as const)].map(([n, isFresh], i) => ({
    item: { repo: "app", number: n }, head: `sha${n}`, approver: null, rank: { redMain: redMain !== null, weight: 5, startedAt: `2026-01-01T00:0${i}:00Z` }, fresh: isFresh, redMain,
  })),
});
const JOB = { id: 1, resumes: 0 };

const of = <K extends MergeEvent["kind"]>(events: MergeEvent[], kind: K) => events.filter((e): e is Extract<MergeEvent, { kind: K }> => e.kind === kind);

test("fresh merges directly, two stale PRs share one batch", async () => {
  const w = await setup([1, 2, 3], { fresh: [1] });
  // Each event as it is applied, with the merge writes made by then.
  const applied: { e: MergeEvent; merges: number }[] = [];
  const apply = async (e: MergeEvent) => { applied.push({ e, merges: w.gh.writesOf("merge").length }); };
  const pass = await runQueue(w.db, queueOf([1], [2, 3]), JOB, { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {}, apply });
  assert.deepEqual(pass.events, [], "with apply every event goes through it");
  const events = applied.map((a) => a.e);

  assert.deepEqual(w.gh.writesOf("merge").filter((m) => m.number < 900).map((m) => m.number), [1], "only the fresh PR is merged on its own");
  assert.deepEqual(of(events, "merged").map((e) => e.item.number), [1]);
  const started = applied.find((a) => a.e.kind === "merge-started" && a.e.item.number === 1 && a.e.call.by === "job");
  assert.equal(started?.merges, 0, "its merge call is applied as started before the merge is made");

  const joined = of(events, "joined-batch");
  assert.deepEqual(joined.map((e) => e.item.number).sort(), [2, 3], "both stale PRs join a batch, the fresh one none");
  assert.equal(new Set(joined.map((e) => e.batch)).size, 1, "the two stale PRs share one batch");
  assert.ok(pass.batches.some((b) => b.batch === joined[0]!.batch && b.change === "formed"));
});

test("with the item core off nothing merges", async () => {
  const w = await setup([1, 2], { on: false, fresh: [1] });
  const pass = await runQueue(w.db, queueOf([1], [2]), JOB, { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {} });
  assert.deepEqual(w.gh.writes, [], "nothing reaches GitHub");
  assert.deepEqual(pass, { events: [], batches: [] });
});


/** The repo's one active batch: its PR and tip. */
const openCar = async (w: World) => (await w.rows("SELECT pr_number, commit_sha, base_sha FROM merge_batches WHERE state = 'open'"))[0] as { pr_number: number; commit_sha: string; base_sha: string };

test("a red-main PR's car whose CI fails only its targets fails, though main fails them too", async () => {
  for (const redMain of [[{ id: "parser::empty", check: CHECK }], null]) {
    const w = await setup([5]);
    const deps = { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {} };
    await runQueue(w.db, queueOf([], [5], redMain), JOB, deps);
    const car = await openCar(w);
    // The car's CI fails the check that fails on the default branch at its base, and the comparison found nothing new.
    w.gh.live(car.pr_number, { ci: "failure" });
    await w.db.prepare(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'red', ?, ?, ?, ?, ?)`)
      .run(car.base_sha, JSON.stringify([{ name: CHECK }]), JSON.stringify([{ name: CHECK, state: "failure" }]), T0, T0, T0);
    // The car's log and main's at its base name the same failing test.
    const keys = JSON.stringify({ [CHECK]: { steps: [{ step: "test", keys: ["test parser::empty"], targets: [], crash: false }], tests: ["parser::empty"], summary: null, bad: null, runId: null } });
    for (const [table, sha] of [["main_ci_failures", car.base_sha], ["pr_head_failures", car.commit_sha]] as const)
      await w.db.prepare(`INSERT INTO ${table} (repo, head_sha, state, keys, reason, read_at) VALUES ('app', ?, 'read', ?, NULL, ?)`).run(sha, keys, T1);
    const pass = await runQueue(w.db, queueOf([], [5], redMain), JOB, deps);
    const failed = of(pass.events, "failed-alone");
    if (redMain) {
      assert.ok(!w.gh.writesOf("merge").some((m) => m.number === car.pr_number), "the red-main car does not merge while its targets fail");
      assert.deepEqual(failed.map((e) => e.item.number), [5], "the red-main PR fails alone, to its CI fix");
      assert.ok(failed[0]!.failing.some((t) => t.check === CHECK), "naming what fails");
    } else assert.deepEqual(failed, [], "another PR's failure only where main fails is main's, not its own");
    w.close();
  }
});

test("a batch whose PR a person closed holds its members instead of rebuilding them", async () => {
  const w = await setup([2, 3]);
  const deps = { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {} };
  await runQueue(w.db, queueOf([], [2, 3]), JOB, deps);
  const car = await openCar(w);
  w.gh.live(car.pr_number, { state: "CLOSED" });
  const pass = await runQueue(w.db, queueOf([], [2, 3]), JOB, deps);

  assert.equal(w.gh.writesOf("pr").length, 1, "no new batch PR is opened for the same members");
  assert.deepEqual(of(pass.events, "joined-batch"), []);
  const refused = of(pass.events, "refused");
  assert.deepEqual(refused.map((e) => e.item.number).sort(), [2, 3]);
  assert.ok(refused.every((e) => !e.canClear && e.reason.includes(`#${car.pr_number}`)), "each asks a person, naming the batch PR");
});
