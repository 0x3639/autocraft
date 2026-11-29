// The reducer (design 2.6): an event applied twice changes nothing, and a re-check key re-runs exactly the items waiting on
// it. The reducer runs in a real write transaction over an in-memory store passed through its seams.
import assert from "node:assert/strict";
import { test } from "node:test";
import { itemId } from "../src/item/contract.ts";
import type { Facts, ItemEvent, ItemKey, ItemRow, Next, Question, Wait } from "../src/item/contract.ts";
import type { Task, TaskRun, TaskSpec } from "../src/task/contract.ts";
import type { Effect } from "../src/effects/contract.ts";
import { reduce, reduceItem, type ReduceDeps } from "../src/item/reduce.ts";
import { testDb } from "./test-db.ts";

const T0 = "2026-11-29T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const REPO = "org/app";
const key = (n: number): ItemKey => ({ repo: REPO, number: n });
const runnerWait = (login: string): Wait => ({ kind: "runner", ref: `login:${login}`, since: T0, detail: { task: "fix" } });

function rowOf(n: number, patch: Partial<ItemRow> = {}): ItemRow {
  return {
    item: key(n), kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, weight: 5,
    parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, version: 0, updatedAt: T0, ...patch,
  };
}

/** An in-memory store behind the reducer's seams, with a next() the test sets. */
function world(rows: ItemRow[], decide: (f: Facts) => Next) {
  const s = {
    rows: new Map(rows.map((r) => [itemId(r.item), structuredClone(r)])),
    tasks: new Map<number, Task>(),
    runs: new Map<number, TaskRun>(),
    lines: [] as { item: string; key: string | null; line: string }[],
    effects: [] as Effect[],
    nextCalls: [] as string[],
    commandCalls: 0,
    decide,
  };
  let ids = 0;
  const liveOf = (item: ItemKey) => [...s.tasks.values()].filter((t) => itemId(t.item) === itemId(item) && (t.state === "queued" || t.state === "running"));
  const deps: Partial<ReduceDeps> = {
    lockItemRow: async (_db, item) => structuredClone(s.rows.get(itemId(item)) ?? null),
    ensureItemRow: async (_db, item, kind) => { const r = rowOf(item.number, { item, kind }); s.rows.set(itemId(item), r); return r; },
    writeItemRow: async (_db, row, version) => {
      const cur = s.rows.get(itemId(row.item));
      if (!cur || cur.version !== version) return false;
      s.rows.set(itemId(row.item), structuredClone({ ...row, version: version + 1 }));
      return true;
    },
    itemsWaitingOn: async (_db, keys) => [...s.rows.values()].filter((r) => r.state === "waiting" && keys.some((k) => k.kind === r.wait?.kind && k.ref === r.wait?.ref)).map((r) => r.item),
    waitsDue: async () => [],
    eventApplied: async (_db, item, k) => s.lines.some((l) => l.item === itemId(item) && l.key === k),
    insertEventLine: async (_db, line, k) => {
      if (k && s.lines.some((l) => l.item === itemId(line.item) && l.key === k)) return null;
      s.lines.push({ item: itemId(line.item), key: k, line: line.line });
      return s.lines.length;
    },
    insertTask: async (_db, spec: TaskSpec, createdAt) => {
      const t: Task = { ...spec, id: ++ids, state: "queued", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt, endedAt: null };
      s.tasks.set(t.id, t);
      return structuredClone(t);
    },
    loadTask: async (_db, id) => structuredClone(s.tasks.get(id) ?? null),
    loadRun: async (_db, id) => structuredClone(s.runs.get(id) ?? null),
    moveTask: async (_db, id, from, patch) => {
      const t = s.tasks.get(id);
      if (!t || !from.includes(t.state)) return false;
      const { at: when, ...rest } = patch;
      Object.assign(t, rest, patch.state === "done" || patch.state === "cancelled" ? { endedAt: when } : {});
      return true;
    },
    insertRun: async (_db, run) => { const r: TaskRun = { ...run, id: ++ids, endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null }; s.runs.set(r.id, r); return r; },
    itemKindOf: async () => "pr",
    loadFacts: async (_db, item, now) => {
      const row = s.rows.get(itemId(item));
      if (!row) return null;
      const live = liveOf(item);
      const pushing = live.find((t) => t.pushes);
      return {
        kind: "pr", item, row: structuredClone(row), now, question: null,
        live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })) },
        tries: {}, runner: {}, ownRunners: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
        github: { state: "open", draft: false, head: "h1", base: "main", defaultBranch: "main", author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
        redMain: null,
        merge: { batch: null, behind: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, approverToken: true, humanRule: null },
      } as unknown as Facts;
    },
    next: (f) => { s.nextCalls.push(itemId(f.item)); return s.decide(f); },
    applyCommands: (row, commands, by) => {
      s.commandCalls++;
      const merge = commands.some((c) => c.word === "merge");
      return { row: merge ? { ...row, goal: "merge", approved: by, started: by } : row, tasks: [], effects: [], cancel: [], queuedBehind: null, line: merge ? "approved for merge" : "nothing" };
    },
    retryRule: (tries, end) => end.end === "outcome" && tries.work + 1 >= 2 ? { type: "failed-twice", tries: tries.work + 1, why: "it failed" } : { type: "retry-now", try: tries.work + 2, note: "again" },
    ask: async (_db, item, a, when) => ({ id: 1, item, kind: a.kind, text: a.text, recommendation: a.recommendation, options: [], cause: a.cause, taskId: null, askedAt: when, inbox: [], state: "open" }) as Question,
    withdraw: async () => {},
    answer: async () => null,
    enqueue: async (_db, effects) => { s.effects.push(...effects); return effects.map(() => 0); },
    followUpEffects: async () => [],
    postMergeReviewDue: async () => false,
    onMainCi: async () => {},
    emit: async () => {},
  };
  return { s, deps };
}

/** The slice of next() these tests walk: no goal is idle; a claimed pushing task is working; else the fix waits on mira's runner. */
function decide(f: Facts): Next {
  if (!f.row.goal) return { type: "done", state: "idle", why: "no goal" };
  const p = f.live.pushing;
  if (p?.claimed) return { type: "done", state: "working", why: "fix runs" };
  const spec: TaskSpec = { item: f.item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: "h1", ...(p ? { taskId: p.task.id } : {}) };
  return { type: "start-task", task: spec, hold: runnerWait("mira"), why: "a part is planned" };
}

test("an event applied twice changes nothing", async () => {
  const db = await testDb();
  try {
    const { s, deps } = world([rowOf(1)], decide);
    const command: ItemEvent = { item: key(1), at: at(1), key: "comment:c1", kind: "command", by: { login: "mira", at: at(1), via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" };

    const first = await reduceItem(db, command, deps);
    assert.equal(first.after, "waiting");
    assert.ok(first.changed);
    const afterFirst = structuredClone({ row: s.rows.get(itemId(key(1))), tasks: [...s.tasks.values()], lines: s.lines.length });

    const again = await reduceItem(db, { ...command, at: at(2) }, deps);
    assert.equal(again.changed, false);
    assert.deepEqual({ row: s.rows.get(itemId(key(1))), tasks: [...s.tasks.values()], lines: s.lines.length }, afterFirst);
    assert.equal(s.commandCalls, 1, "the command's intent was applied once");

    // A run's end counts one try however often it arrives.
    const task = [...s.tasks.values()][0]!;
    task.state = "running";
    s.runs.set(99, { id: 99, taskId: task.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(3), endedAt: at(4), end: { end: "outcome", outcome: "failed", why: "the gate refused" }, gate: [], turns: 1, cost: 0, transcript: null });
    const ended: ItemEvent = { item: key(1), at: at(4), kind: "run-ended", taskId: task.id, runId: 99 };
    await reduceItem(db, ended, deps);
    const tries = s.tasks.get(task.id)!.tries;
    assert.equal(s.tasks.get(task.id)!.state, "queued", "a first work failure starts the next try");
    const version = s.rows.get(itemId(key(1)))!.version;
    const second = await reduceItem(db, { ...ended, at: at(5) }, deps);
    assert.equal(second.changed, false);
    assert.equal(s.tasks.get(task.id)!.tries, tries);
    assert.equal(s.rows.get(itemId(key(1)))!.version, version);

    // A re-check with nothing new writes nothing.
    const lines = s.lines.length;
    await reduce(db, { kind: "runner-changed", login: "mira", at: at(6), keys: [{ kind: "runner", ref: "login:mira" }] }, { deps });
    assert.equal(s.lines.length, lines);
    assert.equal(s.rows.get(itemId(key(1)))!.version, version);
  } finally {
    await db.close();
  }
});

test("a re-check key re-runs exactly the items waiting on it", async () => {
  const db = await testDb();
  try {
    const waiting = (n: number, login: string) => rowOf(n, { state: "waiting", goal: "merge", wait: runnerWait(login) });
    const podWait: Wait = { kind: "pod", ref: `workspace:${REPO}`, since: at(5), detail: { pool: "workspace" } };
    const { s, deps } = world([waiting(1, "mira"), waiting(2, "mira"), waiting(3, "zoe"), rowOf(4)], (f) => ({ type: "wait", wait: podWait, effects: [], why: "a workspace pod" }));

    const out = await reduce(db, { kind: "runner-changed", login: "mira", at: at(5), keys: [{ kind: "runner", ref: "login:mira" }] }, { deps });

    assert.deepEqual(s.nextCalls.sort(), [itemId(key(1)), itemId(key(2))]);
    assert.deepEqual(out.map((r) => itemId(r.item)).sort(), [itemId(key(1)), itemId(key(2))]);
    for (const n of [1, 2]) assert.equal(s.rows.get(itemId(key(n)))!.wait?.kind, "pod", "a re-checked item takes its new wait");
    assert.equal(s.rows.get(itemId(key(3)))!.version, 0, "an item waiting on another key is untouched");
    assert.equal(s.rows.get(itemId(key(4)))!.version, 0);
    assert.equal(s.lines.filter((l) => l.item === itemId(key(1))).length, 1, "the changed wait writes one history line");
  } finally {
    await db.close();
  }
});
