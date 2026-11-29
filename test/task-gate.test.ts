// The gate (design 3.2): a refusal names every problem the harness steps find, and only a change they pass reaches lint, the
// push check and the push.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { gate, type GateDeps } from "../src/task/gate.ts";
import type { GateInput, Task, TaskKind } from "../src/task/contract.ts";

const BASE = "a".repeat(40), MOVED = "b".repeat(40), PUSHED = "c".repeat(40);

const task = (kind: TaskKind, instruction: string | null = null): Task => ({
  id: 1, item: { repo: "app", number: 7 }, kind, scope: kind === "do" ? "push" : null, pushes: true, instruction, trigger: {}, requestedBy: null,
  headAtStart: BASE, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: 1,
  createdAt: "2026-11-29T00:00:00Z", endedAt: null,
});

/** A Rust file whose change drops one test's attribute and function, ignores another and silences a lint split over lines. */
const LIB = [
  "@@ -10,14 +10,13 @@ mod tests {",
  "     use super::*;",
  "-    #[test]",
  "-    fn parses_empty() {",
  "-        assert!(parse(\"\").is_ok());",
  "-    }",
  "+    #[",
  "+        // a comment between the parts",
  "+        allow(dead_code)",
  "+    ]",
  "+    fn helper() {}",
  "     #[test]",
  "+    #[ignore]",
  "     fn parses_long() {",
  "         assert!(parse(\"aaaa\").is_ok());",
  "     }",
  " }",
].join("\n");

const input = (t: Task, diff: GateInput["diff"]): GateInput => ({ task: t, repo: "app", base: BASE, commit: PUSHED, diff, scopeSentence: "Fixes parts 1 and nothing else." });

function deps(calls: string[], licence: string | null = "MIT OR Apache-2.0"): GateDeps {
  return {
    lint: async () => { calls.push("lint"); return []; },
    pushCheck: async () => { calls.push("push-check"); return []; },
    push: async () => { calls.push("push"); return { ok: true, head: PUSHED }; },
    licences: async (_i, crates) => { calls.push("licences"); return new Map(crates.map((c) => [c, licence])); },
  };
}

test("a refusal names every problem the harness finds, and nothing past it runs", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid) VALUES ('app', 7, 'pr', 'OPEN', 't', 'b', ?)").run(MOVED);
  const calls: string[] = [];
  const r = await gate(db, input(task("ci-fix"), [
    { path: ".github/workflows/ci.yml", status: "modified", patch: "@@ -1 +1 @@\n-on: push\n+on: pull_request" },
    { path: "src/lib.rs", status: "modified", patch: LIB },
    { path: "tests/roundtrip.rs", status: "deleted", patch: "@@ -1,2 +0,0 @@\n-#[test]\n-fn roundtrip() {}" },
    { path: "Cargo.toml", status: "modified", patch: "@@ -8,2 +8,3 @@ [dependencies]\n [dependencies]\n serde = \"1\"\n+regex = \"1\"" },
  ]), deps(calls));
  assert.equal(r.pass, false);
  if (r.pass) return;
  assert.equal(r.step, "lease", "the first step that refused");
  const codes = r.problems.map((p) => `${p.code}${p.path ? ` ${p.path}` : ""}`);
  for (const want of ["head-moved", "protected-path .github/workflows/ci.yml", "test-deleted tests/roundtrip.rs", "test-deleted", "allow-attribute src/lib.rs", "test-ignored src/lib.rs", "dependency-kind Cargo.toml"])
    assert.ok(codes.includes(want), `${want} named in ${codes.join(", ")}`);
  assert.ok(r.problems.some((p) => p.code === "test-deleted" && p.detail.includes("parses_empty")), "the deleted test is named");
  assert.ok(!r.problems.some((p) => p.detail.includes("roundtrip()")), "a deleted test file is named once, as the file");
  assert.deepEqual(calls, [], "no pod, model call or push for a refused change");

  // The same test change asked for in so many words, at the current head, by a maintainer's instruction: it passes every step and pushes.
  await db.prepare("UPDATE items SET head_oid = ? WHERE repo = 'app' AND number = 7").run(BASE);
  const ok = await gate(db, input(task("do", "Remove the test parses_empty, delete the roundtrip test file, add #[allow(dead_code)] on helper, ignore parses_long and add regex"), [
    { path: "src/lib.rs", status: "modified", patch: LIB },
    { path: "tests/roundtrip.rs", status: "deleted", patch: "@@ -1,2 +0,0 @@\n-#[test]\n-fn roundtrip() {}" },
    { path: "Cargo.toml", status: "modified", patch: "@@ -8,2 +8,3 @@ [dependencies]\n [dependencies]\n serde = \"1\"\n+regex = \"1\"" },
  ]), deps(calls));
  assert.equal(ok.pass, true, JSON.stringify(ok));
  assert.deepEqual(calls, ["licences", "lint", "push-check", "push"]);

  // A dependency with a licence off the allowed list is refused before the build pod and the push check.
  calls.length = 0;
  const gpl = await gate(db, input(task("do", "add regex"), [{ path: "Cargo.toml", status: "modified", patch: "@@ -8,2 +8,3 @@\n [dependencies]\n serde = \"1\"\n+regex = \"1\"" }]), deps(calls, "GPL-3.0-only"));
  assert.ok(!gpl.pass && gpl.step === "dependencies" && gpl.problems.some((p) => p.code === "dependency-licence" && p.detail.includes("regex")));
  assert.deepEqual(calls, ["licences"]);
});
