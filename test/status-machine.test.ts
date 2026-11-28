// The item state machine (src/core/status), on the random pull requests and items of the invariants test: every plan row derives to
// a declared state, a due action nothing carries becomes a fault once its limit has passed, and a re-check that a suppression holds
// back runs again after its limit. Set INVARIANT_SEED to replay a failing run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decideItem } from "../src/core/decide-item.ts";
import { decidePr } from "../src/core/decide.ts";
import { planRows } from "../src/core/plan-cache.ts";
import type { PlanSet } from "../src/core/plan-set.ts";
import { deriveAll, isBackground, NO_EXECUTOR_MS, STEP_OF, type Executors, type JobRef, type StateInput } from "../src/core/status/derive.ts";
import { isTerminal, STATE_KINDS, STATES } from "../src/core/status/states.ts";
import { STEP_KINDS } from "../src/runner/autopilot.ts";
import { closedUntil, CLOSED_WAIT_MS } from "../src/workflow/advance.ts";
import { closedChain, questionAt } from "../src/workflow/quiet.ts";
import type { ItemWorkflow } from "../src/workflow/types.ts";
import { pingDue } from "../src/prstatus/ping.ts";
import { factsOf, prng, randomPrRows, rnd } from "./random-pr.ts";
import { randomItem } from "./random-item.ts";
import { prFacts } from "./world.ts";

const CASES = Number(process.env.INVARIANT_CASES ?? 2000);
const ex = (jobs: JobRef[] = []): Executors => ({ jobs, ...STEP_KINDS, stepMaxMs: () => 60 * 60_000 });

test("every random plan row derives to a declared state, and a due action nothing carries past its limit derives to a fault", () => {
  const seed = process.env.INVARIANT_SEED ? Number(process.env.INVARIANT_SEED) : (Date.now() & 0x7fffffff);
  const x = rnd(prng(seed));
  let stalls = 0, carried = 0;
  for (let i = 0; i < CASES; i++) {
    const pr = factsOf(randomPrRows(x));
    const item = { ...randomItem(x), repo: "other", number: 100 + i };
    const set = { prs: [{ facts: pr, plan: decidePr(pr) }], items: [{ facts: item, plan: decideItem(item) }] } as unknown as PlanSet;
    const inputs: StateInput[] = [];
    planRows(set, new Date(pr.now).toISOString(), inputs);
    const rows = deriveAll(inputs, ex(), new Map(), pr.now);
    const where = `INVARIANT_SEED=${seed} case ${i}`;
    for (const r of rows) {
      assert.ok(STATE_KINDS.includes(r.state), `${where}: ${r.state} is not a declared state`);
      assert.notEqual(r.invariant, "I1", `${where}: ${r.repo}#${r.number} derives to no state: ${r.detail}`);
      const def = STATES[r.state];
      assert.equal(r.deadlineAt === null, isTerminal(r.state) || "parked" in def, `${where}: ${r.state} has ${r.deadlineAt ? "a" : "no"} deadline`);
    }
    // The same rows an hour into the condition: a due action nothing names a holder for is a stall; a running job of its step carries it.
    for (const [n, r] of rows.entries()) {
      if (r.state !== "queued" || r.resource !== "planner") continue;
      const later = pr.now + 2 * NO_EXECUTOR_MS;
      const [stall] = deriveAll([inputs[n]!], ex(), new Map([[`${r.repo}#${r.number}`, { key: r.key, since: r.since }]]), later);
      assert.deepEqual([stall!.state, stall!.invariant], ["fault", "I3"], `${where}: ${r.repo}#${r.number} ${r.detail}`);
      stalls++;
      // The action the row is about: the first main one that may run, else the triage step that may.
      const free = inputs[n]!.actions.filter((a) => !a.refused && STEP_OF[a.kind] === r.step);
      const due = free.find((a) => !isBackground(a.kind)) ?? free[0];
      if (!due) continue;
      const job: JobRef = { id: 9, step: STEP_KINDS.stepsOfKind(due.kind)[0]!, state: "running", repo: r.repo, number: r.number, startedAt: new Date(later - 60_000).toISOString(), requestedAt: null };
      const [run] = deriveAll([inputs[n]!], ex([job]), new Map(), later);
      assert.deepEqual([run!.state, run!.executorId], ["running", 9], `${where}: ${r.repo}#${r.number} with job ${job.step}`);
      carried++;
    }
  }
  assert.ok(stalls > 0 && carried > 0, `the cases reached stalls (${stalls}) and carried actions (${carried})`);
});

test("a refused merge and a question that closed by itself are re-checked once their limit has passed, and the question that comes back pings nobody again", () => {
  const refused = (minAgo: number) => {
    const f = prFacts({ workflow: null, lastMerge: { outcome: "refused", reason: "not ready at merge time: CI pending", ci: "success", mergeable: "MERGEABLE" } });
    return decidePr({ ...f, lastMerge: { ...f.lastMerge!, at: new Date(f.now - minAgo * 60_000).toISOString() } }).actions.map((a) => a.kind);
  };
  assert.deepEqual(refused(5), [], "a refusal in the same state waits");
  assert.ok(refused(31).includes("merge"), "past the limit the merge is tried again");

  const closed = { head: "h1", waits: ["mergeable-stuck"], at: "2026-11-28T10:00:00.000Z" };
  const cause = { code: "wait", wait: "mergeable-stuck" } as const;
  assert.ok(closedUntil(closed, cause, "h1", "2026-11-28T10:10:00.000Z") !== null, "the cause that came back does not close the question again at once");
  assert.equal(closedUntil(closed, cause, "h1", new Date(Date.parse(closed.at) + CLOSED_WAIT_MS + 1).toISOString()), null, "past the limit it closes by itself again");

  // The question that comes back for that cause is the earlier one to the people asked: no new ping unless its content changed, at most once a day.
  const rec = { text: "GitHub does not say whether it can be merged.", parts: { fix: [], drop: [] }, merges: false, cause };
  const first = { rec, recAt: "2026-11-28T09:00:00.000Z", recHead: "h1", plan: [], closedWaits: null };
  const back = (recAt: string, text = rec.text) => ({ ...first, rec: { ...rec, text }, recAt, closedWaits: { ...closed, last: closedChain(first)! } });
  assert.equal(questionAt(back("2026-11-28T11:05:00.000Z")), first.recAt, "unchanged: the earlier question");
  assert.equal(questionAt(back("2026-11-28T11:05:00.000Z", "Something else.")), first.recAt, "changed within a day: still no new notice");
  assert.equal(questionAt(back("2026-11-29T09:05:00.000Z", "Something else.")), "2026-11-29T09:05:00.000Z", "changed a day later: a new notice");
  const wf = { id: 4, kind: "pr", entry: "review", state: "recommending", startedBy: "mira", approvedBy: null, takenBy: null } as const;
  assert.equal(pingDue({ ...wf, ...back("2026-11-28T11:05:00.000Z") } as unknown as ItemWorkflow, []), null, "no ping for the question that came back");
  assert.notEqual(pingDue({ ...wf, ...first } as unknown as ItemWorkflow, []), null, "the first question is pinged");
});
