// Response shapes of the dashboard API on the new core (`/api/v2`), and the request call every surface sends (design 7.3, 8.3).
// One file on purpose: the shapes are those of src/dash/api/v2/shapes.ts (T2.10), so the integrator aligns them here only.
import type { Command, RequestResult } from "../../../src/commands/contract.ts";
import type { EventKind, Goal, ItemKey, ItemKind, Part, QuestionKind, QuestionOption, State, View, ViewLabel } from "../../../src/item/contract.ts";
import type { InfraLayer, Outcome, TaskKind, TaskState } from "../../../src/task/contract.ts";

export type { Command, RequestResult, ItemKey, ItemKind, Part, ViewLabel, State, Goal, EventKind, TaskKind, TaskState, Outcome, InfraLayer };
/** The state fields every surface shows, copied from `View`. */
export type StateFields = Pick<View, "label" | "line" | "delayed" | "state" | "goal" | "fullReview" | "weight" | "people" | "queue" | "task">;

/** A person's question as the pages draw it; `yesLine` is the sentence of what a yes runs. */
export type QuestionShape = { id: number; kind: QuestionKind; text: string; yesRuns: Command[]; yesLine: string; options: QuestionOption[] };

/** The mirror's facts about the item that the core row does not hold. */
export type ItemFacts = { title: string; author: string | null; url: string | null; githubState: string; draft: boolean; createdAt: string | null; updatedAt: string | null };

// ---- Items (list) ----------------------------------------------------------------------------------------------------------------

/** `GET /api/v2/items?label=&repo=&kind=&mine=1&q=&cursor=&limit=` */
export type ItemsQuery = { label?: ViewLabel; repo?: string; kind?: ItemKind; /** Items where the caller started, approved or has an open question. */ mine?: boolean; cursor?: string; limit?: number };

export type ItemsRow = ItemFacts & StateFields & { item: ItemKey; kind: ItemKind; question: QuestionShape | null };
export type ItemsResponse = {
  rows: ItemsRow[];
  /** The count of tracked items per label, for the quick views. */
  counts: Record<ViewLabel, number>;
  /** Pass as `cursor` for the next page; null on the last. */
  next: string | null;
};

// ---- Item (one) ------------------------------------------------------------------------------------------------------------------

export type ItemRunShape = {
  id: number; try: number; runner: string | null; claimedAt: string; endedAt: string | null;
  /** "outcome" or "infra" once ended. */
  end: "outcome" | "infra" | null; outcome: Outcome | null; layer: InfraLayer | null;
  turns: number; cost: number;
  /** Staff only: the failure reason or infra error text. */
  error: string | null;
};
export type ItemTaskShape = {
  id: number; kind: TaskKind; scope: string | null; pushes: boolean; state: TaskState; outcome: Outcome | null;
  requestedBy: string | null; createdAt: string; endedAt: string | null; tries: number; infraFailures: number; notBefore: string | null;
  /** The task's result summary; staff only. */
  summary: string | null;
  /** Staff only: a person's words for a do task. */
  instruction: string | null;
  runs: ItemRunShape[];
};
export type ItemQuestionShape = QuestionShape & { state: "open" | "answered" | "withdrawn"; askedAt: string; answeredBy: string | null; answerText: string | null; withdrawnWhy: string | null };

/** `GET /api/v2/items/:repo/:n` */
export type ItemResponse = ItemFacts & StateFields & {
  item: ItemKey;
  /** A pull request's head now; sent back with a request so a start accepts the head the page showed. */
  head: string | null;
  kind: ItemKind;
  question: QuestionShape | null;
  parts: Part[];
  link: ItemKey | null;
  /** The item's tasks, oldest first (the latest 20). */
  tasks: ItemTaskShape[];
  /** Every question the item had, oldest first. */
  questions: ItemQuestionShape[];
  /** `item_events` lines, oldest first. Empty for a reader who may not see the item's text. */
  history: { at: string; kind: EventKind; actor: string | null; line: string }[];
  /** The reader may answer and command in this repo. */
  canAct: boolean;
};

// ---- Home --------------------------------------------------------------------------------------------------------------------------

/** `GET /api/v2/home`: what needs the caller, what is stuck, and the work in flight. */
export type HomeResponse = {
  counts: Record<ViewLabel, number>;
  /** Open questions in the caller's inbox, oldest first. */
  inbox: (ItemFacts & StateFields & { item: ItemKey; question: QuestionShape })[];
  /** Waiting items past their wait's bound, oldest wait first. */
  delayed: (ItemFacts & StateFields & { item: ItemKey })[];
  /** Per tracked repo: the queue length, what is queued and running. */
  repos: { repo: string; queued: number; working: number; asking: number; waiting: number }[];
  /** Runs now: who runs what. */
  running: { taskId: number; item: ItemKey; kind: TaskKind; runner: string | null; since: string }[];
  /** Task Runners with a live run, with the number of runs. */
  runners: { login: string; runs: number }[];
};

// ---- Queue --------------------------------------------------------------------------------------------------------------------------

export type QueueEntryShape = ItemFacts & {
  item: ItemKey; place: number;
  /** The login the merge runs as; null: the app identity. */
  approver: string | null;
  weight: number; head: string; mode: "direct" | "batch" | null;
  /** CI at the head is fresh: merges at once. */
  fresh: boolean;
  /** The batch the entry waits in, when it has one. */
  batch: number | null;
  redMain: boolean;
  line: string; label: ViewLabel; delayed: boolean;
  /** Staff only: why the last merge call was refused. */
  refused: string | null;
};
/** `GET /api/v2/queue?repo=`: each tracked repo's merge order. */
export type QueueResponse = { repos: { repo: string; entries: QueueEntryShape[] }[] };

// ---- Agents (the Work queue) ---------------------------------------------------------------------------------------------------

export type AgentTask = {
  id: number; item: ItemKey; kind: TaskKind; scope: string | null; pushes: boolean; state: TaskState; title: string | null;
  requestedBy: string | null; createdAt: string; notBefore: string | null; runner: string | null; claimedAt: string | null; turns: number; cost: number;
  /** How the newest run or task ended; null while live. */
  outcome: Outcome | null; layer: InfraLayer | null; endedAt: string | null;
};
/** `GET /api/v2/agents`: queued and running tasks, then the newest ended ones. */
export type AgentsResponse = { queued: AgentTask[]; running: AgentTask[]; recent: AgentTask[]; byRunner: { login: string; running: number; cost24h: number }[] };


// ---- Requests ----------------------------------------------------------------------------------------------------------------------

/** `POST /api/v2/request`: the text a person typed (an answer, a command, free words) for one or more items. The reply is the confirmation line and the view. */
export type RequestBody = { items: ItemKey[]; text: string; head?: string; questionId?: number };
export type RequestReply = { result: RequestResult; /** The item's view after the request, when one item was named. */ item: ItemResponse | null };

/** `GET /api/v2/enabled`: whether the dashboard reads the new core (setting core_v2). */
export type V2Enabled = { on: boolean };
