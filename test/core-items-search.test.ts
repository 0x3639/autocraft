// The v2 Items search: pasted item references are a filter for those items; other text matches titles, whatever the case.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { searchOf } from "../src/dash/api/v2/items.ts";
import { loadCoreList } from "../src/data/views/core-items.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

test("search text filters the v2 Items list by the items it names, else by title", async () => {
  const w = (current = await (await world()).repo());
  const titles = ["Crash on save", "Slow export", "save CRASHES at 50%"];
  for (const [i, title] of titles.entries()) {
    await w.issue(i + 1, { title });
    await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', ?, 'issue', 'idle', ?)").run(i + 1, T0);
  }
  const numbers = async (text: string) => {
    const page = await loadCoreList(w.db, { repos: ["app"], limit: 50, ...searchOf(text, ["app"], null) });
    return page.items.map((i) => i.number).sort();
  };
  assert.deepEqual(await numbers("crash"), [1, 3]);
  assert.deepEqual(await numbers("please look at app#2 and app#3, they crash"), [2, 3]);
  assert.deepEqual(await numbers("other#1"), []);
  assert.deepEqual(await numbers("_"), []);
});
