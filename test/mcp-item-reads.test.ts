// read_item and search_items read the mirror; read_item with refresh or max_age_minutes asks for a read from GitHub and waits for it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { trackRepo } from "../src/repos.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { comment, itemRow } from "./data/mirror-fixture.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "mcp-item-reads-")), "t.db"));
await trackRepo(db, "op", "storytold/photocraft");
await db.write(async () => {
  await db.run(db.k.insertInto("main.items").values([
    itemRow("photocraft", 1, { kind: "pr", author: "alice", head_oid: "a1", updated_at: "2026-11-03T00:00:00Z", title: "Wave filter" }),
    itemRow("photocraft", 2, { kind: "issue", author: "alice_b", updated_at: "2026-11-02T00:00:00Z", title: "Sepia looks wrong" }),
    itemRow("photocraft", 3, { kind: "issue", author: "bob", updated_at: "2026-11-01T00:00:00Z" }),
    itemRow("secretcraft", 4, { kind: "issue", author: "alice", updated_at: "2026-11-04T00:00:00Z" }),
    itemRow("photocraft", 5, { kind: "pr", author: "carol", updated_at: "2026-10-01T00:00:00Z", title: "Quiet landing fix" }),
  ] as never));
  // photocraft#5 lands a security finding by the quiet route.
  await db.run(db.k.insertInto("main.security_findings").values({ repo: "photocraft", number: 1, scan_id: 1, area: "a", title: "t", severity: "high", state: "landing", refs: "[]", reach: "r", impact: "i", fingerprint: "f", created_at: "x", updated_at: "x", fix_pr: 5 }));
  await db.run(db.k.insertInto("main.item_reads").values({ repo: "photocraft", number: 1, synced_at: "2026-11-03T00:00:00Z" }));
  await db.run(db.k.insertInto("main.comments").values(comment("photocraft", 3, "c1", { body: "It also happens on a tripod." })));
});

const as = (login: string, role: "maintainer" | "viewer"): McpEnv => ({
  db, baseUrl: null, credential: "connector", canAnswer: false, expensive: () => 0,
  user: async () => ({ login, role, canWrite: async () => role !== "viewer", canRead: async () => true }) as never,
});
const call = async (name: string, args: unknown, env = as("mia", "maintainer")) => {
  const r = await handleMcp(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } };
  return { isError: r.result.isError === true, text: r.result.content[0]!.text };
};
const data = (text: string) => JSON.parse(text.slice(text.indexOf("\n", text.indexOf("<<<untrusted")) + 1, text.lastIndexOf("<<<end untrusted>>>")));
const requests = async () => (await db.all(db.k.selectFrom("main.sync_requests").select(["repo", "number"]))).map((r) => `${r.repo}#${r.number}`);

test("search_items finds tracked items only, the author as a login and never a pattern, in pages that do not repeat", async () => {
  const all = data((await call("search_items", { state: "all", limit: 25 })).text);
  assert.ok(all.items.length > 0);
  assert.equal(all.items.some((x: { item: string }) => x.item.startsWith("secretcraft#")), false);
  assert.deepEqual(data((await call("search_items", { author: "ALICE" })).text).items.map((x: { item: string }) => x.item), ["photocraft#1"]);
  assert.equal(data((await call("search_items", { author: "alice%" })).text).total, 0);
  const first = data((await call("search_items", { limit: 2 })).text);
  assert.ok(first.next);
  const second = data((await call("search_items", { limit: 2, cursor: first.next })).text);
  assert.equal(second.items.some((x: { item: string }) => first.items.some((y: { item: string }) => y.item === x.item)), false);
});

test("search_items finds an item by words only one of its comments holds, in the rows and the total", async () => {
  const r = data((await call("search_items", { query: "tripod" })).text);
  assert.deepEqual(r.items.map((x: { item: string }) => x.item), ["photocraft#3"]);
  assert.equal(r.total, 1);
});

test("search_items finds a quiet PR for a maintainer, and for a viewer by no filter and in no total", async () => {
  const found = (args: object, env?: McpEnv) => call("search_items", args, env).then((r) => data(r.text) as { total: number; items: { item: string }[] });
  assert.deepEqual((await found({ query: "quiet" })).items.map((x) => x.item), ["photocraft#5"]);
  const viewer = as("vic", "viewer");
  assert.equal((await found({ query: "quiet" }, viewer)).total, 0);
  assert.equal((await found({ author: "carol" }, viewer)).total, 0);
  assert.equal((await found({ state: "all", limit: 25 }, viewer)).total, (await found({ state: "all", limit: 25 })).total - 1);
});

test("read_item without a refresh asks GitHub for nothing; with max_age_minutes a copy older than that is read again", async () => {
  const plain = data((await call("read_item", { item: "photocraft#1" })).text);
  assert.equal(plain.head, "a1");
  assert.equal(plain.fresh, null);
  assert.deepEqual(await requests(), []);
  // The last read was weeks ago: a read is queued, and with no runner to make it the answer says the copy is still old.
  const old = await call("read_item", { item: "photocraft#1", max_age_minutes: 30, wait_seconds: 0 });
  assert.equal(data(old.text).fresh, false);
  assert.equal(data(old.text).refreshQueued, true);
  assert.match(old.text, /older than asked/);
  assert.deepEqual(await requests(), ["photocraft#1"]);
});

test("read_item with refresh waits for the read it asked for and then reports the copy fresh", async () => {
  await db.run(db.k.deleteFrom("main.sync_requests"));
  // The runner's drain: once the request is queued, it reads the item and records the read.
  const drain = (async () => {
    while (!(await requests()).length) await new Promise((r) => setTimeout(r, 50));
    const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    await db.write(async () => {
      await db.run(db.k.updateTable("main.item_reads").set({ synced_at: at }).where("repo", "=", "photocraft").where("number", "=", 1));
      await db.run(db.k.deleteFrom("main.sync_requests"));
    });
  })();
  const r = data((await call("read_item", { item: "photocraft#1", refresh: true, wait_seconds: 10 })).text);
  await drain;
  assert.equal(r.fresh, true);
  assert.equal(r.refreshQueued, false);
  // That read is newer than 30 minutes, so nothing more is asked of GitHub.
  assert.equal(data((await call("read_item", { item: "photocraft#1", max_age_minutes: 30, wait_seconds: 0 })).text).fresh, true);
  assert.deepEqual(await requests(), []);
});

test("read_item with refresh asks again when the read under way at the call ends with an older copy", async () => {
  await db.run(db.k.deleteFrom("main.sync_requests"));
  await db.run(db.k.updateTable("main.item_reads").set({ synced_at: "2026-11-03T00:00:00Z" }).where("repo", "=", "photocraft").where("number", "=", 1));
  // A read queued before the call is under way; it started before the call, so its copy is too old.
  await db.run(db.k.insertInto("main.sync_requests").values({ repo: "photocraft", number: 1, event: "issues", requested_at: new Date().toISOString().replace(/\.\d+Z$/, "Z") }));
  const started = new Date(Date.now() - 5_000).toISOString().replace(/\.\d+Z$/, "Z");
  const drain = (async () => {
    await new Promise((r) => setTimeout(r, 300));
    await db.write(async () => {
      await db.run(db.k.updateTable("main.item_reads").set({ synced_at: started }).where("repo", "=", "photocraft").where("number", "=", 1));
      await db.run(db.k.deleteFrom("main.sync_requests"));
    });
  })();
  const r = data((await call("read_item", { item: "photocraft#1", refresh: true, wait_seconds: 2 })).text);
  await drain;
  assert.equal(r.fresh, false);
  assert.equal(r.refreshQueued, true);
  assert.deepEqual(await requests(), ["photocraft#1"]);
});
