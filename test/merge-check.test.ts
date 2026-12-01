// AutoCraft's own "AutoCraft merge" check (src/merge/check.ts): in a repo whose merge check is on, it goes up as success on the exact
// head right before AutoCraft's merge call, a check that cannot be posted holds the merge for a later try, and GitHub's refusal for
// our own required check is never taken for a rule only a person can satisfy.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { runQueue, type MergeEvent } from "../src/merge/adapter.ts";
import type { MergeDeps } from "../src/merge/index.ts";
import type { ExecResult } from "../src/github/exec.ts";
import { mergeCheckDeniedSince, mergeCheckUnseen } from "../src/data/merge/index.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { installFactsDeps, loadFacts } from "../src/item/facts.ts";
import { next } from "../src/item/next.ts";
import { waitLine } from "../src/item/line.ts";
import { queueMergeCheckEffects, writeMergeCheck } from "../src/merge/check.ts";
import type { EffectRow } from "../src/effects/contract.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); current = null; installFactsDeps({}); });

const HEAD = "c0ffee".padEnd(40, "1");
type Call = { what: "check" | "merge"; args: string[]; body?: { name?: string; head_sha?: string; status?: string; conclusion?: string } };

/** Tracked repo "app" with its merge check on and PR #1 queued for a direct merge at HEAD, the item core on. */
async function setup(): Promise<World> {
  const w = (current = await (await world()).repo());
  installFactsDeps({ freshness: async () => ({ fresh: true }), sensitive: async () => [] });
  await w.pr(1, { head: HEAD });
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = 1").run();
  await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
    VALUES ('app', 1, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, 'direct', ?, ?)`).run(AUTO_RULE, T0, HEAD, T0, HEAD, T0, T0);
  await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
    VALUES ('app', 1, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(HEAD, T0, T0);
  await w.db.prepare("UPDATE item_state SET wait_detail = ? WHERE repo = 'app' AND number = 1").run(JSON.stringify({ head: HEAD, running: 0, total: 1 }));
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('merge_check:app', 'on')").run();
  return w;
}

/** One pass: gh answers the check's writes with `check`, the merge command with `merge` (exit 1 with that text) or merges. */
async function pass(w: World, calls: Call[], check: () => ExecResult, merge: string | null = null): Promise<Extract<MergeEvent, { kind: "refused" }>[]> {
  const events: MergeEvent[] = [];
  const deps: MergeDeps = {
    ...w.gh.mergeDeps(),
    mint: async () => "installation-token",
    exec: async (cmd, args, opts) => {
      assert.equal(cmd, "gh");
      calls.push({ what: "check", args, body: JSON.parse(opts?.input ?? "{}") as Call["body"] });
      return check();
    },
    run: async (_cmd, args) => {
      calls.push({ what: "merge", args });
      return merge === null ? { code: 0, stdout: "app#1 MERGED abc1234", stderr: "" } : { code: 1, stdout: "", stderr: merge };
    },
  };
  await runQueue(w.db, "app", { id: 1, resumes: 0 }, { merge: deps, batch: w.gh.batchDeps(), log: () => {}, apply: async (e) => { events.push(e); } });
  return events.filter((e): e is Extract<MergeEvent, { kind: "refused" }> => e.kind === "refused");
}

const created = (id: number): ExecResult => ({ code: 0, stdout: JSON.stringify({ id }), stderr: "" });

test("the success check goes up on the merged head before the merge call; one GitHub refuses holds the merge and warns once", async () => {
  const w = await setup();
  const denied: Call[] = [];
  const [held] = await pass(w, denied, () => ({ code: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)" }));
  assert.deepEqual(denied.map((c) => c.what), ["check"], "no merge call without the check");
  assert.ok(held?.canClear && held.retryAt, "the merge is tried again later, not asked about");
  assert.ok(await mergeCheckDeniedSince(w.db), "the missing permission is one instance-level mark");

  const calls: Call[] = [];
  const refused = await pass(w, calls, () => created(77));
  assert.deepEqual(refused, []);
  assert.deepEqual(calls.map((c) => c.what), ["check", "merge"], "the check is posted right before the merge call");
  const [check, merge] = calls;
  assert.equal(check!.body?.name, "AutoCraft merge");
  assert.equal(check!.body?.head_sha, HEAD, "on exactly the head being merged");
  assert.equal(check!.body?.conclusion, "success");
  assert.equal(merge!.args[merge!.args.indexOf("--head") + 1], HEAD);
  assert.equal(await mergeCheckDeniedSince(w.db), null, "a write that goes through clears the mark");
});

test("a merge that does not go through after its success check puts the check back in progress on that head", async () => {
  const w = await setup();
  const calls: Call[] = [];
  const [refused] = await pass(w, calls, () => created(90), "safe-merge: HTTP 502: Bad Gateway");
  assert.ok(refused?.canClear, "the refusal clears by itself");
  assert.deepEqual(calls.map((c) => c.what), ["check", "merge", "check"]);
  assert.equal(calls[0]!.body?.conclusion, "success");
  assert.equal(calls[2]!.body?.status, "in_progress", "the success does not stay on a head that did not merge");
  assert.equal(calls[2]!.body?.head_sha, HEAD);
});

test("GitHub's refusal for our own required check is tried again, never asked; another required check still asks", async () => {
  const w = await setup();
  const own = `safe-merge: GraphQL: Repository rule violations found Required status check "AutoCraft merge" is expected. (mergePullRequest)`;
  const [ours] = await pass(w, [], () => created(78), own);
  assert.ok(ours?.canClear && ours.retryAt, "our own check: tried again at a time");

  const other = `safe-merge: GraphQL: Repository rule violations found Required status check "ci / build" is expected. (mergePullRequest)`;
  const [theirs] = await pass(w, [], () => created(79), other);
  assert.equal(theirs?.canClear, false, "a check AutoCraft does not post is a person's to clear");

  // The other check's refusal ended the run of ours; two more in a row are tried again, the third asks.
  for (const id of [80, 81]) {
    const [again] = await pass(w, [], () => created(id), own);
    assert.ok(again?.canClear, "refused for our check again, still tried again");
  }
  assert.deepEqual(await mergeCheckUnseen(w.db), []);
  const [third] = await pass(w, [], () => created(83), own);
  assert.equal(third?.canClear, false, "refused that often in a row at the head, the ruleset does not take our check: a person is asked");
  assert.deepEqual((await mergeCheckUnseen(w.db)).map((u) => u.repo), ["app"], "and the instance warns");
});

test("GitHub's refusal for our own check in a repo whose check is off asks a person and names the setting", async () => {
  const w = await setup();
  await w.db.prepare("DELETE FROM settings WHERE key = 'merge_check:app'").run();
  const calls: Call[] = [];
  const [off] = await pass(w, calls, () => created(82), `safe-merge: GraphQL: Repository rule violations found Required status check "AutoCraft merge" is expected. (mergePullRequest)`);
  assert.deepEqual(calls.map((c) => c.what), ["merge"], "no check is posted while it is off");
  assert.equal(off?.canClear, false);
  assert.match(off?.reason ?? "", /merge-check app on/);
});

test("a queued item's check is in progress at its head, and an item put on hold completes it neutral", async () => {
  const w = await setup();
  const calls: Call[] = [];
  const exec: MergeDeps["exec"] = async (_cmd, args, opts) => { calls.push({ what: "check", args, body: JSON.parse(opts?.input ?? "{}") as Call["body"] }); return created(80); };
  const sendDue = async () => {
    const rows = await w.db.prepare("SELECT id, payload FROM effects WHERE kind = 'merge-check' AND state = 'pending' ORDER BY id").all() as { id: number; payload: string }[];
    for (const r of rows) {
      await writeMergeCheck(w.db, JSON.parse(r.payload), { id: r.id } as EffectRow, { exec, mint: async () => "installation-token" });
      await w.db.prepare("UPDATE effects SET state = 'done' WHERE id = ?").run(r.id);
    }
    return rows.length;
  };
  assert.equal(await queueMergeCheckEffects(w.db, T1), 1);
  await sendDue();
  assert.equal(calls[0]?.body?.status, "in_progress");
  assert.equal(calls[0]?.body?.head_sha, HEAD);
  assert.equal(await queueMergeCheckEffects(w.db, T1), 0, "nothing new to write while nothing changed");

  // Its direct merge held back while a car lands: the check names the wait instead of the item's place in the line.
  await w.db.prepare("UPDATE item_state SET wait_kind = 'item', wait_ref = 'batch:5', wait_detail = ? WHERE repo = 'app' AND number = 1").run(JSON.stringify({ batch: 5, why: "car-landing" }));
  assert.equal(await queueMergeCheckEffects(w.db, T1), 1);
  await sendDue();
  assert.equal(calls[1]?.body?.status, "in_progress");
  assert.match(String((calls[1]?.body as { output?: { title?: string } } | undefined)?.output?.title), /batch 5 to land/);

  await w.db.prepare(`UPDATE item_state SET state = 'parked', parked_kind = 'hold', parked_by = 'mira', parked_at = ?, wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL,
    merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app' AND number = 1`).run(T1);
  assert.equal(await queueMergeCheckEffects(w.db, T1), 1);
  await sendDue();
  const held = calls[2]!;
  assert.ok(held.args.some((a) => a.endsWith("/check-runs/80")), "the run in progress is completed, not left beside a new one");
  assert.equal(held.body?.conclusion, "neutral", "a held item no longer shows as in the queue, and a neutral check is not a pass AutoCraft gave");
});

test("a repo whose merge queue runs dry posts and updates no check", async () => {
  const w = await setup();
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('merge_dry_run:app', 'on')").run();
  const calls: Call[] = [];
  assert.deepEqual(await pass(w, calls, () => created(81)), []);
  assert.deepEqual(calls, [], "neither the check nor the merge is called");
  assert.equal(await queueMergeCheckEffects(w.db, T1), 0, "the queued item's in-progress check is not queued either");
});

/** PRs 2..n queued beside PR #1 in "app", as setup() queues #1. */
async function queueMore(w: World, n: number): Promise<void> {
  for (let i = 2; i <= n; i++) {
    const head = `${i}`.padEnd(40, "a");
    await w.pr(i, { head });
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, wait_detail, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, ?, 'direct', ?, ?)`).run(i, AUTO_RULE, T0, head, T0, JSON.stringify({ head, running: 0, total: 1 }), head, T0, T0);
  }
}

const statementsOf = async (w: World, fn: () => Promise<unknown>): Promise<number> => (await w.db.meter(fn)).stats.statements;

test("a merge check pass does no work per queued PR where no repo has the check on, nor where no row changed since its mark", async () => {
  const counts: { off: number; still: number }[] = [];
  for (const n of [1, 6]) {
    const w = await setup();
    await queueMore(w, n);
    await w.db.prepare("DELETE FROM settings WHERE key = 'merge_check:app'").run();
    let queued = -1;
    const off = await statementsOf(w, async () => { queued = await queueMergeCheckEffects(w.db, T1, { changedSince: T0, items: [] }); });
    assert.equal(queued, 0);
    await w.db.prepare("INSERT INTO settings (key, value) VALUES ('merge_check:app', 'on')").run();
    assert.equal(await queueMergeCheckEffects(w.db, T1), n, "the first pass queues every queued PR's check");
    const still = await statementsOf(w, async () => { queued = await queueMergeCheckEffects(w.db, T1, { changedSince: T1, items: [] }); });
    assert.equal(queued, 0);
    counts.push({ off, still });
    current?.close(); current = null;
  }
  assert.equal(counts[1]!.off, counts[0]!.off, "with the check off everywhere, more queued PRs cost no more reads");
  assert.equal(counts[1]!.still, counts[0]!.still, "with no row changed since the mark, more queued PRs cost no more reads");
});

test("a car whose check cannot be posted is tried again after a growing backoff, and its members' waits name the reason and the time", async () => {
  const w = (current = await (await world()).repo());
  installFactsDeps({ freshness: async () => ({ fresh: false, why: "main moved" }), sensitive: async () => [] });
  for (const n of [2, 3]) {
    await w.pr(n);
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, 'batch', ?, ?)`).run(n, AUTO_RULE, T0, `sha${n}`, T0, `sha${n}`, T0, T0);
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, `sha${n}`, T0, T0);
  }
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('merge_check:app', 'on')").run();
  let clock = Date.parse(T1);
  let posts = 0;
  const base = w.gh.batchDeps();
  const batch: typeof base = {
    ...base, now: () => new Date(clock), writer: { mint: async () => "installation-token" },
    exec: async (cmd, args, opts) => {
      if (cmd === "gh" && args.some((a) => a.includes("/check-runs"))) { posts++; return { code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" }; }
      return await base.exec(cmd, args, opts);
    },
  };
  const deps = { merge: { ...w.gh.mergeDeps(), now: () => new Date(clock) }, batch, log: () => {} };
  await runQueue(w.db, "app", { id: 1, resumes: 0 }, deps);
  const events: MergeEvent[] = [];
  await runQueue(w.db, "app", { id: 2, resumes: 0 }, { ...deps, apply: async (e) => { events.push(e); } });
  assert.equal(posts, 1, "the car that is ready to land posts its check first");
  const first = events.filter((e): e is Extract<MergeEvent, { kind: "refused" }> => e.kind === "refused");
  assert.deepEqual(first.map((e) => e.item.number).sort(), [2, 3], "each member is told why the car did not merge");
  assert.ok(first.every((e) => e.canClear && e.reason.includes("could not be posted") && e.retryAt! > T1 && e.batch !== undefined));
  assert.equal(w.gh.writesOf("merge").length, 0, "no merge call without the check");

  // Within the backoff the car is not tried again; once it passed, the next failure waits longer.
  await runQueue(w.db, "app", { id: 3, resumes: 0 }, deps);
  assert.equal(posts, 1);
  clock = Date.parse(first[0]!.retryAt!);
  const again: MergeEvent[] = [];
  await runQueue(w.db, "app", { id: 4, resumes: 0 }, { ...deps, apply: async (e) => { again.push(e); } });
  assert.equal(posts, 2);
  const second = again.find((e): e is Extract<MergeEvent, { kind: "refused" }> => e.kind === "refused")!;
  assert.ok(Date.parse(second.retryAt!) - clock > Date.parse(first[0]!.retryAt!) - Date.parse(T1), "the second backoff is longer than the first");

  // The member's wait, as next() reads that refusal while it is in that car: the car is tried again at a named time.
  const at = new Date(clock).toISOString();
  await w.db.prepare("UPDATE item_state SET merge_refused = ? WHERE repo = 'app' AND number = 2").run(JSON.stringify({ head: "sha2", at, reason: second.reason, canClear: true, missingToken: false, retryAt: second.retryAt, batch: second.batch }));
  const n = next((await loadFacts(w.db, { repo: "app", number: 2 }, at))!);
  assert.equal(n.type, "merge", "the member stays in the merge queue, in its car");
  const hold = (n as Extract<typeof n, { type: "merge" }>).hold;
  assert.match(waitLine(hold), /tried again at/);
  assert.match(waitLine(hold), /could not be posted/);
});
