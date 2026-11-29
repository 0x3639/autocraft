// Core v2 contract: the item state machine (design 2, 5, 6, 8.3). One row per open item holds one of 7 states; `next(facts)`
// derives the next step from the facts; the reducer applies one event at a time. Types only, plus the constant tables
// the design fixes. Every track codes against these shapes; a change goes through core-v2/contract-requests.md.
import type { Command } from "../commands/contract.ts";
import type { InfraLayer, ReviewScope, Task, TaskKind, TaskSpec } from "../task/contract.ts";
import type { Effect } from "../effects/contract.ts";
import type { BatchChange, MergeCall, MergeEvent } from "../merge/adapter.ts";

// ---- identity ------------------------------------------------------------------------------------------------------------

export type ItemKind = "pr" | "issue";
export type ItemKey = { repo: string; number: number };
/** `<repo>#<n>`: an item's map key, and the ref of a wait on it. */
export type ItemId = `${string}#${number}`;
export const itemId = (k: ItemKey): ItemId => `${k.repo}#${k.number}`;
/** Where a person acted. */
export type Surface = "github" | "discord" | "agent" | "dashboard" | "cli";
/** Where an intent came from: a person on a surface, the automatic merge rule, the Fix red main approval, or the cut-over. */
export type Via = Surface | "auto" | "red-main" | "migration";
/** Who did something, when and where. `login` is a GitHub login, or AUTO_RULE for the automatic merge rule. */
export type By = { login: string; at: string; via: Via };

/** The approver and starter of rows the automatic merge rule took up. No GitHub login has a space, so it is nobody's. */
export const AUTO_RULE = "automatic merge rule";

export const WEIGHT_MIN = 1;
export const WEIGHT_MAX = 10;
export const WEIGHT_DEFAULT = 5;
export const WEIGHT_WORDS = { urgent: 10, high: 8, low: 2 } as const;

// ---- states (2.2) ---------------------------------------------------------------------------------------------------------

export const STATES = ["idle", "working", "waiting", "asking", "parked", "merged", "closed"] as const;
export type State = (typeof STATES)[number];
export const TERMINAL_STATES: readonly State[] = ["merged", "closed"];
/**
 * The states the sweep re-runs (design 2.6): not idle, parked or terminal. Invariants I2–I5 hold for open items only: a
 * post-merge review (design 4.5) runs on a `merged` row, and a task on a terminal row never changes its state.
 */
export const SWEPT_STATES: readonly State[] = ["working", "waiting", "asking"];

/** What a person asked for. `null` on the row is none. */
export type Goal = "review" | "merge" | "implement";

export type ParkedKind = "hold" | "backlog";
export type Parked = { kind: ParkedKind; by: string; at: string };

// ---- parts (2.1) ----------------------------------------------------------------------------------------------------------

/**
 * A numbered finding or change. `planned`: to be made before the item goes on (a blocking finding of an approved item, a
 * person's `fix <n>`, or a yes to a recommendation that names it). `listed`: found, not planned; on an approved item it is
 * filed as a follow-up issue at the merge and never holds it. `dropped`: a person dropped it. `fixed`: a push made it.
 */
export type PartState = "planned" | "listed" | "dropped" | "fixed";
export type Part = {
  /** From 1, in the order the review or the person listed it; never reused on the item. */
  n: number;
  title: string;
  detail?: string;
  source: "review" | "person" | "implement";
  /** Blocks the merge: regression, security, data loss, or the PR does not do what it says (owner, 11-26). */
  blocking: boolean;
  /** Where the finding points (the review's file and line claim). */
  file?: string;
  line?: number;
  /** The task whose result listed it. */
  taskId?: number;
  state: PartState;
  droppedBy?: string;
  droppedAt?: string;
  /** The head the push that fixed it made. */
  fixedAt?: string;
  /** The follow-up issue filed for it. */
  filedAs?: number;
};

// ---- waits (5.1) ----------------------------------------------------------------------------------------------------------

export const WAIT_KINDS = ["ci", "runner", "pod", "github", "author", "item", "access", "paused", "backoff", "infra"] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

/**
 * A wait's `ref` names the thing waited on; together with the kind it is the re-check key: an event that carries the same
 * key re-runs exactly the items waiting on it (index item_state_wait). Forms by kind (WaitRefs; build them with `refs`):
 *
 * | kind | ref |
 * |---|---|
 * | ci | `head:<sha>` for checks at a head; `batch:<id>` for a merge batch's CI; `queue:<repo>` for a ready item the queue has not yet put in a batch |
 * | runner | `login:<login>` whose Task Runner the task goes to first, or `repo:<repo>` for any runner opted in for the repo |
 * | pod | `workspace:<repo>` or `build:<repo>` (the pool for the repo's environment) |
 * | github | `item:<repo>#<n>` for data about this item (mergeable state, a reviewer's requested changes, a log), `rate-limit` (GitHub's API rate limit), `budget:<action>` (a write budget GitHub imposes, such as its secondary limit on content creation) |
 * | author | `login:<login>` of the author |
 * | item | `<repo>#<n>` of the other item, or `batch:<id>` |
 * | access | `login:<login>` whose sign-in the write needs |
 * | paused | `switch:<repo>` (`switch:*` for the global pipeline switch), `breaker:<step>`, `breaker:<step>:<repo>`, `surge`, `limit:<action>` (AutoCraft's own owner-approved daily write limit, such as merge or review-post; it carries `until`) |
 * | backoff | `task:<id>` |
 * | infra | the InfraLayer |
 *
 * A limit AutoCraft sets for itself is always `paused` `limit:<action>`; `github` `budget:<action>` is only a limit GitHub
 * imposes and reports. Re-check triggers by kind are in RecheckEvent; `backoff`, `paused` with a limit and `infra` (every
 * INFRA_RECHECK_MS) also come due by time (`waitsDue`, src/data/item/index.ts).
 */
export type WaitRefs = {
  ci: `head:${string}` | `batch:${number}` | `queue:${string}`;
  runner: `login:${string}` | `repo:${string}`;
  pod: `workspace:${string}` | `build:${string}`;
  github: `item:${ItemId}` | "rate-limit" | `budget:${string}`;
  author: `login:${string}`;
  item: ItemId | `batch:${number}`;
  access: `login:${string}`;
  paused: `switch:${string}` | `breaker:${string}` | "surge" | `limit:${string}`;
  backoff: `task:${number}`;
  infra: InfraLayer;
};
/** The re-check key of one wait kind: emitters and waiters share this one checked form. */
export type RecheckKey = { [K in WaitKind]: { kind: K; ref: WaitRefs[K] } }[WaitKind];

/** The ref forms of WaitRefs, built in one place. */
export const refs = {
  head: (sha: string) => `head:${sha}` as const,
  batch: (id: number) => `batch:${id}` as const,
  queue: (repo: string) => `queue:${repo}` as const,
  login: (login: string) => `login:${login}` as const,
  repo: (repo: string) => `repo:${repo}` as const,
  pool: (pool: "workspace" | "build", repo: string): WaitRefs["pod"] => `${pool}:${repo}`,
  item: (k: ItemKey) => `item:${itemId(k)}` as const,
  budget: (action: string) => `budget:${action}` as const,
  /** `switch:<repo>`; `switch("*")` is the global pipeline switch. */
  switch: (repo: string) => `switch:${repo}` as const,
  breaker: (step: string, repo?: string) => (repo ? `breaker:${step}:${repo}` : `breaker:${step}`) as `breaker:${string}`,
  limit: (action: string) => `limit:${action}` as const,
  task: (id: number) => `task:${id}` as const,
};

type WaitBase<K extends WaitKind, D> = { kind: K; ref: WaitRefs[K]; since: string; detail: D };
export type CiWait = WaitBase<"ci", { head: string; running: number; total: number; batch?: number; reruns?: number }>;
export type RunnerWait = WaitBase<"runner", { task: TaskKind; taskId?: number; login?: string; offlineSince?: string; why?: "offline" | "busy" | "not-opted-in" | "manual-only" }>;
export type PodWait = WaitBase<"pod", { pool: "workspace" | "build"; workspaceId?: string }>;
export type GithubWait = WaitBase<"github", { what: "mergeable" | "refused" | "rate-limit" | "budget" | "log" | "changes-requested" | "mirror"; reason?: string; reviewer?: string }>;
export type AuthorWait = WaitBase<"author", { what: "push" | "reply" | "ready"; asked?: string; askedBy?: string }>;
export type ItemWait = WaitBase<"item", { item?: ItemKey; batch?: number; why: "implementation-pr" | "car-ahead" | "blocker" | "upstream-pr" | "update-line" }>;
export type AccessWait = WaitBase<"access", { login: string; write: "merge" | "close" | "comment" }>;
/** `until` only for a limit, and always there (design I7): a switch, breaker or surge pause carries no time. */
export type PausedWait =
  | (WaitBase<"paused", { by: "limit"; step?: string }> & { ref: `limit:${string}`; until: string })
  | (WaitBase<"paused", { by: "switch" | "breaker" | "surge"; step?: string }> & { ref: Exclude<WaitRefs["paused"], `limit:${string}`>; until?: never });
export type BackoffWait = WaitBase<"backoff", { taskId: number; infraFailures: number; layer?: InfraLayer }> & { until: string };
export type InfraWait = WaitBase<"infra", { layer: InfraLayer; taskId?: number; error?: string }>;
export type Wait = CiWait | RunnerWait | PodWait | GithubWait | AuthorWait | ItemWait | AccessWait | PausedWait | BackoffWait | InfraWait;

/**
 * A wait kind's bound before the row reads Delayed (design 2.6 overdue). A number is milliseconds; `ci-median-x2` is twice the
 * repo's median CI time; `follows-item` takes the other item's; `until` is the wait's own time; `null` is no bound.
 */
export type WaitBound = number | "ci-median-x2" | "follows-item" | "until" | null;

/**
 * The design's table of wait kinds: what each waits for, what ends it and what re-checks it. English; the view translates.
 * `delayedAfter` is the kind's bound; `delayedAfter(wait)` below gives the bound of one wait, by its detail.
 */
export const WAIT_TABLE: Record<WaitKind, { waitsFor: string; endsOn: string; recheck: string; delayedAfter: WaitBound }> = {
  ci: { waitsFor: "Checks at the head, or a batch's CI", endsOn: "Check results settle; the head changes", recheck: "Checks webhook; mirror poll", delayedAfter: "ci-median-x2" },
  runner: { waitsFor: "A Task Runner that may take the task", endsOn: "A runner claims it", recheck: "Runner heartbeat, settings or opt-in change", delayedAfter: 30 * 60_000 },
  pod: { waitsFor: "A workspace or build pod", endsOn: "The pod is ready", recheck: "Pod events; capacity freed", delayedAfter: 30 * 60_000 },
  github: { waitsFor: "Data or permission GitHub has not given", endsOn: "The data arrives; the rule clears", recheck: "Any mirror event on the item; the registered poll", delayedAfter: 30 * 60_000 },
  author: { waitsFor: "The author's push, reply or ready-for-review", endsOn: "Their push or comment", recheck: "Mirror event on the item", delayedAfter: null },
  item: { waitsFor: "Another item or batch", endsOn: "That item merges, closes or moves", recheck: "That item's state change", delayedAfter: "follows-item" },
  access: { waitsFor: "A person's sign-in, so a write runs as them", endsOn: "They sign in", recheck: "Sign-in event", delayedAfter: 24 * 60 * 60_000 },
  paused: { waitsFor: "A switch, breaker or limit that covers this work", endsOn: "Resume; a raised limit; the limit's time", recheck: "Switch, breaker or limit change; the time coming due", delayedAfter: "until" },
  backoff: { waitsFor: "A failure backoff", endsOn: "The time", recheck: "The time coming due", delayedAfter: "until" },
  infra: { waitsFor: "A layer of AutoCraft that is unhealthy or misconfigured", endsOn: "Its health check passes", recheck: "Health change; every 60 minutes", delayedAfter: 0 },
};

/**
 * One wait's bound before the row reads Delayed: the kind's, except where design 5.1 sets none by detail: a reviewer's
 * requested changes (github) and a switch or breaker (paused; only a limit's `until` bounds it).
 */
export function delayedAfter(wait: Wait): WaitBound {
  if (wait.kind === "github" && wait.detail.what === "changes-requested") return null;
  if (wait.kind === "paused" && wait.detail.by !== "limit") return null;
  return WAIT_TABLE[wait.kind].delayedAfter;
}

/** The one recheck interval of an infra wait (design 3.5). */
export const INFRA_RECHECK_MS = 60 * 60_000;

// ---- questions (6) --------------------------------------------------------------------------------------------------------

export const QUESTION_KINDS = ["recommendation", "decision", "author-work", "failed-twice", "cannot"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

/**
 * What a `cannot` question says only a person can do: the four rules of design 5.2 and nothing else. `protected-file` comes
 * from a task's end (`FailedEnd.cannot`, src/task/contract.ts); the other three from the merge facts.
 */
export type CannotRule = "human-review" | "protected-file" | "approver-access" | "base-not-default";

/**
 * What asked, in a form that can be re-checked: the question is withdrawn once it no longer holds (design 6.2). `head` is the
 * item head it was asked at; any cause is gone once the head moves past it by someone else's push.
 */
export type Cause =
  /**
   * `taskId` null: no core task asked it (the cut-over carried it over from the old core, design 10.4, or `pr` names the
   * implementation PR that was closed, 2.8 check 6). Such a question stays open while its head holds; nothing looks a task up.
   */
  | { kind: "recommendation"; head: string | null; taskId: number | null; pr?: number }
  /** `taskId` null: carried over from the old core at the cut-over (10.4). */
  | { kind: "decision"; head: string | null; taskId: number | null }
  | { kind: "author-work"; head: string; from: string; taskId: number }
  | { kind: "failed-twice"; head: string | null; task: TaskKind; taskId: number; trigger?: string }
  /** `taskId`: the task whose end found it (`FailedEnd.cannot`); absent for a rule the merge facts found. */
  | { kind: "cannot"; head: string | null; rule: CannotRule; detail?: string; taskId?: number };

export type QuestionOption = { label: string; commands: Command[] };
export type QuestionState = "open" | "answered" | "withdrawn";

export type Question = {
  id: number;
  item: ItemKey;
  kind: QuestionKind;
  text: string;
  /** What a yes runs. */
  recommendation: Command[];
  options: QuestionOption[];
  cause: Cause;
  taskId: number | null;
  askedAt: string;
  /** The logins whose inbox shows it: starter, approver, the item's chat participants (owner, 11-28). */
  inbox: string[];
  state: QuestionState;
  answer?: { by: By; text: string; commands: Command[] };
  withdrawn?: { at: string; why: string };
};

/** What `next()` asks for; `ask()` (src/item/questions.ts) stores it. */
export type Ask = { kind: QuestionKind; text: string; recommendation: Command[]; options?: QuestionOption[]; cause: Cause };

// ---- the item row (2.1, 8.1) ----------------------------------------------------------------------------------------------

/** A failing test or failure location, the key red-main comparisons use (design 4.3): never a check name. */
export type FailingTest = { id: string; location?: string; check?: string };

/** A review's recommendation (`TaskResult.recommendation`): what a yes runs, and its words. */
export type Recommendation = { text: string; commands: Command[] };

/** A pending `ask author` (design 7.1): posted to the author; it holds wait `author` until their push or comment after `at`. */
export type AuthorAsk = { by: By; at: string; text?: string };

/** The item is in its repo's merge queue: next() last returned `merge` at `head` (design 4.2). */
export type MergeQueued = { head: string; mode: "direct" | "batch"; at: string };

/**
 * A merge call the mechanics reported started (MergeEvent `merge-started`) and that has no result yet. `call` is what the
 * merge mechanics can check is still live (`mergeCallLive`, src/merge/adapter.ts): the row alone never proves it.
 */
export type MergeStarted = { head: string; at: string; call: MergeCall };

/** The last merge call the mechanics refused (MergeEvent `refused`), as next() reads it (design 3.6). */
export type MergeRefused = { head: string; at: string; reason: string; canClear: boolean; missingToken: boolean };

export type ItemRow = {
  item: ItemKey;
  kind: ItemKind;
  state: State;
  goal: Goal | null;
  /** Goal merge: a full review first (`review and merge`). */
  fullReview: boolean;
  started: By | null;
  /** The merge approval. On an issue: `implement and merge`. */
  approved: By | null;
  acceptedHead: string | null;
  /**
   * The head of a person's last command or answer on the item (a start, a yes, a `do`); delta reviews and our own pushes
   * never move it. Check 14 approves fork runs only at this head (design 2.7).
   */
  seenHead: string | null;
  weight: number;
  parts: Part[];
  /** Set by an `ask author`; cleared by the reducer when the author pushes or comments after it. */
  authorAsk: AuthorAsk | null;
  /**
   * A person's pushing tasks (`do` push form, `autorepin`) that wait behind the live pushing task (I10), oldest first.
   * next() check 5 starts the first once no pushing task is live; the reducer removes it from the row when it inserts it.
   * A hold, backlog or close clears them.
   */
  requests: TaskSpec[];
  /**
   * Set by the reducer exactly while next() returns `merge`; cleared by any other result. The merge queue is these rows
   * (`queueOf`, src/merge/adapter.ts): it reads and ranks them and judges nothing.
   */
  mergeQueued: MergeQueued | null;
  /**
   * Set by the reducer from MergeEvent `merge-started`; cleared by the item's `merged`, `refused` or `left-batch` event, when
   * the head moves, and when the facts find the call lost (`MergeFacts.inFlight` null while this is set: a crash or restart
   * ended the call with no result). The item is working only while the call is live (I2); a lost call writes a history
   * line, and next() puts the item back in the queue (a repeat is safe: the mechanics' head check and the mirror's merged
   * event). The sweep re-runs working rows, so a lost call is found within SWEEP_EVERY_MS. Kept apart from `mergeQueued`,
   * which next() clears once it returns done.
   */
  mergeStarted: MergeStarted | null;
  /**
   * Set by the reducer from MergeEvent `refused`; cleared when the head moves or a later merge starts or merges. A refusal
   * that can clear is also cleared by the next mirror event on the item (head-moved, checks-changed, mergeable-changed,
   * review-submitted), so next() offers the merge again once GitHub's data changed. A refusal that cannot clear by itself
   * (a required human review) is cleared by an approving `review-submitted` and by `mergeable-changed`, so next() offers the
   * merge again and the mechanics refuse once more if the rule still holds (design 6.2).
   */
  mergeRefused: MergeRefused | null;
  /**
   * The retry counts' reset point (design 3.5): set by the reducer to the event's time on a head move, an answer and a
   * person's command. Tries count only tasks created at or after it. Null: no reset yet (count every task at the head).
   */
  triesSince: string | null;
  /** Set exactly in state waiting (I3). */
  wait: Wait | null;
  /** Set exactly in state parked (I5). */
  parked: Parked | null;
  /** An issue's implementation PR. */
  prNumber: number | null;
  /** A red-main PR's targets, set by the reducer from `PrFacts.redMain`; null for any other item. `queueOf` reads it. */
  redMain: FailingTest[] | null;
  version: number;
  updatedAt: string;
};

// ---- facts (2.7, 2.8) -----------------------------------------------------------------------------------------------------

/** A task that is live on the item (queued or running). A queued task's wait is `queuedHold()` (src/item/next.ts), from these facts. */
export type LiveTask = {
  task: Task;
  /** A run is claimed and running. */
  claimed: boolean;
};

/**
 * The item's live tasks. The pushing task (at most one, I10) decides check 4 while it is live: claimed → working, queued →
 * its hold; read-only tasks (reviews, `ask`) then do not change the state. With no pushing task live, a claimed read-only
 * task gives working, else the oldest queued one's hold. Post-merge reviews on a terminal row are listed and decide nothing.
 */
export type LiveTasks = { pushing: LiveTask | null; readOnly: LiveTask[] };

/**
 * The retry counts of one task kind at one head (design 3.5), counted over the tasks created at or after `since`
 * (`ItemRow.triesSince`): a new head, an answer or a person's command resets both counts. A `do` task counts on its own
 * (key `do:<taskId>`, `triesKey`), so each instruction has its own counts. A failed run that ended on a person-only
 * blocker (`FailedEnd.cannot`) asks `cannot` and counts as no try. `work` counts failed and nothing-to-do runs at the head,
 * so the same nothing-to-do cannot repeat forever. `lastTaskId`: the newest counted task of the key.
 */
export type Tries = { head: string | null; since: string | null; work: number; infra: number; lastLayer?: InfraLayer; lastEndedAt?: string; nothingToDo?: boolean; lastTaskId?: number };
/** The key of `FactsBase.tries`: the kind, or `do:<taskId>` for a do task. */
export type TriesKey = Exclude<TaskKind, "do"> | `do:${number}`;
/** The tries key of a task; null for a do spec not yet inserted (it has no tries). */
export function triesKey(task: { kind: TaskKind; id?: number; taskId?: number }): TriesKey | null {
  if (task.kind !== "do") return task.kind;
  const id = task.id ?? task.taskId;
  return id === undefined ? null : `do:${id}`;
}

/** Where a model task would run first, for the runner wait it reads until a runner claims it. */
export type RunnerFacts = {
  /** The login whose runner is tried first (approver or starter), or null when only opted-in runners may take it. */
  first: string | null;
  /** A runner that may take a model task of this item is ready now. */
  ready: boolean;
  offlineSince?: string;
  why?: "offline" | "busy" | "not-opted-in" | "manual-only";
};

/** Whether a pod of each pool can start now for the item's repo environment (pod wait until one can). */
export type PodFacts = { workspace: boolean; build: boolean };

/** A switch, breaker or limit that covers a step of this item, as the paused wait it gives; `until` only for a limit (I7). */
export type Pause =
  | { ref: `limit:${string}`; by: "limit"; step?: string; until: string }
  | { ref: Exclude<WaitRefs["paused"], `limit:${string}`>; by: "switch" | "breaker" | "surge"; step?: string; until?: never };

export type CiState = "pending" | "unreported" | "green" | "red";
export type CiFacts = {
  head: string;
  state: CiState;
  total: number;
  running: number;
  /**
   * The mirror names failing checks only, so facts fill `{ id: "check:<name>", check: <name> }`; tests and locations come
   * from a log read (`noNewFailures`, src/mainci/no-new.ts, reads the head's logs for these entries).
   */
  failing: FailingTest[];
  failingChecks: string[];
  /** The failed workflow runs at the head (ids from the checks' links), what a `rerun-failed` effect reruns (check 17). */
  failingRunIds: string[];
  /** Every failure is a time-out, a cancel or a lost runner (design 2.7 check 17). */
  transient: boolean;
  rerunsAtHead: number;
  /** Every failing test also fails on the default branch at the CI's base or its current head (4.3); unknown while a log is unread. */
  noNewFailures: boolean | "unknown";
  /** Fresh by src/merge/fresh.ts; `unknown` while it cannot be read. */
  fresh: boolean | "unknown";
  /** Fork runs wait for approval at this head. */
  forkRunsAwaiting: boolean;
  /**
   * The approve-runs effect at this head failed for good (GitHub refused it). Check 14 then waits `github` (what `refused`,
   * ref `item:<repo>#<n>`, the reason) instead of approving again; it ends when the runs start or the head moves. Never a question.
   */
  forkApprovalRefused: { at: string; reason: string } | null;
  /** Commits after the head a person saw touch `.github/` (fork runs are then never approved). */
  touchesWorkflows: boolean;
};

/** The reviews that cover the item's code (checks 8–11). */
export type ReviewFacts = {
  /** The head is the accepted head or reached from it by AutoCraft's own pushes (I8). */
  headAccepted: boolean;
  /** A full review covers an accepted head. */
  fullCovered: boolean;
  /** A final check (or the full review) covers the head's code. */
  finalCovered: boolean;
  /** Goal review: the review is done and its recommendation is ready to ask. */
  reviewDone: boolean;
  /** The newest review task's result, for the recommendation. */
  lastReviewTaskId: number | null;
  /** That review's recommendation; null while none is ready. */
  recommendation: Recommendation | null;
};

/**
 * Merge facts, by source. The merge runs as `runsAs(row)`: the approver, or the app (null) for the automatic merge rule.
 */
export type MergeFacts = {
  /** From the kept merge mechanics' batch tables: the batch the item is in; null when it is in none. */
  batch: { id: number; ref: string } | null;
  /** From the same tables: the item ahead whose car this one waits behind. */
  behind: ItemKey | null;
  /** From the mirror: GitHub says it can be merged now. */
  mergeable: "mergeable" | "conflicting" | "unknown";
  /**
   * `ItemRow.mergeStarted` at the current head whose call `mergeCallLive` (src/merge/adapter.ts) finds live: the merge call
   * is in flight, so the item is working (I2). Null when the row has none, or its call is lost.
   */
  inFlight: { head: string; since: string } | null;
  /** `ItemRow.mergeRefused` at the current head. A missing-token refusal counts only while the approver has not signed in since. */
  refused: { reason: string; canClear: boolean; at: string; missingToken: boolean } | null;
  /** From the access tables: the person the merge runs as still has write access; true when it runs as the app. */
  approverCanWrite: boolean;
  /** From the token store: a token for the person the merge runs as; true when it runs as the app. */
  approverToken: boolean;
  /** A rule only a person can satisfy refuses the merge (human-review, base-not-default), from the mirror's rules or `refused`. */
  humanRule: CannotRule | null;
};

/**
 * The login a merge, and the other writes made as the approver, run as: null (the app identity) when the automatic merge
 * rule approved the item, or when nobody did.
 */
export function runsAs(row: Pick<ItemRow, "approved">): string | null {
  const login = row.approved?.login ?? null;
  return login === AUTO_RULE ? null : login;
}

type FactsBase = {
  item: ItemKey;
  row: ItemRow;
  now: string;
  question: Question | null;
  live: LiveTasks;
  /** Retry counts at the current head since `row.triesSince`, by `triesKey`. */
  tries: Partial<Record<TriesKey, Tries>>;
  /**
   * The item's runner route by task kind: the approver's or starter's runner first, then runners opted in for the repo and
   * that kind (a red-main PR's ci-fix: the Fix red main opt-in). Absent for a harness kind (HARNESS_KINDS).
   */
  runner: Partial<Record<TaskKind, RunnerFacts>>;
  /** Each person whose own task is live or requested on the item: their runner (their `do` and `ask` run there, design 7.2). */
  ownRunners: Record<string, RunnerFacts>;
  pods: PodFacts;
  /** Pauses that cover this item's steps, by task kind and `merge`. */
  paused: Partial<Record<TaskKind | "merge", Pause>>;
  /** Unhealthy layers, with when they went unhealthy. */
  infra: Partial<Record<InfraLayer, string>>;
  /**
   * The upstream pull requests of the item's live and requested autorepins, keyed by the task's instruction (the target as
   * written), as the mirror has them; none for a target that names no tracked repository or no mirrored pull request.
   */
  repins: Record<string, RepinFacts>;
};

/** The mirror's state of the upstream pull request an autorepin follows. */
export type RepinFacts = { item: ItemKey; state: "open" | "merged" | "closed" };

export type PrFacts = FactsBase & {
  kind: "pr";
  /** `authorActiveAt`: the author's last push or comment on the item (check 6a). */
  github: { state: "open" | "merged" | "closed"; draft: boolean; head: string; base: string; defaultBranch: string; author: string; authorActiveAt: string | null; fork: boolean; maintainerCanModify: boolean };
  /**
   * A red-main PR (design 4.4): the default branch's failing tests it exists to fix, derived from its branch (which names the
   * default-branch head it was cut from, src/item/red-main.ts) and the failures stored for that head. Null for any other PR.
   */
  redMain: FailingTest[] | null;
  ci: CiFacts;
  review: ReviewFacts;
  merge: MergeFacts;
};

export type IssueFacts = FactsBase & {
  kind: "issue";
  github: { state: "open" | "closed"; author: string; authorActiveAt: string | null; defaultBranch: string; defaultHead: string | null };
  /** The issue review's result is ready to ask as a recommendation. */
  reviewDone: boolean;
  /** The newest issue review task and its recommendation; null when there is none. */
  review: { taskId: number; recommendation: Recommendation | null } | null;
  implementationPr: { number: number; state: "open" | "merged" | "closed" } | null;
  /**
   * The close effect next() sends after the implementation PR merged failed past its last retry. next() then waits `github`
   * (what `refused`, ref `item:<repo>#<n>`, the reason) and sends nothing; it ends when the issue is closed.
   */
  closeRefused: CloseRefused | null;
};

export type CloseRefused = { at: string; reason: string };

export type Facts = PrFacts | IssueFacts;

// ---- next() (2.7, 2.8) ----------------------------------------------------------------------------------------------------

/**
 * The one decision. Five variants and nothing else (I6):
 * - `start-task`: queue the task (or dispatch the queued one `task.taskId` names). `hold` is `queuedHold()`: the item
 *   waits on it until a run is claimed, and the claim's event gives working. `"harness"` only for a harness kind
 *   (HARNESS_KINDS) that nothing holds: the reducer creates and claims its run in its own transaction, so the item is working.
 * - `merge`: put the item in the merge queue (row `mergeQueued`); `direct` when CI is fresh, `batch` when stale. `hold` is
 *   `mergeHold()`: wait `ci` on `batch:<id>` (or `queue:<repo>` before the queue places it), or `github` on
 *   `item:<repo>#<n>` (what `mergeable`) for a direct merge, until the adapter reports `merge-started` (then working).
 * - `wait`: state waiting on `wait`, after `effects` (approve fork runs, rerun failed jobs).
 * - `ask`: state asking with one new question.
 * - `done`: nothing to start: the item is in `state` (terminal, idle, parked, working on a claimed run or a merge in
 *   flight, or asking on an open question whose cause holds).
 */
export type Next =
  | { type: "start-task"; task: TaskSpec; hold: Wait | "harness"; why: string }
  | { type: "merge"; mode: "direct" | "batch"; head: string; hold: Wait; why: string }
  | { type: "wait"; wait: Wait; effects: Effect[]; why: string }
  | { type: "ask"; ask: Ask; why: string }
  | { type: "done"; state: "idle" | "working" | "asking" | "parked" | "merged" | "closed"; why: string };

// ---- events (2.4, 2.6) ----------------------------------------------------------------------------------------------------

/** What a person sent, as applied: the reader's commands, already authorised (src/commands). */
/** `head`: the head the person saw; a start accepts it. */
export type CommandEvent = { kind: "command"; by: By; commands: Command[]; text: string; head?: string | null };
export type AnswerEvent = { kind: "answer"; by: By; questionId: number; text: string; commands: Command[] | null; head?: string | null };

/**
 * Everything that can change an item (closed set). Item events carry the item; resource events carry re-check keys and
 * re-run every item waiting on one of them.
 */
export type ItemEvent = { item: ItemKey; at: string; key?: string } & (
  | { kind: "opened"; itemKind: ItemKind }
  | { kind: "head-moved"; head: string; own: boolean; pusher: string | null }
  | { kind: "checks-changed"; head: string }
  | { kind: "draft-changed"; draft: boolean }
  | { kind: "mergeable-changed"; mergeable: "mergeable" | "conflicting" | "unknown" }
  | { kind: "comment"; author: string; commentId: string }
  | { kind: "review-submitted"; reviewer: string; state: string }
  | { kind: "merged"; by: string | null; sha: string | null }
  | { kind: "closed"; by: string | null }
  | { kind: "reopened" }
  | CommandEvent
  | AnswerEvent
  | { kind: "auto-eligible" }
  | { kind: "run-claimed"; taskId: number; runId: number; runner: string | null }
  | { kind: "run-ended"; taskId: number; runId: number }
  | { kind: "run-lost"; taskId: number; runId: number; layer: InfraLayer; error: string }
  | { kind: "merge-event"; event: MergeEvent }
  /**
   * An effect failed past its retries: a history line only; it never changes the state (design 3.6). A refused merge and a
   * missing token come as MergeEvents; a refused fork-run approval is read back as `CiFacts.forkApprovalRefused`.
   */
  | { kind: "effect-failed"; effectId: number; effect: Effect["kind"]; error: string }
  | { kind: "sweep" }
  | { kind: "migrated" }
);

/**
 * Resource events. `keys` are the re-check keys the emitter knows are affected:
 * - `item-moved`: `{ kind: "item", ref: "<repo>#<n>" }` of the item that moved (its dependants wait on it).
 * - `batch-changed`: `{ kind: "ci", ref: "batch:<id>" }` and `{ kind: "item", ref: "batch:<id>" }` (members and the cars
 *   behind it), and `{ kind: "ci", ref: "queue:<repo>" }` when a batch forms.
 * - `main-ci`: also opens or closes the repo's red-main PR (src/item/red-main.ts).
 * - `runner-changed`, `opt-in-changed`: `{ kind: "runner", ref: "login:<login>" }`, and `repo:<repo>` for each repo it serves.
 * - `pod-ready`, `capacity-freed`: `{ kind: "pod", ref: "<pool>:<repo>" }`; a ready workspace also `{ kind: "infra", ref: "workspace" }`.
 * - `signed-in`: `{ kind: "access", ref: "login:<login>" }`.
 * - `switch-changed`, `breaker-changed`, `limit-changed`: `{ kind: "paused", ref }` as in the wait ref table; a
 *   `switch-changed` with `repo: null` (the global switch) sends `{ kind: "paused", ref: "switch:*" }`.
 * - `health-changed`: `{ kind: "infra", ref: <layer> }`.
 * - `github-budget`: `{ kind: "github", ref }` (`rate-limit` or `budget:<action>`), sent by the GitHub write wrapper or the
 *   registered poll when the limit resets.
 * - `time-due`: the items `waitsDue` returns (backoff, paused with a limit, infra every INFRA_RECHECK_MS); no keys.
 */
export type RecheckEvent = { at: string; keys: RecheckKey[] } & (
  | { kind: "item-moved"; other: ItemKey; state: State }
  | { kind: "batch-changed"; repo: string; batch: number; change: BatchChange }
  | { kind: "main-ci"; repo: string; head: string; red: boolean; failing: FailingTest[] }
  | { kind: "runner-changed"; login: string }
  | { kind: "opt-in-changed"; repo: string }
  | { kind: "pod-ready"; repo: string; pool: "workspace" | "build" }
  | { kind: "capacity-freed" }
  | { kind: "signed-in"; login: string }
  | { kind: "switch-changed"; repo: string | null }
  | { kind: "breaker-changed"; ref: `breaker:${string}` }
  | { kind: "limit-changed"; ref: `limit:${string}` }
  | { kind: "health-changed"; layer: InfraLayer; healthy: boolean }
  | { kind: "github-budget"; ref: Exclude<WaitRefs["github"], `item:${string}`> }
  | { kind: "time-due" }
);

export type Event = ItemEvent | RecheckEvent;
export type EventKind = Event["kind"];

/** One `item_events` row. */
export type EventLine = { id: number; item: ItemKey; at: string; kind: EventKind; actor: string | null; via: Via | null; data: unknown; before: State | null; after: State; line: string };

/** What the reducer did with one event for one item. */
export type Reduced = { item: ItemKey; before: State | null; after: State; next: Next; changed: boolean; line: string | null };

// ---- view (8.3) -----------------------------------------------------------------------------------------------------------

export type ViewLabel = "Not started" | "Working" | "Waiting for author" | "Waiting" | "Needs answer" | "On hold" | "Backlog" | "Merged" | "Closed";

export type View = {
  item: ItemKey;
  kind: ItemKind;
  state: State;
  label: ViewLabel;
  /** The one state sentence, translated: the task and who runs it, the wait and what ends it, the question's recommendation. */
  line: string;
  /** The wait is past its bound (WAIT_TABLE). */
  delayed: boolean;
  goal: Goal | null;
  fullReview: boolean;
  weight: number;
  people: { startedBy: string | null; approvedBy: string | null; heldBy: string | null; answeredBy: string | null };
  question: { id: number; kind: QuestionKind; text: string; yesRuns: Command[]; yesLine: string; options: QuestionOption[] } | null;
  parts: Part[];
  task: { id: number; kind: TaskKind; scope: ReviewScope | "push" | "read-only" | null; runner: string | null; since: string } | null;
  queue: { place: number; of: number; batch: number | null } | null;
  /** An issue's implementation PR; a PR's issue. */
  link: ItemKey | null;
  history: { at: string; kind: EventKind; actor: string | null; line: string }[];
};
