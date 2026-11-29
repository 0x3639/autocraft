// Core v2 contract: the one adapter between the core and the kept merge mechanics (design 4.2). The core hands src/merge
// each repo's queue of ready items; src/merge reports what it did as events, which the reducer applies. Nothing in
// src/merge reads the core's state any other way.
import type { Db } from "../db/index.ts";
import type { FailingTest, ItemKey } from "../item/contract.ts";

/** A ready item: approved for merge, at an accepted head, nothing live, no question, CI green or with no new failures. */
export type MergeQueueEntry = {
  item: ItemKey;
  head: string;
  /** The login the merge runs as. */
  approver: string;
  /** Ordered by rank: a red-main PR first, then weight (higher first), then start order. */
  rank: { redMain: boolean; weight: number; startedAt: string };
  /** CI at the head is fresh (src/merge/fresh.ts): merge directly; otherwise the item goes into the next batch. */
  fresh: boolean;
  /** A red-main PR's targets: its CI merges when these are fixed and nothing new fails. */
  redMain: FailingTest[] | null;
};

/** One repo's queue, in rank order. Items left out since the last queue leave any batch at its next safe point. */
export type MergeQueue = { repo: string; entries: MergeQueueEntry[] };

/** What the merge mechanics did with an item. The reducer applies each as an item event (`merge-event`). */
export type MergeEvent =
  | { kind: "merged"; item: ItemKey; head: string; sha: string; by: string }
  /** `canClear`: the reason can clear by itself (wait github); otherwise only a person can satisfy it (ask cannot). */
  | { kind: "refused"; item: ItemKey; head: string; reason: string; canClear: boolean; missingToken?: boolean }
  | { kind: "merge-started"; item: ItemKey; head: string }
  | { kind: "joined-batch"; item: ItemKey; batch: number; ref: string }
  /** Waiting behind the car ahead in the train. */
  | { kind: "behind-car"; item: ItemKey; batch: number; ahead: number }
  | { kind: "left-batch"; item: ItemKey; batch: number; reason: string }
  /** Failed alone in a red batch: the member goes to ci-fix with its approval kept. */
  | { kind: "failed-alone"; item: ItemKey; batch: number; failing: FailingTest[] };

export interface MergeAdapter {
  /** Hands the repo's current queue to the merge mechanics; returns what they did in this pass. */
  run(db: Db, queue: MergeQueue): Promise<MergeEvent[]>;
}

/** The adapter over src/merge (T1.10). */
export const mergeAdapter: MergeAdapter = {
  run(_db: Db, _queue: MergeQueue): Promise<MergeEvent[]> {
    throw new Error("core v2: mergeAdapter.run is not built");
  },
};

/** The repo's queue of ready items, from item_state and the facts that make an item ready (design 4.1), in rank order (T1.10). */
export async function queueOf(_db: Db, _repo: string): Promise<MergeQueue> {
  throw new Error("core v2: queueOf is not built");
}
