// Core v2 contract: the one adapter between the core and the kept merge mechanics (design 4.2). The core hands src/merge
// each repo's queue of ready items; src/merge reports what it did as events, which the reducer applies. Nothing in
// src/merge reads the core's state any other way.
import type { Db } from "../db/index.ts";
import type { FailingTest, ItemKey, MergeStarted } from "../item/contract.ts";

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

/** The adapter over src/merge (T1.10). */
export const mergeAdapter: MergeAdapter = {
  run(_db: Db, _queue: MergeQueue, _job: MergeJob): Promise<MergePass> {
    throw new Error("core v2: mergeAdapter.run is not built");
  },
};

/**
 * Whether a started merge call is still live, from the merge mechanics' own records, never from item_state: a `job` call
 * while that job is running with the same resume count (src/data/jobs), a `batch` call while that batch is landing (the
 * batch tables). The facts (`MergeFacts.inFlight`) and the sweep's I2 check (`invariants`, src/item/sweep.ts) read it (T1.10).
 */
export async function mergeCallLive(_db: Db, _started: MergeStarted): Promise<boolean> {
  throw new Error("core v2: mergeCallLive is not built");
}

/**
 * The repo's queue: the rows whose last next() was `merge` (`item_state.merge_head` set), ranked (T1.10). A projection of
 * next()'s results; it judges no readiness of its own (design 4.1 lives in next() only).
 */
export async function queueOf(_db: Db, _repo: string): Promise<MergeQueue> {
  throw new Error("core v2: queueOf is not built");
}
