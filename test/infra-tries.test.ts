// The infra failure count of design 3.5, as triesAt reads it from the task tables.
import assert from "node:assert/strict";
import { test } from "node:test";
import { endRun, insertRun, insertTask, moveTask, triesAt } from "../src/data/task/index.ts";
import type { ItemKey } from "../src/item/contract.ts";
import { connectDb } from "./helpers/raw-db.ts";

const T0 = "2026-11-29T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const item: ItemKey = { repo: "org/app", number: 3 };

test("a live task started at an older head keeps counting its infra failures since the last reset", async () => {
  const db = await connectDb(":memory:");
  const ask = await insertTask(db, { item, kind: "do", scope: "read-only", pushes: false, instruction: "why?", trigger: {}, requestedBy: null, headAtStart: "h1" }, at(0));
  const key = `do:${ask.id}` as const;
  const fail = async (min: number, layer: "pod" | "own" = "pod", requeue = true) => {
    await moveTask(db, ask.id, ["queued"], { state: "running", at: at(min) });
    const run = await insertRun(db, { taskId: ask.id, try: 1, runner: { login: "m", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
    await endRun(db, run.id, layer === "own" ? { end: "fault", error: "no seed" } : { end: "infra", layer, error: "no pod" }, { at: at(min) });
    if (requeue) await moveTask(db, ask.id, ["running"], { state: "queued", at: at(min) });
  };
  await fail(1);
  await fail(2);
  // The author pushes twice: the head is h3 and the counts reset at minute 3. The failures before it no longer count.
  const since = at(3);
  assert.equal((await triesAt(db, item, "h3", since))[key]?.infra ?? 0, 0);
  await fail(4);
  await fail(5);
  const two = (await triesAt(db, item, "h3", since))[key]?.infra ?? 0;
  assert.ok(two > 0, "the infra failures after the reset are counted for a task from an older head");
  // AutoCraft's own fault is no layer's failure.
  await fail(6, "own");
  assert.equal((await triesAt(db, item, "h3", since))[key]?.infra, two);
  // An end the reducer is applying (the task still running) is not counted before it is applied.
  await fail(7, "pod", false);
  assert.equal((await triesAt(db, item, "h3", since))[key]?.infra, two);
  await moveTask(db, ask.id, ["running"], { state: "queued", at: at(7) });
  assert.ok(((await triesAt(db, item, "h3", since))[key]?.infra ?? 0) > two);
});
