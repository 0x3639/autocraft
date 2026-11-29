// Core v2 no-new-failures rule (design 4.3): failures are keyed by test id or location, never by check name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { saveMainFailures, type CheckFailures } from "../src/data/merge/index.ts";
import { noNewFailures } from "../src/mainci/no-new.ts";

const at = "2026-11-29T00:00:00.000Z";
const main = "a".repeat(40);

test("a PR and main fail the same test in differently named checks: not new; another test or a red-main target is new", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const check: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1", "src/x.rs:3"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": check }, reason: null, readAt: at });
  const now = Date.parse(at) + 1000;
  const same = [{ id: "a::t1", check: "windows / unit" }];
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, same, null, now), true);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: null }, [{ id: "?", location: "src/x.rs:3" }], null, now), true);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, [...same, { id: "a::t2" }], null, now), false);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, same, same, now), false);
});

test("an unread main log is unknown, then new after the bound", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const t = Date.parse(at);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, [{ id: "a::t1" }], null, t + 1000), "unknown");
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, [{ id: "a::t1" }], null, t + 25 * 3600_000), false);
});
