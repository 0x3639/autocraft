// "No new failures" for cars: a car's baseline is the failing set of the car below's tip run (or of main's tip), so a red default
// branch never pauses merging. A failure no car's PRs explain runs CI once on main's tip, and the car waits for that run; failing the
// same way, it joins the baseline and starts Fix red main. A failure whose job already passed on the default-branch commit the cars are
// built on is the cars' own: it points nowhere outside them, and nothing waits for main's CI.
import { branchOf } from "../../github/fork.ts";
import { guardRepo } from "../../github/guard.ts";
import { ghRerunMainFailed, type Writer } from "../../github/write.ts";
import { failureKey } from "../../data/merge/index.ts";
import { loadItemRows } from "../../data/item/index.ts";
import { ciReportBoundMs, type FailingTest } from "../../item/contract.ts";
import { checkFamily, checkLabel, mainFailingAt, newAgainst } from "../../mainci/no-new.ts";
import { slugOf } from "../../owners.ts";
import type { Car, CarCiReading, PassCtx, Train } from "./types.ts";

/** A car's baseline: the commit it is compared with and that commit's failing set (`unread` while a log is not read). */
export type Baseline = { sha: string; failing: FailingTest[] | "unread" };

/**
 * The car below's tip and its failing set, or, for the bottom car, the default branch head it is built on and that head's. With
 * `readings`, a car below that read green fails nothing, and one whose CI has not failed yet is `unread`: its failing set is not
 * known until its run fails or ends.
 */
export async function carBaseline(ctx: PassCtx, train: Train, car: Car, readings?: ReadonlyMap<number, CarCiReading>): Promise<Baseline> {
  const below = car.below === null ? null : train.cars.find((c) => c.id === car.below && c.tip === car.base) ?? null;
  if (below) {
    const r = readings?.get(below.id);
    if (readings && r?.state === "green") return { sha: below.tip, failing: [] };
    if (readings && r?.state !== "failed") return { sha: below.tip, failing: "unread" };
    return { sha: below.tip, failing: await ctx.ci.failing(below) };
  }
  return { sha: car.base, failing: await mainFailingAt(ctx.db, ctx.repo, car.base, ctx.now.getTime()) };
}

/** The tip's failures that are not in the baseline. Pure. */
export function newFailures(tip: readonly FailingTest[], baseline: readonly FailingTest[]): FailingTest[] {
  return newAgainst(tip, baseline);
}

const keyOf = (f: FailingTest): string => failureKey(f).join("\0");

/**
 * The failures that point outside the cars: the same new failure in two cars with different PRs, or one no PR of its car explains.
 * Empty when none does. Pure.
 */
export function outsideFailures(cars: readonly { car: Car; failing: readonly FailingTest[]; explained: readonly FailingTest[] }[]): FailingTest[] {
  const out = new Map<string, FailingTest>();
  const seen = new Map<string, Set<number>[]>();
  for (const { car, failing, explained } of cars) {
    const why = new Set(explained.map(keyOf));
    const prs = new Set(car.members.map((m) => m.number));
    for (const f of failing) {
      const k = keyOf(f);
      if (!why.has(k)) out.set(k, f);
      const earlier = seen.get(k) ?? [];
      // Two cars that share no PR fail the same way: no PR of either explains it.
      if (earlier.some((other) => ![...other].some((n) => prs.has(n)))) out.set(k, f);
      seen.set(k, [...earlier, prs]);
    }
  }
  return [...out.values()];
}

/** A check run on a commit, as GitHub lists it (the latest of each name). `suite`: the id of its check suite. */
export type CommitCheck = { name: string; status: string; conclusion: string | null; suite?: number };

const PASSED = new Set(["success", "skipped", "neutral"]);

/**
 * The jobs (checkFamily) that passed on a commit, from its check runs: on some runner label every check of the job completed and
 * passed, at least one of them by running (a skipped job tested nothing), and no check of the job failed on any label. A job still
 * running on one label and passed on another counts as passed: that commit's tree passed it. Pure.
 */
export function passedJobs(checks: readonly CommitCheck[]): Set<string> {
  type Label = { ok: boolean; ran: boolean };
  const jobs = new Map<string, { failed: boolean; labels: Map<string, Label> }>();
  for (const c of checks) {
    const family = checkFamily(c.name);
    const job = jobs.get(family) ?? jobs.set(family, { failed: false, labels: new Map() }).get(family)!;
    const done = c.status === "completed", passed = done && PASSED.has(c.conclusion ?? "");
    if (done && !passed) job.failed = true;
    const label = checkLabel(c.name), was = job.labels.get(label) ?? { ok: true, ran: false };
    job.labels.set(label, { ok: was.ok && passed, ran: was.ran || (passed && c.conclusion === "success") });
  }
  const out = new Set<string>();
  for (const [family, job] of jobs) if (!job.failed && [...job.labels.values()].some((l) => l.ok && l.ran)) out.add(family);
  return out;
}

// Reads of a fixed commit that cannot change any more are kept for this process: check runs once every one passed (a rerun of failed
// jobs leaves them as they are) and the commit's CI has settled (settledCi), and the workflow runs of a head once every one completed.
const KEPT_MAX = 2000;
const keptChecks = new Map<string, CommitCheck[]>();
const keptRuns = new Map<string, Map<number, string | null>>();
const keep = <T>(m: Map<string, T>, key: string, v: T): void => {
  if (m.size >= KEPT_MAX) m.delete(m.keys().next().value!);
  m.set(key, v);
};

/**
 * Whether commit `sha`'s CI can add no more check runs: every check suite with runs completed, and the first suite started at least the
 * CI report bound ago, so a workflow that starts late or after another one had its time to show. False when the suites cannot be read.
 */
async function settledCi(ctx: PassCtx, sha: string): Promise<boolean> {
  try {
    const r = await ctx.deps.exec("gh", ["api", "--paginate", `repos/${slugOf(ctx.repo)}/commits/${sha}/check-suites?per_page=100`, "--jq", ".check_suites[] | select(.latest_check_runs_count > 0) | {status, created_at}"]);
    if (r.code !== 0) return false;
    const suites = r.stdout.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as { status?: string; created_at?: string });
    if (!suites.length || suites.some((s) => s.status !== "completed")) return false;
    const first = Math.min(...suites.map((s) => Date.parse(s.created_at ?? "")));
    return Number.isFinite(first) && ctx.now.getTime() - first >= ciReportBoundMs(ctx.params.ciMs);
  } catch {
    return false;
  }
}

/** The latest check runs on commit `sha`; null when they cannot be read. */
async function commitChecks(ctx: PassCtx, sha: string): Promise<CommitCheck[] | null> {
  const key = `${ctx.repo}@${sha}`;
  const kept = keptChecks.get(key);
  if (kept) return kept;
  const checks: CommitCheck[] = [];
  try {
    const r = await ctx.deps.exec("gh", ["api", "--paginate", `repos/${slugOf(ctx.repo)}/commits/${sha}/check-runs?per_page=100&filter=latest`, "--jq", ".check_runs[] | {name, status, conclusion, suite: .check_suite.id}"]);
    if (r.code !== 0) return null;
    for (const line of r.stdout.split("\n")) {
      if (!line.trim()) continue;
      const c = JSON.parse(line) as { name?: string; status?: string; conclusion?: string | null; suite?: number | null };
      if (c.name) checks.push({ name: c.name, status: c.status ?? "", conclusion: c.conclusion ?? null, ...(typeof c.suite === "number" ? { suite: c.suite } : {}) });
    }
  } catch {
    return null;
  }
  if (checks.length && checks.every((c) => c.status === "completed" && PASSED.has(c.conclusion ?? "")) && await settledCi(ctx, sha)) keep(keptChecks, key, checks);
  return checks;
}

/** The jobs (passedJobs) that passed on commit `sha`, from its check runs; null when they cannot be read. */
export async function passedOn(ctx: PassCtx, sha: string): Promise<Set<string> | null> {
  const checks = await commitChecks(ctx, sha);
  return checks ? passedJobs(checks) : null;
}

/**
 * The base commit of each pull_request workflow run on PR `number`'s `head`, by the run's check suite: the default-branch commit
 * GitHub merged the head with for that run (null when the run names none). Null when the runs cannot be read.
 */
async function prRunBases(ctx: PassCtx, number: number, head: string): Promise<Map<number, string | null> | null> {
  const key = `${ctx.repo}#${number}@${head}`;
  const kept = keptRuns.get(key);
  if (kept) return kept;
  const jq = `.workflow_runs[] | {suite: .check_suite_id, event, status, base: ([.pull_requests[]? | select(.number == ${number}) | .base.sha][0])}`;
  const out = new Map<number, string | null>();
  let done = true;
  try {
    const r = await ctx.deps.exec("gh", ["api", "--paginate", `repos/${slugOf(ctx.repo)}/actions/runs?head_sha=${head}&per_page=100`, "--jq", jq]);
    if (r.code !== 0) return null;
    for (const line of r.stdout.split("\n")) {
      if (!line.trim()) continue;
      const run = JSON.parse(line) as { suite?: number | null; event?: string; status?: string; base?: string | null };
      if (run.status !== "completed") done = false;
      if (typeof run.suite === "number" && run.event === "pull_request") out.set(run.suite, typeof run.base === "string" && run.base ? run.base : null);
    }
  } catch {
    return null;
  }
  if (done) keep(keptRuns, key, out);
  return out;
}

/**
 * Whether every one of `jobs` passed on PR `number`'s `head` tested with the default-branch commit `root` or a later one: the head
 * contains `root`, or each job has a passing check whose pull_request run merged the head with a default-branch commit that
 * contains `root`. False when that cannot be shown (a commit missing from the cache, runs that cannot be read).
 */
export async function passedOnRootOrLater(ctx: PassCtx, number: number, head: string, root: string, jobs: readonly string[]): Promise<boolean> {
  const checks = await commitChecks(ctx, head);
  if (!checks) return false;
  const passed = passedJobs(checks);
  if (jobs.some((j) => !passed.has(j))) return false;
  const contains = async (sha: string): Promise<boolean> => sha === root || (await ctx.git.git(["merge-base", "--is-ancestor", root, sha])).code === 0;
  if (await contains(head)) return true;
  const bases = await prRunBases(ctx, number, head);
  if (!bases) return false;
  const ok = new Map<string, boolean>();
  for (const j of jobs) {
    const suites = new Set(checks.filter((c) => checkFamily(c.name) === j && c.conclusion === "success" && c.suite !== undefined).map((c) => c.suite!));
    let shown = false;
    for (const suite of suites) {
      const base = bases.get(suite);
      if (!base) continue;
      if (!ok.has(base)) ok.set(base, await contains(base));
      if (ok.get(base)) { shown = true; break; }
    }
    if (!shown) return false;
  }
  return true;
}

/**
 * Whether a car failure's job passed on the default-branch commit `root` the cars are built on: a predicate over failing entries, false
 * for an entry that names no check or when the commit's checks cannot be read. The car's run that landed `root` ran there too, so
 * the answer is often already there while the default branch's own run still waits for a runner.
 */
export async function passedOnRoot(ctx: PassCtx, root: string): Promise<(f: FailingTest) => boolean> {
  const passed = await passedOn(ctx, root);
  return (f) => !!passed && f.check !== undefined && passed.has(checkFamily(f.check));
}

/** A workflow run on the default branch head, as GitHub lists it. `startedAt`: when its latest attempt started. */
type MainRun = { id: number; status: string; attempt: number; startedAt: string | null };

async function mainRuns(ctx: PassCtx, sha: string): Promise<MainRun[] | null> {
  const r = await ctx.deps.exec("gh", ["api", `repos/${slugOf(ctx.repo)}/actions/runs?head_sha=${sha}&per_page=100`]);
  if (r.code !== 0) return null;
  try {
    type Json = { id: number; head_sha?: string; status?: string | null; run_attempt?: number; run_started_at?: string | null };
    const runs = (JSON.parse(r.stdout) as { workflow_runs?: Json[] }).workflow_runs ?? [];
    return runs.filter((x) => x.head_sha === sha).map((x) => ({ id: x.id, status: x.status ?? "", attempt: x.run_attempt ?? 1, startedAt: x.run_started_at ?? null }));
  } catch {
    return null;
  }
}

/** How long after the rerun was asked for GitHub may not show it yet. */
const MAIN_RERUN_GRACE_MS = 5 * 60_000;

const mainSha = async (ctx: PassCtx, train: Train): Promise<string | null> => train.main?.sha ?? await ctx.deps.mainHead(ctx.repo, await branchOf(ctx.db, ctx.repo));

/**
 * Whether car `car`, whose new failures were sent to the red-main check at `since` (its summary note), still waits for CI on the
 * default branch's tip: a run there still goes (the rerun, or the head's first run), or the rerun was asked within the grace and
 * GitHub does not show it yet. A head whose runs all ended with no rerun is asked once more (handleRedMain asks only while the
 * failures are new against the head's own). Every wait is bounded by the CI report bound from the run's start (or `since`).
 */
export async function mainRerunWaits(ctx: PassCtx, train: Train, car: Car, failing: readonly FailingTest[], since: string): Promise<boolean> {
  const sha = await mainSha(ctx, train);
  if (!sha) return false;
  const bound = ciReportBoundMs(ctx.params.ciMs);
  const now = ctx.now.getTime();
  const within = (from: string | null, ms: number): boolean => now - Date.parse(from ?? since) < ms;
  const runs = await mainRuns(ctx, sha);
  if (!runs) return within(since, bound);
  const going = runs.filter((x) => x.status !== "completed");
  if (going.length) return going.some((x) => within(x.startedAt, bound));
  if (runs.some((x) => x.attempt > 1)) return false;
  if (within(since, MAIN_RERUN_GRACE_MS)) return true;
  return (await handleRedMain(ctx, train, car, failing)) === "asked";
}

/**
 * Reruns CI on main's tip for `failing`, or, once that run failed the same way, adds them to the baseline and starts Fix red main.
 * The default branch head's stored failing set is the baseline of the bottom car: once the rerun fails there, the default-branch CI
 * poll stores the head red with its failures, which excuses them in every car built on it, and its `main-ci` event opens the repo's
 * Fix red main PR (src/item/red-main.ts). Only one run is asked for per head: a run there past its first attempt was rerun already,
 * and its result stands. The red car (`car`) waits for that run (mainRerunWaits); nothing here holds the queue. `asked`: the rerun
 * was asked for; `running`: a run on the head still goes; `none`: nothing to wait for.
 */
export async function handleRedMain(ctx: PassCtx, train: Train, car: Car, failing: readonly FailingTest[]): Promise<"asked" | "running" | "none"> {
  if (!failing.length) return "none";
  const repo = ctx.repo;
  const sha = await mainSha(ctx, train);
  if (!sha) return "none";
  const base = await mainFailingAt(ctx.db, repo, sha, ctx.now.getTime());
  if (base === "unread") { ctx.log(`  ${repo}: the default branch's failures at ${sha.slice(0, 7)} are not read yet`); return "none"; }
  if (!newAgainst(failing, base).length) return "none";
  const runs = await mainRuns(ctx, sha);
  if (!runs) { ctx.log(`  ${repo}: the default branch's runs at ${sha.slice(0, 7)} could not be read`); return "none"; }
  if (runs.some((x) => x.status !== "completed")) return "running";
  if (runs.some((x) => x.attempt > 1)) {
    ctx.log(`  ${repo}: the default branch at ${sha.slice(0, 7)} was run again and does not fail ${failing.length} failure${failing.length === 1 ? "" : "s"} of the cars`);
    return "none";
  }
  if (!runs.length || ctx.dryRun) { ctx.log(`  ${repo}: ${ctx.dryRun ? "dry run: would run" : "no run to repeat on"} the default branch at ${sha.slice(0, 7)}`); return "none"; }
  // The rerun serves the red car's PRs: the grant holds while each is in the merge queue at its car head, as the car's own CI writes.
  const rows = await loadItemRows(ctx.db, car.members.map((m) => ({ repo, number: m.number })));
  const members = car.members.map((m) => ({ ok: rows.get(`${repo}#${m.number}`)?.mergeQueued?.head === m.head }));
  const g = await guardRepo(ctx.db, repo, "merge", "pipeline", undefined, { members });
  if ("refused" in g) { ctx.log(`  ${g.refused}`); return "none"; }
  const w: Writer = { db: ctx.db, login: "merge", ...ctx.deps.writer };
  for (const run of runs) {
    // Every job runs again, not only the failed ones: the cars' failures may be in a job that passed there.
    const r = await ghRerunMainFailed(w, g, ctx.deps.exec, { repo, head: sha, runId: run.id, all: true }, { why: "red-main", failing: failing.slice(0, 10).map((f) => f.id) });
    if (r.code !== 0) ctx.log(`  ${repo}: run ${run.id} on the default branch not rerun: ${(r.stderr || r.stdout).replace(/\s+/g, " ").slice(0, 160)}`);
  }
  ctx.log(`  ${repo}: ${failing.length} failure${failing.length === 1 ? "" : "s"} no PR explains; CI runs again on the default branch at ${sha.slice(0, 7)}`);
  return "asked";
}
