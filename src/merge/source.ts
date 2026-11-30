// What the merge mechanics ask of the core that drives them: which PRs merge directly and which a batch may take, in order;
// whether each may still merge at its head, and as whom; and the write grants. The mechanics judge no approval of their own.
// The item core supplies it (src/merge/adapter.ts, from the queue next() keeps).
import type { BatchMember, BatchView } from "../data/merge/types.ts";
import type { Guarded, Live, Refused } from "../github/guard.ts";
import type { Identity } from "../github/identity.ts";
import type { FailingTest } from "../item/contract.ts";

/** A PR to merge directly, in the source's order. */
export type MergePick = {
  number: number;
  head: string;
  /** `rule`: the automatic merge rule approved it (made as the app); `maintainer`: a person did. Recorded with the attempt. */
  path: "rule" | "maintainer";
  /** Merge on its CI as it is, without the freshness read: the source already accepts CI that ran on an older default branch. */
  staleOk: boolean;
  /** CI and mergeable as the source last saw them, recorded with an attempt made before GitHub was read. */
  ci: string;
  mergeable: string;
};

/** A PR a batch may take. `lines` (its changed lines) bounds the batch; `overlap` names the PRs it lands together with. */
export type BatchCand = {
  number: number;
  head: string;
  size: string;
  lines: number;
  overlap?: string;
  /** A red-main PR: it goes in a car of its own, so its CI shows its targets fixed and nothing else excuses them. */
  alone?: boolean;
};

/** What a batch's landing records for a member that still belongs in it. */
export type MemberInfo = { path: "rule" | "maintainer"; ci: string | null; mergeable: string | null };

/** Whether a PR may merge at a head now, and as whom. `waits`: the reason clears by itself, so a batch waits for it rather than rebuilding without the PR. */
export type MergeVerdict = { ok: true; as: Identity } | { ok: false; why: string; waits?: boolean };

/** How the approver's own sign-in stands for a merge made as them (`laneState`). */
export type LaneState = "pending" | "done" | "waiting-token" | "waiting-permission";

export type MergeSource = {
  /** A maintainer's new comment or review since the final review holds a direct merge for another review. */
  discussionHolds: boolean;
  /** A batch's build check may run in this repo (the Build batches switch still decides). */
  batchBuilds: boolean;
  /** The PRs to merge directly, in the order they are tried. */
  direct(): Promise<MergePick[]>;
  /** The PRs a new batch may take now, ranked, without those in `taken`; none when the repo has no merge work. */
  batchable(taken: ReadonlySet<number>): Promise<BatchCand[]>;
  /** Whether each PR may merge at its head now; asked again right before each write. `batch`: as a member of a batch. */
  verdicts(items: { number: number; head: string }[], o?: { batch?: boolean }): Promise<Map<number, MergeVerdict>>;
  /** The members of an active batch that still belong in it, with what the landing records for each. */
  keep(members: BatchMember[]): Promise<Map<number, MemberInfo>>;
  /** The active batches to close rather than advance: their PRs left what the source drives. */
  outside(active: BatchView[]): Promise<BatchView[]>;
  /** Why the PR's own lines may not be changed to combine it with a batch's members at `head`, or null when they may. */
  notFixable(number: number, head: string): Promise<string | null>;
  /** The grant for the merge of PR `number` at `head` (`batch`: the check of a member as it joins a batch), read live first. */
  grant(ref: { number: number; head: string }, live: Live, o?: { batch?: boolean }): Promise<Guarded<"merge"> | Refused>;
  /** The grant for the merge of a batch PR at its tip: every member still at its batched head. */
  batchGrant(batch: { number: number; head: string }, members: { number: number; head: string }[], live: Live): Promise<Guarded<"merge"> | Refused>;
  /**
   * A red-main PR's target failures (design 4.4), or null for any other PR. Their checks are never excused as failing only where the
   * default branch fails: the PR merges when its CI shows them fixed. Absent: the source has no red-main PRs.
   */
  redMain?(number: number): readonly FailingTest[] | null;
  /**
   * The conflict resolution AutoCraft made on its own side for PR `number` at `head`, for a PR whose branch cannot take the default
   * branch's merge: the resolved merge commit of the default branch into the head and the repository (owner/name) and branch that
   * hold it, which the batch fetches when its cache lacks the commit, or null when
   * the default branch merged cleanly then. Null when there is none. Absent: the source has none.
   */
  resolution?(number: number, head: string): Promise<{ commit: string | null; remote?: string; branch?: string } | null>;
  /** A refusal of the source's own, read right before the merge call (after the live read), or null. */
  atMerge?(pick: MergePick): Promise<string | null>;
  /** Told how the approver's sign-in stands for a merge made as them: a source that shows it records it. */
  laneState?(pick: MergePick, login: string, state: LaneState, reason: string | null): Promise<void>;
};
