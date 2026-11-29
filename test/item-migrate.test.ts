// The core v2 cut-over: every row of the design 10.4 table maps to the intent it copies, `core migrate` is idempotent and
// its dry run writes nothing, and `core export-intent` writes people's commands back as old workflow rows once.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OldItem, OldWorkflow } from "../src/db/core-v2-cutover.ts";
import { AUTO_RULE, type ItemKey, type ItemRow, type Reduced } from "../src/item/contract.ts";
import { MIGRATE_EVENT, intentOf, intentsOf, migrate, migrateDeps, type MigrateDeps } from "../src/item/migrate.ts";
import { exportIntent, foldExport } from "../src/item/export-intent.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";

const T = "2026-11-29T10:00:00.000Z";
const R = "acme/app";

function wf(p: Partial<OldWorkflow> = {}): OldWorkflow {
  return {
    id: 1, kind: "pr", entry: "merge", weight: 5, state: "running", startedBy: "mira", startedAt: "2026-11-28T09:00:00Z", startedVia: "github",
    baseHead: "h1", acceptedHead: "h1", approvedBy: null, approvedAt: null, approvedVia: null, stoppedBy: null, stoppedAt: null,
    blocker: null, blockerParams: null, rec: null, recAt: null, recHead: null, plan: [], prNumber: null, reviewAskedAt: null, takenBy: null,
    version: 0, updatedAt: "2026-11-28T09:00:00Z", ...p,
  };
}
const approved = { approvedBy: "mira", approvedAt: "2026-11-28T09:05:00Z", approvedVia: "github" };
const item = (number: number, workflow: OldWorkflow | null, o: Partial<OldItem> = {}): OldItem => ({ item: { repo: R, number }, kind: workflow?.kind ?? "pr", head: "h1", workflow, backlogBy: null, status: null, ...o });

test("each row of the 10.4 table copies what people decided and nothing in flight", () => {
  // No workflow: no intent (an idle row).
  assert.equal(intentOf(item(1, null)), null);
  // The automatic rule's work with no workflow row: its own event decides, nothing is copied.
  const rule = intentOf(item(2, null, { status: "running" }))!;
  assert.equal(rule.event, "auto-eligible");
  assert.equal(rule.row.goal, null);
  // Running, approved: goal merge with the approval and parts; a review entry asks for a full review first.
  const parts = [{ n: 1, title: "Null check", source: "review" as const, major: true, state: "planned" as const }, { n: 2, title: "Typo", source: "review" as const, minor: true as const, state: "planned" as const }];
  const run = intentOf(item(3, wf({ ...approved, plan: parts })))!;
  assert.equal(run.row.goal, "merge");
  assert.equal(run.row.approved?.login, "mira");
  assert.equal(run.row.acceptedHead, "h1");
  assert.deepEqual(run.row.parts.map((p) => [p.n, p.state, p.blocking]), [[1, "planned", true], [2, "listed", false]]);
  assert.equal(run.row.fullReview, false);
  assert.equal(intentOf(item(4, wf({ ...approved, entry: "review" })))!.row.fullReview, true);
  // Running, not approved: goal review.
  assert.equal(intentOf(item(5, wf({ entry: "review" })))!.row.goal, "review");
  // Blocked, approved: goal merge; the old question is not copied.
  const blocked = intentOf(item(6, wf({ ...approved, state: "blocked", blocker: "other", rec: { text: "CI is red." } })))!;
  assert.equal(blocked.row.goal, "merge");
  assert.equal(blocked.ask, null);
  // Recommending, started by a person: goal review and the recommendation as an open question.
  const rec = intentOf(item(7, wf({ entry: "review", state: "recommending", rec: { text: "Fix 1, then merge.", parts: { fix: [1] }, merges: true }, recHead: "h1" })))!;
  assert.equal(rec.row.goal, "review");
  assert.equal(rec.ask?.kind, "recommendation");
  assert.deepEqual(rec.ask?.recommendation.map((c) => c.word), ["fix", "merge"]);
  // Recommending from the bulk CLI start: no goal.
  const bulk = intentOf(item(8, wf({ entry: "review", state: "recommending", startedVia: "cli", startedAt: "2026-11-25T12:00:00Z", rec: { text: "Merge." } })))!;
  assert.equal(bulk.row.goal, null);
  assert.equal(bulk.ask, null);
  // Recommending, implement stuck: goal implement, derived; implement asked: the session's question as a decision.
  const issue = { kind: "issue" as const, entry: "implement" as const, state: "recommending" as const };
  const stuck = intentOf(item(9, wf({ ...issue, rec: { text: "Try again?", answer: { question: { implementation: 4, round: 1 }, option: "retry" } } })))!;
  assert.equal(stuck.row.goal, "implement");
  assert.equal(stuck.ask, null);
  const asked = intentOf(item(10, wf({ ...issue, rec: { text: "Which API?", question: { implementation: 5, round: 2 } } })))!;
  assert.equal(asked.row.goal, "implement");
  assert.equal(asked.ask?.kind, "decision");
  // The automatic rule stopped for a person: the rule's approval stays.
  const ruled = intentOf(item(11, wf({ state: "recommending", startedBy: AUTO_RULE, rec: { text: "Unsure.", merges: true } })))!;
  assert.equal(ruled.row.approved?.login, AUTO_RULE);
  assert.equal(ruled.ask?.kind, "decision");
  // Waiting for the author: goal kept, the author ask copied.
  const waiting = intentOf(item(12, wf({ ...approved, state: "waiting", blockerParams: { author: { login: "ann", head: "h1", text: "Please add a test.", by: "mira", at: "2026-11-28T10:00:00Z" } } })))!;
  assert.equal(waiting.row.authorAsk?.by.login, "mira");
  assert.equal(waiting.row.goal, "merge");
  // Stopped: a hold by whom and when, goal and parts kept; backlog: parked backlog.
  const stopped = intentOf(item(13, wf({ ...approved, state: "stopped", stoppedBy: "lee", stoppedAt: "2026-11-28T11:00:00Z", plan: parts })))!;
  assert.deepEqual(stopped.row.parked, { kind: "hold", by: "lee", at: "2026-11-28T11:00:00Z" });
  assert.equal(stopped.row.goal, "merge");
  assert.equal(stopped.row.parts.length, 2);
  const backlog = intentOf(item(14, wf({ state: "backlog" }), { backlogBy: { login: "lee", at: "2026-11-27T08:00:00Z" } }))!;
  assert.deepEqual(backlog.row.parked, { kind: "backlog", by: "lee", at: "2026-11-27T08:00:00Z" });
  // Done, closed and superseded rows: no live row.
  for (const state of ["done", "closed", "superseded"] as const) assert.equal(intentOf(item(15, wf({ state }))), null);
  // An approved issue's implementation PR takes the issue's approval, with a full review.
  const parent = item(16, wf({ ...approved, kind: "issue", entry: "implement", prNumber: 17 }));
  const pr = item(17, null, { head: "p1" });
  const both = intentsOf([parent, pr], (k) => (k.number === 17 ? pr : null));
  const prIntent = both.find((i) => i.item.number === 17)!;
  assert.equal(prIntent.row.goal, "merge");
  assert.equal(prIntent.row.fullReview, true);
  assert.equal(prIntent.row.approved?.login, "mira");
});

async function world(): Promise<Db> {
  const db = await connectDb(":memory:");
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)").run(R, T);
  const items: [number, string, string][] = [[1, "pr", "OPEN"], [2, "pr", "OPEN"], [3, "pr", "OPEN"], [4, "pr", "CLOSED"], [5, "issue", "OPEN"]];
  for (const [n, kind, state] of items) await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid) VALUES (?, ?, ?, ?, 'h1')").run(R, n, kind, state);
  await db.prepare("INSERT INTO items (repo, number, kind, state) VALUES ('other/untracked', 1, 'pr', 'OPEN')").run();
  const w = (n: number, state: string, extra = "") => db.prepare(`INSERT INTO item_workflows (repo, number, kind, entry, state, started_by, started_at, started_via, base_head, updated_at${extra ? ", approved_by, approved_at, approved_via" : ""}) VALUES (?, ?, 'pr', 'merge', ?, 'mira', ?, 'github', 'h1', ?${extra})`).run(R, n, state, T, T);
  await w(1, "running", ", 'mira', '2026-11-29T09:00:00Z', 'github'");
  await w(2, "stopped");
  await db.prepare("UPDATE item_workflows SET stopped_by = 'lee', stopped_at = ? WHERE number = 2").run(T);
  await w(4, "running", ", 'mira', '2026-11-29T09:00:00Z', 'github'");
  return db;
}

/** The core's writes as the migration makes them, on the real tables (their checks included), with a reducer that keeps the state. */
function fakeCore(db: Db): MigrateDeps {
  const rowOf = (item: ItemKey, kind: ItemRow["kind"]): ItemRow => ({
    item, kind, state: "idle", goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, weight: 5, parts: [], authorAsk: null, requests: [],
    mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, version: 0, updatedAt: T,
  });
  return {
    ...migrateDeps,
    ensureItemRow: async (_db, item, kind, at) => {
      await db.prepare("INSERT OR IGNORE INTO item_state (repo, number, kind, state, updated_at) VALUES (?, ?, ?, 'idle', ?)").run(item.repo, item.number, kind, at);
      return rowOf(item, kind);
    },
    writeItemRow: async (_db, row, version) => (await db.prepare(`UPDATE item_state SET state = ?, goal = ?, approved_by = ?, parked_kind = ?, parked_by = ?, parked_at = ?, version = version + 1 WHERE repo = ? AND number = ? AND version = ?`)
      .run(row.state, row.goal, row.approved?.login ?? null, row.parked?.kind ?? null, row.parked?.by ?? null, row.parked?.at ?? null, row.item.repo, row.item.number, version)).changes === 1,
    eventApplied: async (_db, item, key) => !!(await db.prepare("SELECT 1 FROM item_events WHERE repo = ? AND number = ? AND event_key = ?").get(item.repo, item.number, key)),
    reduceItem: async (_db, e) => {
      const s = (await db.prepare("SELECT state FROM item_state WHERE repo = ? AND number = ?").get(e.item.repo, e.item.number)) as { state: ItemRow["state"] };
      await db.prepare("INSERT INTO item_events (repo, number, at, kind, event_key, state_after, line) VALUES (?, ?, ?, ?, ?, ?, 'migrated')").run(e.item.repo, e.item.number, e.at, e.kind, e.key ?? null, s.state);
      return { item: e.item, before: null, after: s.state, changed: false, line: null } as unknown as Reduced;
    },
    describe: async (_db, item) => {
      const s = (await db.prepare("SELECT state, goal FROM item_state WHERE repo = ? AND number = ?").get(item.repo, item.number)) as { state: ItemRow["state"]; goal: string | null } | undefined;
      return s ? { state: s.state, line: `${s.state} ${s.goal ?? ""}` } : null;
    },
  };
}

test("core migrate: the dry run reports what the run writes and writes nothing; a second run changes nothing", async () => {
  const db = await world();
  const deps = fakeCore(db);
  const rows = async () => (await db.prepare("SELECT count(*) AS n FROM item_state").get() as { n: number }).n;

  const dry = await migrate(db, { dryRun: true, now: T }, deps);
  assert.equal(await rows(), 0);
  const real = await migrate(db, { dryRun: false, now: T }, deps);
  assert.deepEqual(real.failed, []);
  assert.deepEqual(dry.rows, real.rows);
  assert.deepEqual(dry.byState, real.byState);
  // Open items of the tracked repo only: the closed one and the untracked repo's are left out.
  assert.equal(await rows(), 4);
  assert.deepEqual(real.rows.map((r) => [r.item.number, r.state]).sort(), [[1, "working"], [2, "parked"]]);

  const again = await migrate(db, { dryRun: false, now: T }, deps);
  assert.equal(again.rows.length, 0);
  assert.equal(again.already, real.rows.length);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM item_events WHERE event_key = ?").get(MIGRATE_EVENT) as { n: number }).n, 2);
});

test("core export-intent writes commands given since the switch back as old workflow rows, once", async () => {
  // Folding: a merge on an item with no live workflow starts an approved row; a hold then keeps what a resume goes back to.
  const by = { login: "mira", at: T, via: "github" as const };
  const f = foldExport({ repo: R, number: 9 }, "pr", null, "h9", [{ eventId: 1, by, commands: [{ word: "merge", fullReview: false }] }, { eventId: 2, by, commands: [{ word: "hold" }] }]);
  assert.equal(f.row?.state, "stopped");
  assert.equal(f.row?.approvedBy, "mira");
  assert.equal(f.events.length, 2);

  const db = await world();
  const ev = (n: number, data: unknown) => db.prepare("INSERT INTO item_events (repo, number, at, kind, actor, via, data, state_after, line) VALUES (?, ?, ?, 'command', 'lee', 'github', ?, 'working', 'x')").run(R, n, T, JSON.stringify(data));
  await ev(1, { kind: "command", by: { login: "lee", at: T, via: "github" }, commands: [{ word: "hold" }], text: "hold" });
  await ev(3, { kind: "command", by: { login: "lee", at: T, via: "github" }, commands: [{ word: "merge", fullReview: true }, { word: "do", instructions: "add a test", form: "push" }], text: "review and merge" });
  const first = await exportIntent(db, { since: "2026-11-29T00:00:00Z", dryRun: false });
  assert.equal(first.items, 2);
  assert.ok(first.skipped.some((s) => s.item.number === 3 && /^do\b/.test(s.why)));
  const rows = async () => await db.prepare("SELECT number, state, approved_by FROM item_workflows ORDER BY number, id").all() as { number: number; state: string; approved_by: string | null }[];
  const after = await rows();
  assert.equal(after.find((r) => r.number === 1)?.state, "stopped");
  assert.deepEqual(after.filter((r) => r.number === 3).map((r) => [r.state, r.approved_by]), [["running", "lee"]]);

  const second = await exportIntent(db, { since: "2026-11-29T00:00:00Z", dryRun: false });
  assert.equal(second.items, 0);
  assert.deepEqual(await rows(), after);
});
