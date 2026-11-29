// Follow-ups after the merge (design 4.5): a listed part never holds a merge, and is filed once, keyed by its part.
import type { Db } from "../src/db/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { followUpEffects, postMergeEffects, postMergeReviewDue } from "../src/effects/followups.ts";
import type { ItemRow } from "../src/item/contract.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { enqueue, runOutbox } from "../src/effects/outbox.ts";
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

test("a clean update or a hand-merged item starts no post-merge review and files no listed part", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  const row = await approvedRow(db);
  const t = await insertTask(db, { item: ITEM, kind: "update", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "aaa" }, AT);
  await moveTask(db, t.id, ["queued"], { state: "done", at: "2026-11-29T11:00:00.000Z", outcome: "pushed", pushedHead: "bbb" });
  assert.equal(await postMergeReviewDue(db, row, "abc"), false);
  const cur = (await loadItemRow(db, ITEM))!;
  assert.ok(await writeItemRow(db, { ...cur, approved: null }, cur.version));
  assert.equal((await followUpEffects(db, ITEM, AT)).length, 0);
  await tdb.close();
});

test("a post-merge review's blocking finding files an issue and hands it to the automatic fix", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await writeSetting(db, "core_v2", "1");
  await approvedRow(db);
  const effects = await postMergeEffects(db, ITEM, 5, {
    summary: "s", findings: [{ title: "Drops the last row", detail: "The loop stops one early.", blocking: true }, { title: "Rename it", detail: "Naming.", blocking: false }],
  });
  assert.equal(effects.length, 2);
  assert.equal(effects.filter((e) => e.kind === "open-issue" && e.regression).length, 1);
  await enqueue(db, effects, AT);
  await runOutbox(db, AT, { send: async () => ({ ok: true, result: { number: 42, url: "u" } }) });
  // onRegression got past its gates (setting on, an approver to run as) and took the filed issue: its row exists. The implement
  // command itself is applied by the reducer once the mirror has the issue.
  assert.ok(await loadItemRow(db, { repo: ITEM.repo, number: 42 }), "the regression issue is taken up for the automatic fix");
  await tdb.close();
});
