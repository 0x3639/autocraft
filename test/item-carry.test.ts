// Carrying a fork's PR (src/item/carry.ts): a push GitHub refuses for good on the author's fork, for work a person started or
// approved, moves that work to a pull request of AutoCraft's own that keeps the author's commits, and closes the carried PR.
import assert from "node:assert/strict";
import { test } from "node:test";
import { itemId, type Facts, type ItemEvent, type ItemKey, type ItemRow } from "../src/item/contract.ts";
import type { RunEnd, Task, TaskSpec } from "../src/task/contract.ts";
import type { Effect, EffectRow } from "../src/effects/contract.ts";
import type { Db } from "../src/db/index.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { next } from "../src/item/next.ts";
import { loadFacts, ownEdges, reviewFacts } from "../src/item/facts.ts";
import { writeCarry, type CarryDeps, type CarryGithub } from "../src/item/carry.ts";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { connectDb } from "./helpers/raw-db.ts";

const T0 = "2026-12-01T10:00:00.000Z";
const REPO = "app";
const HEAD = "a".repeat(40);
const key = (n: number): ItemKey => ({ repo: REPO, number: n });
const mira = { login: "mira", at: T0, via: "github" as const };

function rowOf(n: number, patch: Partial<ItemRow> = {}): ItemRow {
  return {
    item: key(n), kind: "pr", state: "working", goal: null, fullReview: false, started: null, approved: null, acceptedHead: HEAD, seenHead: HEAD, weight: 5,
    parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, mergeHeld: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 0, updatedAt: T0, ...patch,
  };
}

/** A fork PR at HEAD whose only live task is `task`, with AutoCraft writing as the GitHub App unless `o` says otherwise. */
function factsOf(row: ItemRow, task: Task | null, o: { app?: boolean; maintainerCanModify?: boolean; ownHead?: boolean } = {}): Facts {
  const live = task ? [task] : [];
  return {
    kind: "pr", item: row.item, row, now: T0, question: null, app: o.app ?? true,
    live: { pushing: task ? { task, claimed: true } : null, readOnly: [] },
    tries: {}, runner: {}, ownRunners: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: {
      state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: "b".repeat(40), author: "alice", authorActiveAt: null, fork: true,
      maintainerCanModify: o.maintainerCanModify ?? true, ownHead: o.ownHead ?? false,
    },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    review: reviewFacts(row, HEAD, live, ownEdges([], live)),
    merge: { batch: null, behind: null, held: null, mergeable: "conflicting", inFlight: null, refused: null, approverCanWrite: true, approverToken: true, humanRule: null, failedAlone: null },
  } as unknown as Facts;
}

const reply = { via: "github" as const };
/** A person's `update`, and the rework they asked after it. */
const update: Task = {
  id: 1, item: key(7), kind: "conflict", scope: null, pushes: true, instruction: null, trigger: { update: "u1", replyTo: reply }, requestedBy: mira, headAtStart: HEAD,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
} as Task;
const rework: TaskSpec = { item: key(7), kind: "do", scope: "push", pushes: true, instruction: "rework it", trigger: { afterUpdate: "u1", replyTo: reply }, requestedBy: mira, headAtStart: HEAD };
const refused: RunEnd = {
  end: "outcome", outcome: "nothing-to-do",
  result: { summary: "Nothing was pushed", landing: { why: "fork-workflows", detail: "merging main brings in CI workflow changes (.github/workflows/ci.yml), which GitHub lets no app push to a fork" } },
};
const ended: ItemEvent = { item: key(7), at: T0, kind: "run-ended", taskId: 1, runId: 2 };

/** The carry writer's GitHub and event sink, recording what it did; events for another item are applied to that item's row. */
function writer(db: Db, o: { live?: string | null; changes?: string[]; open?: { number: number; head: string }[]; closeMoved?: boolean } = {}) {
  const pushed: string[] = [];
  const opened: { head: string; body: string }[] = [];
  const closed: { item: ItemKey; head: string; text: string }[] = [];
  const sent: ItemEvent[] = [];
  const url = (n: number) => `https://github.com/org/${REPO}/pull/${n}`;
  const github: CarryGithub = {
    liveHead: async () => (o.live === undefined ? HEAD : o.live),
    authorChanges: async () => o.changes ?? ["src/ruler.ts"],
    openOn: async () => (o.open ?? []).map((p) => ({ pr: { number: p.number, url: url(p.number) }, head: p.head })),
    push: async (_db, c) => { pushed.push(c.head); },
    open: async (_db, c) => { opened.push(c); return { number: 8, url: url(8) }; },
    mirror: async () => true,
    close: async (_db, item, head, text) => {
      if (o.closeMoved) return { moved: "the head moved" };
      closed.push({ item, head, text });
      return "closed";
    },
  };
  const deps: CarryDeps = {
    github,
    send: async (_db, ev) => {
      sent.push(ev);
      if (ev.kind !== "carried") return;
      const row = await ensureItemRow(db, ev.item, "pr", T0);
      // The step's state is next()'s; a started row is working for the check constraints.
      const taken = applyIntent(row, ev, { facts: null }).row;
      assert.ok(await writeItemRow(db, { ...taken, state: taken.goal ? "working" : taken.state }, row.version));
    },
    applied: async (_db, item, k) => sent.some((e) => itemId(e.item) === itemId(item) && e.key === k),
    now: () => new Date(T0),
  };
  return { deps, pushed, opened, closed, sent };
}

const effectRow = (e: Effect): EffectRow => ({ id: 1, effect: e, state: "pending", tries: 0, nextAt: T0, createdAt: T0, doneAt: null, error: null, result: null } as EffectRow);

/** A database with fork PR 7 at HEAD in the mirror and `row` as its item row. */
async function withPr(row: ItemRow, run: (db: Db) => Promise<void>): Promise<void> {
  const db = await connectDb(":memory:");
  try {
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.items").values({
      repo: REPO, number: 7, kind: "pr", state: "OPEN", title: "Add a ruler", body: "Fixes #3", author: "alice", labels: "[]", assignees: "[]",
      head_ref: "ruler", head_oid: HEAD, head_repo: `alice/${REPO}`, base_ref: "main", maintainer_can_modify: 1,
    }));
    const base = await ensureItemRow(db, key(7), "pr", T0);
    assert.ok(await writeItemRow(db, { ...row, version: base.version }, base.version));
    await run(db);
  } finally {
    await db.close();
  }
}

/** The carry next() sends for `row`, or null when it sends none. */
function carrySend(row: ItemRow): Extract<Effect, { kind: "carry-pr" }> | null {
  const n = next(factsOf(row, null));
  return n.type === "wait" ? n.effects.find((e): e is Extract<Effect, { kind: "carry-pr" }> => e.kind === "carry-pr") ?? null : null;
}

/** PR 7 approved by a person at HEAD and carried there after its update was refused. */
function carriedRow(): ItemRow {
  const approved = rowOf(7, { goal: "merge", started: mira, approved: mira, requests: [rework] });
  const row = applyIntent(approved, ended, { facts: factsOf(approved, update), task: update, end: refused }).row;
  assert.ok(row.carry);
  return row;
}

test("a requested update a fork refuses for good carries an approved PR to one of AutoCraft's own; an unstarted PR is not carried", async () => {
  // Nobody started or approved the PR: the update's refusal is answered on it, and nothing is carried.
  const unstarted = rowOf(7, { requests: [rework] });
  const stays = applyIntent(unstarted, ended, { facts: factsOf(unstarted, update), task: update, end: refused });
  assert.equal(stays.row.carry, null, "an unstarted PR is not carried");
  assert.ok(stays.effects.some((e) => e.kind === "comment" && /not merged/.test(e.body)), "the refusal is answered on the PR");

  const approved = rowOf(7, { goal: "merge", started: mira, approved: mira, requests: [rework] });
  const carried = applyIntent(approved, ended, { facts: factsOf(approved, update), task: update, end: refused });
  assert.equal(carried.row.carry?.head, HEAD, "the approved PR is carried at the refused head");
  assert.deepEqual(carried.row.requests.map((s) => s.kind), ["conflict", "do"], "the refused update goes first, the rework after it");

  // next() sends the carry and names the wait.
  const n = next(factsOf(carried.row, null));
  assert.ok(n.type === "wait" && n.wait.kind === "github" && n.wait.detail.what === "carry");
  const send = n.effects.find((e): e is Extract<Effect, { kind: "carry-pr" }> => e.kind === "carry-pr");
  assert.ok(send && send.head === HEAD && !send.branch.includes("alice"), "one carry of the refused head, on a branch that names no person");

  // The writer opens the PR from the author's head unchanged, moves the work and closes the carried PR.
  const db = await connectDb(":memory:");
  try {
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.items").values({
      repo: REPO, number: 7, kind: "pr", state: "OPEN", title: "Add a ruler", body: "Fixes #3", author: "alice", labels: "[]", assignees: "[]",
      head_ref: "ruler", head_oid: HEAD, head_repo: `alice/${REPO}`, base_ref: "main", maintainer_can_modify: 1,
    }));
    const base = await ensureItemRow(db, key(7), "pr", T0);
    assert.ok(await writeItemRow(db, { ...carried.row, version: base.version }, base.version));

    const w = writer(db);
    const out = await writeCarry(db, send, effectRow(send), w.deps);
    assert.deepEqual(out, { number: 8, url: `https://github.com/org/${REPO}/pull/8` });
    assert.deepEqual(w.pushed, [HEAD], "the new PR's branch is the author's head, so their commits are its ancestors");
    assert.equal(w.opened.length, 1);
    assert.match(w.opened[0]!.body, /^Carries #7 by @alice, whose commits it keeps\./);
    assert.match(w.opened[0]!.body, /Fixes #3/, "the carried PR's description comes along");
    assert.ok(w.closed.length === 1 && w.closed[0]!.head === HEAD && /#8/.test(w.closed[0]!.text), "the carried PR is closed at its carried head with a link to the new one");

    // The carrying PR takes the goal, the approval and the queued work.
    const taken = (await loadItemRow(db, key(8)))!;
    assert.equal(taken.goal, "merge");
    assert.equal(taken.approved?.login, "mira");
    assert.deepEqual(taken.requests.map((s) => [itemId(s.item), s.kind, s.trigger.update ?? s.trigger.afterUpdate]), [[itemId(key(8)), "conflict", "u1"], [itemId(key(8)), "do", "u1"]],
      "the update runs there first, and the rework waits for its merge");

    // On the carrying PR, whose GitHub author is AutoCraft, the author AutoCraft asks and waits for is the carried PR's.
    await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)").run(REPO, T0);
    await db.prepare("INSERT INTO repos (name, owner, default_branch) VALUES (?, 'org', 'main')").run(REPO);
    await q.run(q.k.insertInto("main.items").values({
      repo: REPO, number: 8, kind: "pr", state: "OPEN", title: "Add a ruler", body: "Carries #7", author: "app/autocraft", labels: "[]", assignees: "[]",
      head_ref: "autocraft/carry-7", head_oid: HEAD, head_repo: `org/${REPO}`, base_ref: "main", maintainer_can_modify: 1,
    }));
    assert.ok(await writeItemRow(db, taken, taken.version));
    const f = await loadFacts(db, key(8), T0);
    assert.ok(f?.kind === "pr");
    assert.equal(f.github.author, "alice", "ask author, author waits and the author's activity go to the carried PR's author");
  } finally {
    await db.close();
  }
});

test("no carry without a lasting refusal of a head a person accepted, on a fork PR AutoCraft did not open", () => {
  const approved = rowOf(7, { goal: "merge", started: mira, approved: mira, requests: [rework] });
  const end = (r: ItemRow, f: Facts, e: RunEnd = refused, task: Task = update) => applyIntent(r, ended, { facts: f, task, end: e });

  // A person approved at another head: the author's commits since were accepted by no person.
  const unseen = { ...approved, seenHead: "c".repeat(40) };
  const other = end(unseen, factsOf(unseen, update));
  assert.equal(other.row.carry, null, "a head no person accepted is not carried");
  assert.ok(other.effects.some((e) => e.kind === "comment" && /A person must push this/.test(e.body)), "the refusal says a person must push it");

  // A workflow refusal lasts only while AutoCraft writes as the GitHub App.
  assert.equal(end(approved, factsOf(approved, update, { app: false })).row.carry, null, "the legacy identity's workflow refusal is not carried");

  // A refused push on a fork that allows edits by maintainers (a rate limit, an expired token) is asked as before.
  const push: Task = { ...update, kind: "do", trigger: { replyTo: reply } } as Task;
  const deniedEnd: RunEnd = { end: "outcome", outcome: "failed", why: "Nothing was pushed", cannot: { rule: "cannot-push", detail: "GitHub refused the push (403)" } };
  const asked = end(approved, factsOf(approved, push), deniedEnd, push);
  assert.equal(asked.row.carry, null, "a fork that allows edits is not carried");
  assert.equal(asked.asks[0]?.kind, "cannot", "the refusal is asked");
  assert.ok(end(approved, factsOf(approved, push, { maintainerCanModify: false }), deniedEnd, push).row.carry, "a fork that allows no edits is carried");

  // A PR on the pipeline account's fork, or one that carries another, is never carried.
  assert.equal(end(approved, factsOf(approved, update, { ownHead: true })).row.carry, null, "AutoCraft's own fork PR is not carried");
  const carrying = { ...approved, carriedFrom: { item: key(5), author: "alice" } };
  assert.equal(end(carrying, factsOf(carrying, update)).row.carry, null, "a carrying PR is not carried again");
});

test("a hold stops a carry, and a carry the writer refuses ends with the refusal answered and no wait left", async () => {
  const row = carriedRow();
  const by = { login: "mira", at: T0, via: "github" as const };
  const held = applyIntent(row, { item: key(7), at: T0, key: "comment:h1", kind: "command", by, commands: [{ word: "hold" }], text: "hold" }, { facts: factsOf(row, null) }).row;
  assert.equal(held.carry, null, "the hold clears the carry");
  assert.equal(carrySend(held), null, "a held PR sends no carry");
  assert.equal(carrySend({ ...row, parked: { kind: "hold", by: "mira", at: T0 } }), null, "nor does a parked one that still has its carry");

  // The writer of a carry sent before the hold ends it rather than opening anything.
  const send = carrySend(row)!;
  await withPr({ ...row, state: "parked", parked: { kind: "hold", by: "mira", at: T0 } }, async (db) => {
    const w = writer(db);
    const out = await writeCarry(db, send, effectRow(send), w.deps);
    assert.ok("skipped" in out && w.sent.some((e) => e.kind === "carry-ended"), "the carry ends");
    assert.equal(w.pushed.length + w.opened.length + w.closed.length, 0, "nothing is written on GitHub");
  });

  const refusals: { why: RegExp; o: Parameters<typeof writer>[1] }[] = [
    { why: /\.github\/workflows\/ci\.yml/, o: { changes: ["src/ruler.ts", ".github/workflows/ci.yml"] } },
    { why: /open pull request at another head \(#9\)/, o: { open: [{ number: 9, head: "d".repeat(40) }] } },
  ];
  for (const { why, o } of refusals) {
    await withPr(row, async (db) => {
      const w = writer(db, o);
      assert.ok("skipped" in (await writeCarry(db, send, effectRow(send), w.deps)));
      assert.equal(w.pushed.length + w.opened.length + w.closed.length, 0, "nothing is pushed, opened or closed");
      const ev = w.sent.find((e): e is Extract<ItemEvent, { kind: "carry-ended" }> => e.kind === "carry-ended");
      assert.ok(ev && why.test(ev.why), `the carry ends: ${ev?.why}`);
      // The carried PR answers the refused update as without a carry, and waits on nothing.
      const after = applyIntent(row, ev, { facts: factsOf(row, null) });
      assert.equal(after.row.carry?.off, ev.why, "the carry stays ended at its head");
      assert.deepEqual(after.row.requests, [], "the update put back for the carrying PR and the work after it are gone");
      assert.ok(after.effects.some((e) => e.kind === "comment" && /A person must push this/.test(e.body) && /not carried/.test(e.body)), "the refusal is answered with why it was not carried");
      const n2 = next(factsOf(after.row, null));
      assert.ok(!(n2.type === "wait" && n2.wait.kind === "github" && n2.wait.detail.what === "carry") && carrySend(after.row) === null, "no carry wait is left");
      assert.equal(applyIntent(after.row, ended, { facts: factsOf(after.row, update), task: update, end: refused }).row.carry?.off, ev.why, "the same head is not carried again");
    });
  }

  // The head moves before the carried PR is closed: it stays open, and the push's own event ends the carry.
  await withPr(row, async (db) => {
    const w = writer(db, { closeMoved: true });
    const out = await writeCarry(db, send, effectRow(send), w.deps);
    assert.ok("skipped" in out && w.closed.length === 0, "the carried PR is not closed");
    assert.ok(!w.sent.some((e) => e.kind === "carry-ended"));
    const moved = applyIntent(row, { item: key(7), at: T0, kind: "head-moved", head: "e".repeat(40), own: false, pusher: "alice" }, { facts: factsOf(row, null) });
    assert.equal(moved.row.carry, null);
  });
});
