// The stall guard: a running workflow that no job, call or named wait moves is re-planned, then reported stalled on its status line,
// in the health checks and once in the audit, and it clears when something moves it again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { computeChecks } from "../src/health-checks.ts";
import { loadLaneState, saveLaneState } from "../src/data/jobs/index.ts";
import { listAudit } from "../src/data/control/index.ts";
import { insertWorkflow } from "../src/workflow/store.ts";
import { guardPass, idleOf, STALL_GRACE_MS, type GuardState, type StallInput } from "../src/workflow/stall-guard.ts";
import { legWaits } from "../src/workflow/waits.ts";
import { testDatabase } from "./test-db.ts";

test("a running workflow that nothing moves is re-planned, then stalled until a job appears", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const id = await insertWorkflow(db, { repo: "o/app", number: 7, kind: "pr", entry: "merge", startedBy: "maint", startedVia: "cli", state: "running", startedAt: new Date().toISOString() });
    await saveLaneState(db, [{ kind: "fp", step: "merge", repo: "o/app", value: "fp1" }]);
    // The plan names no step it may run and no wait: nothing moves it.
    const input = (at: number, jobs: StallInput["jobs"] = []): StallInput => ({
      at, workflows: [{ id, repo: "o/app", number: 7, kind: "pr", prNumber: null, step: "merge" }],
      plans: new Map([["o/app#7", { state: "ready", actions: [], wait: null, waitKind: null, waitCode: null, ci: "success" }]]),
      jobs, stepKinds: new Map(), calls: new Set(), tasks: [], batches: [], holds: new Map(), failing: new Set(),
    });
    const t0 = Date.now() - 3 * STALL_GRACE_MS;
    let state: GuardState | undefined;
    const pass = async (at: number, jobs?: StallInput["jobs"]) => {
      const r = await guardPass(db, state, { at, idle: idleOf(input(at, jobs)) }, () => {});
      state = r.state;
      return r.replan;
    };
    const line = async () => (await legWaits(db, [{ id, repo: "o/app", number: 7, kind: "pr", state: "running" }])).get(id) ?? "";
    const check = async () => (await computeChecks(db)).find((c) => c.id === "stalls")!;
    const stalls = async () => (await listAudit(db, { actions: ["stall"] })).length;

    // Inside the grace: watched, not re-planned.
    assert.equal(await pass(t0), false);
    assert.equal(await pass(t0 + 60_000), false);
    // Past it: re-planned from scratch, the repo's fingerprints dropped; not stalled yet.
    assert.equal(await pass(t0 + STALL_GRACE_MS + 60_000), true);
    assert.ok(![...(await loadLaneState(db, ["fp"])).values()].some((r) => r.repo === "o/app"), "the repo's job fingerprints are dropped");
    assert.doesNotMatch(await line(), /^Stalled/);
    assert.equal((await check()).state, "ok");
    // Still idle in the pass after the re-plan: stalled, shown and recorded once.
    await pass(t0 + STALL_GRACE_MS + 120_000);
    await pass(t0 + STALL_GRACE_MS + 180_000);
    assert.match(await line(), /^Stalled: no step can run and nothing it waits for is known \(since \d\d:\d\d UTC\)$/);
    const c = await check();
    assert.equal(c.state, "fail");
    assert.equal(c.count, 1);
    assert.equal(await stalls(), 1, "one audit row per stall");
    // A job for the item moves it: the stall clears.
    await pass(t0 + STALL_GRACE_MS + 240_000, [{ step: "merge", repo: "o/app", refs: ["o/app#7"] }]);
    assert.doesNotMatch(await line(), /^Stalled/);
    assert.equal((await check()).state, "ok");
  } finally {
    await t.close();
  }
});
