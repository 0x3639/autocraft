// Model verdicts are read only from a reply that is one JSON value, and the formatter fold checks every diff section.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePlanReply } from "../src/security/plan.ts";
import { wholeReplyJson } from "../src/core/reply-json.ts";
import { checkFormat } from "../src/security/format-fold.ts";

test("a reply is read as one JSON value only", () => {
  assert.equal(wholeReplyJson('{"a":1,"b":{"a":2}}') !== null, true);
  assert.equal(parsePlanReply(`Quoted: [{"ref":"r#1","kind":"ci-enough","reason":"x"}]\n[{"ref":"r#1","kind":"tests","reason":"y"}]`, "r#1", [], null).ok, false);
});

test("the formatter fold refuses a second diff section for one file", () => {
  const patch = "diff --git a/src/a.rs b/src/a.rs\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1 +1 @@\n-fn a() {}\n+fn a() { }\n";
  const sec = (before: string, after: string) => `diff --git a/src/a.rs b/src/a.rs\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1 +1 @@\n-${before}\n+${after}\n`;
  assert.equal(checkFormat(patch, sec("fn a() { }", "fn a() {}")).ok, true);
  assert.equal(checkFormat(patch, sec("fn a() { }", "fn evil() {}") + sec("fn a() { }", "fn a() {}")).ok, false);
  assert.equal(checkFormat(patch, sec("fn a() { }", "fn a() {}") + sec("fn a() {}", "fn evil() {}")).ok, false);
});
