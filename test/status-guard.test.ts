// A status comment on an item a person started needs neither the global switch nor the repo's; one on an automatic item needs both.
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "./test-db.ts";
import { TEST_OWNER } from "./helpers/repos.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { queryDb } from "../src/db/query-db.ts";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { writeStatusComment } from "../src/prstatus/write.ts";
import type { Effect, EffectRow } from "../src/effects/contract.ts";

const AT = "2026-12-01T08:00:00.000Z";

test("a status comment passes both switches off for a person's item and is refused for the automatic rule's", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    const q = queryDb(db);
    // Tracked, with the repo switch off; pipeline_enabled is never set.
    await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: AT, pipeline: 0 }));
    await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
    await reloadRepoOwners(db);
    const start = async (number: number, login: string): Promise<Extract<Effect, { kind: "status-comment" }>> => {
      const item = { repo: "app", number };
      const row = await ensureItemRow(db, item, "pr", AT);
      assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "review", started: { login, at: AT, via: "github" } }, row.version));
      return { item, as: null, key: `status:${number}`, kind: "status-comment", line: "Working.", body: "Working." } as Extract<Effect, { kind: "status-comment" }>;
    };
    const row = { id: 1 } as EffectRow;
    const exec = async () => ({ code: 0, stdout: "https://github.com/x/app/pull/1#issuecomment-5\n", stderr: "" });
    const o = { exec: exec as never, mint: async () => "token" };
    assert.deepEqual(await writeStatusComment(db, await start(1, "maint"), row, o), { commentId: "5" });
    await assert.rejects(writeStatusComment(db, await start(2, AUTO_RULE), row, o), /pipeline is off/);
  } finally {
    await t.close();
  }
});
