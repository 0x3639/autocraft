// Task admission (src/runner/admission.ts): under `inflight` a pass starts task jobs up to the in-flight limit and the active
// process cap, with no Task Runner room check, a woken job starts past the limit, and other work keeps its share of processes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { admission, admit, admitted, roomGated, taskCounts } from "../src/runner/admission.ts";
import { JOBS_OTHER } from "../src/runner/capacity.ts";

type Q = { step: string; resumes: number };

/** One start pass as the runner makes it: every job admitted starts and holds a process. */
function pass(mode: "jobs" | "inflight", limit: number, capacity: number, ceiling: number, live: { step: string; state: "running" | "waiting" | "queued"; resumes: number }[], queued: Q[]) {
  const a = admission(mode, limit, capacity, ceiling, taskCounts(live).inFlight);
  let running = live.filter((j) => j.state === "running").length;
  const started: Q[] = [];
  for (const q of queued) {
    const job = { task: q.step === "task", resumed: q.resumes > 0, serving: false };
    const v = admit(a, running, job);
    if (v === "full") break;
    if (v === "wait") continue;
    started.push(q);
    running++;
    admitted(a, job);
  }
  return { a, running, started };
}

test("inflight admission: limit on runs in flight, cap on processes, no room gate, other work keeps its share", () => {
  const parked = Array.from({ length: 95 }, () => ({ step: "task", state: "waiting" as const, resumes: 1 }));
  const woken = { step: "task", resumes: 2 };
  const fresh = Array.from({ length: 50 }, () => ({ step: "task", resumes: 0 }));
  const other = { step: "sync", resumes: 0 };
  const ceiling = 40, limit = 100;
  // The woken job is queued again, and in flight.
  const r = pass("inflight", limit, 10, ceiling, [...parked, { ...woken, state: "queued" }], [woken, ...fresh, other]);
  const inFlight = 95 + r.started.filter((q) => q.step === "task" && q.resumes === 0).length + 1;
  assert.ok(inFlight <= limit, `in flight ${inFlight} stays within the limit`);
  assert.ok(r.started.includes(woken), "a woken job is in flight already and starts");
  assert.ok(r.started.filter((q) => q.step === "task").length > 10 - JOBS_OTHER, "the ceiling, not the capacity reading, caps processes");
  assert.ok(r.started.includes(other), "other work starts beside the tasks");
  assert.equal(roomGated(r.a, true), false, "task jobs start without a Task Runner's room");
  assert.equal(roomGated(r.a, false), true, "other model jobs still wait for room");

  // Few parked: the process cap binds before the limit, and leaves the other-work share free.
  const r2 = pass("inflight", limit, 10, ceiling, [], [...fresh, other]);
  const tasks = r2.started.filter((q) => q.step === "task").length;
  assert.ok(tasks <= ceiling - JOBS_OTHER && tasks < fresh.length, `task processes ${tasks} stay below the cap`);
  assert.ok(r2.started.includes(other), "and the other-work share stays free");

  // `jobs`: today's rule, capacity reading and room gate.
  const r3 = pass("jobs", limit, 10, ceiling, [], [...fresh, other]);
  assert.ok(r3.started.filter((q) => q.step === "task").length <= 10 - JOBS_OTHER, "under jobs the capacity reading caps task processes");
  assert.equal(roomGated(r3.a, true), true);
});
