// AutoCraft's own commits, branches and pull requests under the app identity, where `gh api user` cannot be answered (an
// installation token has no user): a batch is built with merge commits authored as the app's bot, and an implementation PR
// opens on the repo itself. An implement try whose push failed in the github layer is pushed again by the next try with no
// model call. GitHub and git are faked.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { runQueue, type MergeEvent, type MergeQueue } from "../src/merge/adapter.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { endRun, insertRun, insertTask, moveTask } from "../src/data/task/index.ts";
import { infraLayerOf } from "../src/effects/infra.ts";
import type { Exec, ExecResult } from "../src/github/git.ts";
import { pipelineLogin } from "../src/github/pipeline-account.ts";
import { slugOf } from "../src/owners.ts";
import type { GateResult, SessionReport } from "../src/task/contract.ts";
import { implementKind, openImplementationPr, prepareImplement, type PrDeps } from "../src/task/kinds/implement.ts";
import { runTask, type SessionDeps } from "../src/task/session.ts";
import { appLane } from "./acting.ts";
import { T0, T1, tmpdir, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); installFactsDeps({}); });

const bot = { slug: () => "autocraft-bot", botId: async () => 99 };
const BOT_EMAIL = "99+autocraft-bot[bot]@users.noreply.github.com";
const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
const forbidden: ExecResult = { code: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)" };
/** The command's own arguments, without the `-c key=value` pairs git is run with. */
const own = (args: string[]): string[] => {
  const a = [...args];
  while (a[0] === "-c") a.splice(0, 2);
  return a;
};

async function appWorld() {
  const w = (current = await (await world()).repo());
  await w.acting();
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  return w;
}

test("under the app identity a batch is built and opened as the app's bot, with no user account", async () => {
  const w = await appWorld();
  installFactsDeps({ freshness: async () => ({ fresh: false, why: "main moved" }), sensitive: async () => [] });
  for (const n of [2, 3]) {
    await w.pr(n);
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, 'batch', ?, ?)`).run(n, AUTO_RULE, T0, `sha${n}`, T0, `sha${n}`, T0, T0);
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, `sha${n}`, T0, T0);
  }
  const base = w.gh.batchDeps();
  const authors: string[] = [], pushes: string[] = [];
  let userReads = 0;
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "api" && args[1] === "user") { userReads++; return forbidden; }
    const a = own(args);
    if (cmd === "git" && a[0] === "commit-tree") authors.push(opts?.env?.GIT_AUTHOR_EMAIL ?? "");
    if (cmd === "git" && a[0] === "push") pushes.push(a.find((x) => x.startsWith("https://")) ?? "");
    return base.exec(cmd, args, opts);
  };
  const queue: MergeQueue = {
    repo: "app",
    entries: [2, 3].map((n, i) => ({ item: { repo: "app", number: n }, head: `sha${n}`, approver: null, rank: { redMain: false, weight: 5, startedAt: `2026-01-01T00:0${i}:00Z` }, fresh: false, redMain: null })),
  };
  const events: MergeEvent[] = [];
  await runQueue(w.db, queue, { id: 1, resumes: 0 }, {
    merge: w.gh.mergeDeps(), batch: { ...base, exec, bot, writer: appLane(w.gh.querier) }, log: () => {}, apply: async (e) => { events.push(e); },
  });

  const joined = events.filter((e) => e.kind === "joined-batch").map((e) => e.item.number).sort();
  assert.deepEqual(joined, [2, 3], "both PRs join the batch");
  assert.ok(authors.length >= 2 && authors.every((a) => a === BOT_EMAIL), "every merge commit is the bot's");
  assert.deepEqual(pushes, [`https://github.com/${slugOf("app")}.git`], "the batch branch goes to the repo itself, the app has no fork");
  assert.ok(w.gh.writesOf("pr").length > 0, "the batch PR opens");
  assert.equal(w.gh.writesOf("assign").length, 0, "the bot is assigned nothing");
  assert.equal(userReads, 0, "no user account is asked for");
  assert.equal(await pipelineLogin(w.db), "", "the bot is not recorded as the pipeline login");
});

test("an implement try whose push failed is pushed again by the next try with no model call", async () => {
  const w = await appWorld();
  const db = w.db;
  await w.issue(24, { title: "Add a greeting" });
  await db.prepare("INSERT INTO item_state (repo, number, kind, state, goal, started_by, started_at, started_via, updated_at) VALUES ('app', 24, 'issue', 'working', 'implement', 'op', ?, 'github', ?)").run(T0, T0);
  const SEED = "5".repeat(40), CHANGE = "6".repeat(40);
  const item = { repo: "app", number: 24 };
  const queued = await insertTask(db, { item, kind: "implement", scope: null, pushes: true, instruction: "", trigger: {}, requestedBy: null, headAtStart: null }, T0);
  await moveTask(db, queued.id, ["queued"], { state: "running", at: T0 });
  const task = { ...queued, state: "running" as const };

  let pushFails = 1, userReads = 0;
  const prs: string[][] = [];
  const exec: Exec = async (cmd, args) => {
    if (cmd === "gh" && args[0] === "api" && args[1] === "user") { userReads++; return forbidden; }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list") return ok("");
    if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
      prs.push(args);
      await db.prepare("INSERT INTO items (repo, number, kind, state, title, author, head_oid, created_at, updated_at) VALUES ('app', 31, 'pr', 'OPEN', 'Add a greeting', 'autocraft-bot', ?, ?, ?)").run(CHANGE, T1, T1);
      return ok(`https://github.com/${slugOf("app")}/pull/31\n`);
    }
    const a = own(args);
    if (cmd === "git" && a[0] === "rev-parse" && a[1] === "--git-dir") return ok(".\n");
    if (cmd === "git" && a[0] === "push") return pushFails-- > 0 ? { code: 1, stdout: "", stderr: "remote: Internal Server Error" } : ok();
    if (cmd === "git" && a[0] === "cat-file") return a[2] === `${CHANGE}^{commit}` ? ok() : { code: 1, stdout: "", stderr: "missing" };
    if (cmd === "git" && a[0] === "rev-parse" && a[1] === `${CHANGE}^`) return ok(`${SEED}\n`);
    if (cmd === "git" && a[0] === "show") return ok("Add a greeting\n");
    throw new Error(`unexpected ${cmd} ${a.join(" ")}`);
  };
  const pr: PrDeps = { exec, root: tmpdir("implement"), querier: w.gh.querier, now: () => T1, bot, writer: appLane(w.gh.querier) };

  let calls = 0;
  const deps: SessionDeps = {
    async turn() { calls++; return { callId: String(calls), report: { outcome: "pushed", summary: "Add a greeting" } satisfies SessionReport, cost: 0 }; },
    taskState: async () => "running",
    workspace: {
      workspaceFor: async (_db, s, seed) => ({ id: String(s.id), repo: s.item.repo, head: seed.ref! }),
      placeInputs: async () => {},
      readChange: async () => ({ commit: CHANGE, diff: [{ path: "src/lib.rs", status: "modified", patch: "diff --git a/src/lib.rs b/src/lib.rs\n" }] }),
      releaseWorkspace: async () => {},
    },
    // The gate's push step: the checks before it passed.
    async gate(d, input): Promise<GateResult> {
      try {
        const r = await openImplementationPr(d, input, pr);
        return r.ok ? { pass: true, head: r.head, pr: r.pr, steps: [] } : { pass: false, step: "push", problems: [{ step: "push", code: "push-refused", detail: r.detail }] };
      } catch (e) {
        const layer = infraLayerOf(e);
        if (!layer) throw e;
        return { pass: false, step: "push", problems: [], infra: { layer, error: (e as Error).message } };
      }
    },
    inputs: {
      item: async () => ({ title: "Add a greeting", body: "Say hello.", comments: [] }),
      parts: async () => [], question: async () => null, prDiff: async () => ({ ok: true, text: "" }), ciLogs: async () => [], ownerStatements: async () => [],
      defaultHead: async () => SEED,
    },
  };
  const kind = { ...implementKind, beforeRun: (d: typeof db, t: typeof task) => prepareImplement(d, t, { ...pr, defaultHead: async () => SEED, open: (x, input) => openImplementationPr(x, input, pr) }) };

  const run1 = await insertRun(db, { taskId: task.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: T0 });
  const first = await runTask(db, task, run1, kind, deps);
  assert.deepEqual(first.end === "infra" && first.layer, "github", "the failed push ends the try in the github layer");
  assert.equal(calls, 1);
  await endRun(db, run1.id, first, { at: T1 });

  const run2 = await insertRun(db, { taskId: task.id, try: 2, runner: null, callId: null, workspaceId: null, claimedAt: T1 });
  const second = await runTask(db, task, run2, kind, deps);
  assert.equal(calls, 1, "the retry makes no model call");
  assert.ok(second.end === "outcome" && second.outcome === "pushed" && second.pushedHead === CHANGE && second.result.openedPr === 31, "the retry pushes the same change and opens its PR");
  assert.equal(prs.length, 1);
  const head = prs[0]![prs[0]!.indexOf("--head") + 1]!;
  assert.match(head, new RegExp(`^${slugOf("app").split("/")[0]}:autocraft/impl-24`), "the PR's branch is in the repo itself");
  assert.equal(userReads, 0, "no user account is asked for");
  assert.equal(await pipelineLogin(db), "");
});
