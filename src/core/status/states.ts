// The item state machine: every open item is in exactly one state of a closed set. A state that is not terminal names who acts
// next, the events that end it, what re-checks it and by when it must have moved; the types below refuse a state without them.
// The planner derives each item's state in shadow (derive.ts); nothing decides on it yet. Plain data with type-only imports.

/** The step of the workflow a state is about. */
export const STEPS = ["triage", "review", "fix", "verify", "premerge", "merge", "implement", "followups", "act"] as const;
export type Step = (typeof STEPS)[number];

/**
 * What a queued step waits for. `planner`: nothing names a holder; AutoCraft's planner is to start it on its next pass, so a
 * `planner` wait that lasts is a stall (invariant I3).
 */
export const RESOURCES = ["runner", "pod", "limit", "lease", "breaker", "slot", "backoff", "switch", "item", "planner"] as const;
export type Resource = (typeof RESOURCES)[number];

/** What an `external` state waits for on GitHub: CI, the mergeable state, the mirror's next read, a person's action on GitHub, or another item. */
export const EXTERNAL_KINDS = ["ci", "mergeable", "mirror", "github", "item"] as const;
export type ExternalKind = (typeof EXTERNAL_KINDS)[number];

export const STATE_KINDS = ["unpicked", "queued", "running", "external", "in-train", "author", "asking", "held", "merged", "closed", "backlog", "fault"] as const;
export type StateKind = (typeof STATE_KINDS)[number];
export type TerminalKind = "merged" | "closed" | "backlog";
/** States a person parks on purpose or that wait for someone to pick the item: no deadline. */
export type ParkedKind = "unpicked" | "held";
export const TERMINAL: readonly StateKind[] = ["merged", "closed", "backlog"] satisfies TerminalKind[];

export type Owner = "autocraft" | "external" | "author" | "maintainers" | "holder";

export type ExitEvent =
  | "command" | "auto-eligible" | "resource-free" | "input-changed" | "executor-started" | "executor-ended" | "check-result" | "head-changed"
  | "car-ended" | "push" | "comment" | "answer" | "cause-gone" | "resume" | "repair";
export type Exit = { on: ExitEvent; to: readonly StateKind[] };

/** What makes the planner look at the state again. */
export type Recheck = "item-change" | "each-pass" | "heartbeat" | "poll" | "merge-pass" | "command";

/** The facts a deadline is measured with. `started`: a person started or approved the item; `stepMaxMs`: the running step's job limit. */
export type DeadlineCtx = { started: boolean; resource: Resource | null; external: ExternalKind | null; stepMaxMs: number | null };
/** How long the state may last, and the state its repair moves the item to once that has passed (the repair itself is a later step). */
export type Deadline = { afterMs: (c: DeadlineCtx) => number; then: StateKind; repair: string };

type Live = { owner: Owner; exits: readonly [Exit, ...Exit[]]; recheck: Recheck; deadline: Deadline };
type Parked = Omit<Live, "deadline"> & { deadline: null; parked: string };
type Terminal = { terminal: true };
export type StateDef<K extends StateKind> = K extends TerminalKind ? Terminal : K extends ParkedKind ? Parked : Live;

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** Queued work of an item a person started or approved, and of one the automatic path took up. */
export const QUEUED_STARTED_MS = 30 * MIN;
export const QUEUED_AUTO_MS = 6 * HOUR;
/** A daily limit or cap ends at the next UTC day; a breaker or a switch a person flips are given a day before the row counts as over. */
const QUEUED_HELD_MS = DAY;
const EXTERNAL_MS: Record<ExternalKind, number> = { ci: 2 * HOUR, mergeable: 30 * MIN, mirror: 30 * MIN, github: 7 * DAY, item: 7 * DAY };

export const STATES: { [K in StateKind]: StateDef<K> } = {
  unpicked: {
    owner: "maintainers", recheck: "item-change", deadline: null, parked: "nobody started it and it is not on the automatic path; counted apart",
    exits: [{ on: "command", to: ["queued", "running", "asking", "held", "backlog", "closed"] }, { on: "auto-eligible", to: ["queued"] }],
  },
  queued: {
    owner: "autocraft", recheck: "each-pass",
    exits: [{ on: "executor-started", to: ["running"] }, { on: "resource-free", to: ["queued", "running"] }, { on: "input-changed", to: ["queued", "external", "asking", "author", "unpicked"] }],
    deadline: {
      afterMs: (c) => (c.resource === "limit" || c.resource === "breaker" || c.resource === "switch" ? QUEUED_HELD_MS : c.started ? QUEUED_STARTED_MS : QUEUED_AUTO_MS),
      then: "asking", repair: "expire the queued job or call and widen the takers; then ask with the reason",
    },
  },
  running: {
    owner: "autocraft", recheck: "heartbeat",
    exits: [{ on: "executor-ended", to: ["queued", "external", "asking", "author", "in-train", "merged", "closed"] }],
    deadline: { afterMs: (c) => 2 * (c.stepMaxMs ?? HOUR), then: "queued", repair: "end the executor row and queue the step again (attempt + 1), or ask after repeated tries" },
  },
  external: {
    owner: "external", recheck: "poll",
    exits: [{ on: "check-result", to: ["queued", "asking", "author"] }, { on: "head-changed", to: ["queued"] }],
    deadline: { afterMs: (c) => EXTERNAL_MS[c.external ?? "github"], then: "asking", repair: "poll or rerun once, then ask" },
  },
  "in-train": {
    owner: "autocraft", recheck: "merge-pass",
    exits: [{ on: "car-ended", to: ["merged", "queued", "asking"] }],
    deadline: { afterMs: () => 4 * HOUR, then: "queued", repair: "evict the PR to a direct merge, or rebuild the car" },
  },
  author: {
    owner: "author", recheck: "item-change",
    exits: [{ on: "push", to: ["queued"] }, { on: "comment", to: ["queued", "asking"] }],
    deadline: { afterMs: () => 14 * DAY, then: "asking", repair: "ask a maintainer whether to close it or take it over" },
  },
  asking: {
    owner: "maintainers", recheck: "each-pass",
    exits: [{ on: "answer", to: ["queued", "running", "held", "backlog", "closed"] }, { on: "cause-gone", to: ["queued"] }],
    deadline: { afterMs: () => 3 * DAY, then: "asking", repair: "remind, then ask the next maintainer" },
  },
  held: {
    owner: "holder", recheck: "command", deadline: null, parked: "a person said hold; shown with who and since",
    exits: [{ on: "resume", to: ["queued", "asking"] }],
  },
  merged: { terminal: true },
  closed: { terminal: true },
  backlog: { terminal: true },
  fault: {
    owner: "autocraft", recheck: "each-pass",
    exits: [{ on: "repair", to: ["queued", "running", "external", "asking", "unpicked"] }],
    deadline: { afterMs: () => 0, then: "fault", repair: "none tolerated: the health check lists it" },
  },
};

export const isTerminal = (s: StateKind): s is TerminalKind => (TERMINAL as readonly string[]).includes(s);

/** The deadline of a state that started at `sinceMs`, in ms; null for parked and terminal states. */
export function deadlineOf(state: StateKind, c: DeadlineCtx, sinceMs: number): number | null {
  const def = STATES[state] as Live | Parked | Terminal;
  if ("terminal" in def || def.deadline === null) return null;
  return sinceMs + def.deadline.afterMs(c);
}
