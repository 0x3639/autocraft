import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCommands, seenHeadOf } from "../src/commands/apply.ts";
import { request, type RequestStore } from "../src/commands/request.ts";
import type { Request } from "../src/commands/contract.ts";
import type { Facts, ItemEvent, ItemRow, Part, Question, Reduced, View } from "../src/item/contract.ts";

const ITEM = { repo: "photocraft", number: 12 };
const AT = "2026-11-29T10:00:00.000Z";

const part = (n: number, title: string): Part => ({ n, title, source: "review", blocking: false, state: "listed" });

function rowOf(o: Partial<ItemRow> = {}): ItemRow {
  return {
    item: ITEM, kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, seenHead: null, weight: 5,
    parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], version: 1, updatedAt: AT, ...o,
  };
}

function recommendation(): Question {
  return {
    id: 7, item: ITEM, kind: "recommendation", text: "Fix 1 and 2, then merge?", recommendation: [{ word: "fix", parts: [1, 2] }, { word: "merge", fullReview: false }],
    options: [], cause: { kind: "recommendation", head: "h1", taskId: 3 }, taskId: 3, askedAt: AT, inbox: ["mira"], state: "open",
  };
}

const factsOf = (row: ItemRow, question: Question | null): Facts =>
  ({ item: ITEM, kind: "pr", row, question, live: { pushing: null, readOnly: [] }, github: { head: "h1", author: "dev" } }) as unknown as Facts;

/** A store over one item; the reducer stand-in applies a command or answer the way the reducer does and records the event. */
function world(row: ItemRow, question: Question | null, o: { asked?: Question } = {}) {
  const events: ItemEvent[] = [];
  const notes: string[][] = [];
  let state = { row, question };
  const store: Partial<RequestStore> = {
    enabled: async () => true,
    tracked: async () => new Set(["photocraft"]),
    facts: async () => factsOf(state.row, state.question),
    question: async (_db, id) => (o.asked?.id === id ? o.asked : null),
    questions: async () => (o.asked ? [o.asked] : []),
    quiet: async () => new Set(),
    refusal: async () => null,
    reduce: async (_db, e) => {
      events.push(e);
      if ((e.kind === "command" || e.kind === "answer") && e.commands) {
        const q = e.kind === "answer" ? state.question : null;
        state = { row: applyCommands(state.row, e.commands, e.by, { question: q, head: "h1", seenHead: seenHeadOf(e), live: { pushing: null, readOnly: [] } }).row, question: e.kind === "answer" ? null : state.question };
      }
      return {} as Reduced;
    },
    view: async () => ({}) as View,
    ownRunner: async () => ({ first: "mira", ready: true }),
    talk: async () => ({ state: "own", changes: true }),
    audience: async (_db, _repo, logins) => ({ to: [...logins], refused: [] }),
    note: async (_db, n) => { notes.push([...n.to]); },
  };
  return { store, events, notes, now: () => state };
}

const send = (text: string, w: ReturnType<typeof world>, extra: Partial<Request> = {}) =>
  request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text, via: "github", ...extra }, { store: w.store, readers: false, now: () => AT });

test("merge approves without a full review; review and merge asks for one first", async () => {
  const a = world(rowOf(), null);
  const ra = await send("merge", a);
  assert.equal(ra.kind, "applied");
  assert.equal(a.events[0]!.kind, "command");
  assert.deepEqual([a.now().row.goal, a.now().row.approved?.login, a.now().row.fullReview], ["merge", "mira", false]);

  const b = world(rowOf(), null);
  await send("review and merge", b);
  assert.deepEqual([b.now().row.goal, b.now().row.approved?.login, b.now().row.fullReview], ["merge", "mira", true]);
});

test("fix 1, drop 2, then merge answers the open recommendation as written", async () => {
  const w = world(rowOf({ goal: "review", state: "asking", parts: [part(1, "Seam normals"), part(2, "Export dialog"), part(3, "Lint")] }), recommendation());
  const r = await send("fix 1, drop 2, then merge", w);
  assert.equal(r.kind, "applied");
  const e = w.events[0]!;
  assert.equal(e.kind, "answer");
  assert.equal(e.kind === "answer" && e.questionId, 7);
  const row = w.now().row;
  assert.deepEqual(row.parts.map((p) => p.state), ["planned", "dropped", "listed"]);
  assert.equal(row.parts[1]!.droppedBy, "mira");
  assert.deepEqual([row.goal, row.approved?.login], ["merge", "mira"]);
});

test("an ambiguous answer runs nothing and is kept on the question", async () => {
  const before = rowOf({ goal: "review", state: "asking", parts: [part(1, "Seam normals")] });
  const w = world(before, recommendation());
  const r = await send("maybe merge it?", w);
  assert.equal(r.kind, "ambiguous");
  assert.ok(r.kind === "ambiguous" && r.line.length > 0);
  assert.equal(w.events.length, 1);
  const e = w.events[0]!;
  assert.ok(e.kind === "answer" && e.commands === null);
  assert.deepEqual(w.now().row, before);
});

test("a second answer to an answered question is refused", async () => {
  const answered: Question = { ...recommendation(), state: "answered", answer: { by: { login: "ola", at: AT, via: "discord" }, text: "yes", commands: [{ word: "yes" }] } };
  const w = world(rowOf({ goal: "merge", state: "working", approved: { login: "ola", at: AT, via: "discord" } }), null, { asked: answered });
  const named = await send("yes", w, { questionId: 7 });
  assert.equal(named.kind, "refused");
  assert.equal(named.kind === "refused" && named.code, "already-answered");
  const bare = await send("drop 1", w, { questionId: 7 });
  assert.equal(bare.kind === "refused" && bare.code, "already-answered");
  assert.equal(w.events.length, 0);
});

test("a merge accepts the head the person saw, so a later push is reviewed", async () => {
  const w = world(rowOf(), null);
  await send("merge", w, { head: "h0" } as Partial<Request>);
  assert.equal(seenHeadOf(w.events[0]!), "h0");
  assert.equal(w.now().row.acceptedHead, "h0");
});

test("a yes to the approver's lost access approves in the answerer's name", async () => {
  const lost: Question = {
    id: 9, item: ITEM, kind: "cannot", text: "ola no longer has write access.", recommendation: [{ word: "merge", fullReview: false }], options: [],
    cause: { kind: "cannot", head: "h1", rule: "approver-access" }, taskId: null, askedAt: AT, inbox: ["mira"], state: "open",
  };
  const ola = { login: "ola", at: AT, via: "discord" as const };
  const w = world(rowOf({ goal: "merge", state: "asking", started: ola, approved: ola }), lost);
  await send("yes", w);
  assert.equal(w.now().row.approved?.login, "mira");
});

test("close on several items makes one effect per item", () => {
  const by = { login: "mira", at: AT, via: "dashboard" as const };
  const keys = [12, 13].map((number) =>
    applyCommands(rowOf({ item: { repo: "photocraft", number } }), [{ word: "close" }, { word: "ask-author" }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] }, author: "dev" }).effects.map((e) => e.key));
  assert.equal(new Set(keys.flat()).size, 4);
});

test("a question from the dashboard with no Task Runner of the sender's own is refused at once; commands still run", async () => {
  const offline = (w: ReturnType<typeof world>) => { w.store.ownRunner = async () => ({ first: "mira", ready: false, why: "offline" }); return w; };
  const q = offline(world(rowOf(), null));
  const r = await send("why does the export drop the alpha channel?", q, { via: "dashboard" });
  assert.equal(r.kind, "refused");
  assert.equal(r.kind === "refused" && r.code, "no-runner");
  assert.equal(q.events.length, 0);

  const m = offline(world(rowOf(), null));
  assert.equal((await send("merge", m, { via: "dashboard" })).kind, "applied");

  // On GitHub the question waits on the item for the sender's runner.
  const g = offline(world(rowOf(), null));
  assert.equal((await send("ask why does the export drop the alpha channel?", g)).kind, "applied");
});

test("on the dashboard text the parser cannot read never holds the request: it waits for a busy Task Runner and the reply follows on the item", async () => {
  const w = world(rowOf(), null);
  w.store.talk = async () => ({ state: "busy", ahead: 2, changes: false });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let reading: Promise<void> | undefined;
  const r = await request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text: "get this in", via: "dashboard" }, {
    store: w.store, now: () => AT, later: (p) => { reading = p; },
    readers: { choose: async () => null, translate: async () => { await gate; return { command: "merge", confidence: 0.9 }; }, score: async () => 0.97 },
  });
  assert.equal(r.kind, "waiting");
  assert.deepEqual(w.events.map((e) => e.kind), ["message"]);
  release();
  await reading;
  assert.deepEqual(w.events.map((e) => e.kind), ["message", "command", "reply"]);
  const reply = w.events[2]!;
  assert.equal(reply.kind === "reply" && reply.to, r.kind === "waiting" && r.key);
  assert.equal(w.now().row.goal, "merge");
});

test("with no Task Runner that can read, plain commands run and free text is refused at once; a note to a person runs nothing and needs none", async () => {
  const none = (w: ReturnType<typeof world>) => { w.store.talk = async () => ({ state: "none", changes: false }); return w; };
  const opts = (w: ReturnType<typeof world>) => ({ store: w.store, now: () => AT, readers: { choose: async () => null, translate: async () => null, score: async () => null } });
  const ask = (w: ReturnType<typeof world>, text: string) => request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text, via: "dashboard" }, opts(w));

  const free = none(world(rowOf(), null));
  const r = await ask(free, "get this in");
  assert.equal(r.kind === "refused" && r.code, "no-runner");
  assert.equal(free.events.length, 0);
  assert.equal((await ask(none(world(rowOf(), null)), "merge")).kind, "applied");

  const n = none(world(rowOf(), null));
  const noted = await ask(n, "@lee can you merge this when you are back?");
  assert.equal(noted.kind, "noted");
  assert.deepEqual(n.notes, [["lee"]]);
  assert.deepEqual(n.events.map((e) => e.kind), ["note"]);
  assert.equal(n.now().row.goal, null);
  // A message to the app is no note.
  assert.equal((await request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text: "@autocraftbot merge", via: "dashboard" }, { ...opts(n), slug: "autocraftbot" })).kind, "applied");
});

test("a note goes only to the people who may read the item, and the reply names the others", async () => {
  const w = world(rowOf(), null);
  w.store.audience = async (_db, _repo, logins) => ({ to: logins.filter((l) => l !== "stranger"), refused: logins.filter((l) => l === "stranger") });
  const note = (text: string) => request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text, via: "dashboard" }, { store: w.store, readers: false, now: () => AT });

  const r = await note("@lee @stranger the export is fixed");
  assert.equal(r.kind, "noted");
  assert.deepEqual(w.notes, [["lee"]]);
  assert.ok(r.kind === "noted" && r.line.includes("@stranger"));
  const e = w.events[0]!;
  assert.deepEqual(e.kind === "note" && e.to, ["lee"]);

  const alone = await note("@stranger look at this");
  assert.equal(alone.kind, "refused");
  assert.ok(alone.kind === "refused" && alone.line.includes("@stranger"));
  assert.equal(w.events.length, 1);
});

test("ignore drops a link to a pull request the item waits on, and is refused for one it does not", async () => {
  const a = world(rowOf(), null);
  a.store.facts = async () => ({ ...factsOf(a.now().row, null), links: { waitsOn: [{ item: { repo: "lib", number: 212 }, source: "body", state: "open", pin: null, head: null, atHead: true, repinRan: false }], neededBy: [], neededByPeople: [], depsUnread: false } }) as Facts;
  const r = await send("ignore lib#212", a);
  assert.equal(r.kind, "applied");
  const e = a.events[0]!;
  assert.ok(e.kind === "command" && e.commands.some((c) => c.word === "ignore" && c.target === "lib#212"));
  const other = await send("ignore lib#213", a);
  assert.notEqual(other.kind, "applied", "a pull request the item does not wait on is refused");
  assert.equal(a.events.length, 1);
});
