// Core v2 no-new-failures rule (design 4.3): failures are keyed by test id or location, never by check name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { saveMainFailures, savePrHeadFailures, type CheckFailures } from "../src/data/merge/index.ts";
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

test("a PR head whose log stays unread is unknown, then new a day after its first unread read, also across restarts", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const unread = async () => ({ kind: "unread" as const, why: "not yet", failure: { head: "p9", checks: [] }, permanent: false });
  const byCheck = [{ id: "check:win / unit", check: "win / unit" }];
  const t = Date.parse(at);
  // Each call reads the log afresh, as after a restart: the bound comes from the stored first unread read.
  assert.equal(await noNewFailures(db, "app", { head: "p9", base: null }, byCheck, null, t + 1000, unread), "unknown");
  assert.equal(await noNewFailures(db, "app", { head: "p9", base: null }, byCheck, null, t + 23 * 3600_000, unread), "unknown");
  assert.equal(await noNewFailures(db, "app", { head: "p9", base: null }, byCheck, null, t + 25 * 3600_000, unread), false);
});

test("a PR head read by an earlier process is judged from its stored read, without reading its logs again", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const check: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": check }, reason: null, readAt: at });
  await savePrHeadFailures(db, { repo: "app", headSha: "p5", state: "read", keys: { "win / unit": check }, reason: null, readAt: at });
  const noRead = async (): Promise<never> => { throw new Error("read the logs again"); };
  assert.equal(await noNewFailures(db, "app", { head: "p5", base: main }, [{ id: "check:win / unit", check: "win / unit" }], null, Date.parse(at) + 1000, noRead), true);
});

test("a red PR whose failing check is named by the mirror passes when its log's failures are main's, whatever the check names", async () => {
  const { ciFacts } = await import("../src/item/facts.ts");
  const { saveChecks } = await import("../src/github/pr-checks.ts");
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const mainCheck: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": mainCheck }, reason: null, readAt: at });
  const item = { repo: "app", number: 7 };
  const fail = (test: string) => async () => ({ kind: "failure" as const, failure: { head: "h", checks: [{ name: "win / unit", conclusion: "failure", runId: 2, steps: [{ job: "j", step: "test", tail: `---- ${test} stdout ----\nthread '${test}' panicked at src/x.rs:3:1:\nboom\n\nfailures:\n    ${test}\n` }] }] } });
  const save = async (head: string) => await saveChecks(db, [{ repo: "app", number: 7, head_oid: head, state: "OPEN", is_draft: false, overall: "failure", checks: [{ name: "win / unit", state: "failure", conclusion: "failure", run: 2 }], mergeable: "MERGEABLE", maintainer_can_modify: true }], at);
  await save("h1");
  assert.equal((await ciFacts(db, item, "h1", null, { readHead: fail("a::t1") })).noNewFailures, true);
  await save("h2");
  assert.equal((await ciFacts(db, item, "h2", null, { readHead: fail("a::other") })).noNewFailures, false);
  await save("h3");
  const unread = async () => ({ kind: "unread" as const, why: "not yet", failure: { head: "h3", checks: [] }, permanent: false });
  assert.equal((await ciFacts(db, item, "h3", null, { readHead: unread })).noNewFailures, "unknown");
});
