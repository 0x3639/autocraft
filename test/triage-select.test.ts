// Triage selects its items from the item core's rows: in a repo that is off only items a person started are triaged (their
// labels too), every open item is embedded, and an item a person put in the backlog gets no labels.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { loadTriage, triageDue, triageRefusal } from "../src/triage/select.ts";
import type { Db } from "./helpers/raw-db.ts";
import { T0, world } from "./world-db.ts";

const kinds = async (db: Db, n: number): Promise<string[]> =>
  (await loadTriage(db, { refs: [`app#${n}`], run: "r1" }))[0]?.actions.map((a) => a.kind).sort() ?? [];

async function setRow(db: Db, n: number, change: Record<string, unknown>): Promise<void> {
  const row = await ensureItemRow(db, { repo: "app", number: n }, "issue", T0);
  assert.ok(await writeItemRow(db, { ...row, ...change } as typeof row, row.version));
}

test("triage follows the repo switch, a person's start and the backlog", async () => {
  const w = await (await (await (await world()).repo(false)).issue(1)).issue(2);
  assert.deepEqual(await kinds(w.db, 1), ["embed"], "off and unstarted: embedded only");

  await setRow(w.db, 1, { state: "working", goal: "review", started: { login: "bob", at: T0, via: "github" } });
  assert.ok((await kinds(w.db, 1)).includes("label"), "a person's start puts the item in scope");
  const [started] = await loadTriage(w.db, { refs: ["app#1"], run: "r1" });
  assert.equal(triageRefusal(started!.facts, { kind: "label" }, "pipeline"), null, "its labels go on in a repo that is off");
  assert.deepEqual((await triageDue(w.db, "label", { run: "r1" })).map((d) => d.facts.number), [1]);

  await w.repo(true);
  assert.deepEqual((await triageDue(w.db, "label", { run: "r1" })).map((d) => d.facts.number), [1, 2], "on: every item, started first");
  await setRow(w.db, 2, { state: "parked", parked: { kind: "backlog", by: "bob", at: T0 } });
  assert.deepEqual((await triageDue(w.db, "label", { run: "r1" })).map((d) => d.facts.number), [1], "the backlog takes its labels back");
});
