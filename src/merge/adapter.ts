// Core v2 contract: the one adapter between the core and the kept merge mechanics (design 4.2). The core hands src/merge
// each repo's queue of ready items; src/merge reports what it did as events, which the reducer applies. Nothing in
// src/merge reads the core's state any other way.
import type { Db } from "../db/index.ts";
import { queryDb } from "../db/query-db.ts";
import { setting, SETTINGS } from "../data/control/settings.ts";
import { AUTO_RULE, type FailingTest, type ItemKey, type MergeStarted } from "../item/contract.ts";
import { redMainHead } from "../item/red-main.ts";
import { guardQueuedBatch, guardQueuedMerge } from "../core/guard.ts";
import { sizeOf } from "../core/rules.ts";
import type { Identity } from "../github/identity.ts";
import { loadJobs } from "../data/jobs/queue.ts";
import { getBatch, loadBatchRun, loadBatches } from "../data/merge/index.ts";
import { ACTIVE_BATCH, type BatchView } from "../data/merge/types.ts";
import { loadItems, loadMainCiAt } from "../data/mirror/index.ts";
import { mergeDirect, type MergeDeps } from "./index.ts";
import { runTrain, type BatchDeps } from "./batch.ts";
import type { BatchCand, MemberInfo, MergeSource, MergeVerdict } from "./source.ts";

/** A queued item, as next() put it in the queue (`ItemRow.mergeQueued`) with the row's approver and rank. */
export type MergeQueueEntry = {
  item: ItemKey;
  head: string;
  /** The login the merge runs as (`runsAs(row)`); null: the app identity, for an item the automatic merge rule approved. */
  approver: string | null;
  /** Ordered by rank: a red-main PR first, then weight (higher first), then start order. */
  rank: { redMain: boolean; weight: number; startedAt: string };
  /** next()'s mode `direct`: CI at the head is fresh (src/merge/fresh.ts), merge at once; otherwise the next batch. */
  fresh: boolean;
  /** A red-main PR's targets: its CI merges when these are fixed and nothing new fails. */
  redMain: FailingTest[] | null;
};

/** One repo's queue, in rank order. Items left out since the last queue leave any batch at its next safe point. */
export type MergeQueue = { repo: string; entries: MergeQueueEntry[] };

/** The runner job a merge pass runs in: its id and resume count (jobs.resumes) at the pass. */
export type MergeJob = { id: number; resumes: number };

/**
 * What a started merge call can be checked by (`mergeCallLive`): the pass's job for a call made in that pass (live while
 * the job runs and has not resumed since), or the batch whose landing carries it (live while that batch is landing).
 */
export type MergeCall = { by: "job"; job: MergeJob } | { by: "batch"; batch: number };

/**
 * What the merge mechanics did with an item. The reducer applies each as an item event (`merge-event`). This is the one
 * channel for a refused merge and a missing token (design 3.6); the `request-merge` effect never reports them.
 */
export type MergeEvent =
  /** `by`: the login the merge ran as; null for the app identity (an item the automatic merge rule approved). */
  | { kind: "merged"; item: ItemKey; head: string; sha: string; by: string | null }
  /** `canClear`: the reason can clear by itself (wait github); otherwise only a person can satisfy it (ask cannot). */
  | { kind: "refused"; item: ItemKey; head: string; reason: string; canClear: boolean; missingToken?: boolean }
  | { kind: "merge-started"; item: ItemKey; head: string; call: MergeCall }
  | { kind: "joined-batch"; item: ItemKey; batch: number; ref: string }
  /** Waiting behind the car ahead in the train. */
  | { kind: "behind-car"; item: ItemKey; batch: number; ahead: number }
  | { kind: "left-batch"; item: ItemKey; batch: number; reason: string }
  /** Failed alone in a red batch: the member goes to ci-fix with its approval kept. */
  | { kind: "failed-alone"; item: ItemKey; batch: number; failing: FailingTest[] };

/** A batch's step in the train. Each is sent as a `batch-changed` re-check event, keyed `ci`/`item` on `batch:<id>`. */
export type BatchChange = "formed" | "ci-started" | "green" | "red" | "landed" | "dissolved";

/** One pass: what happened to each item, and each batch that moved. */
export type MergePass = { events: MergeEvent[]; batches: { repo: string; batch: number; change: BatchChange }[] };

export interface MergeAdapter {
  /** Hands the repo's current queue to the merge mechanics, in the runner job `job`; returns what they did in this pass. */
  run(db: Db, queue: MergeQueue, job: MergeJob): Promise<MergePass>;
}

/** The seams of one pass: the merge and batch mechanics' own dependencies (GitHub, git, the merge command, the clock) and the log. */
export type PassDeps = { merge?: MergeDeps; batch?: BatchDeps; log?: (line: string) => void };

/** The adapter over src/merge: the queue's fresh PRs merge directly, the stale ones go to the repo's train. */
export const mergeAdapter: MergeAdapter = {
  run: (db, queue, job) => runQueue(db, queue, job),
};

const refOf = (repo: string, n: number) => `${repo}#${n}`;
const asOf = (approver: string | null): Identity => (approver === null ? "app" : `user:${approver}`);
const pathOf = (e: MergeQueueEntry): "rule" | "maintainer" => (e.approver === null ? "rule" : "maintainer");

/**
 * The merge source over the item core's queue (src/merge/source.ts). The queue holds only items next() found ready, so every verdict
 * is the queue's: in it at the same head, made as its approver. The write grants read item_state again at the write.
 */
export function queueSource(db: Db, queue: MergeQueue, batched: ReadonlySet<number>): MergeSource {
  const { repo } = queue;
  const at = new Map(queue.entries.map((e) => [e.item.number, e]));
  const queuedAt = (number: number, head: string): MergeQueueEntry | null => {
    const e = at.get(number);
    return e && e.head === head ? e : null;
  };
  return {
    discussionHolds: false,
    batchBuilds: true,
    // A PR already in a car stays there: it lands with its car.
    direct: async () => queue.entries.filter((e) => e.fresh && !batched.has(e.item.number))
      .map((e) => ({ number: e.item.number, head: e.head, path: pathOf(e), staleOk: false, ci: "", mergeable: "" })),
    async batchable(taken) {
      const stale = queue.entries.filter((e) => !e.fresh && !taken.has(e.item.number));
      if (!stale.length) return [];
      const items = await loadItems(db, stale.map((e) => e.item), "pr");
      return stale.map((e): BatchCand => {
        const i = items.get(refOf(repo, e.item.number));
        const lines = (i?.additions ?? 0) + (i?.deletions ?? 0);
        return { number: e.item.number, head: e.head, size: sizeOf(lines), lines, ...(e.redMain ? { alone: true } : {}) };
      });
    },
    async verdicts(items) {
      return new Map(items.map((i): [number, MergeVerdict] => {
        const e = queuedAt(i.number, i.head);
        return [i.number, e ? { ok: true, as: asOf(e.approver) } : { ok: false, why: `not in the merge queue at ${i.head.slice(0, 7)}` }];
      }));
    },
    async keep(members) {
      const out = new Map<number, MemberInfo>();
      for (const m of members) {
        const e = queuedAt(m.number, m.head_oid);
        if (e) out.set(m.number, { path: pathOf(e), ci: null, mergeable: null });
      }
      return out;
    },
    outside: async () => [],
    // The approval carries through AutoCraft's own pushes, a batch's combination of overlapping members included.
    notFixable: async (number, head) => (queuedAt(number, head) ? null : at.has(number) ? "its head moved" : "not in the merge queue"),
    grant: (ref, live) => guardQueuedMerge(db, { repo, number: ref.number }, ref.head, live),
    batchGrant: (batch, members, live) => guardQueuedBatch(db, { repo, number: batch.number, head: batch.head }, members, live),
  };
}

/** Each member of an active batch, by PR number: the batch and the member's batched head. */
const membership = (active: readonly BatchView[]): Map<number, { batch: BatchView; head: string }> =>
  new Map(active.flatMap((b) => b.members.map((m) => [m.number, { batch: b, head: m.head_oid }] as const)));

/**
 * One merge pass over the repo's queue, in the runner job `job`: fresh PRs merge directly, then the train advances and takes the stale
 * ones (all of them in one car, up to the batch size, built on the car ahead). What happened comes back as merge events: each direct
 * merge's start and result as the mechanics report them, and batch membership read from the batch tables before and after the pass.
 */
export async function runQueue(db: Db, queue: MergeQueue, job: MergeJob, deps: PassDeps = {}): Promise<MergePass> {
  const { repo } = queue;
  const log = deps.log ?? console.log;
  // Until the cut-over the planner merges; the item core's queue acts only once it is switched on.
  if (!SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name))) { log(`merge ${repo}: the item core is off; its queue is not merged`); return { events: [], batches: [] }; }
  const events: MergeEvent[] = [];
  const batches: MergePass["batches"] = [];
  const key = (number: number): ItemKey => ({ repo, number });
  const approver = new Map(queue.entries.map((e) => [e.item.number, e.approver]));
  const before = (await loadBatchRun(db, repo)).active;
  const was = membership(before);
  const source = queueSource(db, queue, new Set(was.keys()));
  await mergeDirect(db, source, { repo, dryRun: false, by: "pipeline", report: (e) => events.push(e), call: { by: "job", job } }, log, deps.merge);
  const train = await runTrain(db, source, { repo, by: "pipeline" }, log, deps.batch);
  const after = (await loadBatchRun(db, repo)).active;
  const now = membership(after);
  const ended = await loadBatches(db, before.filter((b) => !after.some((a) => a.id === b.id)).map((b) => b.id));
  const why = (b: BatchView) => b.summary ?? `the batch ended (${b.state})`;
  const alone = new Map(train.alone.map((a) => [`${a.batch}:${a.number}`, a.failing]));

  // Members of a batch that ended: landed, failed alone, or back in the queue (unless a rebuild took them, below).
  for (const [number, m] of was) {
    const end = ended.get(m.batch.id);
    if (!end) continue;
    if (end.state === "merged") {
      if (train.landing.includes(end.id)) events.push({ kind: "merge-started", item: key(number), head: m.head, call: { by: "batch", batch: end.id } });
      events.push({ kind: "merged", item: key(number), head: m.head, sha: end.merge_sha ?? "", by: approver.get(number) ?? null });
      continue;
    }
    const failing = alone.get(`${end.id}:${number}`);
    if (failing) events.push({ kind: "failed-alone", item: key(number), batch: end.id, failing: failing.map((c) => ({ id: c, check: c })) });
    else events.push({ kind: "left-batch", item: key(number), batch: end.id, reason: why(end) });
  }
  // Members now in a car they were not in before: joined, and behind the car ahead while that one is in flight.
  for (const [number, m] of now) {
    const prev = was.get(number);
    if (prev?.batch.id === m.batch.id) continue;
    if (prev && !ended.has(prev.batch.id)) events.push({ kind: "left-batch", item: key(number), batch: prev.batch.id, reason: "moved to another car" });
    events.push({ kind: "joined-batch", item: key(number), batch: m.batch.id, ref: m.batch.branch });
    const ahead = m.batch.below_id ?? null;
    if (ahead !== null && after.some((b) => b.id === ahead)) events.push({ kind: "behind-car", item: key(number), batch: m.batch.id, ahead });
  }
  // Each batch that moved: formed, its CI started (its PR opened), landed or dissolved.
  for (const b of after) {
    const prev = before.find((x) => x.id === b.id);
    if (!prev) batches.push({ repo, batch: b.id, change: "formed" });
    else if (prev.state === "checking" && b.state === "open") batches.push({ repo, batch: b.id, change: "ci-started" });
  }
  for (const b of ended.values()) batches.push({ repo, batch: b.id, change: b.state === "merged" ? "landed" : "dissolved" });
  return { events, batches };
}

/**
 * Whether a started merge call is still live, from the merge mechanics' own records, never from item_state: a `job` call
 * while that job is running with the same resume count (src/data/jobs), a `batch` call while that batch is landing (the
 * batch tables). The facts (`MergeFacts.inFlight`) and the sweep's I2 check (`invariants`, src/item/sweep.ts) read it.
 */
export async function mergeCallLive(db: Db, started: MergeStarted): Promise<boolean> {
  const call = started.call;
  if (call.by === "job") {
    const j = (await loadJobs(db, [call.job.id])).get(call.job.id);
    return !!j && j.state === "running" && Number(j.resumes) === call.job.resumes;
  }
  // A batch lands from an active state; once it ended, the call's result is in the batch row (merged) or it is lost.
  const b = await getBatch(db, call.batch);
  return !!b && ACTIVE_BATCH.includes(b.state);
}

/**
 * The repo's queue: the rows whose last next() was `merge` (`item_state.merge_head` set), ranked: a red-main PR first, then weight
 * (higher first), then start order. A projection of next()'s results; it judges no readiness of its own (design 4.1 lives in next() only).
 */
export async function queueOf(db: Db, repo: string): Promise<MergeQueue> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state")
    .select(["number", "merge_head", "merge_mode", "merge_queued_at", "approved_by", "weight", "started_at"])
    .where("repo", "=", repo).where("merge_head", "is not", null));
  if (!rows.length) return { repo, entries: [] };
  const items = await loadItems(db, rows.map((r) => ({ repo, number: r.number })), "pr");
  // A red-main PR's branch names the default-branch head it was cut from; its targets are that head's failing checks.
  const cutFrom = new Map(rows.flatMap((r) => {
    const branch = items.get(refOf(repo, r.number))?.head_ref;
    const head = branch ? redMainHead(branch) : null;
    return head ? [[r.number, head] as const] : [];
  }));
  const mains = await loadMainCiAt(db, [...new Set(cutFrom.values())].map((sha) => ({ repo, sha })));
  const targets = (number: number): FailingTest[] | null => {
    const head = cutFrom.get(number);
    if (!head) return null;
    const failing = JSON.parse(mains.get(`${repo}@${head}`)?.failing ?? "[]") as { name: string }[];
    return failing.map((f) => ({ id: f.name, check: f.name }));
  };
  const entries = rows.map((r): MergeQueueEntry => {
    const redMain = targets(r.number);
    return {
      item: { repo, number: r.number }, head: r.merge_head!,
      approver: r.approved_by && r.approved_by !== AUTO_RULE ? r.approved_by : null,
      rank: { redMain: redMain !== null, weight: Number(r.weight), startedAt: r.started_at ?? r.merge_queued_at ?? "" },
      fresh: r.merge_mode === "direct", redMain,
    };
  });
  entries.sort((a, b) => Number(b.rank.redMain) - Number(a.rank.redMain) || b.rank.weight - a.rank.weight
    || a.rank.startedAt.localeCompare(b.rank.startedAt) || a.item.number - b.item.number);
  return { repo, entries };
}
