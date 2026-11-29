// The delta review (design 3.3): the commits after the accepted head are judged on what they changed in the PR's own diff; a
// small fix is accepted and the accepted head moves to it, unrelated work asks the maintainer (author-work) and keeps the head.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ItemEvent, ItemKey, ItemRow } from "../src/item/contract.ts";
import type { RunEnd, SessionInput, SessionReport, Task } from "../src/task/contract.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { reviewKind } from "../src/task/kinds/review.ts";
import { DELTA_PATH } from "../src/task/review/prompts.ts";
import type { Db } from "../src/db/index.ts";

const T0 = "2026-11-29T10:00:00.000Z";
const item: ItemKey = { repo: "org/app", number: 7 };
const FROM = "a".repeat(40), TO = "b".repeat(40);

const row: ItemRow = {
  item, kind: "pr", state: "working", goal: "merge", fullReview: false, started: null, approved: { login: "mira", at: T0, via: "github" },
  acceptedHead: FROM, seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null,
  triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, version: 0, updatedAt: T0,
};
const task: Task = {
  id: 1, item, kind: "review", scope: "delta", pushes: false, instruction: null, trigger: { from: FROM }, requestedBy: null, headAtStart: TO,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: 3, createdAt: T0, endedAt: null,
};

const fileDiff = (path: string, line: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,2 @@\n fn a() {}\n+${line}\n`;
const featureDiff = fileDiff("src/lib.rs", "fn feature() {}");

const ended = (end: RunEnd) => applyIntent(row, { item, at: T0, kind: "run-ended", taskId: 1, runId: 9 } as ItemEvent, { facts: null, task, end });

test("a delta review reads only what the new commits changed, accepts a small fix and asks on unrelated work", async () => {
  // What the PR's own diff was at the accepted head, and what it is after a one-line fix.
  const ctx = await reviewKind.context({} as Db, task, {
    baseRef: async () => "main",
    merged: async () => ({ ok: false, tooLarge: false, error: "unused" }),
    ownDiffs: async () => ({ ok: true, before: featureDiff, after: featureDiff + fileDiff("src/bound.rs", "fn fixed_bound() {}") }),
  });
  const delta = ctx.files.find((f) => f.path === DELTA_PATH)?.text ?? "";
  assert.match(delta, /fixed_bound/);
  assert.doesNotMatch(delta, /\+fn feature/, "the change accepted before is not judged again");
  const input: SessionInput & { context: typeof ctx } = {
    task, item: { title: "Add feature", body: "", comments: [] }, diff: "", ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: ctx,
  };
  const prompt = reviewKind.prompt(input);
  assert.ok(prompt.includes(DELTA_PATH) && prompt.includes(FROM.slice(0, 8)), "the prompt points at the delta since the accepted head");

  const fix: SessionReport = { outcome: "replied", summary: "The new commit fixes an off-by-one bound.", accepted: true };
  const ok = ended(reviewKind.end(task, fix));
  assert.equal(ok.row.acceptedHead, TO);
  assert.equal(ok.asks.length, 0);
  assert.equal(ok.effects.length, 0, "an accepted small fix posts nothing");

  const unrelated = { outcome: "replied", summary: "The new commits add a telemetry uploader the PR never had.", accepted: false } as SessionReport;
  const asked = ended(reviewKind.end(task, unrelated));
  assert.equal(asked.row.acceptedHead, FROM);
  assert.deepEqual(asked.asks.map((a) => a.kind), ["author-work"]);
  assert.ok(asked.effects.some((e) => e.kind === "comment" && /telemetry/.test(e.body) && /Recommendation:/.test(e.body)));

  const silent = reviewKind.end(task, { outcome: "replied", summary: "Looked at the commits." });
  assert.ok(silent.end === "outcome" && silent.outcome === "failed", "a delta review that does not say accepted or not fails the try");
});
