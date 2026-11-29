// The 10-item smoke scenario (test/sim/smoke.ts) on the real core: request(), the reducer, next(), the task, effects, item
// and sweep steps of src/runner/core-steps.ts, over the simulator's fake GitHub, Task Runners and pods. Every item ends
// where SMOKE_EXPECT says, nothing is stuck, no invariant breaks and nothing is pushed or merged outside I8.
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "./test-db.ts";
import { runScenario } from "./sim/run.ts";
import { SMOKE_EXPECT, smokeScenario } from "./sim/smoke.ts";
import { simWorld } from "./sim/world.ts";
import { itemId } from "../src/item/contract.ts";
import { coreSimDeps } from "./core-sim.ts";

const START = "2026-12-01T08:00:00.000Z";

test("the smoke scenario runs on the real core steps", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    const world = simWorld(db, START);
    await coreSimDeps(world);
    const r = await runScenario(world, smokeScenario());

    const got = r.items.map((i) => `${itemId(i.item)} ${i.state}${i.wait ? ` (${i.wait.kind})` : ""}: ${i.line}`);
    const detail = `\n${got.join("\n")}\nviolations: ${JSON.stringify(r.violations)}\noutside I8: ${JSON.stringify(r.outsideI8)}`;
    assert.deepEqual(r.violations, [], detail);
    assert.deepEqual(r.outsideI8, [], detail);
    assert.deepEqual(r.stuck, [], detail);
    // Every state change came from an event: the sweep corrected nothing.
    assert.equal(r.sweepCorrections, 0, detail);
    // The scenario's 10 items in act order; the 11th is the implementation PR.
    for (const [i, want] of SMOKE_EXPECT.entries()) {
      const item = r.items[i]!;
      assert.equal(item.state, want.state, `${want.name}: ${got[i]}${detail}`);
      if (want.wait) assert.equal(item.wait?.kind, want.wait, `${want.name}: ${got[i]}${detail}`);
    }
  } finally {
    await t.close();
  }
});
