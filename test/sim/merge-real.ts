// The real merge mechanics (src/merge/adapter.ts `runQueue`: direct merges, the merge train, splits, failed-alone) over the
// simulated GitHub. Its seams are faked here: git (a commit is the set of PRs it holds, so a batch tip's CI follows from what is
// in it), gh, GitHub's GraphQL reads, the merge command, the bot and the app and user lanes. A batch PR is a simulated PR of
// its own whose CI fails when what it holds fails together; its merge lands its members on the default branch. The merge train
// (src/merge/train) runs over the same simulated GitHub through `trainMerge`, at the end of the file.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../../src/db/index.ts";
import { SCRATCH } from "../scratch.ts";
import type { ExecResult, Exec } from "../../src/github/git.ts";
import { itemId, type FailingTest, type ItemId, type ItemKey } from "../../src/item/contract.ts";
import { runQueue, type MergeAdapter, type MergeEvent, type MergeJob } from "../../src/merge/adapter.ts";
import type { MergeEvent as TrainEvent, TrainPassResult } from "../../src/merge/train/events.ts";
import { notBuilt, type Car, type CarCi, type CarCiState, type CarRun, type FirstFailure, type PassCtx, type TrainDeps } from "../../src/merge/train/types.ts";
import type { FailureOptions } from "../../src/merge/train/failure.ts";
import type { CulpritCalls } from "../../src/merge/train/culprit.ts";
import type { CulpritAnswer } from "../../src/merge/train/culprit-ask.ts";
import { CAR_ENDED, MEMBER_LEFT, NOT_GRANTED } from "../../src/merge/train/ci.ts";
import { recordCarRuns, updateCars, type CarPatch } from "../../src/data/merge/train.ts";
import { loadItemRows } from "../../src/data/item/index.ts";
import type { CiFailure } from "../../src/task/ci-logs.ts";
import type { BatchDeps, CarFreshness } from "../../src/merge/batch.ts";
import type { FreshnessRead } from "../../src/merge/fresh.ts";
import type { CommandResult, MergeDeps } from "../../src/merge/index.ts";
import type { LaneDeps } from "../../src/github/user-lane.ts";
import type { Querier } from "../../src/mirror.ts";
import { validating } from "../gql.ts";
import { atSimTime } from "./clock.ts";
import type { SimGithub } from "./github.ts";
import { addCommit, holdsOf, pairKey, reaches, SIM_APP, SIM_CHECK, simRunId, type ItemSim, type SimJob, type SimRun, type SimState } from "./world.ts";

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string, code = 1): ExecResult => ({ code, stdout: "", stderr });
/** The command's own arguments, without the `-c key=value` pairs git is run with. */
const own = (args: readonly string[]): string[] => {
  const a = [...args];
  while (a[0] === "-c") a.splice(0, 2);
  return a;
};

export type RealMerge = {
  adapter: MergeAdapter;
  /** How each item's last merge call was made: by a pass's job (direct) or with a batch. */
  calls: Map<ItemId, "job" | "batch">;
  /** Commands the fakes do not answer and errors a pass ended with, with how often: a seam the mechanics use that the simulator lacks. */
  unknown: Map<string, number>;
};

/** `freshness`: the rule mergeDirect reads (the world's, as the facts read it). */
export function realMerge(state: SimState, gh: SimGithub, freshness: FreshnessRead): RealMerge {
  mkdirSync(SCRATCH, { recursive: true });
  const { clock } = state;
  const calls = new Map<ItemId, "job" | "batch">();
  const unknown = new Map<string, number>();
  const miss = (what: string): ExecResult => { unknown.set(what, (unknown.get(what) ?? 0) + 1); return fail(`sim: no answer for ${what}`); };
  const now = () => new Date(clock.ms());

  // ---- git: a commit is the set of PRs it holds
  const content = new Map<string, Set<ItemId>>();
  /** When each commit the fakes made was made: a PR touched after a car was built has that car's CI stale. */
  const madeAt = new Map<string, number>();
  const trees = new Map<string, Set<ItemId>>();
  const branches = new Map<string, string>();
  const itemAt = (repo: string, sha: string): ItemSim | undefined => [...state.items.values()].find((i) => i.key.repo === repo && i.heads.some((h) => h.sha === sha));
  const contentOf = (repo: string, sha: string): Set<ItemId> => {
    const c = content.get(sha);
    if (c) return c;
    const resolved = state.resolutions.get(sha);
    if (resolved) return new Set([resolved.item]);
    const it = itemAt(repo, sha);
    return it ? new Set([itemId(it.key)]) : new Set();
  };
  /** `b` merged into `a` conflicts; a resolution (`by`) settles its PR's conflicts with what the default branch held then. */
  const conflicts = (a: Set<ItemId>, b: Set<ItemId>, by?: { item: ItemId; against: Set<ItemId> }): boolean => {
    for (const y of b) {
      if (a.has(y)) continue;
      const settled = by?.item === y ? by.against : null;
      if (!settled && state.items.get(y)?.mergeable === "conflicting") return true;
      for (const x of a) if (x !== y && !settled?.has(x) && state.textual.has(x < y ? `${x}|${y}` : `${y}|${x}`)) return true;
    }
    return false;
  };
  const repoOfArgs = (a: readonly string[]): string | null => {
    const url = a.find((x) => x.startsWith("https://github.com/"));
    const m = url ? /^https:\/\/github\.com\/[^/]+\/([^/.]+)(?:\.git)?$/.exec(url) : null;
    return m ? m[1]! : null;
  };

  const git = async (args: readonly string[], repoHint: string): Promise<ExecResult> => {
    const a = own(args);
    const repo = repoOfArgs(a) ?? repoHint;
    switch (a[0]) {
      case "init": return ok();
      case "fetch": {
        const spec = a.at(-1) ?? "";
        // The default branch: its head holds what landed on it.
        if (spec.includes(":refs/batch/main")) { const r = state.repos.get(repo); if (r) content.set(r.mainHead, new Set(r.landed.keys())); }
        return ok();
      }
      case "rev-parse": {
        if (a[1] === "--git-dir") return ok(".\n");
        const ref = a[1] ?? "";
        if (ref.endsWith("^{tree}")) return ok(`tree-${ref.slice(0, -7)}\n`);
        if (ref === "refs/batch/main") return ok(`${state.repos.get(repo)?.mainHead ?? ""}\n`);
        const pr = /^refs\/fixup\/pr-(\d+)$/.exec(ref);
        if (pr) { const it = state.items.get(itemId({ repo, number: Number(pr[1]) })); return it?.head ? ok(`${it.head}\n`) : fail("unknown ref"); }
        return ok(`${ref}\n`);
      }
      case "merge-tree": {
        const [x, y] = a.slice(-2) as [string, string];
        const cx = contentOf(repo, x), cy = contentOf(repo, y);
        if (conflicts(cx, cy, state.resolutions.get(y))) return { code: 1, stdout: "", stderr: "" };
        const tree = `t${state.seq++}`.padEnd(40, "0");
        trees.set(tree, new Set([...cx, ...cy]));
        return ok(`${tree}\n`);
      }
      case "commit-tree": {
        const tree = a[1]!;
        const parents = a.flatMap((x, i) => (x === "-p" ? [a[i + 1]!] : []));
        const sha = `c${state.seq++}`.padEnd(40, "0");
        content.set(sha, trees.get(tree) ?? new Set(parents.flatMap((p) => [...contentOf(repo, p)])));
        madeAt.set(sha, clock.ms());
        return ok(`${sha}\n`);
      }
      case "push": {
        const spec = a.find((x) => x.includes(":refs/heads/"));
        if (spec) branches.set(`${repo}:${spec.split(":refs/heads/")[1]!}`, spec.split(":")[0]!.replace(/^\+/, ""));
        return ok();
      }
      case "update-ref": return ok();
      case "for-each-ref": return ok("");
      case "cat-file": return ok();
      case "diff": return ok("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n");
      default: return miss(`git ${a[0]}`);
    }
  };

  // ---- gh: batch PRs, reruns, runs, branch rules
  const batchPrOf = (repo: string, number: number): ItemSim | undefined => {
    const it = state.items.get(itemId({ repo, number }));
    return it?.batchOf !== null ? it : undefined;
  };
  const ghCmd = async (args: readonly string[]): Promise<ExecResult> => {
    const a = [...args];
    const slug = a[a.indexOf("--repo") + 1] ?? "";
    const repo = slug.split("/")[1] ?? "";
    if (a[0] === "api" && a[1] === "user") return fail("gh: Resource not accessible by integration (HTTP 403)");
    // The check runs of a commit (a batch tip): the one simulated check of the PR at that head.
    const runsOf = /^repos\/[^/]+\/([^/]+)\/commits\/([0-9a-f]{40})\/check-runs/.exec(a[1] ?? "");
    if (a[0] === "api" && runsOf) {
      const [, r, sha] = runsOf as unknown as [string, string, string];
      const it = itemAt(r, sha);
      const ci = it?.ci.get(sha);
      const run = ci ? [{ id: simRunId(sha), name: SIM_CHECK, details_url: `https://github.com/sim/${r}/actions/runs/${simRunId(sha)}/job/${simRunId(sha)}`,
        ...(ci.state === "pending" ? { status: "in_progress", conclusion: null } : { status: "completed", conclusion: ci.state === "green" ? "success" : ci.transient ? "timed_out" : "failure", completed_at: now().toISOString() }) }] : [];
      return ok(JSON.stringify({ check_runs: run }));
    }
    // A failed run's log: each failing test on a line of the test step.
    if (a[0] === "run" && a[1] === "view" && a.includes("--log-failed")) {
      const id = Number(a[2]);
      const it = [...state.items.values()].find((i) => i.key.repo === repo && i.head !== null && simRunId(i.head) === id);
      const ci = it?.head ? it.ci.get(it.head) : undefined;
      const job = SIM_CHECK.split(" / ").pop()!;
      return ok((ci?.failing ?? []).map((t) => `${job}\tRun tests\t${t.id} ... FAILED`).join("\n") + "\n");
    }
    if (a[0] === "api" && /\/actions\/runs\/\d+$/.test(a[1] ?? "")) return ok(JSON.stringify({ status: "completed" }));
    if (a[0] === "api" && /\/rules\/branches\//.test(a[1] ?? "")) return ok("[]");
    if (a[0] === "api" && /\/protection\//.test(a[1] ?? "")) return fail("gh: Not Found (HTTP 404)");
    if (a[0] === "api" && /\/branches\/[^/]+$/.test(a[1] ?? "")) return ok(JSON.stringify({ protected: false }));
    if (a[0] === "pr" && a[1] === "list") return ok("");
    if (a[0] === "pr" && a[1] === "create") {
      const head = (a[a.indexOf("--head") + 1] ?? "").split(":").pop()!;
      const tip = branches.get(`${repo}:${head}`);
      if (!tip) return fail("sim: the branch was not pushed");
      const failing = gh.redOf(repo, contentOf(repo, tip));
      const pr = await gh.openOwnPr({ repo, branch: head, head: tip, title: a[a.indexOf("--title") + 1] ?? "batch", failing });
      return ok(`https://github.com/${slug}/pull/${pr.number}\n`);
    }
    if (a[0] === "pr" && a[1] === "close") {
      const n = Number(a[2]);
      if (batchPrOf(repo, n)) await gh.close({ repo, number: n }, SIM_APP);
      return ok();
    }
    if (a[0] === "run" && a[1] === "rerun") {
      const id = Number(a[2]);
      const it = [...state.items.values()].find((i) => i.key.repo === repo && i.batchOf !== null && i.head !== null && simRunId(i.head) === id);
      if (it) await gh.rerun(it.key);
      return ok();
    }
    return miss(`gh ${a.slice(0, 2).join(" ")}`);
  };

  const exec = (repoHint: () => string): Exec => async (cmd, args) => {
    if (cmd === "git") return git(args, repoHint());
    if (cmd === "gh") return ghCmd(args);
    return miss(cmd);
  };

  const querier = simQuerier(state);

  // ---- the merge command: a PR at its head, or a batch PR with its members
  const mergeCommand = async (_cmd: string, args: string[], env?: Record<string, string>): Promise<CommandResult> => {
    const repo = args[0]!.split("/")[1]!;
    const number = Number(args[1]);
    const head = args[args.indexOf("--head") + 1];
    const it = state.items.get(itemId({ repo, number }));
    if (!it || it.state !== "open") return { code: 1, stdout: "", stderr: "the pull request is not open" };
    if (head && it.head !== head) return { code: 1, stdout: "", stderr: "Head branch was modified" };
    if (it.mergeable === "conflicting") return { code: 1, stdout: "", stderr: "the pull request has conflicts" };
    if (it.batchOf !== null) {
      const members = await membersOf(repo, number);
      const sha = await gh.landBatch(it.key, members, null);
      return { code: 0, stdout: `${repo}#${number} MERGED ${sha}\n`, stderr: "" };
    }
    // The lane's token names who the merge is made as: a maintainer's (`sim-<login>`) or the app's installation token.
    const token = Object.values(env ?? {}).find((x) => x.startsWith("sim-")) ?? "";
    const as = token.startsWith("sim-") && token !== "sim-installation-token" ? token.slice(4) : null;
    const sha = await gh.mergeAs(it.key, it.head!, as);
    return { code: 0, stdout: `${repo}#${number} MERGED ${sha}\n`, stderr: "" };
  };
  const membersOf = async (repo: string, pr: number): Promise<{ item: ItemKey; head: string }[]> => {
    const { q } = state;
    const b = await q.get(q.k.selectFrom("main.merge_batches").select("id").where("repo", "=", repo).where("pr_number", "=", pr).orderBy("id", "desc"));
    if (!b) return [];
    const rows = await q.all(q.k.selectFrom("main.merge_batch_prs").select(["number", "head_oid"]).where("batch_id", "=", b.id));
    return rows.map((r) => ({ item: { repo, number: r.number }, head: r.head_oid }));
  };

  // ---- the user lane: a maintainer's token while they are signed in
  const lane: LaneDeps = {
    vault: {
      async userToken(login: string) {
        const { q } = state;
        const t = await q.get(q.k.selectFrom("main.user_tokens").select("status").where("login", "=", login));
        return t && (t.status ?? "ok") === "ok" ? { ok: true as const, access: `sim-${login}` } : { ok: false as const, needsSignIn: true as const };
      },
    } as LaneDeps["vault"],
    permission: async () => "write",
    transports: () => ({ querier, exec: exec(() => "") }),
  };

  const mergeDeps: MergeDeps = { querier, run: mergeCommand, now, mergeCommand: "sim-merge", lane, upToDate: async () => false, freshness };
  // The world's rule for a car (src/merge/fresh.ts's seam): its CI no longer holds once a PR that fails together with one of its members
  // or touches the same lines landed beside it, or once the default branch moved in what a member touches after the car was built.
  const partners = (a: ItemId, b: ItemId): boolean => { const k = a < b ? `${a}|${b}` : `${b}|${a}`; return state.semantic.has(k) || state.textual.has(k); };
  const carFresh = (repo: string): CarFreshness => ({
    at: async (_git, car, mainTip) => {
      const inCar = contentOf(repo, car), onMain = contentOf(repo, mainTip);
      const built = madeAt.get(car) ?? 0;
      for (const m of inCar) {
        if (onMain.has(m)) continue;
        const touched = state.items.get(m)?.touchedAt;
        if (touched != null && touched > built) return { fresh: false, why: `the default branch moved in what ${m} touches` };
        for (const x of onMain) if (!inCar.has(x) && partners(m, x)) return { fresh: false, why: `${x} landed in what ${m} touches` };
      }
      return { fresh: true };
    },
    afterMerge: async (_git, car, head, mainTip) => {
      const pr = itemAt(repo, head);
      if (!pr) return { fresh: true };
      const id = itemId(pr.key), onMain = contentOf(repo, mainTip);
      for (const m of contentOf(repo, car)) if (!onMain.has(m) && partners(m, id)) return { fresh: false, why: `${id} touches what ${m} touches` };
      return { fresh: true };
    },
  });
  const root = mkdtempSync(join(SCRATCH, "sim-merge-"));
  // Bound to the pass's repo: passes of several repos run at once, and git's local commands name no repo.
  const batchDepsOf = (repo: string): BatchDeps => ({
    exec: exec(() => repo), querier, fresh: carFresh(repo), run: mergeCommand, mergeCommand: "sim-merge", now, root,
    mainHead: async (repo) => state.repos.get(repo)?.mainHead ?? null,
    // GitHub's answer through the app, written to repo_permissions as appPermission writes it: the maintainer's access as set up.
    permission: async (_db, login, repo) => {
      const { q } = state;
      const row = await q.get(q.k.selectFrom("main.repo_permissions").select("permission").where("login", "=", login).where("repo", "=", repo));
      if (!row) return { kind: "unavailable" };
      await q.run(q.k.updateTable("main.repo_permissions").set({ checked_at: clock.now() }).where("login", "=", login).where("repo", "=", repo));
      return { kind: "ok", permission: row.permission };
    },
    bot: { slug: () => "autocraft-sim", botId: async () => 99 },
    writer: { mint: async () => "sim-installation-token", appClient: () => querier },
  });

  const adapter: MergeAdapter = {
    run: (db: Db, repo, job, apply) => atSimTime(clock, async () => {
      return await runQueue(db, repo, job, {
        merge: mergeDeps, batch: batchDepsOf(repo), log: process.env.SIM_MERGE_LOG ? (l) => process.stderr.write(`merge ${clock.now().slice(11, 16)} ${l}\n`) : () => {},
        apply: async (e) => {
          if (e.kind === "merge-started") calls.set(itemId(e.item), e.call.by);
          if (apply) await apply(e);
        },
      }).catch((e: unknown) => {
        const what = `a merge pass failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`;
        unknown.set(what, (unknown.get(what) ?? 0) + 1);
        throw e;
      });
    }),
  };
  return { adapter, calls, unknown };
}

/** GitHub's GraphQL reads over the simulated items. */
export function simQuerier(state: SimState): Querier {
  const ciOf = (it: ItemSim): { status: string; conclusion: string | null } | null => {
    const ci = it.head ? it.ci.get(it.head) : undefined;
    if (!ci || ci.state === "pending" || it.awaitingApproval.has(it.head!)) return ci ? { status: "IN_PROGRESS", conclusion: null } : null;
    return ci.state === "green" ? { status: "COMPLETED", conclusion: "SUCCESS" } : { status: "COMPLETED", conclusion: ci.transient ? "TIMED_OUT" : "FAILURE" };
  };
  const prState = (it: ItemSim) => (it.state === "open" ? "OPEN" : it.state === "merged" ? "MERGED" : "CLOSED");
  const repoOfVars = (v: { name?: string }): string => v.name ?? "";
  const querier: Querier = validating({
    spent: 0, remaining: 5000,
    async query(query: string, vars: object) {
      const v = vars as { n?: number; name?: string; id?: string };
      const repo = repoOfVars(v);
      const item = (n: number) => state.items.get(itemId({ repo, number: n }));
      if (query.includes("viewer")) return { viewer: { login: SIM_APP, id: "U-sim" } };
      if (query.startsWith("mutation")) return {};
      if (query.includes("reviewThreads")) return { repository: { pullRequest: { author: null, comments: { nodes: [] }, reviews: { nodes: [] }, formal: { nodes: [] }, reviewThreads: { nodes: [] } } } };
      if (query.includes("latestOpinionatedReviews")) return { repository: { pullRequest: { reviewDecision: null, latestOpinionatedReviews: { nodes: [] } } } };
      if (query.includes("issueOrPullRequest")) {
        const it = item(v.n!);
        return { repository: { issueOrPullRequest: it?.kind === "pr" ? { __typename: "PullRequest", id: `P${v.n}`, state: prState(it), headRefOid: it.head } : { __typename: "Issue", id: `I${v.n}`, state: it ? prState(it) : "OPEN" } } };
      }
      if (v.n !== undefined) {
        const it = item(v.n);
        if (!it) return { repository: { pullRequest: null } };
        const authors = [...new Set(it.heads.map((h) => h.by ?? SIM_APP))];
        return { repository: { pullRequest: {
          id: `P${v.n}`, headRefOid: it.head, baseRefName: state.repos.get(repo)?.defaultBranch ?? "main", state: prState(it), mergeStateStatus: "CLEAN", assignees: { nodes: [] },
          commits: { totalCount: it.heads.length, nodes: authors.map((login) => ({ commit: { authors: { nodes: [{ email: `${login}@sim`, name: login, user: { login } }] } } })) },
        } } };
      }
      // The checks of several PRs at once (src/github/pr-checks.ts checksQuery).
      const nums = [...query.matchAll(/pr(\d+): pullRequest\(number: (\d+)\)/g)].map((m) => Number(m[2]));
      if (nums.length) {
        return { repository: Object.fromEntries(nums.map((n) => {
          const it = item(n);
          if (!it) return [`pr${n}`, null];
          const ci = ciOf(it);
          return [`pr${n}`, {
            number: n, state: prState(it), isDraft: it.draft, headRefOid: it.head, mergeable: it.mergeable.toUpperCase(), mergeStateStatus: "CLEAN", maintainerCanModify: !it.fork, isCrossRepository: it.fork,
            commits: { nodes: [{ commit: { oid: it.head, checkSuites: { nodes: [] }, statusCheckRollup: ci ? { contexts: { nodes: [{ __typename: "CheckRun", name: SIM_CHECK, status: ci.status, conclusion: ci.conclusion, checkSuite: { workflowRun: { databaseId: simRunId(it.head!) } } }] } } : null } }] },
          }];
        })) };
      }
      throw new Error(`sim: no answer for the query ${query.replace(/\s+/g, " ").slice(0, 120)}`);
    },
  });
  return querier;
}

// ---- the merge train over the simulated GitHub ----------------------------------------------------------------------------
//
// The train's modules (src/merge/train) reach GitHub through TrainDeps: git and gh through `exec` (the cache's builds, the default
// branch's push with a lease, branch deletes), GraphQL through `querier`, and the CI of cars through `ci`, a CarCi of the simulated
// job-level runs (github.ts startRuns). The culprit read and the failure logs come in through FailureOptions. A commit here is a node
// of the simulated graph (world.ts): a car's merge commit has the car below (or the default branch) and the PR head as parents, so
// what reaches what, and what a tip holds, follow from the graph as git's would.

/** What the simulator hands one train pass of a repo. */
export type SimTrainPass = {
  db: Db;
  repo: string;
  job: MergeJob;
  /** Applies each event through the reducer as it happens; the pass awaits it before going on. */
  apply: (e: TrainEvent) => Promise<void>;
  /** The simulated GitHub, git and clock, with `ci` the simulated CarCi. */
  deps: TrainDeps;
  /** The simulated culprit read and failure logs (the model read answers from what the simulated world knows). */
  failure: FailureOptions;
  log: (line: string) => void;
};

/** One train pass over the repo's queue, as the merge adapter runs it. */
export type TrainPassRunner = (p: SimTrainPass) => Promise<TrainPassResult>;

/**
 * The train pass the simulator drives. T5 replaces the body with its pass: read the repo's queue under its lease and run
 * src/merge/train/pass.ts with `p.deps` (so `p.deps.ci` replaces githubCarCi) and `p.failure` (FailureOptions for failure.ts), applying
 * every event through `p.apply` and returning the pass's events (empty when applied) and the cars that moved.
 */
export const runTrainPass: TrainPassRunner = async () => notBuilt("the train pass (src/merge/train/pass.ts)");

export type TrainMerge = RealMerge & {
  /** The TrainDeps of a pass over `repo` (one per repo: git's local commands name no repo). */
  depsOf(repo: string): TrainDeps;
  failure: FailureOptions;
  /** Culprit reads asked and answered. */
  culprits: { asked: number; answered: number };
};

const hash = (...parts: string[]): string => createHash("sha1").update(parts.join("\0")).digest("hex");
const iso = (ms: number): string => new Date(ms).toISOString();

/** The merge train over the simulated GitHub. `pass` replaces the train pass (tests drive their own; default runTrainPass). */
export function trainMerge(state: SimState, gh: SimGithub, o: { pass?: TrainPassRunner } = {}): TrainMerge {
  mkdirSync(SCRATCH, { recursive: true });
  const { clock } = state;
  const calls = new Map<ItemId, "job" | "batch">();
  const unknown = new Map<string, number>();
  const culprits = { asked: 0, answered: 0 };
  const miss = (what: string): ExecResult => { unknown.set(what, (unknown.get(what) ?? 0) + 1); return fail(`sim: no answer for ${what}`); };
  const now = () => new Date(clock.ms());
  const querier = simQuerier(state);
  /** Integration branches pushed, `repo:branch` → tip. */
  const branches = new Map<string, string>();
  /** Trees merge-tree wrote: the commits whose PRs they hold. */
  const trees = new Map<string, Set<ItemId>>();

  const repoOfArgs = (a: readonly string[]): string | null => {
    const url = a.find((x) => x.startsWith("https://github.com/"));
    const m = url ? /^https:\/\/github\.com\/[^/]+\/([^/.]+)(?:\.git)?$/.exec(url) : null;
    return m ? m[1]! : null;
  };
  const known = (at: string): boolean => state.graph.has(at) || state.resolutions.has(at);
  /** What a commit holds; a resolution AutoCraft keeps on its side holds its PR. */
  const contentOf = (at: string): Set<ItemId> => {
    const r = state.resolutions.get(at);
    return state.graph.has(at) ? holdsOf(state, at) : r ? new Set([r.item]) : new Set();
  };
  /** `b` merged into `a` conflicts: a PR GitHub calls conflicting, or two PRs that touch the same lines; a resolution settles its PR's. */
  const conflicts = (a: Set<ItemId>, b: Set<ItemId>, by?: { item: ItemId; against: Set<ItemId> }): boolean => {
    for (const y of b) {
      if (a.has(y)) continue;
      const settled = by?.item === y ? by.against : null;
      if (!settled && state.items.get(y)?.mergeable === "conflicting") return true;
      for (const x of a) if (x !== y && !settled?.has(x) && state.textual.has(pairKey(x, y))) return true;
    }
    return false;
  };

  const git = async (args: readonly string[], repoHint: string): Promise<ExecResult> => {
    const a = own(args);
    const repo = repoOfArgs(a) ?? repoHint;
    const r = state.repos.get(repo);
    switch (a[0]) {
      case "init": case "update-ref": case "for-each-ref": return ok();
      case "fetch": {
        // The default branch, a PR head, a commit or a car's branch: all already in the graph.
        const spec = a.at(-1) ?? "";
        const car = /^\+refs\/heads\/(\S+):refs\/batch\/car\/\d+$/.exec(spec);
        if (car && !branches.has(`${repo}:${car[1]}`)) return fail(`fatal: couldn't find remote ref refs/heads/${car[1]}`);
        return ok();
      }
      case "ls-remote": return ok("");
      case "rev-parse": {
        if (a[1] === "--git-dir") return ok(".\n");
        const ref = a[1] ?? "";
        if (ref.endsWith("^{tree}")) return ok(`${hash("tree-of", ref.slice(0, -7))}\n`);
        if (ref === "refs/batch/main") return ok(`${r?.mainHead ?? ""}\n`);
        const pr = /^refs\/fixup\/pr-(\d+)$/.exec(ref);
        if (pr) { const it = state.items.get(itemId({ repo, number: Number(pr[1]) })); return it?.head ? ok(`${it.head}\n`) : fail("unknown ref"); }
        return ok(`${ref}\n`);
      }
      case "cat-file": {
        const obj = a.at(-1) ?? "";
        if (obj.endsWith("^{commit}")) return known(obj.slice(0, -9)) ? ok() : fail("fatal: not a valid object");
        return ok();
      }
      case "merge-base": {
        if (a[1] !== "--is-ancestor") return miss("git merge-base");
        return reaches(state, a[3]!, a[2]!, r) ? ok() : { code: 1, stdout: "", stderr: "" };
      }
      case "merge-tree": {
        const [x, y] = a.slice(-2) as [string, string];
        const cx = contentOf(x), cy = contentOf(y);
        if (conflicts(cx, cy, state.resolutions.get(y))) return { code: 1, stdout: "", stderr: "" };
        // The same two commits give the same tree, so a rebuild on the same base is the same commit (fixed dates, build.ts).
        const tree = hash("tree", x, y);
        trees.set(tree, new Set([...cx, ...cy]));
        return ok(`${tree}\n`);
      }
      case "commit-tree": {
        const tree = a[1]!;
        const parents = a.flatMap((x, i) => (x === "-p" ? [a[i + 1]!] : []));
        const at = hash("commit", tree, ...parents);
        // A resolution's PR comes in with its tree when the commit's parents do not hold it.
        const from = new Set(parents.flatMap((p) => [...contentOf(p)]));
        addCommit(state, at, parents, [...(trees.get(tree) ?? [])].filter((id) => !from.has(id)));
        return ok(`${at}\n`);
      }
      case "show": {
        // fixedDate: each parent's committer date, in seconds.
        const shas = a.filter((x) => /^[0-9a-f]{40}$/.test(x));
        return ok(shas.map((x) => String(Math.floor((state.graph.get(x)?.at ?? 0) / 1000))).join("\n") + "\n");
      }
      case "push": {
        const spec = a.find((x) => x.includes(":refs/heads/")) ?? "";
        const [from, to] = [spec.split(":refs/heads/")[0]!.replace(/^\+/, ""), spec.split(":refs/heads/")[1] ?? ""];
        const lease = a.find((x) => x.startsWith("--force-with-lease="));
        if (r && to === r.defaultBranch) {
          const expected = lease?.split(":").pop() ?? "";
          if (!lease) return fail("sim: the default branch is pushed only with a lease");
          const out = await gh.pushMain(repo, expected, from);
          return out.ok ? ok() : fail(out.why);
        }
        if (from === "") { branches.delete(`${repo}:${to}`); return ok(); }
        branches.set(`${repo}:${to}`, from);
        return ok();
      }
      case "diff": return ok("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n");
      default: return miss(`git ${a[0]}`);
    }
  };

  const ghCmd = async (args: readonly string[]): Promise<ExecResult> => {
    const a = [...args];
    if (a[0] === "api" && a[1] === "user") return fail("gh: Resource not accessible by integration (HTTP 403)");
    // Deleting an integration branch.
    const del = a.includes("DELETE") ? a.map((x) => /^repos\/[^/]+\/([^/]+)\/git\/refs\/heads\/(.+)$/.exec(x)).find((m) => m) : null;
    if (del) { branches.delete(`${del[1]}:${del[2]}`); return ok(); }
    if (a[0] === "pr" && a[1] === "list") return ok("");
    return miss(`gh ${a.slice(0, 2).join(" ")}`);
  };
  const exec = (repo: string): Exec => async (cmd, args) => {
    if (cmd === "git") return git(args, repo);
    if (cmd === "gh") return ghCmd(args);
    return miss(cmd);
  };

  // ---- the CI of cars: the simulated runs on each tip
  /** The latest run of each workflow on a commit (every simulated run is the one workflow): a new start replaces a cancelled one. */
  const latest = (at: string): SimRun[] => (state.runs.get(at) ?? []).slice(-1);
  const carRun = (run: SimRun): CarRun => {
    const states = run.jobs.map((j) => gh.jobState(run, j));
    const ended = !states.includes("running");
    const conclusion = !ended ? null : states.includes("failure") ? "failure" : states.includes("cancelled") ? "cancelled" : "success";
    return {
      runId: run.id, workflow: run.workflow, createdAt: iso(run.createdAt), startedAt: iso(run.createdAt),
      completedAt: ended ? iso(Math.min(Math.max(...run.jobs.map((j) => j.doneAt)), run.cancelledAt ?? Infinity)) : null, conclusion, cancelled: conclusion === "cancelled",
    };
  };
  /** Failed and cancelled jobs of the tip's runs, first failed first: as GitHub's jobs read shows them. */
  const badJobs = (at: string): { run: SimRun; job: SimJob; state: "failure" | "cancelled"; at: number }[] => latest(at)
    .flatMap((run) => run.jobs.flatMap((job) => {
      const st = gh.jobState(run, job);
      return st === "failure" || st === "cancelled" ? [{ run, job, state: st, at: st === "cancelled" ? run.cancelledAt! : job.doneAt }] : [];
    }))
    .sort((x, y) => x.at - y.at);
  const readingOf = (at: string): { state: CarCiState; first: FirstFailure | null } => {
    const runs = latest(at);
    if (!runs.length) return { state: "none", first: null };
    const bad = badJobs(at)[0];
    if (bad) return { state: "failed", first: { runId: bad.run.id, job: bad.job.name, at: iso(bad.at) } };
    return runs.some((run) => run.jobs.some((j) => gh.jobState(run, j) === "running")) ? { state: "pending", first: null } : { state: "green", first: null };
  };
  const failingOf = (at: string): FailingTest[] => badJobs(at).flatMap((b) => (b.state === "cancelled" ? [{ id: `check:ci / ${b.job.name}`, check: `ci / ${b.job.name}` }] : b.job.failing));

  const carCi = (db: Db, repo: string): CarCi => {
    const stamp = () => clock.now();
    const prKey = (car: Car): ItemKey | null => (car.pr ? { repo, number: car.pr.number } : null);
    const cancel = async (car: Car): Promise<void> => {
      const going = latest(car.tip).filter((run) => run.cancelledAt === null && run.jobs.some((j) => gh.jobState(run, j) === "running"));
      gh.cancelRuns(car.tip);
      if (going.length) await recordCarRuns(db, repo, car.id, going.map(carRun));
    };
    return {
      async start(car) {
        // As githubCarCi: every member still open at its car head and in the merge queue there.
        for (const m of car.members) {
          const it = state.items.get(itemId({ repo, number: m.number }));
          if (!it || it.state !== "open" || it.draft || it.head !== m.head) return { ok: false, error: MEMBER_LEFT };
        }
        const rows = await loadItemRows(db, car.members.map((m) => ({ repo, number: m.number })));
        if (!car.members.every((m) => rows.get(`${repo}#${m.number}`)?.mergeQueued?.head === m.head)) return { ok: false, error: NOT_GRANTED };
        const fork = `sim/${repo}`;
        branches.set(`${repo}:${car.branch}`, car.tip);
        await updateCars(db, [{ id: car.id, at: stamp(), set: { fork } }]);
        const key = await gh.openOwnPr({ repo, branch: car.branch, head: car.tip, title: `Integration batch ${car.branch}`, failing: null, car: car.id });
        const opened = { number: key.number, url: `https://github.com/${fork}/pull/${key.number}` };
        const prAt = stamp();
        const changed = await updateCars(db, [{ id: car.id, at: prAt, set: { state: "open", pr: opened, prAt }, onlyIf: ["checking"] }]);
        if (!changed.length) {
          await gh.close(key, SIM_APP);
          return { ok: false, error: CAR_ENDED };
        }
        // A rebuild that is the same commit keeps the run it has.
        if (!latest(car.tip).some((run) => run.cancelledAt === null)) await gh.startRuns(repo, car.tip, key);
        else await gh.showRunsOn(car.tip, key);
        return { ok: true, pr: opened, fork, at: prAt };
      },
      async read(car) {
        const runs = latest(car.tip).map(carRun);
        await recordCarRuns(db, repo, car.id, runs);
        const r = readingOf(car.tip);
        const ids = runs.map((x) => x.runId).sort((x, y) => x - y);
        const set: CarPatch = {};
        if (ids.join() !== [...car.runIds].sort((x, y) => x - y).join()) set.runIds = ids;
        if (r.first && car.firstFailedAt === null) { set.firstFailedAt = r.first.at; set.failedJob = r.first.job; }
        if (Object.keys(set).length) await updateCars(db, [{ id: car.id, at: stamp(), set }]);
        return { state: r.state, runs, first: r.first, at: stamp() };
      },
      async failing(car) {
        return failingOf(car.tip);
      },
      async rerunFailed(car, runIds) {
        if (!runIds.length) return false;
        const at = stamp();
        await updateCars(db, [{ id: car.id, at, set: { ciReruns: car.ciReruns + 1, ciRerunAt: at, firstFailedAt: null, failedJob: null } }]);
        let all = true;
        for (const id of runIds) all = (await gh.rerunFailed(id)) && all;
        return all;
      },
      cancel,
      async close(car, _reason) {
        const k = prKey(car);
        if (k && gh.item(k).state === "open") await gh.close(k, SIM_APP);
        await cancel(car);
      },
      async tipGreen(_repo, at) {
        if (latest(at).length) {
          const r = readingOf(at);
          return r.state === "green" ? { green: true } : { green: false, why: r.state, pending: r.state === "pending" };
        }
        const it = [...state.items.values()].find((i) => i.key.repo === repo && i.batchOf === null && i.ci.has(at));
        const ci = it?.ci.get(at);
        if (ci?.state === "green" && !it!.awaitingApproval.has(at)) return { green: true };
        return { green: false, why: ci ? ci.state : "no check has reported", pending: !ci || ci.state === "pending" };
      },
    };
  };

  // ---- the failure side: the log of a red tip, and the model's culprit read
  const readLog = async (_ctx: PassCtx, car: Car): Promise<CiFailure | null> => {
    const bad = badJobs(car.tip).filter((b) => b.state === "failure");
    if (!bad.length) return null;
    return {
      head: car.tip,
      checks: bad.map((b) => ({
        name: `ci / ${b.job.name}`, conclusion: "failure", runId: b.run.id,
        steps: [{ job: b.job.name, step: "Run tests", tail: ["failures:", ...b.job.failing.map((t) => `    ${t.id.replace(/^test /, "")}`), "", `test result: FAILED. 0 passed; ${b.job.failing.length} failed`].join("\n") }],
      })),
    };
  };
  /**
   * The read answers from the world: a flaky failure is a flake; otherwise the PRs, in build order on top of the default branch,
   * whose own entry makes the commit fail something the default branch does not.
   */
  const reads = new Map<number, { at: number; answer: CulpritAnswer }>();
  let readSeq = 9_000_000;
  const culprit: CulpritCalls = {
    async ask(_db, ask) {
      culprits.asked++;
      const r = state.repos.get(ask.repo)!;
      const tails = ask.checks.flatMap((c) => c.steps.map((x) => x.tail)).join("\n");
      const held = new Set(r.landed.keys());
      const suspects: CulpritAnswer["suspects"] = [];
      for (const p of ask.prs) {
        const id = itemId({ repo: ask.repo, number: p.number });
        const before = gh.redOf(ask.repo, held) ?? [];
        held.add(id);
        const after = gh.redOf(ask.repo, held) ?? [];
        if (after.some((f) => !before.some((b) => b.id === f.id))) suspects.push({ number: p.number, confidence: 0.9, why: "its change breaks a test with the PRs below it" });
      }
      const flaky = /flaky_once/.test(tails) && !suspects.length;
      const id = ++readSeq;
      const at = clock.ms() + 2 * 60_000;
      reads.set(id, { at, answer: { suspects, flake: flaky ? { confidence: 0.9, why: "the failed test fails at random" } : null } });
      clock.at(at, async () => {});
      return id;
    },
    async read(_db, id) {
      const r = reads.get(id);
      if (!r) return { state: "failed", error: "sim: no such read" };
      if (clock.ms() < r.at) return { state: "waiting" };
      culprits.answered++;
      return { state: "done", answer: r.answer };
    },
  };
  const failure: FailureOptions = { culprit, readLog, rebuild: { who: { name: SIM_APP, email: "sim@example.invalid" } } };

  const root = mkdtempSync(join(SCRATCH, "sim-train-"));
  const depsOf = (repo: string): TrainDeps => ({
    exec: exec(repo), querier, now, root,
    writer: { mint: async () => "sim-installation-token", appClient: () => querier },
    mainHead: async (r) => state.repos.get(r)?.mainHead ?? null,
    bot: { slug: () => "autocraft-sim", botId: async () => 99 },
    ci: carCi(state.db, repo),
  });

  const pass = o.pass ?? runTrainPass;
  // The adapter's event union is the batch one until T5 switches it to the train's (events.ts); the two meet only here.
  const asAdapterEvent = (e: TrainEvent): MergeEvent => e as unknown as MergeEvent;
  const adapter: MergeAdapter = {
    run: (db, repo, job, apply) => atSimTime(clock, async () => {
      const events: TrainEvent[] = [];
      const log = process.env.SIM_MERGE_LOG ? (l: string) => process.stderr.write(`train ${clock.now().slice(11, 16)} ${l}\n`) : () => {};
      const r = await pass({
        db, repo, job, deps: depsOf(repo), failure, log,
        apply: async (e) => {
          if (e.kind === "merge-started") calls.set(itemId(e.item), e.call.by);
          if (apply) await apply(asAdapterEvent(e));
          else events.push(e);
        },
      }).catch((e: unknown) => {
        const what = `a train pass failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`;
        unknown.set(what, (unknown.get(what) ?? 0) + 1);
        throw e;
      });
      return { events: [...events, ...r.events].map(asAdapterEvent), batches: r.cars.map((c) => ({ repo: c.repo, batch: c.car, change: c.change })) };
    }),
  };
  return { adapter, calls, unknown, depsOf, failure, culprits };
}
