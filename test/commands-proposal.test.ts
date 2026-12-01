// An unclear message whose reading the router can only propose (design 5.5), on a real database: the reading becomes the item's
// open question in the sender's inbox, a plain yes runs exactly its plan, and a newer message from the sender withdraws it.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { request, type RequestStore } from "../src/commands/request.ts";
import type { ReadDeps } from "../src/commands/read.ts";
import { loadItemRow, openQuestion, questionsOf } from "../src/data/item/index.ts";
import { coreOn, coreRows } from "./helpers/core.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const SENT = new Date(Date.parse(T0) + 60 * 60_000).toISOString();

/** Jev gives no choice and scores Haiku's review plan under the bar: a reading that runs nothing. */
const unsure: ReadDeps = {
  choose: async () => null,
  translate: async () => ({ plan: { kind: "skills", skills: [{ skill: "review" }], weight: null }, confidence: 0.6 }),
  score: async () => 0.5,
};
/** Neither reader reads anything. */
const blank: ReadDeps = { choose: async () => null, translate: async () => null, score: async () => null };

test("an unclear message proposes its reading as the item's question: yes runs it, and the sender's next message withdraws it", async () => {
  const w = (current = await (await (await world()).repo()).acting("op"));
  await w.pr(1);
  await w.pr(2);
  await coreOn(w.db);
  await coreRows(w.db);
  const store: Partial<RequestStore> = { refusal: async () => null };
  const send = (number: number, text: string, readers: ReadDeps) =>
    request(w.db, { actor: { login: "op", githubId: null }, on: { repo: "app", number }, items: [], text, via: "github" }, { readers, store, now: () => SENT });

  const r = await send(1, "maybe give this one a once-over when you can?", unsure);
  assert.equal(r.kind, "ambiguous");
  const q = await openQuestion(w.db, { repo: "app", number: 1 });
  assert.ok(q, "the reading is the item's open question");
  assert.deepEqual(q.recommendation, [{ word: "review" }]);
  assert.ok(q.inbox.includes("op"), "in the sender's inbox");
  assert.equal(r.kind === "ambiguous" && r.line, q.text, "the reply is the question's text");
  assert.match(q.text, /reply yes/);

  const yes = await send(1, "yes", blank);
  assert.equal(yes.kind, "applied");
  assert.equal((await loadItemRow(w.db, { repo: "app", number: 1 }))?.goal, "review", "the yes ran the proposed review");
  assert.equal((await questionsOf(w.db, { repo: "app", number: 1 })).at(-1)?.state, "answered");

  await send(2, "maybe give this one a once-over when you can?", unsure);
  assert.ok(await openQuestion(w.db, { repo: "app", number: 2 }));
  const again = await send(2, "hmm, not sure about that", blank);
  assert.equal(again.kind, "ambiguous");
  const gone = (await questionsOf(w.db, { repo: "app", number: 2 })).at(-1);
  assert.equal(gone?.state, "withdrawn");
  assert.match(gone?.withdrawn?.why ?? "", /newer message from op/);
  assert.equal((await loadItemRow(w.db, { repo: "app", number: 2 }))?.goal, null, "nothing ran");
});
