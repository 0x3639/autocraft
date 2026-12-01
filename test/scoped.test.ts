import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";
import { SHADOWED_TABLES } from "../src/repos.ts";

test("a scoped handle sees tracked repos only and writes through main. to every repo", async () => {
  // A file, so reads outside a transaction run on SQLite's reader connections, which carry the views too.
  const db = await connectDb(join(SCRATCH, `scoped-${process.pid}.db`));
  try {
    await db.run(db.k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }));
    const item = db.prepare("INSERT INTO main.items (repo, number, kind, state, title, updated_at) VALUES (?, ?, 'issue', 'OPEN', 't', '2026-01-01')");
    await item.run("app", 1);
    await item.run("other", 2);
    for (const repo of ["app", "other"]) await db.run(db.k.insertInto("main.item_state").values({ repo, number: 1, kind: "issue", state: "idle", updated_at: "2026-01-01" }));
    await db.scope();

    const repos = async (sql: string) => (await db.prepare(sql).all() as { repo: string }[]).map((r) => r.repo).sort();
    assert.deepEqual(await repos("SELECT repo FROM items"), ["app"]);
    assert.deepEqual(await repos("SELECT repo FROM main.items"), ["app", "other"]);
    assert.deepEqual(await repos("SELECT repo FROM item_state"), ["app"], "an item's core state follows the item's repo");

    await item.run("other", 3);
    assert.deepEqual(await repos("SELECT repo FROM main.items WHERE number = 3"), ["other"]);
    assert.deepEqual(await repos("SELECT repo FROM items WHERE number = 3"), []);
    await db.run(db.k.insertInto("main.tracked_repos").values({ name: "other", pipeline: 0 }));
    assert.deepEqual(await repos("SELECT repo FROM items"), ["app", "other", "other"]);

    if (db.dialect === "postgres") {
      const views = (await db.prepare("SELECT table_name AS t FROM information_schema.views WHERE table_schema = 'scoped' ORDER BY 1").all()).map((r) => r.t);
      assert.deepEqual(views, [...SHADOWED_TABLES].sort(), "the Postgres views are the tables SQLite shadows");
    }
  } finally {
    await db.close();
  }
});
