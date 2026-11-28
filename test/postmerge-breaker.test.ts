// Only a blocking post-merge defect pauses a repo's merges, and the pause lifts once the defect's fix merges.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTrips } from "../src/data/control/index.ts";
import { liftPostmergeTrips } from "../src/postmerge/breaker.ts";
import type { Finding } from "../src/postmerge/parse.ts";
import { saveReview } from "../src/postmerge/review.ts";
import type { BlockingClass } from "../src/premerge/types.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";

const defect = (cls: BlockingClass | null): Finding => ({
  severity: "defect", title: "t", body: "b", file: "src/a.rs", line: 1, duplicate_of: null, blocking: { class: cls, why: "w" }, missed_by: "review", missed_why: "w",
});
const paused = async (db: Db, repo: string): Promise<boolean> => (await loadTrips(db)).has(`merge:${repo}`);

async function reviewed(db: Db, repo: string, cls: BlockingClass | null, at: string): Promise<void> {
  await db.run(db.k.insertInto("merges").values({ repo, number: 1, head_oid: "h", run_id: "m", at: "2026-01-01T00:00:00Z", path: "operator", method: "squash", outcome: "merged" }));
  await saveReview(db, { repo, number: 1 }, { sha: "s", runId: "r", model: "opus", findings: [defect(cls)], error: null, at });
}

/** The follow-up issue #50 filed for the review's defect, open or closed as completed. */
async function followUp(db: Db, repo: string, reviewAt: string, closed: boolean): Promise<void> {
  await db.run(db.k.insertInto("postmerge_followups").values({ repo, number: 1, review_at: reviewAt, finding: 0, title: "t", issue_number: 50, state: "filed", at: reviewAt }).onConflict((oc) => oc.doNothing()));
  await db.run(db.k.deleteFrom("items").where("repo", "=", repo).where("number", "=", 50));
  await db.run(db.k.insertInto("items").values({ repo, number: 50, kind: "issue", state: closed ? "CLOSED" : "OPEN", state_reason: closed ? "COMPLETED" : null, title: "t", body: "b", is_draft: 0, created_at: reviewAt, updated_at: reviewAt }));
}

test("a defect that does not block is filed and pauses nothing; a regression pauses merges until its fix merges; data loss waits for a person", async () => {
  const db = await connectDb(":memory:");
  const at = "2026-01-01T01:00:00Z";
  await reviewed(db, "minor", null, at);
  assert.equal(await paused(db, "minor"), false);

  await reviewed(db, "reg", "regression", at);
  await reviewed(db, "loss", "data-loss", at);
  assert.equal(await paused(db, "reg"), true);
  await followUp(db, "reg", at, false);
  await liftPostmergeTrips(db, () => false);
  assert.equal(await paused(db, "reg"), true, "the fix has not merged yet");

  await followUp(db, "reg", at, true);
  await followUp(db, "loss", at, true);
  await liftPostmergeTrips(db, () => false);
  assert.equal(await paused(db, "reg"), false, "the follow-up closed as completed lifts the pause");
  assert.equal(await paused(db, "loss"), true, "data loss is resumed by a person or a revert");
});
