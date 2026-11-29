// The merge adapter over the item core's queue (src/merge/adapter.ts): a PR with fresh CI merges at once and joins no batch, and the
// stale ones share one batch, whose CI runs once for all of them. GitHub and git are faked (test/world-db.ts).
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { runQueue } from "../src/merge/adapter.ts";
import type { MergeEvent, MergeQueue } from "../src/merge/adapter.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

/** Tracked repo "app" with open green PRs, each queued by next() at its head; the item core switched on unless `on` is false. */
async function setup(numbers: number[], on = true) {
  const w = (current = await (await world()).repo());
  for (const n of numbers) {
    await w.pr(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, 'ci', 'queue:app', ?, ?, 'batch', ?, ?)`).run(n, AUTO_RULE, T0, T0, `sha${n}`, T0, T0);
  }
  if (on) await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  return w;
}

const queueOf = (fresh: number[], stale: number[]): MergeQueue => ({
  repo: "app",
  entries: [...fresh.map((n) => [n, true] as const), ...stale.map((n) => [n, false] as const)].map(([n, isFresh], i) => ({
    item: { repo: "app", number: n }, head: `sha${n}`, approver: null, rank: { redMain: false, weight: 5, startedAt: `2026-01-01T00:0${i}:00Z` }, fresh: isFresh, redMain: null,
  })),
});

const of = <K extends MergeEvent["kind"]>(events: MergeEvent[], kind: K) => events.filter((e): e is Extract<MergeEvent, { kind: K }> => e.kind === kind);

test("fresh merges directly, two stale PRs share one batch", async () => {
  const w = await setup([1, 2, 3]);
  const pass = await runQueue(w.db, queueOf([1], [2, 3]), { id: 1, resumes: 0 }, { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {} });

  assert.deepEqual(w.gh.writesOf("merge").filter((m) => m.number < 900).map((m) => m.number), [1], "only the fresh PR is merged on its own");
  assert.deepEqual(of(pass.events, "merged").map((e) => e.item.number), [1]);
  assert.ok(of(pass.events, "merge-started").some((e) => e.item.number === 1 && e.call.by === "job"), "its merge call is reported started first");

  const joined = of(pass.events, "joined-batch");
  assert.deepEqual(joined.map((e) => e.item.number).sort(), [2, 3], "both stale PRs join a batch, the fresh one none");
  assert.equal(new Set(joined.map((e) => e.batch)).size, 1, "the two stale PRs share one batch");
  assert.ok(pass.batches.some((b) => b.batch === joined[0]!.batch && b.change === "formed"));
});

test("with the item core off nothing merges", async () => {
  const w = await setup([1, 2], false);
  const pass = await runQueue(w.db, queueOf([1], [2]), { id: 1, resumes: 0 }, { merge: w.gh.mergeDeps(), batch: w.gh.batchDeps(), log: () => {} });
  assert.deepEqual(w.gh.writes, [], "nothing reaches GitHub");
  assert.deepEqual(pass, { events: [], batches: [] });
});
