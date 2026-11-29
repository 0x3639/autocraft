// Follow-ups after the merge (design 4.5): a listed part never holds a merge, and is filed once, keyed by its part.
import type { Db } from "../src/db/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { followUpEffects, postMergeReviewDue } from "../src/effects/followups.ts";
import type { ItemRow } from "../src/item/contract.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { testDatabase } from "./test-db.ts";

const AT = "2026-11-29T10:00:00.000Z";
const ITEM = { repo: "acme/widget", number: 7 };
const MIRA = { login: "mira", at: AT, via: "github" as const };

async function approvedRow(db: Db): Promise<ItemRow> {
  const r = await ensureItemRow(db, ITEM, "pr", AT);
  const row: ItemRow = {
    ...r, state: "merged", goal: "merge", approved: MIRA, started: MIRA,
    parts: [{ n: 1, title: "Rename the helper", source: "review", blocking: false, state: "listed" }],
  };
  assert.ok(await writeItemRow(db, row, r.version));
  return (await loadItemRow(db, ITEM))!;
}

test("a listed part is filed once and a post-merge review is due only after AutoCraft pushed", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  const row = await approvedRow(db);
  const first = await followUpEffects(db, ITEM, AT);
  const again = await followUpEffects(db, ITEM, AT);
  assert.equal(first.length, 1);
  assert.equal(first[0]!.kind, "open-issue");
  assert.equal(first[0]!.key, again[0]!.key);
  assert.equal(await postMergeReviewDue(db, row, "abc"), false);
  const t = await insertTask(db, { item: ITEM, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "aaa" }, AT);
  await moveTask(db, t.id, ["queued"], { state: "done", at: "2026-11-29T11:00:00.000Z", outcome: "pushed", pushedHead: "bbb" });
  assert.equal(await postMergeReviewDue(db, row, "abc"), true);
  await tdb.close();
});
