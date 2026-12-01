// AutoCraft CI (src/autoci): a new head gets a build task and an in-progress "AutoCraft CI" check; a newer PR head supersedes the
// older run (task cancelled, check completed as cancelled); the default branch keeps its oldest run while none has completed since;
// and AutoCraft's CI readers count the check as CI while still leaving out AutoCraft's own merge check.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ciPass } from "../src/autoci/index.ts";
import { parseChecks } from "../src/github/pr-checks.ts";
import { reposWithNoCi } from "../src/merge/no-ci.ts";
import type { ExecResult } from "../src/github/exec.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); current = null; });

const sha = (c: string): string => c.repeat(40);
type Call = { method: string; path: string; body: { name?: string; head_sha?: string; status?: string; conclusion?: string; details_url?: string; output?: { title?: string } } };

async function pass(w: World, calls: Call[]): Promise<void> {
  let id = 100 + calls.length;
  await ciPass(w.db, {
    mint: async () => "installation-token",
    exec: async (cmd, args, opts): Promise<ExecResult> => {
      assert.equal(cmd, "gh");
      calls.push({ method: args[2]!, path: args[3]!, body: JSON.parse(opts?.input ?? "{}") as Call["body"] });
      return { code: 0, stdout: JSON.stringify({ id: id++ }), stderr: "" };
    },
  });
}

const mainHead = (w: World, head: string, at: string) => w.db.prepare("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'running', '[]', '[]', ?, ?, ?)").run(head, at, at, at);
const tasks = (w: World) => w.rows("SELECT id, number, head_sha AS head, state FROM build_tasks WHERE step = 'autocraft-ci' ORDER BY id");

test("a new head runs and posts its check; a newer head supersedes the PR's run; the default branch keeps its oldest run", async (t) => {
  const w = (current = await (await world()).repo());
  const baseUrl = process.env.AUTOCRAFT_BASE_URL;
  t.after(() => { if (baseUrl === undefined) delete process.env.AUTOCRAFT_BASE_URL; else process.env.AUTOCRAFT_BASE_URL = baseUrl; });
  process.env.AUTOCRAFT_BASE_URL = "https://dash.invalid";
  await w.pr(1, { head: sha("a") });
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = 1").run();
  await mainHead(w, sha("1"), T0);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('ci:app', 'autocraft')").run();
  // The repo's CI is AutoCraft's: it counts as having CI before any check of it was read.
  assert.equal((await reposWithNoCi(w.db, ["app"])).has("app"), false);

  const calls: Call[] = [];
  await pass(w, calls);
  assert.deepEqual((await tasks(w)).map((t) => [t.number, t.head, t.state]), [[null, sha("1"), "queued"], [1, sha("a"), "queued"]]);
  assert.deepEqual(calls.map((c) => [c.method, c.body.head_sha, c.body.status]), [["POST", sha("1"), "in_progress"], ["POST", sha("a"), "in_progress"]]);
  assert.ok(calls.every((c) => c.body.name === "AutoCraft CI" && /^https:\/\/dash\.invalid\/ci\/\d+\/log$/.test(c.body.details_url ?? "")));

  // The PR moves to b and the default branch to 2: the PR's run at a ends; the branch's run at 1 stays, none having completed.
  calls.length = 0;
  await w.db.prepare("UPDATE items SET head_oid = ? WHERE repo = 'app' AND number = 1").run(sha("b"));
  await mainHead(w, sha("2"), T1);
  await w.db.prepare("UPDATE build_tasks SET state = 'running', started_at = ? WHERE step = 'autocraft-ci'").run(T1);
  await pass(w, calls);
  const after = await tasks(w);
  assert.equal(after.find((t) => t.head === sha("a"))?.state, "cancelled");
  assert.equal(after.find((t) => t.head === sha("1"))?.state, "running");
  assert.ok(after.some((t) => t.head === sha("b")) && after.some((t) => t.head === sha("2")));
  const ended = calls.find((c) => c.method === "PATCH" && c.body.status === "completed");
  assert.equal(ended?.body.conclusion, "cancelled");
  assert.ok(calls.some((c) => c.method === "POST" && c.body.head_sha === sha("b")));

  // Head 1's run completes; then a third head supersedes head 2's run, since the branch had a completed run since 2 was queued.
  calls.length = 0;
  await w.db.prepare("UPDATE build_tasks SET state = 'done', ended_at = ?, results = ? WHERE head_sha = ?").run(T1, JSON.stringify([{ step: "test", exitCode: 0, durationMs: 1000, timedOut: false }]), sha("1"));
  await pass(w, calls);
  assert.ok(calls.some((c) => c.body.status === "completed" && c.body.conclusion === "success"));
  await mainHead(w, sha("3"), "2026-01-03T00:00:00Z");
  await pass(w, calls);
  assert.equal((await tasks(w)).find((t) => t.head === sha("2"))?.state, "cancelled");
});

test("CI reads count the AutoCraft CI check and leave out AutoCraft's merge check", () => {
  const node = (contexts: object[]) => ({
    number: 7, state: "OPEN", isDraft: false, headRefOid: sha("c"), mergeable: "MERGEABLE", maintainerCanModify: true,
    commits: { nodes: [{ commit: { oid: sha("c"), checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: contexts } } } }] },
  });
  const merge = { __typename: "CheckRun", name: "AutoCraft merge", status: "IN_PROGRESS", conclusion: null, checkSuite: { workflowRun: null } };
  const ci = (conclusion: string) => ({ __typename: "CheckRun", name: "AutoCraft CI", status: "COMPLETED", conclusion, checkSuite: { workflowRun: null } });
  const [red] = parseChecks("app", { pr7: node([merge, ci("FAILURE")]) } as never);
  assert.deepEqual(red!.checks.map((c) => c.name), ["AutoCraft CI"]);
  assert.equal(red!.overall, "failure");
  const [green] = parseChecks("app", { pr7: node([merge, ci("SUCCESS")]) } as never);
  assert.equal(green!.overall, "success");
});
