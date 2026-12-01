// A review variant merges its specialists' candidates per defect (two defects on one line stay apart) and applies the
// integrator's verdicts: a rejected candidate's finding is dropped, an unsure one never blocks, and a candidate nobody covered
// is kept without blocking.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findingsOf } from "../src/task/kinds/review.ts";
import { applyVerdicts, mergeCandidates, type Candidate } from "../src/task/review/variant.ts";

const wakeup: Candidate = { title: "Lost wakeup: stop() notifies without holding the mutex", detail: "short", file: "src/render.rs", line: 120, class: "regression" };
const wakeupAgain: Candidate = { title: "stop() notifies the condvar without the mutex held, so the wakeup can be lost", detail: "a longer account of the same race", file: "src/render.rs", line: 122 };
const maskErr: Candidate = { title: "Mask decode errors (Some(Err)) are silently dropped", detail: "d", file: "src/psd.rs", line: 40 };
const maskOff: Candidate = { title: "Disabled mask is still applied to the layer", detail: "d", file: "src/psd.rs", line: 40, class: "regression" };
const naming: Candidate = { title: "Helper name does not say it allocates", detail: "d", file: "src/util.rs", line: 7 };

test("candidates merge per defect and the integrator's verdicts decide what is kept and what blocks", () => {
  const merged = mergeCandidates([[wakeup, maskErr], [wakeupAgain, maskOff], [naming]]);
  const race = merged.filter((c) => c.file === "src/render.rs");
  assert.equal(race.length, 1, "two passes' reports of one race are one candidate");
  assert.ok(race[0]!.passes > 1 && race[0]!.detail.length > wakeup.detail.length, "it counts both passes and keeps the fuller report");
  assert.equal(merged.filter((c) => c.file === "src/psd.rs").length, 2, "two defects on one line stay apart");
  assert.equal(merged[0], race[0], "the candidate more passes reported comes first");

  const id = (c: Candidate): string => (c === wakeup ? race[0]! : merged.find((m) => m.title === c.title)!).id;
  const report = {
    outcome: "replied", summary: "s",
    findings: [
      { title: "Lost wakeup in stop()", class: "regression", file: "src/render.rs", line: 120, candidates: [id(wakeup)] },
      { title: "Disabled mask applied", class: "regression", file: "src/psd.rs", line: 40, candidates: [id(maskOff)] },
      { title: "Mask errors dropped", class: "data-loss", file: "src/psd.rs", line: 40, candidates: [id(maskErr)] },
      { title: "Own finding", class: null, file: "src/main.rs", line: 3 },
    ],
    verdicts: [
      { candidate: id(wakeup), verdict: "confirmed", reason: "r" },
      { candidate: id(maskOff), verdict: "rejected", reason: "r" },
      { candidate: id(maskErr), verdict: "unsure", reason: "r" },
    ],
  };
  const a = applyVerdicts(report, merged, true);
  const kept = findingsOf(a.report.findings, 1);
  const by = (title: string) => kept.find((f) => f.title === title);
  assert.ok(by("Lost wakeup in stop()")?.blocking, "a confirmed finding keeps its class");
  assert.equal(by("Disabled mask applied"), undefined, "a rejected candidate's finding is dropped");
  assert.equal(by("Mask errors dropped")?.blocking, false, "an unsure candidate never blocks");
  assert.equal(by("Own finding")?.n, 4, "a dropped finding keeps the numbers after it");
  assert.equal(by(naming.title)?.blocking, false, "a candidate no finding covered is kept, not blocking");
  assert.ok(a.rejected === 1 && a.unsure > 1, "verdicts are counted, a missing one as unsure");
  assert.equal(findingsOf(applyVerdicts(report, merged, false).report.findings, 1).find((f) => f.title === "Own finding"), undefined, "without the own pass the integrator adds nothing of its own");
});
