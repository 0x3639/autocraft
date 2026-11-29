// The harness merge kinds (design 3.3) on a real git clone: a clean update is pushed as a merge commit with no model call; a
// conflicting update fails its try, naming the files; a conflict task seeds the item session at the merge commit with markers,
// sends markers left behind back to the session, and pushes the resolved tree as the merge commit.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EMPTY_TREE, exec, Git } from "../src/github/git.ts";
import type { GateDeps } from "../src/task/gate.ts";
import type { GateInput, SessionReport, Task, TaskRun } from "../src/task/contract.ts";
import type { SessionDeps, TurnRequest } from "../src/task/session.ts";
import type { Seed, WorkspaceDeps } from "../src/task/workspace.ts";
import { runConflict } from "../src/task/kinds/conflict.ts";
import type { TreeReader } from "../src/task/protected.ts";
import { runUpdate, type MergeSide } from "../src/task/kinds/update.ts";
import type { Db } from "./helpers/raw-db.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 7 };
const who = { name: "Test", email: "test@invalid" };

async function repo(root: string) {
  const git = new Git(exec, root, "demo");
  await git.init();
  const commit = async (files: Record<string, string>, parents: string[]): Promise<string> => {
    const tree = await git.withFiles(EMPTY_TREE, Object.entries(files).map(([path, content]) => ({ path, mode: "100644", content })), join(root, `index-${Math.random()}`));
    return await git.commitMerge(tree, parents, "c\n", who);
  };
  const base = await commit({ "a.txt": "one\ntwo\nthree\n", "b.txt": "x\n" }, []);
  const main = await commit({ "a.txt": "ONE\ntwo\nthree\n", "b.txt": "x\n" }, [base]);
  const clean = await commit({ "a.txt": "one\ntwo\nthree\n", "b.txt": "y\n" }, [base]);
  const conflicting = await commit({ "a.txt": "uno\ntwo\nthree\n", "b.txt": "y\n" }, [base]);
  const side = (head: string): MergeSide => ({ git, head, defaultBranch: "main", defaultHead: main });
  return { git, main, clean, conflicting, side };
}

const task = (kind: Task["kind"], head: string): Task => ({
  id: 1, item, kind, scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: head,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null,
  createdAt: "2026-01-01T00:00:00Z", endedAt: null,
});
const run: TaskRun = {
  id: 1, taskId: 1, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: "2026-01-01T00:00:00Z",
  endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null,
};

/** The rows the gate's lease reads: task 1 running at `head`, and an item a maintainer approved for merge at that head. */
async function leased(db: Db, kind: Task["kind"], head: string): Promise<void> {
  await db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, updated_at)
    VALUES ('demo', 7, 'pr', 'working', 'merge', 'maintainer', ?, ?, ?)`).run(run.claimedAt, head, run.claimedAt);
  await db.prepare("INSERT INTO tasks (id, repo, number, kind, pushes, state, head_at_start, created_at) VALUES (1, 'demo', 7, ?, 1, 'running', ?, ?)")
    .run(kind, head, run.claimedAt);
}

function gateSeams(checked: GateInput[], pushed: GateInput[], tree: TreeReader): GateDeps {
  return {
    tree: async () => tree,
    lint: async () => [],
    pushCheck: async (i) => { checked.push(i); return []; },
    push: async (i) => { pushed.push(i); return { ok: true, head: i.commit }; },
    licences: async () => new Map(),
  };
}

test("a clean update needs no model and pushes a merge commit; a conflict fails the update try", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?)").run(r.clean);
    await leased(db, "update", r.clean);
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const deps = { gate: gateSeams(checked, pushed, r.git), recordGate: async () => {}, identity: async () => who };

    const end = await runUpdate(db, task("update", r.clean), run, { ...deps, source: async () => r.side(r.clean) });
    assert.equal(end.end === "outcome" && end.outcome, "pushed");
    assert.equal(checked.length, 0, "a clean merge runs no push check");
    assert.equal(pushed.length, 1);
    const sha = end.end === "outcome" && end.outcome === "pushed" ? end.pushedHead! : "";
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [r.clean, r.main], "the push is a merge of the head and the default branch");
    assert.equal(await r.git.must(["cat-file", "blob", `${sha}:a.txt`]), "ONE\ntwo\nthree\n");

    const conflict = await runUpdate(db, task("update", r.conflicting), run, { ...deps, source: async () => r.side(r.conflicting) });
    assert.equal(conflict.end === "outcome" && conflict.outcome, "failed");
    assert.match(conflict.end === "outcome" && conflict.outcome === "failed" ? conflict.why : "", /a\.txt/);
    assert.equal(pushed.length, 1, "a conflicting update pushes nothing");
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a conflict starts a session at the merge commit and pushes the resolved merge", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?)").run(r.conflicting);
    await leased(db, "conflict", r.conflicting);
    const seeds: Seed[] = [];
    const resolutions = ["<<<<<<< ours\nuno\n=======\nONE\n>>>>>>> theirs\ntwo\nthree\n", "uno\ntwo\nthree\n"];
    const workspace: WorkspaceDeps = {
      async workspaceFor(_db, s, seed) { seeds.push(seed); return { id: "1", repo: s.item.repo, head: seed.ref! }; },
      async placeInputs() {},
      async readChange(_db, _ws, base) {
        // The pod's tree after the session's edit, committed on the seed as the real reader does.
        const tree = await r.git.withFiles(`${base}^{tree}`, [{ path: "a.txt", mode: "100644", content: resolutions.shift()! }], join(root, `index-${Math.random()}`));
        return { commit: await r.git.commit(tree, base, "resolved\n", who), diff: [{ path: "a.txt", status: "modified", patch: "diff --git a/a.txt b/a.txt\n" }] };
      },
      async releaseWorkspace() {},
    };
    const turns: TurnRequest[] = [];
    const session: SessionDeps = {
      async turn(o) { turns.push(o); return { callId: String(turns.length), report: { outcome: "pushed", summary: "Resolve a.txt" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running",
      workspace,
      recordGate: async () => {},
      inputs: {
        item: async () => ({ title: "Spanish numbers", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => "diff --git a/a.txt b/a.txt\n", ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const end = await runConflict(db, task("conflict", r.conflicting), run, {
      session, gate: gateSeams(checked, pushed, r.git), identity: async () => who, source: async () => r.side(r.conflicting),
    });

    assert.equal(seeds[0]!.at, "merge-commit");
    const seed = seeds[0]!.ref!;
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", seed])).trim().split(" ").slice(1), [r.conflicting, r.main]);
    assert.match(await r.git.must(["cat-file", "blob", `${seed}:a.txt`]), /^<{7} /m, "the session is seeded with the conflict markers");
    assert.match(turns[0]!.prompt, /- a\.txt/, "the prompt names the conflicted file");
    assert.equal(turns.length, 2, "markers left behind go back to the session");
    assert.match(turns[1]!.prompt, /conflict marker/);
    assert.equal(checked.length, 1, "the push check runs only on a resolution without markers");
    assert.match(checked[0]!.scopeSentence, /own change is the same/);
    assert.match(checked[0]!.scopeSentence, /\+uno/, "the push check sees how the PR's own change differs");

    assert.equal(end.end === "outcome" && end.outcome, "pushed");
    const sha = end.end === "outcome" && end.outcome === "pushed" ? end.pushedHead! : "";
    assert.equal(sha, pushed[0]!.commit);
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [r.conflicting, r.main], "the markers never reach the branch");
    assert.equal(await r.git.must(["cat-file", "blob", `${sha}:a.txt`]), "uno\ntwo\nthree\n");
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});
