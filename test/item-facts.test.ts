import { test } from "node:test";
import assert from "node:assert/strict";
import { ciSummary, ownEdges, reachedByOwn, reviewFacts } from "../src/item/facts.ts";
import { storedCheck } from "../src/review/checks.ts";
import type { ItemRow } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";

const row = (o: Partial<ItemRow> = {}): ItemRow => ({
  item: { repo: "app", number: 1 }, kind: "pr", state: "waiting", goal: "merge", fullReview: true, started: { login: "mira", at: "2026-11-29T01:00:00Z", via: "github" },
  approved: { login: "mira", at: "2026-11-29T01:00:00Z", via: "github" }, acceptedHead: "a", weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null,
  mergeStarted: null, mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, version: 1, updatedAt: "2026-11-29T01:00:00Z", ...o,
});
const task = (id: number, o: Partial<Task>): Task => ({
  id, item: { repo: "app", number: 1 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a", state: "done",
  outcome: "replied", result: { summary: "" }, pushedHead: null, tries: 1, infraFailures: 0, notBefore: null, sessionId: null, createdAt: "2026-11-29T02:00:00Z", endedAt: "2026-11-29T02:10:00Z", ...o,
});

test("a head is accepted through our own pushes only: someone else's commit under it breaks the chain", () => {
  const fix = task(2, { kind: "fix", scope: null, pushes: true, outcome: "pushed", headAtStart: "a", pushedHead: "b" });
  const edges = ownEdges([{ from: "b", to: "c" }], [fix]);
  assert.equal(reachedByOwn(edges, "a", "c"), true);
  assert.equal(reachedByOwn(edges, "a", "x"), false);
  assert.equal(reachedByOwn([...edges, { from: "x", to: "d" }], "a", "d"), false);
  // Our fix-up after the full review keeps it covering the head; the author's push does not.
  assert.equal(reviewFacts(row(), "c", [task(1, {}), fix], edges).finalCovered, true);
  assert.equal(reviewFacts(row(), "x", [task(1, {}), fix], edges).finalCovered, false);
});

test("CI reads transient only when every failing check timed out or was cancelled, and optional checks do not count", () => {
  const run = (name: string, conclusion: string, id = 7) => storedCheck({ __typename: "CheckRun", name, status: "COMPLETED", conclusion, checkSuite: { workflowRun: { databaseId: id } } });
  const read = (checks: ReturnType<typeof run>[], optional: string[] = []) =>
    ciSummary({ head: "h", stored: { head: "h", overall: "failure", checks }, optional, noCi: false, approvedRunsPending: false });
  const timedOut = read([run("test", "TIMED_OUT"), run("lint", "SUCCESS")]);
  assert.deepEqual([timedOut.state, timedOut.transient, timedOut.failingRunIds], ["red", true, ["7"]]);
  assert.equal(read([run("test", "TIMED_OUT"), run("build", "FAILURE", 8)]).transient, false);
  assert.equal(read([run("test", "FAILURE"), run("lint", "SUCCESS")], ["test"]).state, "green");
  assert.equal(ciSummary({ head: "new", stored: { head: "h", overall: "success", checks: [run("lint", "SUCCESS")] }, optional: [], noCi: false, approvedRunsPending: false }).state, "unreported");
});
