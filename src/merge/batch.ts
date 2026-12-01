// Integration batches: lands together the PRs a merge source (src/merge/source.ts) offers to batches. A batch is built from the
// default branch by merging each PR head with a merge commit (so GitHub marks every contributor PR merged when
// the batch lands), pushed to the pipeline account's fork (the repo itself under the app identity), opened as a PR at once and merged through the merge
// command once upstream CI on the batch PR is green. Upstream CI is the only check of the combined tree; in a repo with no CI it is
// AutoCraft's build and test of the batch tip (tipBuild).
//
// One run advances every batch of the repo in flight, bottom car first, then extends the repo's merge train: up to its depth (1 to 4,
// default 1: one batch at a time) cars are in flight, the first built on the default branch and each next one on the tip of the car
// below it. A car lands only after every car below it landed; a car whose car below ended without landing is closed and its PRs
// go back to the queue. Split halves and a traced PR's tests are built beside the train on the failed car's base. A red batch is
// worked out without a model, cheapest first: failures that are all the default branch's (by test, src/mainci/no-new.ts) blame no PR
// and let it merge; a failure the log traces to members (batch-blame.ts) tests those
// alone and rebuilds the rest without them; otherwise the failed runs are rerun once (a flake); then the batch is
// split in half and each half retried. A single PR still red goes to its CI fix. When the default branch moves, the batch
// is rebuilt on the new head. Every rebuild also takes the PRs a new batch would take now, and a batch whose CI
// started less than TOPUP_WINDOW_MS ago is rebuilt once to take those that became eligible since. Every GitHub write
// goes through `exec` / `run`.
import { freeMergeRoom, holdMergeRoom, mergeDayLeft } from "./day-limit.ts";
import { ownPrSelect } from "../github/adopt.ts";
import { standsLive, type RefreshDeps } from "../remote/standing.ts";
import { mkdirSync } from "node:fs";
import { cloneTask, createTask, failureTail, getTask, MAX_PATCH_BYTES, TERMINAL, warmKeyOf } from "../build/tasks.ts";
import { featureOn } from "../build/features.ts";
import { outcomeOf } from "../build/outcome.ts";
import { scrub } from "../runner/scrub.ts";
import { buildTestPlanOf, repoToolchain } from "../build/toolchain-choice.ts";
import { CLI_BY, type By } from "../github/guard.ts";
import { guardRepo, liveOf, type GuardedRepo } from "../github/guard.ts";
import { claimForWork } from "../github/claim.ts";
import { ghCancelOwnRuns, ghClosePr, ghOpenPr, ghRerunMainFailed, mergeViaCommand, pushOwnBranch, type Writer } from "../github/write.ts";
import { readFailure, type CiFailure } from "../task/ci-logs.ts";
import { MAX_LOCATIONS, MAX_SUSPECTS, suspects } from "./batch-blame.ts";
import { failureLocations } from "../core/failure-locations.ts";
import { type Exec, exec, fixupDir } from "../github/git.ts";
import { pipelineActor, setPipelineLogin, type BotDeps } from "../github/pipeline-account.ts";
import type { Identity } from "../github/identity.ts";
import { branchOf, forkOf, mainHeadOf } from "../github/fork.ts";
import type { Querier } from "../mirror.ts";
import { refreshChecks } from "../github/pr-checks.ts";
import { approveBatchRuns } from "./ci-approval.ts";
import { freshAfterMerge, freshnessAt } from "./fresh.ts";
import { BatchGit } from "./batch-git.ts";
import { loadItemRows } from "../data/item/index.ts";
import { readUpToDate } from "./up-to-date.ts";
import { ACTIVE_BATCH, BLOCKED_BY_REVIEW, CLOSED_BY_PERSON, MAX_PUBLISH_FAILURES, PUBLISH_FAILED, RUNS_WAIT_NOTE, BUILD_MAX_MS, MAX_BUILD_TRIES, admits, cancelBuild, retryDelayMs, getBatch, publishBackoffs, publishDelayMs, updateBatch, type BatchMember, type BatchView } from "./batch-store.ts";
import { baseRefusal, recordLiveBase } from "./base.ts";
import { allowFailedArgs, ciNow, CHECK_NOT_POSTED, commandNote, prInfo, mergeRun, DEFAULT_MERGE_COMMAND, MERGED_SHA, OWN_CHECK_REFUSAL, OWN_CHECK_TRIES, type CommandResult } from "./index.ts";
import { TRANSIENT_BACKOFF_MIN } from "./retry.ts";
import { mergeCheckOn, postMergeSuccess, reopenMergeCheck } from "./check.ts";
import { t } from "../i18n/index.ts";
import { liveGateChecked } from "./changes-requested.ts";
import { headFailures } from "../mainci/no-new.ts";
import { itemId, type FailingTest } from "../item/contract.ts";
import { optionalChecks } from "../optional-checks.ts";
import { repoHasNoCi } from "./no-ci.ts";
import { hasKnownBuild } from "../task/build-check.ts";
import type { BatchCand, MemberInfo, MergeSource } from "./source.ts";
import { envVar } from "../env.ts";
import { jobItem } from "../runner/job-items.ts";
import { leaseItem } from "../runner/leases.ts";
import { ownerOf, slugOf } from "../owners.ts";
import { addAudit } from "../data/control/index.ts";
import { clearMergeCheckUnseen, listMerges, loadBatchRun, loadBatchSizes, loadEndedWithPr, loadRunApprovals, loadTrains, MAX_TRAIN_DEPTH, openBatch, recordAttempts, recordLanded as saveLanded, saveMergeCheckUnseen, saveTrainDepth, saveTrainNote, updateBatches } from "../data/merge/index.ts";
import type { AttemptInput, BatchRow } from "../data/merge/types.ts";
import { loadChecks, loadItems } from "../data/mirror/index.ts";
import { BEHIND_REBUILDS, BEHIND_REBUILT, sizeOf } from "../core/rules.ts";
import { loadItemAreas } from "../data/triage/index.ts";
import { loadRepoScopes } from "../data/control/index.ts";
import { afterBatch } from "./controls.ts";
import type { Db } from "../db/index.ts";
import { openDb } from "../db/open.ts";
import { BATCH_RERUN_WAIT_MS } from "../stages/registry.ts";

const ACTOR = "batch";
/** How long a red batch waits for its CI runs before its one rerun, and how long that rerun gets to report new results (registered as the Batch rerun wait). */
export const RERUN_WAIT_MS = BATCH_RERUN_WAIT_MS;
/** How long after its PR opened a batch is still rebuilt once to take PRs that became eligible since: its CI has not got far. */
export const TOPUP_WINDOW_MS = 15 * 60_000;
/** How far back the merge run looks for ended batches whose PR stayed open (a close that failed) to close it again. */
const SWEEP_MS = 7 * 24 * 3600_000;
/** Batches in flight per repo at most; a split or a trace starts no more. */
const MAX_ACTIVE = 8;
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/(\d+)$/;
/** Summary of a batch in a repo with no CI while AutoCraft's build and test of its tip, its only check, has not passed. */
export const TIP_BUILD_NOTE = "the repo has no CI: AutoCraft builds and tests the batch tip before it lands";
/** Summary of a green car that waits for the cars below it to land. */
export const CAR_BELOW_NOTE = "waits for the car below to land";
/** Train notes: the default branch requires branches to be up to date before merging, so the train runs one car at a time. */
export const RULES_NOTE = "the default branch's rules require branches to be up to date before merging";
export const PROTECTION_NOTE = "the default branch's protection requires branches to be up to date before merging";
export const BEHIND_NOTE = "a car's PR was behind the default branch once the car below landed: branches must be up to date before merging";
export { BEHIND_REBUILDS, BEHIND_REBUILT };
/** Registered in the waits (Batch behind the default branch). */
export const BEHIND_REBUILD_WAIT_MS = 30 * 60_000;
/** The summary of a car closed because the default branch moved under its CI so that the CI no longer holds (movedAway). */
export const MOVED_REBUILT = "the default branch moved since the batch's CI base";

export type BatchDeps = {
  /** Every git and gh command. */
  exec: Exec;
  querier: Querier;
  /** Runs the merge command (`$AUTOCRAFT_MERGE_CMD`, default safe-merge). */
  run: (cmd: string, args: string[], appEnv?: Record<string, string>) => Promise<CommandResult>;
  mergeCommand: string;
  /** The head commit of the repo's default branch, or null. */
  mainHead: (repo: string, branch: string) => Promise<string | null>;
  now: () => Date;
  /** Directory holding one bare cache repository per repo. */
  root: string;
  /** Reads a maintainer's write permission through the GitHub App (default `appPermission`). */
  permission?: RefreshDeps["permission"];
  /** Replace how the app's bot is read and the app lane's token (tests). */
  bot?: BotDeps;
  writer?: Pick<Writer, "mint" | "appClient">;
  /** The rule of src/merge/fresh.ts on commits in the cache (default: read from git there; the simulator gives its world's rule). */
  fresh?: CarFreshness;
};

/** Whether a car's CI holds on the default branch at `mainTip` (`at`), and once PR head `head` merged into it (`afterMerge`). */
export type CarFreshness = { at: typeof freshnessAt; afterMerge: typeof freshAfterMerge };

export type BatchParams = {
  repo: string;
  /** Most PRs this run may start or land (the stage's daily limit left). */
  limit?: number;
  /** Called with the running count of PRs merged. */
  onMerged?: (merged: number) => void;
  /** PRs the stage's daily limit leaves today, read again before each landing (`landed`: what this run landed so far); landing is bounded by it, not by `limit`. */
  dayLeft?: (landed: number) => Promise<number>;
  /** Who asked; default: an operator at the command line. */
  by?: By;
  /** Told, and awaited, right before a batch's merge call is made: the members' merge is in flight from then on. */
  onLanding?: (batch: BatchView, members: readonly BatchMember[]) => Promise<void>;
  /**
   * The repo's queue runs dry: the pass only works out the car it would start next (`BatchSummary.wouldBuild`), with its merge
   * commits made in the cache. No car is advanced, swept, started or closed, and nothing reaches GitHub.
   */
  dryRun?: boolean;
};

/**
 * `alone`: members that failed alone in a red batch, with the failing tests and locations (a check by its name when its log named
 * none or was not read); `landing`: batches whose merge call this run made.
 */
export type BatchSummary = {
  runId: string; repo: string; started: string[]; published: string[]; merged: number[]; failed: number[]; split: string[]; superseded: string[]; waiting: string[];
  alone: { number: number; batch: number; failing: FailingTest[] }[]; landing: number[];
  /** PRs whose conflict resolution (`MergeSource.resolution`) no longer merges with the default branch at `main`: they need a new one. */
  unresolved: { number: number; head: string; main: string; commit: string | null }[];
  /**
   * Cars that did not merge for AutoCraft's own merge check: it could not be posted on the tip, or GitHub refused the merge for it.
   * `retryAt`: when the car is tried again (TRANSIENT_BACKOFF_MIN, growing with each such failure in a row at the tip). `ask`:
   * GitHub refused it OWN_CHECK_TRIES times in a row with the check posted, so its members ask a person.
   */
  checkHeld: { batch: number; reason: string; retryAt: string | null; ask: boolean }[];
  /** A dry run's next car: its members in order, built on `base` (the tip of the car `below`, or the default branch); null when none would start. */
  wouldBuild?: DryCar | null;
};

export type DryCar = { base: string; below: string | null; members: { number: number; head: string }[] };

/** The last dry car worked out per repo in this process, by what it was built from, so a pass with nothing new makes no fetches. */
const dryCars = new Map<string, { key: string; car: DryCar | null }>();

/**
 * The failing tests and locations of the failed checks `names` (design 4.3), from the batch tip's log when it was read; a check whose
 * log was not read or named nothing stands as itself.
 */
export function failingTests(failure: CiFailure | null, names: readonly string[]): FailingTest[] {
  const per = failure ? headFailures(failure) : {};
  return names.flatMap((check): FailingTest[] => {
    const f = per[check];
    const tests = f ? f.tests.map((id): FailingTest => ({ id, check })) : [];
    const places = f ? [...new Set(f.steps.flatMap((x) => x.keys.filter((k) => !k.startsWith("test "))))].map((l): FailingTest => ({ id: l, location: l, check })) : [];
    return tests.length || places.length ? [...tests, ...places] : [{ id: check, check }];
  });
}

const short = (sha: string) => sha.slice(0, 7);
const oneLine = (s: string, n = 200) => s.replace(/\s+/g, " ").trim().slice(0, n);

/** Why a text diff cannot be applied by a build task, or "". */
const diffProblem = (patch: string): string =>
  Buffer.byteLength(patch) > MAX_PATCH_BYTES ? "larger than the task limit" : /^Binary files |^GIT binary patch/m.test(patch) ? "binary" : "";

type Cand = BatchCand;
/** PRs a batch takes after its own members, and the batch size they fill up to. */
type Extra = { cands: Cand[]; max: number };
/** Where a car is built: on the tip of the active car `below`, or on the default branch (null); `side`: beside the train (a split half, a traced PR's test). */
type Place = { below: BatchView | null; side: boolean };
const ON_MAIN: Place = { below: null, side: false };
/** A batch built in the cache but not opened: its base, its place and each PR's merge commit; `extra`: the PR came from an Extra. */
type Chain = { base: string; place: Place; chain: { cand: Cand; commit: string; extra: boolean }[] };

const isSide = (b: BatchRow): boolean => Number(b.side ?? 0) === 1;
/** The default branch head under the train the car belongs to: what its CI is compared with. */
const rootOf = (b: BatchRow): string => b.root_sha ?? b.base_sha;

/** The batches before `b` in its lineage, in a row, closed with a summary that starts with `prefix`. */
async function rebuildsInRow(db: Db, b: BatchRow, prefix: string): Promise<number> {
  let n = 0;
  for (let id = b.parent_id; id !== null && n < 64; n++) {
    const x = await getBatch(db, id);
    if (!x || x.state !== "superseded" || !x.summary?.startsWith(prefix)) break;
    id = x.parent_id;
  }
  return n;
}

/**
 * A car of PRs from a batch that failed: a split half, a traced PR's test, the rest without it, or a rebuild of one (all built beside
 * the train, and rebuilt there). The failed batch proved some combination of its PRs red, so CI that ran on an older default branch
 * says nothing about the car once that branch moved, whatever units the changes touch.
 */
async function fromFailed(db: Db, b: BatchRow): Promise<boolean> {
  if (isSide(b)) return true;
  if (b.parent_id === null) return false;
  return (await getBatch(db, b.parent_id))?.state === "split";
}

/**
 * The top of the repo's merge train, the car the next one is built on: the highest car not beside the train (levels count from 1, a car
 * built on the default branch or on a car that landed; the newest of a level), or null; and the cars something is built on. Each active
 * car, side cars too, takes one place of the train's depth.
 */
export function trainOf(active: readonly BatchView[]): { top: BatchView | null; built: Set<number> } {
  const byId = new Map(active.map((b) => [b.id, b]));
  const memo = new Map<number, number>();
  const levelOf = (b: BatchRow): number => {
    const known = memo.get(b.id);
    if (known !== undefined) return known;
    const below = b.below_id === null || b.below_id === undefined ? undefined : byId.get(b.below_id);
    const level = below && below.id !== b.id ? levelOf(below) + 1 : 1;
    memo.set(b.id, level);
    return level;
  };
  let top: BatchView | null = null;
  for (const b of active) if (!isSide(b) && (!top || levelOf(b) > levelOf(top) || (levelOf(b) === levelOf(top) && b.id > top.id))) top = b;
  return { top, built: new Set(active.flatMap((b) => (b.below_id === null || b.below_id === undefined ? [] : [b.below_id]))) };
}


/**
 * Candidates in the order a new batch takes them: the top-ranked PR, then the other PRs of its area in rank order, then
 * the rest in rank order. Only the order changes, so a ready PR is never left out for an area match; a PR with no area
 * matches nothing and comes in through the rank-order fill.
 */
export function areaFirst<T extends { number: number }>(ranked: readonly T[], areaOf: (n: number) => string | null): T[] {
  const area = ranked.length ? areaOf(ranked[0]!.number) : null;
  if (area === null) return [...ranked];
  const same = ranked.filter((c) => areaOf(c.number) === area);
  return [...same, ...ranked.filter((c) => areaOf(c.number) !== area)];
}

/**
 * Candidates with the members of each overlap group next to each other, where the group's first member is: a batch then takes the PRs
 * that change the same files together.
 */
export function groupsTogether<T extends { overlap?: string }>(cands: readonly T[]): T[] {
  const out: T[] = [];
  const done = new Set<string>();
  for (const c of cands) {
    if (c.overlap === undefined) { out.push(c); continue; }
    if (done.has(c.overlap)) continue;
    done.add(c.overlap);
    out.push(...cands.filter((x) => x.overlap === c.overlap));
  }
  return out;
}

export async function defaultBatchDeps(): Promise<BatchDeps> {
  const { Client } = await import("../mirror.ts");
  return {
    exec, querier: new Client(1000), run: mergeRun, mergeCommand: envVar("MERGE_CMD") || DEFAULT_MERGE_COMMAND,
    mainHead: mainHeadOf, now: () => new Date(), root: fixupDir(),
  };
}

/** The car a fresh PR waits for instead of merging directly now, and why; null when it merges directly. */
export type DirectHold = (pick: { number: number; head: string }) => Promise<{ batch: number; why: string } | null>;

/**
 * The repo's hold on its direct merges, or null when there is none: the cars in flight that land next (no car below them in flight). A
 * fresh PR whose direct merge would make such a car's CI stale (src/merge/fresh.ts; any merge, for a car of a failed batch's PRs) is
 * batched instead: it lands in a car after it, or merges directly once the car has landed or ended, so the repo's own direct merges never
 * restart a car's CI. A fresh PR the car's CI does not care about merges directly beside it. A comparison that cannot be made holds too:
 * the hold ends with the car either way. A car that waits for a person holds nothing.
 */
export async function directHold(db: Db, repo: string, deps?: BatchDeps, log: (line: string) => void = console.log): Promise<DirectHold | null> {
  const active = (await loadBatchRun(db, repo)).active;
  const ids = new Set(active.map((b) => b.id));
  const rows = await loadItemRows(db, active.flatMap((b) => b.members.map((m) => ({ repo, number: m.number }))));
  // A car that waits for a person (its runs wait for approval, a member asks or a person refused its landing) is not about to land:
  // holding fresh PRs for it would only stall them.
  const needsPerson = (b: BatchView): boolean => b.summary === RUNS_WAIT_NOTE || b.members.some((m) => {
    const r = rows.get(itemId({ repo, number: m.number }));
    return !!r && (r.state === "asking" || r.state === "parked" || (r.mergeRefused !== null && !r.mergeRefused.canClear));
  });
  const cars: { car: BatchView; strict: boolean }[] = [];
  for (const b of active) {
    if (b.below_id !== null && b.below_id !== undefined && ids.has(b.below_id)) continue;
    if (needsPerson(b)) continue;
    cars.push({ car: b, strict: await fromFailed(db, b) });
  }
  if (!cars.length) return null;
  const d = deps ?? await defaultBatchDeps();
  mkdirSync(d.root, { recursive: true });
  const git = new BatchGit(d.exec, d.root, repo);
  const branch = await branchOf(db, repo);
  const org = ownerOf(repo);
  let mainTip: Promise<string> | null = null;
  const hold = async (pick: { number: number; head: string }): Promise<{ batch: number; why: string } | null> => {
    for (const { car, strict } of cars) {
      const held = (why: string) => ({ batch: car.id, why: `not merged directly while batch ${car.branch} lands: ${why}; it goes into the next car, or merges once the batch has landed` });
      if (strict) return held("its PRs come from a failed batch, so any merge makes its CI stale");
      try {
        mainTip ??= git.fetchMain(org, repo, branch);
        const now = await mainTip;
        if (!await git.haveCar(car)) return held(`its tip ${car.commit_sha.slice(0, 7)} could not be fetched to compare this merge with it`);
        if (!await git.fetchCommit(org, repo, pick.head)) {
          await git.fetchPr(org, repo, pick.number).catch(() => null);
          if (!await git.fetchCommit(org, repo, pick.head)) return held(`${pick.head.slice(0, 7)} could not be fetched to compare it with the batch`);
        }
        const f = await (d.fresh?.afterMerge ?? freshAfterMerge)(git, car.commit_sha, pick.head, now);
        if (!f.fresh) return held(`this merge would make its CI stale (${f.why})`);
      } catch (e) {
        mainTip = null;
        log(`  ${repo}#${pick.number}: could not be compared with batch ${car.branch}: ${oneLine(String((e as Error).message ?? e), 120)}`);
        return held("this merge could not be compared with it");
      }
    }
    return null;
  };
  return async (pick) => {
    const h = await hold(pick);
    if (h) log(`  ${repo}#${pick.number}: ${h.why}`);
    return h;
  };
}

/** An empty summary of a run that did nothing. */
export const noBatchRun = (repo: string, runId: string): BatchSummary =>
  ({ runId, repo, started: [], published: [], merged: [], failed: [], split: [], superseded: [], waiting: [], alone: [], landing: [], unresolved: [], checkHeld: [] });

/**
 * One pass of the repo's merge train: advances every active car (publish, CI, land, split, trace, rebuild) and starts new cars of the PRs
 * the source offers to batches, on the top car up to the train's depth. What may merge, and in what order, is the source's.
 */
/** A failed post of our own check on a car's tip, and GitHub's refusal of a car's merge for it, as their attempt rows record them. */
const notPosted = (reason: string): boolean => reason.startsWith(CHECK_NOT_POSTED);
const ownRefused = (reason: string): boolean => OWN_CHECK_REFUSAL.test(reason);

export async function runTrain(db: Db, source: MergeSource, params: BatchParams, log: (line: string) => void = console.log, deps?: BatchDeps): Promise<BatchSummary> {
  const d = deps ?? await defaultBatchDeps();
  const { repo } = params;
  const at = () => d.now().toISOString();
  const runId = `batch-${repo}-${at().replace(/[-:]/g, "").slice(0, 15)}`;
  const s: BatchSummary = noBatchRun(repo, runId);
  /** The repo's active batches, split into those this run works and those whose PRs left what the source drives. */
  const batchesNow = async (): Promise<{ mine: BatchView[]; outside: BatchView[] }> => {
    const active = (await loadBatchRun(db, repo)).active;
    const outside = new Set((await source.outside(active)).map((b) => b.id));
    return { mine: active.filter((b) => !outside.has(b.id)), outside: active.filter((b) => outside.has(b.id)) };
  };
  const activeCount = async (): Promise<number> => (await loadBatchRun(db, repo)).active.length;
  mkdirSync(d.root, { recursive: true });
  const git = new BatchGit(d.exec, d.root, repo);
  const audit = async (action: string, target: string, details: Record<string, unknown>): Promise<void> => await addAudit(db, [{ login: ACTOR, action, target, details }]);
  let landed = 0;
  /** PRs this run may still start or land under the stage's daily limit. */
  const left = () => (params.limit === undefined ? Infinity : params.limit - landed);
  /** PRs that may still land today, read now: the stage's daily limit left (the job's share without one). */
  const dayLeft = async (): Promise<number> => (params.dayLeft === undefined ? left() : await params.dayLeft(landed));
  /** Batches this run opened: one superseded again in the same run is not rebuilt, so a rebuild can never loop through its own publish. */
  const openedNow = new Set<number>();

  const w: Writer = { db, login: ACTOR, ...d.writer };
  const by = params.by ?? CLI_BY;
  /** Who the batch's merge commits, branch and PR are made as: the app's bot under the app identity. */
  const actor = () => pipelineActor(db, repo, d.exec, d.bot);
  /** The red-main targets of a car's members (a red-main PR rides alone), or null when none of them is a red-main PR. */
  const targetsOf = (members: readonly { number: number }[]): FailingTest[] | null => {
    const ts = members.map((m) => source.redMain?.(m.number) ?? null).filter((t): t is readonly FailingTest[] => t !== null);
    return ts.length ? ts.flat() : null;
  };
  const liveRead = liveOf(db, d.querier);
  const refOf = (n: number) => `${repo}#${n}`;
  const branch = await branchOf(db, repo);
  /**
   * The batch's repo-level writes (its branch, its PR, the reruns) need every member's merge to be permitted (the source's verdicts):
   * with no repo approval a batch holds only PRs people approved one by one.
   */
  const grant = async (members: { number: number; head_oid: string }[]): Promise<GuardedRepo | null> => {
    const verdicts = await source.verdicts(members.map((m) => ({ number: m.number, head: m.head_oid })));
    const refused = [...verdicts].find(([, v]) => !v.ok);
    if (refused && !refused[1].ok) { log(`  ${refOf(refused[0])}: ${refused[1].why}`); return null; }
    const g = await guardRepo(db, repo, "merge", by, undefined, { members: [...verdicts.values()] });
    if ("refused" in g) { log(`  ${g.refused}`); return null; }
    return g;
  };
  // Closing the batch's own PR, and cancelling its CI runs still going, is cleanup: it passes whatever the switches say (close-own).
  // GitHub keeps running a closed PR's runs, which hold runners the next car needs.
  const closePr = async (b: BatchView, why: string) => {
    if (b.pr_number === null) return;
    const g = await guardRepo(db, repo, "close-own", by);
    if ("refused" in g) { log(`  ${g.refused}`); return; }
    const r = await ghClosePr(w, g, d.exec, { repo, number: b.pr_number }, { by: "fixed" }, why, { run: runId, batch: b.branch });
    if (r.code !== 0) log(`  ${b.branch}: could not close the batch PR: ${oneLine(r.stderr)}`);
    const c = await ghCancelOwnRuns(w, g, d.exec, b, { run: runId, batch: b.branch });
    if ("off" in c) log(`  ${b.branch}: could not cancel its CI runs: ${oneLine(c.off.stderr || c.off.stdout)}`);
    else if (c.cancelled.length) log(`  ${b.branch}: cancelled ${c.cancelled.length} CI run${c.cancelled.length === 1 ? "" : "s"} still going`);
  };

  /**
   * Members whose merge is a person's (`as`) who no longer has write access to the repo. The batch PR is merged without the user lane,
   * so the permission is read now (standsLive, once per approver) rather than trusted from the cache. `unsure`: GitHub could not answer
   * for one.
   */
  async function approversGone(members: { number: number; as: Identity }[]): Promise<{ gone: { number: number; why: string }[]; unsure: boolean }> {
    const byLogin = new Map<string, number[]>();
    for (const m of members) if (m.as !== "app") { const by = m.as.slice("user:".length); byLogin.set(by, [...(byLogin.get(by) ?? []), m.number]); }
    const gone: { number: number; why: string }[] = [];
    let unsure = false;
    for (const [login, numbers] of byLogin) {
      const v = await standsLive(db, login, repo, d.permission ? { permission: d.permission } : {});
      if (v === "unknown") unsure = true;
      if (v === "no") for (const number of numbers) gone.push({ number, why: `${login} no longer has write access to ${repo}, so their approval no longer counts` });
    }
    return { gone, unsure };
  }

  /** The active car `b` is built on, or null: it is built on the default branch, or the car below it landed. */
  async function belowOf(b: BatchRow): Promise<BatchView | null> {
    if (b.below_id === null || b.below_id === undefined) return null;
    const below = await getBatch(db, b.below_id);
    return below && ACTIVE_BATCH.includes(below.state) ? below : null;
  }
  /** Where a rebuild of `b` goes: on the same car below while it is in flight, else on the default branch; beside the train if `b` was. */
  const placeOf = async (b: BatchRow): Promise<Place> => ({ below: await belowOf(b), side: isSide(b) });

  /**
   * Builds a batch of the candidates, in order, at its place: on the tip of the car below, or from the current head of the default
   * branch (or `onBase`, a head the caller fetched for several batches that must share it); null when no PR could be merged. `extra`:
   * candidates taken after them while the batch has room under `extra.max`. `toppedUp`: the batch is a top-up and gets none of its own.
   */
  async function startBatch(cands: Cand[], max: number, parentId: number | null, opts: { onBase?: string; extra?: Extra; toppedUp?: boolean; place?: Place } = {}): Promise<number | null> {
    const built = await chainOf(cands, max, opts);
    return built.chain.length ? openChain(built, parentId, opts) : null;
  }

  /** The merge commits of the candidates that go into a batch, in order, on `base`; `extra` marks a PR from `opts.extra`. Writes nothing but the cache. */
  async function chainOf(cands: Cand[], max: number, opts: { onBase?: string; extra?: Extra; place?: Place } = {}): Promise<Chain> {
    const place = opts.place ?? ON_MAIN;
    if (place.below && !await git.haveCar(place.below)) {
      log(`  ${place.below.branch}: its tip ${short(place.below.commit_sha)} is not in the cache and could not be fetched; nothing is built on it`);
      return { base: place.below.commit_sha, place, chain: [] };
    }
    const base = opts.onBase ?? place.below?.commit_sha ?? await git.fetchMain(ownerOf(repo), repo, branch);
    // A car built on another while the default branch moved from outside must also merge cleanly with it, PR by PR, or publishing
    // would find the conflict and rebuild it on the same car again.
    let mainNow: string | null = null;
    if (place.below) {
      const head = await d.mainHead(repo, branch);
      if (head && head !== rootOf(place.below) && head !== await landedBelow(place.below)) mainNow = await git.fetchMain(ownerOf(repo), repo, branch);
    }
    const author = await actor();
    if (!author.bot) await setPipelineLogin(db, author.login);
    const chain: Chain["chain"] = [];
    let cur = base;
    const takes = [...cands.map((c) => ({ c, max })), ...(opts.extra?.cands ?? []).map((c) => ({ c, max: opts.extra!.max }))];
    for (const { c, max } of takes) {
      if (chain.length && !admits(chain.map((x) => x.cand), c, max)) continue;
      // A PR that goes in a car of its own neither joins nor takes others.
      if (chain.length && (c.alone || chain.some((x) => x.cand.alone))) continue;
      const sha = await git.fetchPr(ownerOf(repo), repo, c.number);
      if (sha !== c.head) { log(`  ${refOf(c.number)}: head moved to ${short(sha)}; left out`); continue; }
      // A batch is built on the default branch: a PR aimed at another base would bring that base's commits along.
      const info = await prInfo(d.querier, repo, c.number);
      if (!info || info.baseRef !== branch) {
        if (info) await recordLiveBase(db, repo, c.number, c.head, info.baseRef);
        log(`  ${refOf(c.number)}: left out: its base branch is ${info?.baseRef ?? "unknown"}, not ${branch}`);
        continue;
      }
      // The review must have read the diff against the default branch too, or the batch would bring in commits no review read.
      const baseWhy = await baseRefusal(db, repo, info.baseRef);
      if (baseWhy) { log(`  ${refOf(c.number)}: left out: ${baseWhy}`); continue; }
      const g = await source.grant({ number: c.number, head: c.head }, liveRead, { batch: true });
      if ("refused" in g) { log(`  ${refOf(c.number)}: left out: ${g.refused}`); continue; }
      const approvers = await approversGone([{ number: c.number, as: g.as }]);
      if (approvers.gone.length) { log(`  ${refOf(c.number)}: left out: ${approvers.gone[0]!.why}`); continue; }
      if (approvers.unsure) { log(`  ${refOf(c.number)}: left out: GitHub could not confirm the write permission of who approved it`); continue; }
      let tree = await git.mergeTree(cur, sha);
      // A PR whose branch cannot take the default branch has its conflict resolved on AutoCraft's side: merged with that
      // resolution, the batch's merge commit gets the resolved tree and keeps the PR's head as its parent.
      const resolved = tree ? null : await source.resolution?.(c.number, c.head) ?? null;
      if (resolved) {
        const via = resolved.commit ?? sha;
        // A commit the cache lost (AutoCraft's clone is new after a deploy) is fetched from AutoCraft's branch that holds it. Only one
        // GitHub shows gone from there (a newer resolution replaced it) is made again; a fetch that failed for another reason
        // leaves the PR out of this pass.
        const held = resolved.commit === null ? "kept" : await git.keptCommit(resolved.commit, resolved.remote, resolved.branch);
        if (held === "unknown") { log(`  ${refOf(c.number)}: its conflict resolution ${short(resolved.commit!)} could not be fetched; left out this time`); continue; }
        tree = held === "kept" ? await git.mergeTree(cur, via) : null;
        if (!tree) {
          // Only a conflict with the default branch itself needs a new resolution; a head that merges cleanly with it, or a
          // resolution that does, conflicts only with the members or the car before it and waits for the next car.
          const main = place.below ? await git.fetchMain(ownerOf(repo), repo, branch) : base;
          const clean = (main !== cur && await git.mergeTree(main, sha)) || (held === "kept" && await git.mergeTree(main, via));
          if (!clean) {
            log(`  ${refOf(c.number)}: its conflict resolution ${held === "gone" ? "is gone from AutoCraft's branch" : `does not merge with ${branch} at ${short(main)}`}; it is resolved again`);
            if (!s.unresolved.some((u) => u.number === c.number)) s.unresolved.push({ number: c.number, head: c.head, main, commit: resolved.commit });
            continue;
          }
        }
      }
      if (!tree) {
        // A pull request that conflicts with the members before it waits for the next car; once they land, its conflict with the default branch is the conflict task's.
        log(`  ${refOf(c.number)}: conflicts with the batch so far; waits for the next one`);
        continue;
      }
      const next = await git.mergeCommit(tree, [cur, sha], `Merge pull request #${c.number}`, { name: author.name, email: author.email });
      if (mainNow && !await git.mergeTree(mainNow, next)) { log(`  ${refOf(c.number)}: conflicts with ${branch} at ${short(mainNow)} on top of the car below; waits for a later car`); continue; }
      cur = next;
      chain.push({ cand: c, commit: cur, extra: !cands.includes(c) });
    }
    return { base, place, chain };
  }

  /**
   * Opens the batch of a chain: its row (as a rebuild of `parentId`, carrying the parent's top-up mark and first PR
   * opening, and its place in the train), its build task or its PR at once.
   */
  async function openChain({ base, place, chain }: Chain, parentId: number | null, opts: { toppedUp?: boolean } = {}): Promise<number> {
    const who = await actor();
    const parent = parentId === null ? null : await getBatch(db, parentId);
    const toppedUp = !!opts.toppedUp || Number(parent?.topped_up ?? 0) === 1;
    const tip = chain[chain.length - 1]!.commit;
    // With Build batches on, a build task checks the combined tree before the batch PR opens. Any trouble queueing it
    // opens the PR as usual: upstream CI stays the authority.
    let taskId: number | null = null;
    let skipped = "";
    if (source.batchBuilds && await featureOn(db, "batch-build", repo)) {
      try {
        const patch = await git.diffText(base, tip);
        skipped = diffProblem(patch) && `the combined diff is ${diffProblem(patch)}`;
        if (!skipped) {
          const tc = await repoToolchain(db, repo);
          taskId = await createTask(db, {
            step: "merge-batch", repo, headSha: base, baseSha: base, requires: { os: "linux", toolchains: [tc.toolchain] },
            plan: buildTestPlanOf(tc), patch, warm: { key: warmKeyOf(repo), role: "use" },
          });
        }
      } catch (e) { skipped = `the build could not be queued: ${oneLine(String((e as Error).message ?? e), 120)}`; }
    }
    const members: BatchMember[] = chain.map((x) => ({ number: x.cand.number, head_oid: x.cand.head }));
    // The batch row, its members and the `batch-start` audit row in one write.
    const { id, branch: name } = await openBatch(db, {
      repo, baseSha: base, commitSha: tip, parentId, taskId, members, at: at(), build: taskId !== null ? "pending" : skipped ? "skipped" : null, runId, prs: members.map((m) => m.number),
      ...(toppedUp ? { toppedUp: true } : {}), ...(parent?.opened_at ? { openedAt: parent.opened_at } : {}),
      ...(place.below ? { belowId: place.below.id, rootSha: rootOf(place.below) } : {}), ...(place.side ? { side: true } : {}),
    });
    openedNow.add(id);
    await git.keepCar(id, tip, (await loadBatchRun(db, repo)).active.map((x) => x.id));
    if (taskId === null && skipped) await skipBuild(await getBatch(db, id), skipped, false);
    s.started.push(name);
    const ag = await grant(members);
    // The app's bot has no user to assign.
    if (ag && !who.bot) for (const m of members) await claimForWork(w, ag, d.querier, repo, m.number, "pr", { id: who.nodeId, login: who.login }, { run: runId, batch: name }, log);
    const joined = chain.filter((x) => x.extra).length;
    log(`  ${name}: ${members.length} PR${members.length === 1 ? "" : "s"} (${members.map((m) => `#${m.number}`).join(", ")}) on ${place.below ? `${place.below.branch} at ` : ""}${short(base)}${place.side ? " beside the train" : ""}${joined ? `, ${joined} of them newly eligible` : ""}; ${taskId === null ? "opening the batch PR" : `building and testing it in task #${taskId} first`}`);
    if (taskId === null) await publish(await getBatch(db, id), members);
    return id;
  }

  /** The batch PR opens without a passed build: records why (`set` false: the row already says skipped). */
  async function skipBuild(b: BatchView, why: string, set = true): Promise<void> {
    if (set) await updateBatch(db, b.id, at(), { build_state: "skipped" });
    await audit("batch-build-skip", `${repo}:${b.branch}`, { run: runId, reason: oneLine(why, 200) });
    log(`  ${b.branch}: build skipped: ${why}`);
  }

  const asCands = (ms: BatchMember[]): Cand[] => ms.map((m) => ({ number: m.number, head: m.head_oid, size: "S", lines: 0 }));
  /** Members as candidates with the size the mirror gives them, so the PRs that join them count them against the line cap. */
  async function sizedCands(ms: BatchMember[]): Promise<Cand[]> {
    const items = await loadItems(db, ms.map((m) => ({ repo, number: m.number })), "pr");
    return ms.map((m) => {
      const i = items.get(refOf(m.number));
      const lines = (i?.additions ?? 0) + (i?.deletions ?? 0);
      return { number: m.number, head: m.head_oid, size: sizeOf(lines), lines };
    });
  }

  /**
   * The PRs a new batch would take now, in the order it takes them, and how many it takes (the repo's batch size within the
   * daily limit, less `reserved`: the PRs of the repo's other active batches, which land under the same limit); none while
   * the repo has no work scope or the limit is used up. `taken`: PRs already batched, left out. `backoff`: the repo waits
   * out its publish backoff until then, and nothing is taken.
   */
  async function eligibleNow(taken: ReadonlySet<number>, reserved = 0): Promise<{ cands: Cand[]; max: number; due: number; backoff: number | null }> {
    const none = { cands: [], max: 0, due: 0, backoff: null };
    const room = left() - reserved;
    if (room <= 0) return none;
    const ranked = await source.batchable(taken);
    if (!ranked.length) return none;
    const backoff = (await publishBackoffs(db, d.now(), [repo])).get(repo);
    if (backoff !== undefined && backoff > d.now().getTime()) return { ...none, due: ranked.length, backoff };
    const keys = ranked.map((c) => ({ repo, number: c.number }));
    const [sizes, areas] = await db.together(() => Promise.all([loadBatchSizes(db, [repo]), loadItemAreas(db, keys)]));
    // A PR in a car of its own (a red-main PR) leads, so it is not left waiting behind the others.
    const alone = ranked.filter((c) => c.alone), rest = ranked.filter((c) => !c.alone);
    return { cands: [...alone, ...groupsTogether(areaFirst(rest, (n) => areas.get(refOf(n))?.area ?? null))], max: Math.min(sizes.get(repo)!, room), due: ranked.length, backoff: null };
  }

  /**
   * The PRs to leave out of a fill: `also`, every PR in an active batch of the repo, and every PR this run landed or that failed alone in
   * it (the queue this run was given still holds them: one that failed alone goes to its CI fix, and comes back to the queue only on a
   * new head or after that fix); `reserved`: how many of those are in active batches other than `except`.
   */
  async function batched(also: BatchMember[], except: number | null = null): Promise<{ taken: Set<number>; reserved: number }> {
    const taken = new Set([...also.map((m) => m.number), ...s.merged, ...s.alone.map((a) => a.number)]);
    let reserved = 0;
    for (const b of (await loadBatchRun(db, repo)).active) {
      if (b.id === except) continue;
      reserved += b.members.length;
      for (const m of b.members) taken.add(m.number);
    }
    return { taken, reserved };
  }

  /**
   * Rebuilds `keep` as a new batch that also takes the PRs a new batch would take now, as far as it has room. `old`: the
   * members of the batches this rebuild replaces, which stay out of the fill (they return to the queue, or go to their own batch).
   */
  async function rebuild(keep: BatchMember[], max: number, parentId: number, old: BatchMember[], opts: { onBase?: string; toppedUp?: boolean; place?: Place } = {}): Promise<number | null> {
    const { taken, reserved } = await batched([...keep, ...old]);
    const pool = await eligibleNow(taken, reserved);
    if (!pool.cands.length) return startBatch(asCands(keep), max, parentId, opts);
    return startBatch(await sizedCands(keep), max, parentId, { ...opts, extra: { cands: pool.cands, max: pool.max } });
  }

  /** Closes the batch; `keep` is rebuilt at its place (on the car below while that is in flight, else on the current default branch head). `named`: the members its closing comment speaks of. */
  async function supersede(b: BatchView, keep: BatchMember[], why: string, named = keep, next?: Chain): Promise<void> {
    // A control may have ended the batch while the caller's GitHub calls ran.
    if (!ACTIVE_BATCH.includes((await getBatch(db, b.id)).state)) return;
    await cancelBuild(db, b, ACTOR);
    await updateBatch(db, b.id, at(), { state: "superseded", summary: why });
    await closePr(b, `Closing: ${why}.${await afterBatch(db, repo, named.map((m) => m.number), named.length < b.members.length)}`);
    s.superseded.push(b.branch);
    log(`  ${b.branch}: ${why}`);
    if (openedNow.has(b.id)) { if (keep.length) log(`  ${b.branch}: opened in this run; its PRs wait for the next run`); return; }
    if (next) await openChain(next, b.id, { toppedUp: true });
    else if (keep.length && left() > 0) await rebuild(keep, left(), b.id, b.members, { place: await placeOf(b) });
  }

  /**
   * The first car below `b`, down the whole chain, that has not landed (active or ended), or null. Cars below a car have smaller ids,
   * so the walk ends at a landed car older than every car in flight.
   */
  async function notLandedBelow(b: BatchRow): Promise<BatchView | null> {
    const oldest = Math.min(...(await loadBatchRun(db, repo)).active.map((x) => x.id));
    for (let id = b.below_id ?? null; id !== null;) {
      const x = await getBatch(db, id);
      if (!x) return null;
      if (x.state !== "merged") return x;
      if (x.id < oldest) return null;
      id = x.below_id ?? null;
    }
    return null;
  }

  /**
   * A batch on the default branch that the branch moved past (a merge made outside AutoCraft): GitHub refuses its merge, so it is rebuilt
   * on the branch's head. After BEHIND_REBUILDS such rebuilds in a row the branch outruns its CI: the batch waits BEHIND_REBUILD_WAIT_MS
   * from the end of its own rebuild (its row is written when the rebuild ends), and its note (batchOutrun) lets the repo's direct merges
   * and branch updates go on beside it meanwhile.
   */
  async function behindBatch(b: BatchView, members: BatchMember[]): Promise<void> {
    const n = await rebuildsInRow(db, b, BEHIND_REBUILT);
    const after = Date.parse(b.created_at) + BEHIND_REBUILD_WAIT_MS;
    if (n >= BEHIND_REBUILDS && d.now().getTime() < after) {
      const note = `${BEHIND_REBUILT} ${branch}, rebuilt ${n} times in a row as ${branch} moved before its CI ended; rebuilt again after ${new Date(after).toISOString().slice(11, 16)} UTC`;
      if (b.summary !== note) await updateBatch(db, b.id, at(), { summary: note });
      s.waiting.push(b.branch);
      return;
    }
    return supersede(b, members, `${BEHIND_REBUILT} ${branch}, which requires branches to be up to date; rebuilt on it`);
  }

  /** The merge commit of the nearest car below `b` that landed, or null: none did, or its merge commit is not known. */
  async function landedBelow(b: BatchRow): Promise<string | null> {
    for (let id = b.below_id ?? null, n = 0; id !== null && n < 64; n++) {
      const x = await getBatch(db, id);
      if (!x) return null;
      if (x.state === "merged") return x.merge_sha || null;
      if (!ACTIVE_BATCH.includes(x.state)) return null;
      id = x.below_id ?? null;
    }
    return null;
  }

  /**
   * Why the batch must be rebuilt because the default branch moved under it, null when it need not be, or "wait" when that cannot be told
   * now: the batch tip is fetched from its pushed branch into a cache that lost it (a new pod), and a comparison that fails is no conflict.
   * Main at the train's root or at the merge of the car below that landed is no move. A car with a car below in flight is rebuilt only on a
   * conflict: it lands after that car, and is looked at again then. A car with none lands next, so its CI must hold on the default branch
   * as it is now (design 4.2: fresh CI merges, stale CI rebuilds), by the rule of src/merge/fresh.ts and whatever GitHub's up-to-date
   * rule says. A car of a failed batch's PRs (fromFailed) is rebuilt on any move: a split half whose other half landed first is rebuilt
   * on the new head and its CI runs again, whatever units the halves touch.
   */
  async function movedAway(b: BatchView): Promise<string | null | "wait"> {
    const head = await d.mainHead(repo, branch);
    if (!head || head === rootOf(b) || head === await landedBelow(b)) return null;
    if (!await git.haveCar(b)) { log(`  ${b.branch}: its tip ${short(b.commit_sha)} is not in the cache and could not be fetched; waits`); return "wait"; }
    try {
      const now = await git.fetchMain(ownerOf(repo), repo, branch);
      if (!await git.mergeTree(now, b.commit_sha)) return `${branch} moved to ${short(now)} and conflicts with the batch`;
      if (await belowOf(b)) return null;
      if (await fromFailed(db, b)) return `${MOVED_REBUILT} (${branch} is at ${short(now)}), and its PRs come from a failed batch, so only CI on the new head counts; rebuilt on it`;
      const f = await (d.fresh?.at ?? freshnessAt)(git, b.commit_sha, now);
      return f.fresh ? null : `${MOVED_REBUILT} (${branch} is at ${short(now)}), and ${f.why}; rebuilt on it`;
    } catch (e) {
      log(`  ${b.branch}: could not compare it with ${branch} at ${short(head)}: ${oneLine(String((e as Error).message ?? e), 120)}; waits`);
      return "wait";
    }
  }

  /** A failed batch: several PRs split in half and each half retried; one PR that fails alone goes to its CI fix. */
  async function fail(b: BatchView, why: string, failing: FailingTest[] = []): Promise<void> {
    const members = b.members;
    await closePr(b, "Closing: the batch failed. Its PRs are retried in smaller batches or held.");
    if (members.length === 1) {
      const m = members[0]!;
      const summary = why;
      // The batch row, the repo's smaller batch size and the audit row in one write.
      await db.write(async () => {
        await updateBatches(db, [{ id: b.id, at: at(), set: { state: "failed", summary: oneLine(summary, 400) }, size: "shrink" }]);
        await audit("batch-hold", refOf(m.number), { run: runId, batch: b.branch, summary: oneLine(summary, 200) });
      });
      s.failed.push(m.number);
      s.alone.push({ number: m.number, batch: b.id, failing });
      log(`  ${b.branch}: ${refOf(m.number)} failed alone; it goes to its CI fix: ${oneLine(summary, 120)}`);
      return;
    }
    await updateBatches(db, [{ id: b.id, at: at(), set: { state: "split", summary: oneLine(why, 400) }, size: "shrink" }]);
    s.split.push(b.branch);
    log(`  ${b.branch}: ${why}; splitting ${members.length} PRs in half`);
    const mid = Math.ceil(members.length / 2);
    // The PRs that became eligible meanwhile join the second half; the first is built of members only. Both are built beside the
    // train, on the failed car's base: the car below while it is in flight, else the default branch.
    const [one, two] = [members.slice(0, mid), members.slice(mid)];
    const place: Place = { below: await belowOf(b), side: true };
    if (await activeCount() >= MAX_ACTIVE || left() <= 0) return;
    await startBatch(asCands(one), left(), b.id, { place });
    if (await activeCount() >= MAX_ACTIVE || left() <= 0) return;
    await rebuild(two, left(), b.id, members, { place });
  }

  /**
   * The failure points at `traced` (fewer than all members): each of them is tested alone in a batch of its own, which
   * holds it only if it is red there too, and the others are rebuilt without them. The batch size stays: the batch
   * was not too big, one PR broke it.
   */
  async function drop(b: BatchView, members: BatchMember[], traced: Map<number, string>, why: string): Promise<void> {
    // A control may have ended the batch while the caller's GitHub calls ran.
    if (!ACTIVE_BATCH.includes((await getBatch(db, b.id)).state)) return;
    await cancelBuild(db, b, ACTOR);
    const list = [...traced].map(([n, w]) => `#${n} (${w})`).join("; ");
    await updateBatch(db, b.id, at(), { state: "split", summary: oneLine(`${why}; traced to ${list}: tested alone, the rest rebuilt without`, 400) });
    await closePr(b, `Closing: the batch failed and its failure points at ${[...traced.keys()].map((n) => `#${n}`).join(", ")}. Those are tested alone; the other PRs are rebuilt without them.`);
    await addAudit(db, [...traced].map(([n, w]) => ({ login: ACTOR, action: "batch-blame", target: refOf(n), details: { run: runId, batch: b.branch, reason: oneLine(w, 200) } })));
    s.split.push(b.branch);
    log(`  ${b.branch}: ${why}; traced to ${list}`);
    // Every batch started here is built on one head, so a suspect alone is never red from a change the others did not have: the tip
    // of the car below while it is in flight, else the default branch. They are built beside the train.
    const place: Place = { below: await belowOf(b), side: true };
    const base = place.below?.commit_sha ?? await git.fetchMain(ownerOf(repo), repo, branch);
    // The suspects go first: their tests alone are what the trace asks for. A rest that finds no room returns to the queue
    // and is batched again later; nothing of it is lost.
    for (const m of members.filter((x) => traced.has(x.number))) {
      if (left() <= 0 || await activeCount() >= MAX_ACTIVE) break;
      await startBatch(asCands([m]), 1, b.id, { onBase: base, place });
    }
    // The PRs that became eligible meanwhile join the rest; a suspect is tested alone.
    const rest = members.filter((m) => !traced.has(m.number));
    if (rest.length && left() > 0 && await activeCount() < MAX_ACTIVE) await rebuild(rest, left(), b.id, [...b.members, ...members], { onBase: base, place });
  }

  /** The members a failure's log text points at, when that is a trace worth following (some, not all, and few). */
  async function traceOf(b: BatchView, members: BatchMember[], text: string): Promise<Map<number, string> | null> {
    if (members.length < 2) return null;
    try {
      const found = await suspects(git, b, members, failureLocations(text, MAX_LOCATIONS));
      return found.size && found.size < members.length && found.size <= MAX_SUSPECTS ? found : null;
    } catch (e) {
      log(`  ${b.branch}: the failure could not be traced: ${oneLine(String((e as Error).message ?? e), 120)}`);
      return null;
    }
  }

  const gh = async (args: string[]): Promise<string> => {
    const r = await d.exec("gh", args);
    if (r.code !== 0) throw new Error(oneLine(r.stderr || r.stdout || `gh exited ${r.code}`));
    return r.stdout;
  };

  /** The failed checks of the batch tip with their log tails, or null when they cannot be read. Read-only. */
  async function readBatchFailure(b: BatchView): Promise<CiFailure | null> {
    try {
      const r = await readFailure(gh, repo, b.commit_sha, await optionalChecks(db, repo));
      // A log not readable yet still names the failed checks and their runs: the batch traces nothing in it and reruns or waits.
      return r.kind === "skip" ? null : r.failure;
    } catch {
      return null;
    }
  }

  /**
   * Upstream CI failed on the batch PR with a failure that is not all the default branch's (ciNow): a failure the log traces drops
   * those PRs (tested alone); otherwise the failed runs are rerun once; then the batch fails.
   */
  async function red(b: BatchView, members: BatchMember[], names: string[]): Promise<void> {
    const optional = new Set(await optionalChecks(db, repo));
    const failing = names.filter((n) => !optional.has(n));
    const why = `upstream CI failed on the batch PR${failing.length ? `: ${failing.join(", ")}` : ""}`;
    // A red car with a car below in flight is worked out only once it is the bottom car: its tip holds the cars below, so the failure
    // may be theirs, and a car built on its base would sit on them too.
    if (await belowOf(b)) {
      const note = `${why}; ${CAR_BELOW_NOTE}`;
      if (b.summary !== note) { await updateBatch(db, b.id, at(), { summary: oneLine(note, 400) }); log(`  ${b.branch}: ${note}`); }
      s.waiting.push(b.branch);
      return;
    }
    const failure = await readBatchFailure(b);
    const tests = failingTests(failure, failing);
    if (b.ci_reruns && b.ci_rerun_at) {
      // Only results from after the rerun say it failed again; older ones are what the rerun replaces. Results that cannot
      // be read are not fresh either: a GitHub hiccup must not split or hold before the wait is over.
      const fresh = !!failure && failure.checks.length > 0 && failure.checks.every((c) => !!c.completedAt && Date.parse(c.completedAt) > Date.parse(b.ci_rerun_at!));
      if (!fresh && d.now().getTime() < Date.parse(b.ci_rerun_at) + RERUN_WAIT_MS) { s.waiting.push(b.branch); return; }
    }
    const traced = failure && await traceOf(b, members, failure.checks.flatMap((c) => c.steps.map((x) => x.tail)).join("\n"));
    // A control may have ended the batch while the log and trace reads ran.
    const active = async (): Promise<boolean> => ACTIVE_BATCH.includes((await getBatch(db, b.id)).state);
    if (!await active()) return;
    if (traced) return drop(b, members, traced, why);
    if (!b.ci_reruns) {
      const read = [...new Set((failure?.checks ?? []).filter((c) => c.conclusion === "failure" && c.runId !== null).map((c) => c.runId!))];
      // Every run of the batch tip: one check can run in several (a push run and a pull_request run), and one may fail a moment after
      // the reading above. The one rerun covers every failed run, so no failure older than the rerun outlives it.
      const tip = await tipRuns(b.commit_sha, optional);
      const runs = [...new Set([...read, ...(tip?.failed ?? [])])];
      const g = runs.length ? await grant(members) : null;
      if (g) {
        // GitHub's rollup is red as soon as one job fails, while the run's other jobs go on, and it refuses to rerun the
        // failed jobs of a run in progress: the one rerun waits until every run of the batch tip is completed, so it covers every
        // failure. That wait ends RERUN_WAIT_MS after the first red reading (ci_rerun_at, kept while ci_reruns is 0): a check that
        // never completes holds no batch. The failed runs that completed are rerun then, and runs still going are left out.
        const since = b.ci_rerun_at ? Date.parse(b.ci_rerun_at) : d.now().getTime();
        const within = d.now().getTime() < since + RERUN_WAIT_MS;
        // Past the wait only the failed runs are read: those still going cannot be rerun.
        const going = within && tip && !tip.settled ? null : await runsInProgress(within && tip ? tip.all : runs);
        if (within && (!going || going.size)) {
          if (!await active()) return;
          const note = `${why}; waiting for the CI runs to finish before the one rerun, until ${new Date(since + RERUN_WAIT_MS).toISOString().slice(11, 16)} UTC at most`;
          if (b.summary !== note || !b.ci_rerun_at) {
            await updateBatch(db, b.id, at(), { summary: oneLine(note, 400), ...(b.ci_rerun_at ? {} : { ci_rerun_at: new Date(since).toISOString() }) });
            if (b.summary !== note) log(`  ${b.branch}: ${note}`);
          }
          s.waiting.push(b.branch);
          return;
        }
        const done = runs.filter((id) => !going!.has(id));
        if (!await active()) return;
        // Every failed run is still going past the wait: nothing can be rerun, so the batch cannot turn green by a rerun.
        if (!done.length) return fail(b, `${why}; its failed CI runs were still going after ${RERUN_WAIT_MS / 60_000} minutes`, tests);
        // Recorded before the calls: one rerun per batch, also when this process dies in the middle of them.
        await updateBatch(db, b.id, at(), { ci_reruns: 1, ci_rerun_at: at(), summary: oneLine(`${why}; no PR traced, rerunning the failed runs once`, 400) });
        let refused = 0;
        for (const id of done) if ((await ghRerunMainFailed(w, g, d.exec, { repo, head: b.commit_sha, runId: id }, { batch: b.branch })).code !== 0) refused++;
        await audit("batch-rerun", `${repo}:${b.branch}`, { run: runId, runs: done, refused, ...(done.length < runs.length ? { going: runs.filter((id) => going!.has(id)) } : {}) });
        log(`  ${b.branch}: ${why}; no PR traced, reran ${done.length} failed run${done.length === 1 ? "" : "s"} once${refused ? ` (${refused} refused)` : ""}${done.length < runs.length ? `; ${runs.length - done.length} still going after ${RERUN_WAIT_MS / 60_000} minutes left out` : ""}`);
        // A refused call leaves its run's failure in place, so the batch cannot turn green by the rerun: nothing to wait for.
        if (refused) return await active() ? fail(b, why, tests) : undefined;
        s.waiting.push(b.branch);
        return;
      }
    }
    if (!await active()) return;
    return fail(b, why, tests);
  }

  /**
   * The Actions runs of the batch tip from its check runs: `failed`, those with a failed check that is not optional; `all`, every run;
   * `settled`, no check run is still going. Null when they cannot be read.
   */
  async function tipRuns(sha: string, optional: ReadonlySet<string>): Promise<{ failed: number[]; all: number[]; settled: boolean } | null> {
    type CheckRun = { name?: string; status?: string; conclusion?: string | null; details_url?: string | null };
    try {
      const reply = JSON.parse(await gh(["api", `repos/${slugOf(repo)}/commits/${sha}/check-runs?per_page=100`])) as { check_runs?: CheckRun[] };
      const all = reply.check_runs ?? [];
      const runOf = (c: CheckRun): number[] => { const id = Number(/\/actions\/runs\/(\d+)/.exec(c.details_url ?? "")?.[1]); return id ? [id] : []; };
      return {
        failed: [...new Set(all.filter((c) => c.status === "completed" && c.conclusion === "failure" && !optional.has(c.name ?? "")).flatMap(runOf))],
        all: [...new Set(all.flatMap(runOf))],
        settled: all.every((c) => c.status === "completed"),
      };
    } catch {
      return null;
    }
  }

  /** The Actions runs known to be not completed. A run that cannot be read counts as completed: the rerun is refused if it is not. */
  async function runsInProgress(runs: number[]): Promise<Set<number>> {
    const out = new Set<number>();
    for (const id of runs) {
      try {
        const r = await d.exec("gh", ["api", `repos/${slugOf(repo)}/actions/runs/${id}`]);
        if (r.code !== 0) continue;
        const st = (JSON.parse(r.stdout) as { status?: string }).status;
        if (st && st !== "completed") out.add(id);
      } catch { /* unreadable: treated as completed */ }
    }
    return out;
  }

  /** A push or PR creation failed: the error is kept on the batch, the next try waits longer, and the fifth failure ends the batch so its PRs go back to the queue; the repo's next batch waits (publishBackoffMs). */
  async function publishFailed(b: BatchView, error: string): Promise<void> {
    const failures = b.retries + 1;
    log(`  ${b.branch}: ${error}`);
    if (failures >= MAX_PUBLISH_FAILURES) {
      await updateBatch(db, b.id, at(), { state: "failed", retries: failures, summary: oneLine(`${PUBLISH_FAILED} after ${failures} tries: ${error}`, 400) });
      s.failed.push(...b.members.map((m) => m.number));
      return;
    }
    await updateBatch(db, b.id, at(), { retries: failures, summary: oneLine(error, 400) });
    s.waiting.push(b.branch);
  }

  /**
   * The members with who each one's merge is made as, when every member may merge now. Null: the batch was rebuilt without the members
   * that may not, or it waits.
   */
  async function mayLand(b: BatchView, members: BatchMember[]): Promise<{ number: number; as: Identity }[] | null> {
    const verdicts = await source.verdicts(members.map((m) => ({ number: m.number, head: m.head_oid })), { batch: true });
    const ok: { number: number; as: Identity }[] = [], out: string[] = [];
    let why = "", waits = "";
    for (const m of members) {
      const v = verdicts.get(m.number) ?? { ok: false, why: "no longer in the queue" };
      if (v.ok) ok.push({ number: m.number, as: v.as });
      else if (v.waits) waits ||= `${refOf(m.number)}: ${v.why}`;
      else { out.push(refOf(m.number)); why ||= v.why; }
    }
    if (out.length) { await supersede(b, members.filter((m) => !out.includes(refOf(m.number))), `${out.join(", ")} left the batch: ${why}`); return null; }
    if (waits) { log(`  ${b.branch}: waits: ${waits}`); s.waiting.push(b.branch); return null; }
    return ok;
  }

  async function publish(b: BatchView, members: BatchMember[]): Promise<void> {
    const moved = await movedAway(b);
    if (moved === "wait") { s.waiting.push(b.branch); return; }
    if (moved) return supersede(b, members, moved);
    // Time passes between building and pushing (and between retries of a failed push): the members must still be open at the batched heads.
    const checks = await refreshChecks(db, d.querier, repo, members.map((m) => m.number));
    const live = members.filter((m) => checks.some((c) => c.number === m.number && c.state === "OPEN" && !c.is_draft && c.head_oid === m.head_oid));
    if (live.length < members.length) return supersede(b, live, "a PR in the batch was closed, merged, pushed to or turned into a draft");
    // An operator may have stopped the batch while the checks were read.
    if ((await getBatch(db, b.id)).state !== "checking") return;
    if (!await mayLand(b, members)) return;
    const who = await actor();
    const g = await grant(members);
    if (!g) return publishFailed(b, "not approved or the pipeline is off");
    const fork = await forkOf(w, g, d.exec, who.login, repo, { run: runId });
    const push = await pushOwnBranch(w, g, git, "batch-push", { repo, remote: fork, branch: b.branch, sha: b.commit_sha }, { run: runId, fork });
    if (push.code !== 0) return publishFailed(b, `push failed: ${oneLine(push.stderr)}`);
    await updateBatch(db, b.id, at(), { fork });
    const links = members.map((m) => `- [${repo}#${m.number}](https://github.com/${slugOf(repo)}/pull/${m.number})`).join("\n");
    const below = await belowOf(b);
    const on = below ? `Builds on ${below.pr_number !== null && below.pr_url ? `[${repo}#${below.pr_number}](${below.pr_url})` : `\`${below.branch}\``}; lands after it.\n\n` : "";
    const body = `${on}Lands ${members.length} reviewed and verified pull request${members.length === 1 ? "" : "s"} together. Each one is merged with its own commits.\n\n${links}\n`;
    // A crash after `gh pr create` leaves a PR for this branch: adopt it instead of failing on "already exists".
    const owner = fork.split("/")[0]!;
    const sel = await ownPrSelect(db, repo, [owner], branch);
    const found = await d.exec("gh", ["pr", "list", "--repo", `${slugOf(repo)}`, "--state", "open", "--head", b.branch, "--json", sel.json, "--jq", sel.jq]);
    const existing = found.code === 0 ? found.stdout.trim().split("\n")[0] ?? "" : "";
    const pr = PR_URL.test(existing) ? { code: 0, stdout: existing, stderr: "" }
      : await ghOpenPr(w, g, d.exec, "batch-pr", { repo, target: `${repo}:${b.branch}`, base: branch, head: `${owner}:${b.branch}`, title: `Integration batch ${b.branch}`, body }, { by: "fixed" }, { run: runId });
    const url = pr.stdout.trim().split("\n").pop() ?? "";
    const m = url.match(PR_URL);
    if (pr.code !== 0 || !m) return publishFailed(b, `batch PR not opened: ${oneLine(pr.stderr || pr.stdout)}`);
    if ((await getBatch(db, b.id)).state !== "checking") {
      // Ended while the PR was being opened: close it again and leave the row as it is.
      const closed = await ghClosePr(w, g, d.exec, { repo, number: Number(m[1]) }, { by: "fixed-operator" }, "Closing: the batch was ended by an operator.", { run: runId, batch: b.branch });
      if (closed.code !== 0) {
        // Keep the PR on the row so a later control or run can close it.
        await updateBatch(db, b.id, at(), { pr_number: Number(m[1]), pr_url: url });
        log(`  ${b.branch}: ended while its PR was opened; could not close ${url}: ${oneLine(closed.stderr)}`);
        return;
      }
      log(`  ${b.branch}: ended while its PR was opened; closed ${url}`);
      return;
    }
    await updateBatch(db, b.id, at(), { state: "open", pr_number: Number(m[1]), pr_url: url, ...(b.opened_at ? {} : { opened_at: at() }) });
    s.published.push(b.branch);
    log(`  ${b.branch}: opened ${url}`);
  }

  /** Bookkeeping once the batch PR is merged, whoever merged it: one write records the batch, its members' attempts, the mirror, stage and audit rows. */
  async function bookLanded(b: BatchView, members: BatchMember[], q: Map<number, MemberInfo>, mergeSha: string | null = null): Promise<void> {
    // A control may have ended the batch while the merge ran: the merge still happened, so the row says so and the audit shows the order of events.
    await saveLanded(db, {
      batchId: b.id, runId, at: at(), mergeSha: mergeSha ?? "", by: ACTOR,
      members: members.map((m) => {
        const e = q.get(m.number);
        return { number: m.number, head: m.head_oid, path: e?.path ?? "rule", ci: e?.ci ?? null, mergeable: e?.mergeable ?? null };
      }),
    });
    for (const m of members) {
      await jobItem(db, repo, m.number, `merged in batch ${b.branch}`, log);
      s.merged.push(m.number);
    }
    landed += members.length;
    params.onMerged?.(landed);
    log(`  ${b.branch}: merged ${members.length} PR${members.length === 1 ? "" : "s"}`);
  }

  /** The time a car is tried again after its `n`-th failure in a row for our own check at its tip (counting from 0). */
  const retryAfter = (n: number): string => new Date(d.now().getTime() + TRANSIENT_BACKOFF_MIN[Math.min(n, TRANSIENT_BACKOFF_MIN.length - 1)]! * 60_000).toISOString();

  /**
   * The merge attempts recorded at the car's tip (its batch PR at the batch commit), newest first: `inRow(like)` counts the refusals
   * like `like` in a row; `retryAt`: when the last one, if it was a failure for our own check, lets the car try again.
   */
  async function checkTries(b: BatchView): Promise<{ inRow: (like: (reason: string) => boolean) => number; retryAt: string | null; lastReason: string | null }> {
    const before = (await listMerges(db, { refs: [{ repo, number: b.pr_number! }], limit: TRANSIENT_BACKOFF_MIN.length })).filter((m) => m.head === b.commit_sha);
    const inRow = (like: (reason: string) => boolean): number => {
      const i = before.findIndex((m) => !(m.outcome === "refused" && like(m.reason ?? "")));
      return i === -1 ? before.length : i;
    };
    const last = before[0];
    const like = last?.outcome === "refused" ? [notPosted, ownRefused].find((f) => f(last.reason ?? "")) : undefined;
    if (!last || !like) return { inRow, retryAt: null, lastReason: null };
    const n = inRow(like);
    const retryAt = new Date(Date.parse(last.at) + TRANSIENT_BACKOFF_MIN[Math.min(n - 1, TRANSIENT_BACKOFF_MIN.length - 1)]! * 60_000).toISOString();
    return { inRow, retryAt, lastReason: last.reason };
  }

  async function land(b: BatchView, members: BatchMember[], q: Map<number, MemberInfo>): Promise<void> {
    // One query for the batch PR and its members: the members must still be open at the head that was batched.
    const checks = await refreshChecks(db, d.querier, repo, [b.pr_number!, ...members.map((m) => m.number)]);
    const ch = checks.find((c) => c.number === b.pr_number);
    if (!ch) { s.waiting.push(b.branch); return; }
    if (ch.state === "MERGED") return await bookLanded(b, members, q);
    // A control (stop, remove) may have ended the batch while the checks were read; it closes the PR itself.
    if ((await getBatch(db, b.id)).state !== "open") { log(`  ${b.branch}: ended meanwhile; left alone`); return; }
    if (ch.state === "CLOSED") {
      // Our own closes mark the batch first, so a closed active batch was closed by a person: hold its PRs for their current heads.
      await db.write(async () => {
        await updateBatch(db, b.id, at(), { state: "failed", summary: CLOSED_BY_PERSON });
      });
      s.failed.push(...members.map((m) => m.number));
      log(`  ${b.branch}: the batch PR was closed; its PRs are held until they change`);
      return;
    }
    const live = members.filter((m) => checks.some((c) => c.number === m.number && c.state === "OPEN" && !c.is_draft && c.head_oid === m.head_oid));
    if (live.length < members.length) return supersede(b, live, "a PR in the batch was closed, merged, pushed to or turned into a draft");
    // A red-main PR's targets count as red: main failing them too excuses nothing (design 4.4 step 3).
    const targets = targetsOf(members);
    // While main is red, failures that are all main's at the train's root or at its current head (by test) let the batch PR merge.
    const read = await ciNow(db, repo, ch, rootOf(b), targets);
    const { unread } = read;
    let ci = read.ci;
    // A repo with no CI reports no check on the batch PR either: AutoCraft's build and test of its tip is the check (design Q5).
    const noCiTip = ci === "none" && await repoHasNoCi(db, repo);
    if (unread) { log(`  ${b.branch}: a failing check's log is not read yet; waits`); s.waiting.push(b.branch); return; }
    if (ci === "failure") return red(b, members, ch.checks.filter((c) => c.state === "failure").map((c) => c.name));
    if (ch.mergeable === "CONFLICTING") return supersede(b, members, `the batch PR conflicts with ${branch}`);
    const moved = await movedAway(b);
    if (moved === "wait") { s.waiting.push(b.branch); return; }
    if (moved) return supersede(b, members, moved);
    // A batch on the default branch that the branch moved past never merges where branches must be up to date: it is rebuilt (or waits)
    // as soon as GitHub reports it behind, not after its CI ends.
    if (ch.merge_state === "BEHIND" && (b.below_id ?? null) === null) return behindBatch(b, members);
    const today = Math.min(await dayLeft(), await mergeDayLeft(db, d.now()));
    if (members.length > today) { log(`  ${b.branch}: ${members.length} PRs exceed the ${Math.max(today, 0)} left of the daily limit; waits`); s.waiting.push(b.branch); return; }
    let buildNote: string | null = null;
    if (noCiTip) {
      const built = await tipBuild(b, members);
      if (!built) return;
      ({ ci, note: buildNote } = built);
    }
    // CI still running (neither red nor green): the PRs that became eligible since it started may join, once.
    if (ci !== "success" && await topUp(b)) return;
    if (ci !== "success" || ch.mergeable !== "MERGEABLE") {
      // A fork's runs wait for approval: AutoCraft approves them (its members were reviewed at their batched heads), and the note
      // says so until they started; one GitHub refuses AutoCraft waits for a person, or for the installation's permissions to change.
      const runsAt = async () => (await loadRunApprovals(db, [{ repo, number: b.pr_number! }])).get(`${repo}#${b.pr_number}@${b.commit_sha}`);
      let waiting = await runsAt();
      if (waiting && (waiting.runs.length || waiting.reread)) {
        log(`  ${b.branch}: fork runs: ${await approveBatchRuns(db, { w, exec: d.exec, live: liveRead }, { repo, number: b.pr_number!, head: b.commit_sha }, members.map((m) => ({ number: m.number, head: m.head_oid })))}`);
        waiting = await runsAt();
      }
      const note = waiting && (waiting.runs.length || waiting.reread) ? RUNS_WAIT_NOTE : buildNote;
      if ((b.summary ?? null) !== note) await updateBatch(db, b.id, at(), { summary: note });
      s.waiting.push(b.branch);
      return;
    }
    // A car lands only after every car below it landed: its tip holds theirs.
    if (await belowOf(b)) {
      if (b.summary !== CAR_BELOW_NOTE) await updateBatch(db, b.id, at(), { summary: CAR_BELOW_NOTE });
      s.waiting.push(b.branch);
      return;
    }
    // A car that failed for our own check at this tip waits out its backoff before the check is posted and the merge called again.
    const tries = await checkTries(b);
    if (tries.retryAt && d.now().toISOString() < tries.retryAt) {
      log(`  ${b.branch}: tried again at ${tries.retryAt} (${tries.lastReason})`);
      s.waiting.push(b.branch);
      return;
    }
    const info = await prInfo(d.querier, repo, b.pr_number!);
    if (!info) { s.waiting.push(b.branch); return; }
    if (info.head !== b.commit_sha) { log(`  ${b.branch}: the batch branch moved from ${short(b.commit_sha)} to ${short(info.head)}; not merged`); s.waiting.push(b.branch); return; }
    if (info.baseRef !== branch) { log(`  ${b.branch}: the batch PR's base is ${info.baseRef}, not ${branch}; not merged`); s.waiting.push(b.branch); return; }
    // A car built on a car that landed lacks that car's merge commit: where the branch must be up to date it cannot merge, so the repo's
    // train runs one car at a time and the car is rebuilt on the default branch.
    if (info.mergeState === "BEHIND" && b.below_id !== null && b.below_id !== undefined) {
      await saveTrainNote(db, repo, BEHIND_NOTE, ACTOR);
      return supersede(b, members, `${BEHIND_REBUILT} ${branch} after the car below landed, and ${branch} requires branches to be up to date; rebuilt on it`);
    }
    // The merge state the checks read may have been older than this read.
    if (info.mergeState === "BEHIND") return behindBatch(b, members);
    // The batch PR is ours but a maintainer may review it too.
    const own = await liveGateChecked(d.querier, repo, b.pr_number!, log);
    if (own === null) { s.waiting.push(b.branch); return; }
    if (own.blocked) {
      if ((await getBatch(db, b.id)).state !== "open") { log(`  ${b.branch}: ended meanwhile; left alone`); return; }
      // Rebuilding would only open a new PR around the review: the batch fails and its PRs wait for a new head.
      await db.write(async () => {
        await updateBatch(db, b.id, at(), { state: "failed", summary: BLOCKED_BY_REVIEW });
      });
      await closePr(b, `Closing: ${own.blocked}. The PRs in it are held until they change.`);
      s.failed.push(...members.map((m) => m.number));
      log(`  ${b.branch}: ${own.blocked}; its PRs are held until they change`);
      return;
    }
    const mirror = await loadItems(db, members.map((m) => ({ repo, number: m.number })), "pr");
    for (const m of members) {
      // A member retargeted or reviewed again against another base since the batch was built: what lands is no longer what its review read.
      const mirrored = mirror.get(refOf(m.number))?.base_ref ?? branch;
      const baseWhy = mirrored !== branch ? `its base branch is ${mirrored}, not ${branch}` : await baseRefusal(db, repo, branch);
      if (baseWhy) return supersede(b, members.filter((x) => x !== m), `${refOf(m.number)} left the batch: ${baseWhy}`);
      const gate = await liveGateChecked(d.querier, repo, m.number, log);
      if (gate === null) { s.waiting.push(b.branch); return; }
      if (gate.blocked) return supersede(b, members.filter((x) => x !== m), `a PR in the batch has a review: ${gate.blocked}`);
    }
    const mays = await mayLand(b, members);
    if (!mays) return;
    // A member a person approved needs that person's write access, read now.
    const approvers = await approversGone(mays);
    if (approvers.gone.length) {
      if ((await getBatch(db, b.id)).state !== "open") { log(`  ${b.branch}: ended meanwhile; left alone`); return; }
      await addAudit(db, approvers.gone.map((x) => ({ login: ACTOR, action: "batch-remove", target: refOf(x.number), details: { run: runId, batch: b.branch, reason: x.why } })));
      return supersede(b, members.filter((m) => !approvers.gone.some((x) => x.number === m.number)), `${approvers.gone.map((x) => refOf(x.number)).join(", ")} left the batch: ${approvers.gone[0]!.why}`);
    }
    if (approvers.unsure) { log(`  ${b.branch}: GitHub could not confirm the write permission of who approved a PR in it; not merged this pass`); s.waiting.push(b.branch); return; }
    // A control may have ended the batch during the calls above: look again right before merging.
    if ((await getBatch(db, b.id)).state !== "open") { log(`  ${b.branch}: ended meanwhile; not merged`); return; }
    // The default branch may have moved during the calls above: the car's CI must still hold on it right before the merge.
    const movedNow = await movedAway(b);
    if (movedNow === "wait") { s.waiting.push(b.branch); return; }
    if (movedNow) return supersede(b, members, movedNow);
    // A fix-up or CI fix pushing to a member would move its head under the merge: hold the members' leases until it ends.
    const leases: (() => Promise<void>)[] = [];
    for (const m of members) {
      const release = await leaseItem(db, `pr:${repo}#${m.number}`, log);
      if (!release) { for (const f of leases) await f(); log(`  ${b.branch}: a PR in the batch is being worked; not merged this pass`); s.waiting.push(b.branch); return; }
      leases.push(release);
    }
    try {
      // The cars below may have been stopped, removed or merged out of order since the wait was read: every one must have landed.
      const under = await notLandedBelow(b);
      if (under) {
        log(`  ${b.branch}: ${under.branch} below it has not landed; not merged`);
        s.waiting.push(b.branch);
        return;
      }
      // Other repos' passes merge under the same daily limit meanwhile: its room is held for the members right before the merge call,
      // and given back once the call ended (src/merge/day-limit.ts).
      if (!(await holdMergeRoom(db, members.length, d.now()))) { log(`  ${b.branch}: the daily merge limit has no room left for its ${members.length} PRs; waits`); s.waiting.push(b.branch); return; }
      leases.push(async () => freeMergeRoom(members.length));
      let after: Awaited<ReturnType<typeof refreshChecks>>[number] | undefined;
      // Every member must still hold at its batched head, and the batch PR at the batch tip.
      const g = await source.batchGrant({ number: b.pr_number!, head: b.commit_sha }, members.map((m) => ({ number: m.number, head: m.head_oid })), liveRead);
      if ("refused" in g) { log(`  ${b.branch}: not merged: ${g.refused}`); s.waiting.push(b.branch); return; }
      const extra = await allowFailedArgs(db, repo, d.mergeCommand, { number: b.pr_number!, head: b.commit_sha, base: rootOf(b), targets });
      // The check a ruleset may require, as success on exactly the batch tip merged now (src/merge/check.ts). Without it the car waits.
      let checkUp = false;
      const tipAttempt = (method: string | null, reason: string): AttemptInput => ({
        repo, number: b.pr_number!, head: b.commit_sha, runId, at: at(), path: "rule", method, outcome: "refused", reason, ci, mergeable: ch.mergeable ?? null, batch: b.branch,
      });
      if (await mergeCheckOn(db, repo)) {
        const posted = await postMergeSuccess(db, w, g, d.exec, { repo, number: b.pr_number!, head: b.commit_sha, text: t("AutoCraft is merging this batch"), details: { run: runId, batch: b.branch } });
        if (!posted.ok) {
          const why = `${CHECK_NOT_POSTED}: ${posted.reason}`;
          await recordAttempts(db, [tipAttempt(null, why)]);
          if (b.summary !== why) await updateBatch(db, b.id, at(), { summary: why.slice(0, 400) });
          s.checkHeld.push({ batch: b.id, reason: why, retryAt: retryAfter(tries.inRow(notPosted)), ask: false });
          log(`  ${b.branch}: not merged: ${why}`);
          s.waiting.push(b.branch);
          return;
        }
        checkUp = true;
      }
      s.landing.push(b.id);
      await params.onLanding?.(b, members);
      const r = await mergeViaCommand(w, d.run, d.mergeCommand, g, { method: "merge", extra }, { run: runId, head: b.commit_sha, batch: b.branch }, async () => {
        after = (await refreshChecks(db, d.querier, repo, [b.pr_number!]))[0];
        return after?.state === "MERGED";
      });
      if (r.code !== 0) {
        // The merge may have gone through although the command failed afterwards.
        if (after?.state === "MERGED") {
          if (checkUp) await clearMergeCheckUnseen(db, repo);
          return await bookLanded(b, members, q);
        }
        // The success posted for this tip is taken back at once: it must not let anyone's merge of that commit through.
        if (checkUp) await reopenMergeCheck(db, w, g, d.exec, { repo, number: b.pr_number!, head: b.commit_sha, details: { run: runId, batch: b.branch } }, log);
        const why = (oneLine(r.stderr) || oneLine(r.stdout) || `exit code ${r.code}`) + await commandNote(db, repo, d.mergeCommand, { number: b.pr_number!, head: b.commit_sha, base: rootOf(b), targets });
        const summary = `${d.mergeCommand}: ${why}`.slice(0, 400);
        await updateBatch(db, b.id, at(), { summary });
        // GitHub refused the merge for our own check: tried again after a backoff, and refused that often in a row with the check posted,
        // the ruleset does not take it: the instance warns and the members ask a person (as a direct merge does).
        if (OWN_CHECK_REFUSAL.test(why)) {
          const n = tries.inRow(ownRefused);
          const ask = checkUp && n + 1 >= OWN_CHECK_TRIES;
          await recordAttempts(db, [tipAttempt("merge", summary)]);
          if (ask) await saveMergeCheckUnseen(db, repo, at());
          s.checkHeld.push({ batch: b.id, reason: summary, retryAt: ask ? null : retryAfter(n), ask });
        }
        log(`  ${b.branch}: refused: ${why}`);
        s.waiting.push(b.branch);
        return;
      }
      if (checkUp) await clearMergeCheckUnseen(db, repo);
      // The merge command prints `<repo>#<pr> MERGED <merge commit>`.
      await bookLanded(b, members, q, MERGED_SHA.exec(r.stdout)?.[1] ?? null);

    } finally {
      for (const f of leases) await f();
    }
  }

  /** Reads the build task of a batch that has no PR yet: opens the PR when it passed, fails the batch when the tree is red, waits or fails open otherwise. */
  async function readBuild(b: BatchView, members: BatchMember[]): Promise<void> {
    const open = async (why?: string) => { if (why) await skipBuild(b, why); return publish(await getBatch(db, b.id), members); };
    const task = b.task_id === null ? null : await getTask(db, b.task_id);
    if (!task) return open("the build task is gone");
    if (!TERMINAL.includes(task.state)) {
      if (d.now().getTime() - Date.parse(task.queuedAt) <= BUILD_MAX_MS) { s.waiting.push(b.branch); return; }
      await cancelBuild(db, b, ACTOR);
      return open("the build took longer than 3 hours");
    }
    const out = outcomeOf(task);
    const tries = b.build_tries ?? 0;
    if (out.kind === "pass") {
      await updateBatch(db, b.id, at(), { build_state: "passed" });
      return open();
    }
    if (out.kind === "fail") return redTree(b, members, task.id, out.step);
    // A build-environment error says nothing about the PRs: try again with growing waits, then open the PR anyway; never split or hold.
    if (tries >= MAX_BUILD_TRIES) return open(`${out.reason} (${tries} tries)`);
    if (d.now().getTime() - Date.parse(b.updated_at) < retryDelayMs(tries - 1)) { s.waiting.push(b.branch); return; }
    await updateBatch(db, b.id, at(), { task_id: await cloneTask(db, task.id), build_tries: tries + 1 });
    log(`  ${b.branch}: ${out.reason}; queued the build again (try ${tries + 1})`);
    s.waiting.push(b.branch);
  }

  /**
   * The combined tree of a batch failed at `step` in build task `taskId`, before its PR opened or as its tip's check: a car with a car
   * below in flight waits until it is the bottom car, as a red batch PR does; a failed test step is run once more to tell a flake from
   * a red tree; then a failure the log traces to some members tests those alone, and otherwise the batch fails (split, or alone).
   */
  async function redTree(b: BatchView, members: BatchMember[], taskId: number, step: string): Promise<void> {
    const tries = b.build_tries ?? 0;
    if (await belowOf(b)) {
      const note = `the combined tree failed at ${step}; ${CAR_BELOW_NOTE}`;
      if (b.summary !== note) await updateBatch(db, b.id, at(), { summary: note });
      s.waiting.push(b.branch);
      return;
    }
    if (step === "test" && tries < 2) {
      await updateBatch(db, b.id, at(), { task_id: await cloneTask(db, taskId), build_tries: tries + 1 });
      log(`  ${b.branch}: the test step failed; queued the build again to rule out a flake`);
      s.waiting.push(b.branch);
      return;
    }
    await updateBatch(db, b.id, at(), { build_state: "failed" });
    const text = scrub(await failureTail(db, taskId, step));
    const traced = await traceOf(b, members, text);
    if (traced) return drop(await getBatch(db, b.id), members, traced, `the combined tree failed at ${step}`);
    const tail = oneLine(text, 150);
    return fail(await getBatch(db, b.id), `the combined tree failed at ${step}${tail ? `: ${tail}` : ""}`);
  }

  /**
   * The check of an open batch PR in a repo with no CI (design Q5): AutoCraft's build and test of the batch tip, its members merged onto
   * the default branch, which no member's own build covered. `success` once a build of that tree passed (before the PR opened, or of the
   * tip since), or when the tip has no build AutoCraft runs (its members had no check either). `pending`, with the batch's note, while
   * the build is queued or running, could not be queued yet, or waits to run again after a build-environment error: the batch never
   * lands without it. Null once a red tree took the red-batch path (redTree).
   */
  async function tipBuild(b: BatchView, members: BatchMember[]): Promise<{ ci: "success" | "pending"; note: string | null } | null> {
    if (b.build_state === "passed") return { ci: "success", note: null };
    if (!await git.haveCar(b)) return { ci: "pending", note: `${TIP_BUILD_NOTE}: the tip ${short(b.commit_sha)} is not in AutoCraft's clone yet` };
    const tc = await repoToolchain(db, repo);
    if (!await hasKnownBuild(git, b.commit_sha, tc.toolchain)) return { ci: "success", note: null };
    const tries = b.build_tries ?? 0;
    const task = b.build_state === "pending" && b.task_id !== null ? await getTask(db, b.task_id) : null;
    const queue = async (again: number | null): Promise<{ ci: "pending"; note: string }> => {
      try {
        const id = again !== null ? await cloneTask(db, again) : await createTask(db, {
          step: "merge-batch", repo, headSha: b.commit_sha, baseSha: rootOf(b), requires: { os: "linux", toolchains: [tc.toolchain] },
          plan: buildTestPlanOf(tc), warm: { key: warmKeyOf(repo), role: "use" },
        });
        await updateBatch(db, b.id, at(), { task_id: id, build_state: "pending", build_tries: again !== null ? tries + 1 : 1 });
        log(`  ${b.branch}: the repo has no CI; building and testing the batch tip in task #${id}`);
        return { ci: "pending", note: `${TIP_BUILD_NOTE} in task #${id}` };
      } catch (e) {
        const why = oneLine(String((e as Error).message ?? e), 120);
        log(`  ${b.branch}: the build of the batch tip could not be queued: ${why}; waits`);
        return { ci: "pending", note: `${TIP_BUILD_NOTE}: it could not be queued yet (${why})` };
      }
    };
    if (!task) return queue(null);
    if (!TERMINAL.includes(task.state)) {
      if (d.now().getTime() - Date.parse(task.queuedAt) <= BUILD_MAX_MS) return { ci: "pending", note: `${TIP_BUILD_NOTE} in task #${task.id}` };
      await cancelBuild(db, b, ACTOR);
      return queue(task.id);
    }
    const out = outcomeOf(task);
    if (out.kind === "pass") {
      await updateBatch(db, b.id, at(), { build_state: "passed" });
      return { ci: "success", note: null };
    }
    if (out.kind === "fail") { await redTree(b, members, task.id, out.step); return null; }
    // A build-environment error says nothing about the PRs: the build runs again with growing waits, however often.
    if (d.now().getTime() - Date.parse(b.updated_at) < retryDelayMs(tries - 1)) return { ci: "pending", note: `${TIP_BUILD_NOTE}: ${oneLine(out.reason, 120)}; it runs again after a wait` };
    return queue(task.id);
  }

  /**
   * Called by `land` while the open batch's CI runs (neither red nor green): when the batch's first PR opened less than
   * TOPUP_WINDOW_MS ago, the batch is rebuilt with the PRs a new batch would take now, if it really grows by one. At most
   * once per lineage: the batch a top-up builds, and every rebuild of it, is marked. A passed build or a publish that had
   * to be retried is not thrown away for it. Only the top car of a full train is topped up: below the depth the PRs go
   * into a new car instead. True: the batch was replaced.
   */
  async function topUp(b: BatchView): Promise<boolean> {
    if (Number(b.topped_up ?? 0) === 1 || !b.opened_at || b.build_state === "passed" || b.retries > 0) return false;
    if (d.now().getTime() - Date.parse(b.opened_at) >= TOPUP_WINDOW_MS) return false;
    const mine = (await batchesNow()).mine, st = await trainState();
    if (trainOf(mine).built.has(b.id) || mine.length < (st.note ? 1 : st.depth) || await orphaned(b)) return false;
    const { taken, reserved } = await batched(b.members, b.id);
    const pool = await eligibleNow(taken, reserved);
    if (!pool.cands.length) return false;
    const members = await sizedCands(b.members);
    if (!pool.cands.some((c) => admits(members, c, pool.max))) return false;
    const next = await chainOf(members, left() - reserved, { extra: { cands: pool.cands, max: pool.max }, place: await placeOf(b) });
    // Every member must still go in, and at least one new PR, or the open batch is left as it is.
    if (!next.chain.some((x) => x.extra) || next.chain.filter((x) => !x.extra).length < b.members.length) return false;
    await supersede(b, b.members, `rebuilt to take the PRs that became eligible in the first ${TOPUP_WINDOW_MS / 60_000} minutes of its CI`, b.members, next);
    return true;
  }

  /** The car below `b` when it ended without landing, or null. */
  async function orphaned(b: BatchRow): Promise<BatchView | null> {
    if (b.below_id === null || b.below_id === undefined) return null;
    const below = await getBatch(db, b.below_id);
    return below && !ACTIVE_BATCH.includes(below.state) && below.state !== "merged" ? below : null;
  }

  /**
   * The one eviction rule of the train: a car whose car below ended without landing holds PRs that will not land under it. It is
   * closed with nothing kept, its PRs go back to the queue and the train is extended again on the last car still in flight. True: evicted.
   */
  async function evict(b: BatchView): Promise<boolean> {
    const below = await orphaned(b);
    if (!below) return false;
    await supersede(b, [], `the car below it, ${below.branch}, ended without landing`, b.members);
    return true;
  }

  async function advance(id: number): Promise<void> {
    const b = await getBatch(db, id);
    if (!ACTIVE_BATCH.includes(b.state)) return;
    const members = b.members;
    if (await evict(b)) return;
    // A member stays while the source still holds it in the queue at its batched head.
    const q = await source.keep(members);
    const keep = members.filter((m) => q.has(m.number));
    if (keep.length < members.length) return supersede(b, keep, "a PR in the batch changed or is no longer ready");
    if (b.state === "open") return land(b, members, q);
    if (b.state === "checking" && b.build_state === "pending") {
      if (await featureOn(db, "batch-build", repo)) return readBuild(b, members);
      // The switch went off while the build was in flight: the PR opens without it.
      await cancelBuild(db, b, ACTOR);
      await skipBuild(b, "Build batches was switched off");
      return publish(await getBatch(db, b.id), members);
    }
    // A checking batch has no PR yet: its push or PR creation failed earlier, so it is tried again once the wait is over.
    if (d.now().getTime() - Date.parse(b.updated_at) < publishDelayMs(b.retries)) { s.waiting.push(b.branch); return; }
    return publish(b, members);
  }

  const trainState = async () => (await loadTrains(db, [repo]))[0]!;

  const upToDateRules = (branchToo: boolean) => readUpToDate(d.exec, repo, branch, branchToo);

  /**
   * The depth the train runs at now, read at a car start: the repo's depth, or 1 while its note stands. Above depth 1 the branch's rules
   * and protection are read again: a rule for up-to-date branches sets the note, and a note clears only on a reading that rules out
   * what set it. A behind car's note needs a positive one: the branch is not protected, or its rules and its readable protection
   * both ask for no up-to-date branches (a 404 from the protection read proves nothing for it).
   */
  async function trainDepthNow(): Promise<number> {
    const t = await trainState();
    if (t.depth <= 1) return 1;
    const r = await upToDateRules(t.note === BEHIND_NOTE);
    const note = r.rules ? RULES_NOTE : r.protection === "strict" ? PROTECTION_NOTE
      : t.note === RULES_NOTE ? (r.rules === false ? null : t.note)
      : t.note === PROTECTION_NOTE ? (r.protection === "loose" || r.protection === "missing" ? null : t.note)
      : t.note !== null ? (r.protectedBranch === false || (r.rules === false && r.protection === "loose") ? null : t.note) : null;
    if (note !== t.note) { await saveTrainNote(db, repo, note, ACTOR); log(`merge ${repo}: ${note ? `one car at a time: ${note}` : `the train runs ${t.depth} cars deep again`}`); }
    return note ? 1 : t.depth;
  }

  /**
   * Starts cars while the train is lower than its depth and PRs may merge: on the default branch with no car in flight, else on the
   * tip of the top car. One eligible PR starts a car; nothing is built on a car beside the train.
   */
  async function extend(): Promise<void> {
    const st = await trainState();
    let depth: number | null = null;
    for (let i = 0; i < MAX_TRAIN_DEPTH; i++) {
      // Nothing is built on a car whose car below ended: the rule runs first, also on the cars this run opened.
      for (const b of (await batchesNow()).mine) await evict(b);
      const mine = (await batchesNow()).mine;
      const t = trainOf(mine);
      // Every car in flight takes a place, side cars too. With a note the train runs one car at a time: the rules are read again when
      // the next car can start, on the default branch.
      if (mine.length >= st.depth || (st.note && mine.length >= 1) || mine.length >= MAX_ACTIVE) return;
      const { taken, reserved } = await batched([]);
      const pool = await eligibleNow(taken, reserved);
      if (pool.backoff !== null) {
        log(`merge ${repo}: ${pool.due} PRs may merge; the next batch starts after ${new Date(pool.backoff).toISOString()}, as the last batches could not be published`);
        return;
      }
      if (!pool.cands.length) return;
      depth ??= await trainDepthNow();
      if (mine.length >= depth) return;
      const place: Place = t.top ? { below: t.top, side: false } : ON_MAIN;
      log(`merge ${repo}: ${pool.cands.length} PRs may merge; ${place.below ? `car on ${place.below.branch}` : "batch"} of up to ${pool.max}`);
      if (await startBatch(pool.cands, pool.max, null, { place }) === null) return;
    }
  }

  /**
   * Closes the PR of each batch of the repo that ended in the last week while its PR stayed open: a close that failed, here or in a
   * control, is tried again; a batch a person closed is left alone, so a PR they reopen stays open. Only PRs the stored checks do not already show closed or merged are read; closing is the same guarded write.
   */
  async function sweepEnded(): Promise<void> {
    const inFlight = new Set((await loadBatchRun(db, repo)).active.flatMap((b) => (b.pr_number === null ? [] : [b.pr_number])));
    const ended = (await loadEndedWithPr(db, repo, new Date(d.now().getTime() - SWEEP_MS).toISOString())).filter((b) => !inFlight.has(b.pr_number!) && b.summary !== CLOSED_BY_PERSON);
    if (!ended.length) return;
    const stored = await loadChecks(db, [...new Set(ended.map((b) => b.pr_number!))].map((number) => ({ repo, number })));
    const unsure = ended.filter((b) => (stored.get(refOf(b.pr_number!))?.state ?? "OPEN") === "OPEN");
    if (!unsure.length) return;
    const live = await refreshChecks(db, d.querier, repo, [...new Set(unsure.map((b) => b.pr_number!))]);
    const closed = new Set<number>();
    for (const b of unsure) {
      if (closed.has(b.pr_number!) || live.find((c) => c.number === b.pr_number)?.state !== "OPEN") continue;
      closed.add(b.pr_number!);
      log(`  ${b.branch}: ended with its PR still open; closing it`);
      await closePr(b, "Closing: this batch ended. Its pull requests went back to the queue.");
    }
  }

  /**
   * The car a live pass would start now (as `extend` would, at the train's stored depth, with no rules read from GitHub), or null:
   * the train is full, nothing may merge, or the repo waits out its publish backoff.
   */
  async function dryCar(): Promise<DryCar | null> {
    const st = await trainState();
    const mine = (await batchesNow()).mine;
    if (mine.length >= st.depth || (st.note && mine.length >= 1) || mine.length >= MAX_ACTIVE) { log(`merge ${repo}: dry run: the train is full; no car would start`); return null; }
    const { taken, reserved } = await batched([]);
    const pool = await eligibleNow(taken, reserved);
    if (pool.backoff !== null) { log(`merge ${repo}: dry run: the next car would start after ${new Date(pool.backoff).toISOString()}`); return null; }
    if (!pool.cands.length) return null;
    const top = trainOf(mine).top;
    const key = [await d.mainHead(repo, branch), top?.id ?? "", pool.max, ...pool.cands.map((c) => `${c.number}@${c.head}`)].join(" ");
    const last = dryCars.get(repo);
    if (last?.key === key) return last.car;
    const built = await chainOf(pool.cands, pool.max, { place: top ? { below: top, side: false } : ON_MAIN });
    const car = built.chain.length ? { base: built.base, below: built.place.below?.branch ?? null, members: built.chain.map((x) => ({ number: x.cand.number, head: x.cand.head })) } : null;
    dryCars.set(repo, { key, car });
    if (car) log(`merge ${repo}: dry run: would build car: ${car.members.map((m) => `#${m.number}`).join(" ")} on ${car.below ? `${car.below} at ` : ""}${short(car.base)}`);
    return car;
  }
  if (params.dryRun) {
    s.wouldBuild = await dryCar();
    log(`merge ${repo}: dry run, nothing pushed, opened or merged; run ${runId}`);
    return s;
  }

  await sweepEnded();
  const first = await batchesNow();
  // Each batch's effects re-read its own row before they write. Bottom car first (ids ascend up the train), so a car whose car below
  // lands in this run is read again after it and may land too.
  for (const b of first.mine) await advance(b.id);
  // A batch whose PRs left what the source drives loses its place: it is only closed, never advanced, also in a repo with no work left.
  for (const b of first.outside) await supersede(b, [], "a PR in the batch has no live workflow and the repo's pipeline is off", b.members);

  await extend();
  log(`merge ${repo}: ${s.merged.length} merged, ${s.started.length} batches started, ${s.published.length} opened, ${s.split.length} split, ${s.superseded.length} rebuilt, ${s.waiting.length} waiting; run ${runId}`);
  return s;
}

const TRAIN_USAGE = `usage: merge-train [--repo R] [N] (N: 1 to ${MAX_TRAIN_DEPTH})`;

export const commands = {
  "merge-train": {
    summary: `merge-train [--repo R] [N]: show the merge train depth of the repos, or of R; with N set R's (1 to ${MAX_TRAIN_DEPTH}; 1: one batch at a time)`,
    async run(args: string[]): Promise<void> {
      const i = args.indexOf("--repo");
      const repo = i >= 0 ? args[i + 1] : undefined;
      if (i >= 0 && !repo) throw new Error(TRAIN_USAGE);
      const rest = args.filter((_, k) => i < 0 || (k !== i && k !== i + 1));
      if (rest.length > 1 || (rest.length && !repo)) throw new Error(TRAIN_USAGE);
      const db = await openDb();
      if (rest[0] !== undefined) {
        if (!new RegExp(`^[1-${MAX_TRAIN_DEPTH}]$`).test(rest[0])) throw new Error(TRAIN_USAGE);
        if (!(await loadRepoScopes(db, [repo!])).has(repo!)) throw new Error(`${repo} is not tracked`);
        await saveTrainDepth(db, repo!, Number(rest[0]), "cli");
        // Setting the depth is a person's word on the branch: a note that holds the train to one car is lifted (the next car start reads the rules again).
        await saveTrainNote(db, repo!, null, "cli");
      }
      for (const t of await loadTrains(db, repo ? [repo] : undefined)) console.log(`${t.repo}: depth ${t.depth}${t.note ? `, one car at a time: ${t.note}` : ""}`);
    },
  },
};
