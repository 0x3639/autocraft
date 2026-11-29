// The planner's merge source (src/merge/source.ts): what the merge mechanics merge directly and batch, from the Plans. Direct merges are
// the merge step's default path. A PR goes to an integration batch only when its plan sends it there (src/core/decide.ts: it is behind a
// default branch that requires up-to-date branches, and the updates of its branch could not keep up), and a PR that is already in an
// active batch stays there. The merge rule, its approval, Verify and the final review still decide whether a PR may merge.
import { CLI_BY, type By } from "./gates.ts";
import { mayRun } from "./authority.ts";
import { guard, guardBatchMerge } from "./guard.ts";
import { batchHoldsLine, fixAllowed } from "./decide.ts";
import { loadPrFact, loadPrFacts } from "./facts.ts";
import { planned, type Planned } from "./select.ts";
import type { PlanSet } from "./plan-set.ts";
import type { MergePath } from "./plan.ts";
import type { RefusalCode } from "./codes.ts";
import { NO_WORKFLOW_SCORE } from "./work-score.ts";
import { repoInScope } from "./scope.ts";
import { buildQueue, countStates, QUEUE_STATES, verifyAllows, type QueueEntry } from "./merge-queue.ts";
import { mergeVerdicts } from "./merge-approval.ts";
import { defaultDeps, mergeDirect, type MergeDeps, type MergeParams, type MergeSummary } from "../merge/index.ts";
import { noBatchRun, runTrain, type BatchDeps, type BatchParams, type BatchSummary } from "../merge/batch.ts";
import type { LaneState, MemberInfo, MergePick, MergeSource, MergeVerdict } from "../merge/source.ts";
import { readGate } from "../merge/changes-requested.ts";
import { inRepoScope } from "../runner/scope.ts";
import { ownerOf } from "../owners.ts";
import { loadBatchRun, loadRunApprovals, verificationOf } from "../data/merge/index.ts";
import { addStageEventsOnce } from "../data/planner/index.ts";
import { loadActions, loadPrWorkflows, loadRepoScopes, loadWorkScores, queueActions, saveActions } from "../data/workflow/index.ts";
import type { Db } from "../db/index.ts";
import { openDb } from "../db/open.ts";

/** Refusals of a member's merge that say nothing about the PR: the batch waits for them, as a single merge does. Any other leaves the member out. */
const WAITED_FOR: ReadonlySet<RefusalCode> = new Set(["breaker", "actor-unknown"]);
const short = (sha: string) => sha.slice(0, 7);
const refOf = (e: { repo: string; number: number }) => `${e.repo}#${e.number}`;
const pathOf = (p: MergePath): "rule" | "maintainer" => (p === "rule" ? "rule" : "maintainer");

type PlanSourceOptions = {
  /** The PRs to merge directly, already read, with the plan's path and Verify override of each. */
  direct?: MergePick[];
  paths?: Map<number, { path: MergePath; verifyOverride: boolean }>;
  /** Batches take only the PRs the plan sends to them; without it every PR that may merge is batched. */
  fallbackOnly?: boolean;
  /** The repo is in the builds scope (its pipeline is on); default true. */
  builds?: boolean;
};

/** The planner's source for one run of the merge mechanics on `repo`. */
function planSource(db: Db, repo: string, by: By, o: PlanSourceOptions = {}): MergeSource {
  // One queue read for a run of the batches, as the run's batches advance on it.
  let queue: Promise<QueueEntry[]> | null = null;
  const queueNow = () => (queue ??= buildQueue(db, { repo, merged: "exclude" }));
  return {
    discussionHolds: true,
    batchBuilds: o.builds ?? true,
    direct: async () => o.direct ?? [],
    async batchable(taken) {
      if (!repoInScope((await loadRepoScopes(db, [repo])).get(repo), "work")) return [];
      // A batch takes only the PRs whose plan sends them to the batches (the default branch outran the updates of their branches,
      // src/core/decide.ts); the others merge directly.
      const due = (await planned(db, "merge", { repo, by })).filter((p) => p.action.params?.batchable && (!o.fallbackOnly || p.action.params?.path === "batch") && !taken.has(p.facts.number));
      if (!due.length) return [];
      const scores = await loadWorkScores(db, due.map((p) => ({ repo, number: p.facts.number })));
      const score = (n: number) => scores.get(`${repo}#${n}`) ?? NO_WORKFLOW_SCORE;
      return due.sort((a, b) => score(b.facts.number) - score(a.facts.number) || a.facts.number - b.facts.number)
        .map((p) => ({ number: p.facts.number, head: p.action.head!, size: p.facts.size, lines: p.facts.lines, ...(typeof p.action.params?.overlap === "string" ? { overlap: p.action.params.overlap } : {}) }));
    },
    async verdicts(items, v = {}) {
      const out = new Map<number, MergeVerdict>();
      for (const [n, p] of await mergeVerdicts(db, repo, items, v)) out.set(n, p.ok ? { ok: true, as: p.as } : { ok: false, why: p.why.text, waits: WAITED_FOR.has(p.why.code) });
      return out;
    },
    async keep(members) {
      // The batch state overrides a PR's own only while it would still be mergeable (see BATCHABLE), and its merge path must still exist.
      const q = await queueNow();
      const out = new Map<number, MemberInfo>();
      for (const m of members) {
        const e = q.find((x) => x.number === m.number && x.head === m.head_oid && x.path !== null && (x.state === "batch-checking" || x.state === "in-batch"));
        if (e) out.set(m.number, { path: pathOf(e.path), ci: e.ci, mergeable: e.mergeable });
      }
      return out;
    },
    async outside(active) {
      // With the repo's pipeline off only batches made of PRs with a live workflow are worked; the others are closed.
      if (o.builds !== false) return [];
      const live = await loadPrWorkflows(db, active.flatMap((b) => b.members.map((m) => ({ repo, number: m.number }))));
      return active.filter((b) => !b.members.every((m) => live.has(`${repo}#${m.number}`)));
    },
    async notFixable(number, head) {
      const f = await loadPrFact(db, repo, number);
      if (!f || f.head !== head) return "its head moved";
      if (!fixAllowed(f)) return "nobody approved fixes of it";
      return f.quiet ? "it is a quiet fix" : null;
    },
    grant: (ref, live, g = {}) => guard(db, { repo, number: ref.number }, { kind: "merge", head: ref.head, ...(g.batch ? { batch: true } : {}) }, by, live),
    batchGrant: (batch, members, live) => guardBatchMerge(db, { repo, number: batch.number, head: batch.head }, members, by, live),
    async atMerge(e) {
      const p = o.paths?.get(e.number);
      const ver = await verificationOf(db, repo, e.number, e.head);
      return verifyAllows(p?.path ?? null, ver?.state, p?.verifyOverride ?? false) ? null : `verification at ${short(e.head)} is ${ver?.state ?? "missing"}, not passed`;
    },
    laneState: (e, login, state, reason) => noteMergeAction(db, repo, e, login, state, reason),
  };
}

export type PlannedMergeSummary = MergeSummary & { states: Record<string, number> };

/** Merges the queued PRs whose merge the planner holds, one at a time (src/merge/index.ts mergeDirect). Without `dryRun: false` it calls nothing and writes nothing. */
export async function runMerge(db: Db, params: Omit<MergeParams, "report" | "call">, log: (line: string) => void = console.log, deps?: MergeDeps): Promise<PlannedMergeSummary> {
  const { repo } = params;
  const dryRun = params.dryRun ?? true;
  if (!await inRepoScope(db, repo, "work")) {
    log(`merge ${repo}: not in the pipeline scope; nothing done`);
    return { runId: `merge-${repo}`, repo, dryRun, states: {}, attempted: [], merged: [], refused: [], freshnessUnknown: [] };
  }
  const d = deps ?? defaultDeps();
  // A PR in changes-requested is read live again each run: the mirror alone can block wrongly (the association is relative to the viewer) and a blocked PR never reaches the merge-time read.
  if (!dryRun) for (const e of await buildQueue(db, { repo, merged: "exclude" })) if (e.state === "changes-requested") await readGate(db, d.querier, ownerOf(repo), repo, e.number, log);
  const queue = await buildQueue(db, { repo });
  const open = queue.filter((e) => e.state !== "merged");
  const states = countStates(queue);
  const by = params.by ?? CLI_BY;
  const mays = (await planned(db, "merge", { repo, refused: true })).map((p) => ({ p, may: mayRun(p, by) }));
  const mergeDue = new Map(mays.flatMap(({ p, may }) => (may.ok ? [[p.facts.number, { verifyOverride: p.facts.verifyOverride, staleOk: p.action.params?.staleOk === true }] as const] : [])));
  const scores = await loadWorkScores(db, open.map((e) => ({ repo, number: e.number })));
  const score = (e: QueueEntry) => scores.get(refOf(e)) ?? NO_WORKFLOW_SCORE;
  // In work order (src/core/work-score.ts), unstarted PRs by number.
  const picked = open.filter((e) => mergeDue.has(e.number)).sort((a, b) => score(b) - score(a) || a.number - b.number);
  log(`merge ${repo}: ${queue.length} in the queue (${QUEUE_STATES.filter((s) => states[s]).map((s) => `${states[s]} ${s}`).join(", ") || "none"})`);
  for (const { p, may } of mays) if (!may.ok) log(`  ${refOf(p.facts)}: left out: ${may.why.text}`);
  if (!dryRun) {
    // Every taken PR in the queue gets one `batched` stage row per head.
    const now = d.now().toISOString();
    await addStageEventsOnce(db, open.map((e) => ({ repo: e.repo, number: e.number, stage: "batched", at: now, actor: "merge", note: `queued at ${short(e.head)}: ${e.state}`, notePrefix: `queued at ${short(e.head)}` })));
  }
  const direct = picked.map((e): MergePick => ({ number: e.number, head: e.head, path: pathOf(e.path), staleOk: mergeDue.get(e.number)!.staleOk, ci: e.ci, mergeable: e.mergeable }));
  const paths = new Map(picked.map((e) => [e.number, { path: e.path, verifyOverride: mergeDue.get(e.number)!.verifyOverride }]));
  const s = await mergeDirect(db, planSource(db, repo, by, { direct, paths }), params, log, d);
  return { ...s, states };
}

/** Advances the repo's integration batches and starts the next ones of the PRs the planner sends to them (src/merge/batch.ts runTrain). */
export async function runBatches(db: Db, params: BatchParams & { fallbackOnly?: boolean }, log: (line: string) => void = console.log, deps?: BatchDeps): Promise<BatchSummary> {
  const { repo } = params;
  const scope = (await loadRepoScopes(db, [repo])).get(repo);
  if (!repoInScope(scope, "cleanup")) { log(`batch ${repo}: not tracked; nothing done`); return noBatchRun(repo, `batch-${repo}`); }
  return runTrain(db, planSource(db, repo, params.by ?? CLI_BY, { fallbackOnly: params.fallbackOnly, builds: repoInScope(scope, "builds") }), params, log, deps);
}

/** The PRs of the repo that merge directly: their merge is planned on the direct path, and no active batch of the repo holds them. */
export async function directPicks(db: Db, repo: string, by: By = CLI_BY): Promise<Set<number>> {
  const ready = await planned(db, "merge", { repo, by });
  const batched = new Set((await loadBatchRun(db, repo)).active.flatMap((b) => b.members.map((m) => m.number)));
  return new Set(ready.filter((p) => p.action.params?.path !== "batch" && !batched.has(p.facts.number)).map((p) => p.facts.number));
}

/** Whether the repo's batch in flight holds its direct merges: the planner's rule (batchHoldsLine) over the facts of the batch members. */
async function batchHolds(db: Db, repo: string): Promise<boolean> {
  const members = [...new Set((await loadBatchRun(db, repo)).active.flatMap((b) => b.members.map((m) => `${repo}#${m.number}`)))];
  return members.length > 0 && batchHoldsLine(await loadPrFacts(db, { refs: members }));
}

/**
 * Merges the repo's direct PRs in work order, or returns null when it has none. Each merge is preceded by a fresh read of the PR: one that
 * is no longer mergeable at the same head with green checks is refused and the others go on; one found behind a default branch that
 * requires up-to-date branches is refused as behind, which plans the update of its branch.
 */
export async function runSingles(
  db: Db, params: { repo: string; limit?: number; onMerged?: (n: number) => void; by?: By },
  log: (line: string) => void = console.log, deps?: MergeDeps,
): Promise<PlannedMergeSummary | null> {
  const picks = await directPicks(db, params.repo, params.by);
  if (!picks.size) return null;
  if (await batchHolds(db, params.repo)) { log(`merge ${params.repo}: ${picks.size} PRs ready; they wait for the batch in flight, as the default branch requires up-to-date branches`); return null; }
  log(`merge ${params.repo}: ${picks.size} PRs ready; merging them directly, one at a time`);
  return runMerge(db, { repo: params.repo, limit: params.limit, dryRun: false, only: (e) => picks.has(e.number), onMerged: params.onMerged, by: params.by }, log, deps);
}

/** The PRs the ci-approve step has work on, from a pass's Plans. */
export async function ciApproveDue(db: Db, plans: PlanSet, run: string | null): Promise<Planned[]> {
  const due = await planned(db, "approve-ci", { run, plans });
  const rows = await loadRunApprovals(db, due.map((p) => ({ repo: p.facts.repo, number: p.facts.number })));
  return due.filter((p) => rows.has(`${p.facts.repo}#${p.facts.number}@${p.action.head!}`));
}

/**
 * The merge made as its approver, as the workflow's person action: it waits while the approver has no usable sign-in or no write
 * access (the workflow's state line shows it), and a waiting row goes back to pending once the lane opens and to done after the merge.
 * Only a wait creates the row; the other states update an existing one.
 */
async function noteMergeAction(db: Db, repo: string, e: { number: number; head: string }, by: string, state: LaneState, reason: string | null): Promise<void> {
  const ref = { repo, number: e.number };
  const [workflows, actions] = await db.together(() => Promise.all([loadPrWorkflows(db, [ref]), loadActions(db, { refs: [ref] })]));
  const wf = workflows.get(`${repo}#${e.number}`);
  if (!wf) return;
  const at = new Date().toISOString();
  const row = actions.get(`${repo}#${e.number}`)?.find((a) => a.kind === "merge" && a.workflow_id === wf.id);
  if (state === "waiting-token" || state === "waiting-permission") {
    await db.write(async () => {
      // A row of an earlier head, approver or approval is stopped first, so the upsert takes it over.
      if (row && (row.head !== e.head || row.by !== by || row.updated_at < (wf.approvedAt ?? ""))) await saveActions(db, [{ id: row.id, state: "stopped", at }]);
      const id = (await queueActions(db, [{ workflowId: wf.id, repo, number: e.number, kind: "merge", by, head: e.head, state, at }])).get(`${repo}#${e.number}:merge`);
      if (id !== undefined) await saveActions(db, [{ id, state, reason, at }]);
    });
  } else if (row && row.state !== state && row.state !== "done") {
    await saveActions(db, [{ id: row.id, state, reason, at }]);
  }
}

function parseArgs(args: string[]): { repo: string; limit?: number; apply: boolean } {
  let repo: string | undefined, limit: number | undefined, apply = false, dry = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--repo") repo = args[++i];
    else if (a === "--limit") limit = Number(args[++i]);
    else if (a === "--apply") apply = true;
    else if (a === "--dry-run") dry = true;
    else throw new Error(`unknown option ${a}; options: --repo R --limit N --apply --dry-run`);
  }
  if (!repo) throw new Error("missing --repo");
  if (apply && dry) throw new Error("--apply and --dry-run exclude each other");
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 0)) throw new Error("--limit is a whole number");
  return { repo, limit, apply };
}

export const commands = {
  merge: {
    summary: "merge --repo R [--limit N] [--apply]: merge queued PRs that may merge (dry run unless --apply)",
    async run(args: string[]): Promise<void> {
      const f = parseArgs(args);
      await runMerge(await openDb(), { repo: f.repo, limit: f.limit, dryRun: !f.apply });
    },
  },
  queue: {
    summary: "queue [--repo R]: the merge queue with each PR's state and verification",
    async run(args: string[]): Promise<void> {
      const i = args.indexOf("--repo");
      const q = await buildQueue(await openDb(), { repo: i >= 0 ? args[i + 1] : undefined });
      const c = countStates(q);
      console.log(QUEUE_STATES.map((s) => `${s}: ${c[s]}`).join(", "));
      for (const e of q) console.log(`${refOf(e)}\t${e.state}\t${e.verdict}\t${e.size}\t${e.label ?? "-"}\t${e.ci}\t${e.mergeable}\t${e.verify?.state ?? "-"}\t${e.refusedReason ?? e.outsideRule.join("; ")}`);
    },
  },
  "merge-batches": {
    summary: "merge-batches --repo R [--limit N]: advance the repo's integration batches and start the next one (each PR needs merge approval)",
    async run(args: string[]): Promise<void> {
      const i = args.indexOf("--repo"), l = args.indexOf("--limit");
      if (i < 0 || !args[i + 1]) throw new Error("missing --repo");
      await runBatches(await openDb(), { repo: args[i + 1]!, ...(l >= 0 ? { limit: Number(args[l + 1]) } : {}) });
    },
  },
};
