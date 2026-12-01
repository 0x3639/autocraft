// Carrying a fork's PR (src/item/carry.ts): a push GitHub refuses for good on the author's fork, for work a person started or
// approved, moves that work to a pull request of AutoCraft's own that keeps the author's commits, and closes the carried PR.
import assert from "node:assert/strict";
import { test } from "node:test";
import { itemId, type Facts, type ItemEvent, type ItemKey, type ItemRow } from "../src/item/contract.ts";
import type { RunEnd, Task, TaskSpec } from "../src/task/contract.ts";
import type { Effect, EffectRow } from "../src/effects/contract.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { next } from "../src/item/next.ts";
import { loadFacts, ownEdges, reviewFacts } from "../src/item/facts.ts";
import { writeCarry, type CarryGithub } from "../src/item/carry.ts";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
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

/** A fork PR at HEAD whose only live task is `task`. */
function factsOf(row: ItemRow, task: Task | null): Facts {
  const live = task ? [task] : [];
  return {
    kind: "pr", item: row.item, row, now: T0, question: null,
    live: { pushing: task ? { task, claimed: true } : null, readOnly: [] },
    tries: {}, runner: {}, ownRunners: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: "b".repeat(40), author: "alice", authorActiveAt: null, fork: true, maintainerCanModify: true },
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

    const opened: { head: string; branch: string; body: string }[] = [];
    const closed: { item: ItemKey; text: string }[] = [];
    const sent: ItemEvent[] = [];
    const github: CarryGithub = {
      open: async (_db, c) => { opened.push(c); return { number: 8, url: `https://github.com/org/${REPO}/pull/8` }; },
      mirror: async () => true,
      close: async (_db, item, text) => { closed.push({ item, text }); return "closed"; },
    };
    const row = { id: 1, effect: send, state: "pending", tries: 0, nextAt: T0, createdAt: T0, doneAt: null, error: null, result: null } as EffectRow;
    const out = await writeCarry(db, send, row, {
      github, send: async (_db, ev) => { sent.push(ev); }, applied: async (_db, item, k) => sent.some((e) => itemId(e.item) === itemId(item) && e.key === k), now: () => new Date(T0),
    });
    assert.deepEqual(out, { number: 8, url: `https://github.com/org/${REPO}/pull/8` });
    assert.equal(opened.length, 1);
    assert.equal(opened[0]!.head, HEAD, "the new PR's branch is the author's head, so their commits are its ancestors");
    assert.match(opened[0]!.body, /^Carries #7 by @alice, whose commits it keeps\./);
    assert.match(opened[0]!.body, /Fixes #3/, "the carried PR's description comes along");
    assert.ok(closed.length === 1 && itemId(closed[0]!.item) === itemId(key(7)) && /#8/.test(closed[0]!.text), "the carried PR is closed with a link to the new one");

    // The carrying PR takes the goal, the approval and the queued work.
    const moved = sent[0]!;
    assert.ok(moved.kind === "carried" && itemId(moved.item) === itemId(key(8)));
    const taken = applyIntent(rowOf(8, { state: "idle", acceptedHead: null, seenHead: null }), moved, { facts: null }).row;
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
    const eight = await ensureItemRow(db, key(8), "pr", T0);
    assert.ok(await writeItemRow(db, { ...taken, state: "working", version: eight.version }, eight.version));
    const f = await loadFacts(db, key(8), T0);
    assert.ok(f?.kind === "pr");
    assert.equal(f.github.author, "alice", "ask author, author waits and the author's activity go to the carried PR's author");
  } finally {
    await db.close();
  }
});
