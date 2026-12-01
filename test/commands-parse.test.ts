import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "../src/commands/parse.ts";
import type { Parsed } from "../src/commands/parsed.ts";

const words = (p: Parsed): string[] => (p.kind === "commands" ? p.parts.map((x) => x.word) : [p.kind]);
const fixText = (p: Parsed): string | undefined => {
  const fix = p.kind === "commands" ? p.parts.find((x) => x.word === "fix" && "text" in x) : undefined;
  return fix && "text" in fix ? fix.text : undefined;
};

test("everything after a command word's colon is its instructions, as written, whatever command words they hold", () => {
  const list = [
    "- Fold builds into workspaces: drop the separate build pipeline",
    "- Access: one workspaces permission per person, granted by an operator",
    "- Fix the review's remaining findings.",
    "- Merge main first and keep the author's commits.",
  ].join("\n");
  const fixUp = parse(`fix-up:\n${list}`);
  assert.deepEqual(words(fixUp), ["fix-up", "fix"]);
  assert.ok(fixText(fixUp)?.startsWith("- Fold builds into workspaces: drop") && fixText(fixUp)?.includes("findings.\n- Merge main first"), "line breaks and inner colons stay");

  const merged = parse(`fix-up and merge, urgent: rename the helper\nthen merge the two loaders into one`);
  assert.deepEqual(words(merged), ["fix-up", "merge", "fix", "weight"], "the command line before the colon sets the merge and the weight");
  assert.ok(fixText(merged)?.includes("merge the two loaders"));

  const impl = parse("implement:\nstore the setting per document\nclose the dialog after saving");
  assert.deepEqual(words(impl), ["implement", "fix"]);
  assert.ok(fixText(impl)?.includes("\nclose the dialog"));

  // A merge named only inside the instructions approves nothing.
  assert.ok(!words(parse("fix-up: rename the helper, then merge")).includes("merge"));
});

test("plain commands read as before, and a command word inside a sentence of the person's own runs nothing", () => {
  assert.deepEqual(words(parse("review and merge")), ["review", "merge"]);
  assert.deepEqual(words(parse("fix-up and merge")), ["fix-up", "merge"]);
  assert.deepEqual(words(parse("fix the UV seam normals, then merge")), ["fix", "merge"]);
  assert.deepEqual(words(parse("weight 8")), ["weight"]);
  assert.equal(parse("The export path is wrong on Windows; fix the separator handling, then merge.").kind, "ambiguous");
});
