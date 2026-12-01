// The plan word in the parser, and a plan that found nothing to implement.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "../src/commands/parse.ts";
import { planEnd } from "../src/task/kinds/plan.ts";
import type { Task } from "../src/task/contract.ts";

const words = (text: string): string[] => {
  const p = parse(text);
  return p.kind === "commands" ? p.parts.map((x) => x.word) : [];
};

test("plan is a command only on its own or in review and plan; in a sentence it is part of the words", () => {
  assert.deepEqual(words("review and plan"), ["review", "plan"]);
  assert.deepEqual(words("plan"), ["plan"]);
  assert.deepEqual(words("Stop. We need to plan this first."), ["hold"]);
  const fix = parse("fix the CSV export and plan the docs update");
  assert.ok(fix.kind === "commands" && fix.parts.length === 1 && fix.parts[0]!.word === "fix");
  assert.match("text" in fix.parts[0]! ? fix.parts[0].text ?? "" : "", /plan the docs update/);
  const implement = parse("implement: store it per document, plan for both formats");
  assert.ok(implement.kind === "commands" && !implement.parts.some((x) => x.word === "plan"));
  assert.ok(implement.parts.some((x) => x.word === "fix" && "text" in x && x.text?.includes("plan for both formats")));
});

test("a plan that finds nothing to implement asks to close the issue, and is no failed try", () => {
  const task = { id: 5, kind: "plan", instruction: null } as unknown as Task;
  const end = planEnd(task, { outcome: "nothing-to-do", summary: "The default branch already writes the header row." });
  assert.ok(end.end === "outcome" && end.outcome === "needs-decision");
  const q = end.result.question;
  assert.ok(q && q.text.includes("already writes the header row"));
  assert.deepEqual(q.recommendation, [{ word: "close", reason: { as: "completed" } }]);
  assert.ok(q.options.some((o) => o.commands.some((c) => c.word === "plan")), "a maintainer can still have it planned");
});
