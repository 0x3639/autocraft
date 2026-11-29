// The merge rule's freshness reads git, which never runs inside the reducer's transaction: it is read before the step, and an
// answer the step missed is read after its commit, when the item is reduced again. The fake freshness reports a child
// process, which the database layer refuses inside a transaction in tests.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { effect } from "../src/db/effects.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { recheckItem } from "../src/item/reduce.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); installFactsDeps({}); });

/**
 * A green, reviewed PR approved for merge, waiting on CI, with the default branch's head mirrored unless `noMain`; the freshness
 * rule counts its reads.
 */
async function setup(n: number, o: { noMain?: boolean } = {}) {
  const w = (current = await (await world()).repo());
  const reads = { n: 0 };
  installFactsDeps({ freshness: async () => { effect("process"); reads.n++; return { fresh: true }; }, sensitive: async () => [] });
  await w.pr(n);
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
  await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, updated_at)
    VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', ?, ?, ?)`).run(n, AUTO_RULE, T0, `sha${n}`, `head:sha${n}`, T0, T0);
  await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
    VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, `sha${n}`, T0, T0);
  if (!o.noMain) await w.db.prepare("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'green', '[]', '[]', ?, ?, ?, ?)")
    .run(`main${n}`, T0, T0, T0, T0);
  return { w, reads };
}

test("freshness is read before the step, and the step merges on it", async () => {
  const { reads } = await setup(1);
  const r = await recheckItem(current!.db, { repo: "app", number: 1 }, T1, "recheck");
  assert.equal(r.next.type, "merge", r.next.why);
  assert.equal(reads.n, 1);
});

test("an answer the step missed is read after its commit, and the item is reduced again", async () => {
  const { w } = await setup(2);
  const r = await recheckItem(w.db, { repo: "app", number: 2 }, T1, "recheck", { deps: { prefetchFreshness: async () => [] } });
  assert.notEqual(r.next.type, "merge", "the step itself read freshness as unknown");
  const [row] = await w.rows("SELECT merge_head FROM item_state WHERE repo = 'app' AND number = 2") as { merge_head: string | null }[];
  assert.equal(row?.merge_head, "sha2", "the re-check after the read queued the merge");
});

test("without a mirrored default head freshness is still read before the step, and the step merges on it", async () => {
  const { reads } = await setup(3, { noMain: true });
  const r = await recheckItem(current!.db, { repo: "app", number: 3 }, T1, "recheck");
  assert.equal(r.next.type, "merge", r.next.why);
  assert.equal(reads.n, 1);
});
