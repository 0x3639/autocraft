import { test } from "node:test";
import assert from "node:assert/strict";
import { connectDb } from "../src/db/open.ts";
import { retryRule, resetTries } from "../src/task/retry.ts";
import { enqueue, runOutbox } from "../src/effects/outbox.ts";
import type { Effect } from "../src/effects/contract.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const infra = { end: "infra", layer: "pod", error: "lost" } as const;
const failed = { end: "outcome", outcome: "failed", why: "tests red" } as const;

test("three infra failures back off, the fourth is wait infra, and they are not tries", () => {
  let t = resetTries("h1", null);
  const kinds: string[] = [];
  for (let i = 0; i < 4; i++) {
    const d = retryRule(t, infra, T0);
    kinds.push(d.type);
    t = { ...t, infra: t.infra + 1 };
  }
  assert.deepEqual(kinds, ["backoff", "backoff", "backoff", "infra"]);
  assert.equal(retryRule(resetTries("h1", null), infra, T0).type, "backoff");
  const d = retryRule({ ...resetTries("h1", null), infra: 1 }, infra, T0);
  assert.ok(d.type === "backoff" && Date.parse(d.until) - Date.parse(T0) === 5 * 60_000);
});

test("a second work failure at a head asks failed-twice; a new head starts over", () => {
  assert.equal(retryRule(resetTries("h1", null), failed, T0).type, "retry-now");
  assert.equal(retryRule({ ...resetTries("h1", null), work: 1 }, failed, T0).type, "failed-twice");
  assert.equal(retryRule({ ...resetTries("h1", null), work: 1 }, { end: "trigger-holds" }, T0).type, "failed-twice");
  assert.equal(retryRule(resetTries("h2", null), failed, T0).type, "retry-now");
});

test("the outbox sends once per key, retries on the 1, 5, 15 series and then fails for good", async () => {
  const db = await connectDb(":memory:");
  const e: Effect = { item: { repo: "o/r", number: 1 }, as: null, key: "k1", kind: "comment", body: "hi" };
  assert.equal((await enqueue(db, [e, e], T0)).length, 1);
  let calls = 0;
  const send = async () => (++calls, { ok: false as const, error: "boom", retry: true });
  let now = Date.parse(T0);
  const results = [];
  for (let i = 0; i < 5; i++) {
    results.push(await runOutbox(db, new Date(now).toISOString(), { send }));
    now += 15 * 60_000;
  }
  assert.equal(calls, 4);
  assert.deepEqual(results.map((r) => r.retried + r.failed), [1, 1, 1, 1, 0]);
  assert.equal(results[3].failed, 1);
  const ok = await enqueue(db, [{ ...e, key: "k2" }], T0);
  assert.equal((await runOutbox(db, T0, { send: async () => ({ ok: true, result: 7 }) })).sent, 1);
  assert.equal(ok.length, 1);
});
