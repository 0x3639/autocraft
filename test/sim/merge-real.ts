// The real merge mechanics (src/merge/adapter.ts `runQueue`: direct merges, the merge train, splits, failed-alone) over the
// simulated GitHub. Its seams are faked here: git (a commit is the set of PRs it holds, so a batch tip's CI follows from what is
// in it), gh, GitHub's GraphQL reads, the merge command, the bot and the app and user lanes. A batch PR is a simulated PR of
// its own whose CI fails when what it holds fails together; its merge lands its members on the default branch.
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../../src/db/index.ts";
import { SCRATCH } from "../scratch.ts";
import type { ExecResult, Exec } from "../../src/github/git.ts";
import { itemId, type ItemId, type ItemKey } from "../../src/item/contract.ts";
import { runQueue, type MergeAdapter } from "../../src/merge/adapter.ts";
import type { BatchDeps, CarFreshness } from "../../src/merge/batch.ts";
import type { FreshnessRead } from "../../src/merge/fresh.ts";
import type { CommandResult, MergeDeps } from "../../src/merge/index.ts";
import type { LaneDeps } from "../../src/github/user-lane.ts";
import type { Querier } from "../../src/mirror.ts";
import { validating } from "../gql.ts";
import { atSimTime } from "./clock.ts";
import type { SimGithub } from "./github.ts";
import { SIM_APP, SIM_CHECK, simRunId, type ItemSim, type SimState } from "./world.ts";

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

  // ---- GitHub's GraphQL reads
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
