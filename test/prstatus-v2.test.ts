import assert from "node:assert/strict";
import { test } from "node:test";
import type { View } from "../src/item/contract.ts";
import { MARKER, QUEUE_EXACT, statusText } from "../src/prstatus/status.ts";

const base: View = {
  item: { repo: "r", number: 7 }, kind: "pr", state: "waiting", label: "Waiting", line: "Waiting for CI.", delayed: false, goal: "merge", fullReview: false,
  weight: 5, people: { startedBy: "ann", approvedBy: "ann", heldBy: null, answeredBy: null }, question: null, parts: [], task: null, queue: null, link: null, history: [],
};
const o = { slug: "bot", base: null };

test("a place past the exact range does not change the comment, a place inside it does", () => {
  const at = (place: number): string => statusText({ ...base, queue: { place, of: 99, batch: null } }, o).line;
  assert.equal(at(QUEUE_EXACT + 1), at(QUEUE_EXACT + 40));
  assert.notEqual(at(1), at(2));
});

test("an open question shows what a yes runs and how to answer", () => {
  const v: View = { ...base, state: "asking", label: "Needs answer", question: { id: 1, kind: "recommendation", text: "Merge?", yesRuns: [{ word: "merge", fullReview: false }], yesLine: "merge", options: [] } };
  const s = statusText(v, o);
  assert.match(s.body, /@bot yes/);
  assert.ok(s.body.endsWith(MARKER));
  assert.ok(!s.line.includes(MARKER));
});
