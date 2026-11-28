// Each item's state (states.ts) derived from the planner's pass: the stored plan row's due actions and wait, and the executors that
// carry them (queued and running jobs, the pass's proposals, the lanes' blocks and the steps' gate notes). Pure. The invariants of
// the state machine are checked here as well: a violation makes the item `fault` with the invariant and its evidence.
import { needsQuestion, refusalWho, type RefusalCode, type WaitCode, type Who } from "../codes.ts";
import type { ActionKind, EndedWorkflow, WaitKind } from "../plan.ts";
import { askedLogins } from "../../workflow/asked.ts";
import { RULE_STARTER } from "../../workflow/types.ts";
import { deadlineOf, STATES, type ExternalKind, type Owner, type Resource, type StateKind, type Step } from "./states.ts";

/** An action as the plan row stores it: its kind and the code of the refusal that holds it. */
export type DueAction = { kind: ActionKind; refused?: RefusalCode };

/** What the derivation reads of one item: its plan row and a few facts the row leaves out. */
export type StateInput = {
  repo: string; number: number; kind: "pr" | "issue";
  gh: "OPEN" | "MERGED" | "CLOSED";
  /** The PR's plan state, else the item's. `hasPr`: the row has a PR plan (an issue, or a PR outside the PR facts, has none). */
  planState: string; itemState: string | null; hasPr: boolean;
  actions: readonly DueAction[];
  wait: string | null; waitKind: WaitKind | null; waitCode: WaitCode | null;
  /** The live maintainer workflow; null when none is live. */
  workflow: { state: string; startedBy: string; approvedBy: string | null; approved: boolean; waitsForAuthor: boolean } | null;
  ended: EndedWorkflow | null;
  /** In a merge batch that is building or checking, or our own integration PR. */
  train: boolean;
};

/** A queued or running job, or a job the pass proposes (`proposed`, id 0). */
export type JobRef = { id: number; step: string; state: "queued" | "running" | "proposed"; repo: string | null; number: number | null; startedAt: string | null; requestedAt: string | null };
/** An item in a lane's list of the pass: why the lane's next job will not take it, if it will not. */
export type LaneMark = { kind: string; blocked: string | null; refusal: string | null };

export type Executors = {
  jobs: readonly JobRef[];
  /** The action kinds a job of the step works on (none for steps that are not about listed items). */
  kindsOfStep: (step: string) => readonly string[];
  /** The steps whose jobs work on the action kind. */
  stepsOfKind: (kind: string) => readonly string[];
  /** The step's job time limit, ms. */
  stepMaxMs: (step: string) => number;
  /** The lanes' lists of the pass, by `repo#number`. */
  lanes?: ReadonlyMap<string, readonly LaneMark[]>;
  /** The gate's first reason per step for not queueing it this pass. */
  notes?: Readonly<Record<string, string>>;
  /** Who each open question goes to, by `repo#number`; without it the workflow's starter and approver are taken. */
  questions?: ReadonlyMap<string, readonly string[]>;
  /** Who held each item and when, by `repo#number`. */
  holds?: ReadonlyMap<string, { by: string | null; at: string | null }>;
};

export type Invariant = "I1" | "I2" | "I3" | "I4" | "I6" | "I7";
export const INVARIANTS: Record<Invariant, string> = {
  I1: "every open item derives to a declared state",
  I2: "running has an executor that is within its time limit",
  I3: "queued work names what holds it",
  I4: "asking has someone it is asked of",
  I6: "every queued job of an item is for work the item has due",
  I7: "every hold names who held it and when",
};

/** One item's state as stored (item_status). `key` names the condition `since` counts from; a fault keeps the `since` of the state it was found in. */
export type StatusRow = {
  repo: string; number: number; kind: "pr" | "issue";
  state: StateKind; step: Step | null; resource: Resource | null; external: ExternalKind | null;
  executorKind: "job" | null; executorId: number | null;
  owner: Owner | null;
  /** Asking: the logins asked, comma-separated; held: who held it. */
  who: string | null;
  waitCode: string | null;
  invariant: Invariant | null;
  /** The wait or refusal in words, or a fault's evidence. */
  detail: string | null;
  /** Triage or bookkeeping that runs beside the main state. */
  background: string | null;
  key: string; since: string; deadlineAt: string | null;
};

const MIN = 60_000;
/** A due action nothing carries or holds is a stall once this has passed: planner passes come every few minutes. */
export const NO_EXECUTOR_MS = 30 * MIN;
/** A person's wait on a started item with nobody asked: the workflow pass asks within a pass or two. */
export const NO_QUESTION_MS = 15 * MIN;
/** A queued job of an item for work it no longer has due: the job's own start would find nothing. */
export const STALE_JOB_MS = 15 * MIN;
/** A per-item job running this many times its step's limit has lost its runner: the runner stops a job past the limit. */
const LOST_FACTOR = 4;

export const STEP_OF: Record<ActionKind, Step | null> = {
  review: "review", carry: "review", "post-review": "review", "issue-review": "review", "issue-review-post": "review",
  verify: "verify", "approve-ci": "merge", premerge: "premerge", merge: "merge",
  fixup: "fix", conflict: "fix", cifix: "fix", lint: "fix", postmerge: "followups", followups: "followups",
  classify: "triage", referee: "triage", prioritize: "triage", embed: "triage", dupes: "triage", "dupes-compare": "triage", label: "triage",
  act: "act", implement: "implement", unassign: null,
};
/** Work beside the main state: triage and bookkeeping never set or hide it. */
const BACKGROUND: ReadonlySet<ActionKind> = new Set(["classify", "referee", "prioritize", "embed", "dupes", "dupes-compare", "label", "post-review", "postmerge", "unassign"]);
export const isBackground = (k: ActionKind): boolean => BACKGROUND.has(k);

type WaitClass =
  | { to: "asking" } | { to: "author" } | { to: "unpicked" } | { to: "backlog" } | { to: "in-train" }
  | { to: "external"; kind: ExternalKind }
  | { to: "queued"; resource: Resource; step?: Step };
const ask = { to: "asking" } as const, author = { to: "author" } as const, unpicked = { to: "unpicked" } as const;
const ext = (kind: ExternalKind): WaitClass => ({ to: "external", kind });
const q = (resource: Resource, step?: Step): WaitClass => ({ to: "queued", resource, ...(step ? { step } : {}) });

/** The state each wait or refusal code leads to. A new code fails tsc here. */
const WAIT: Record<WaitCode, WaitClass> = {
  "pipeline-off": q("switch"), scope: unpicked, ended: { to: "backlog" }, duplicate: ask, blocked: ask, "not-approved": ask, "unaccepted-head": ask,
  "not-handed-over": q("planner", "merge"), "actor-gone": ask, "actor-unknown": ext("github"), "box-identity": ext("github"), "request-unnamed": ask,
  "repo-approval": q("switch"), breaker: q("breaker"), "author-ask": author, untracked: unpicked, unplanned: unpicked, other: ask,
  answer: ask, "not-started": unpicked, ci: ext("ci"), "mergeable-unknown": ext("mergeable"), "mergeable-stuck": ask, premerge: q("planner", "premerge"),
  verification: q("pod", "verify"), "verification-failed": ask, "verification-error": ask, "ci-approval": ext("ci"), "ci-approval-failed": ask,
  batch: { to: "in-train" }, "batch-failed": ask, "changes-requested": ext("github"), "merge-refused": ask, "refusal-retry": ext("mergeable"),
  "sign-in": ext("github"), "hand-over": q("planner", "merge"), followups: q("planner", "followups"), leg: q("lease", "merge"), "base-off-default": ask,
  "no-ci": ask, "review-hold": ext("item"), "review-failed": q("backoff", "review"), "review-cap": q("limit", "review"), "fix-contributor": author,
  "fix-running": q("planner", "fix"), "fix-failed": ask, "conflict-contributor": author, "conflict-person": ext("github"), "conflict-cap": q("limit", "fix"),
  "ci-contributor": author, "ci-running": ext("ci"), "ci-fix-failed": ask, "ci-own-breakage": ask, "ci-nothing-to-fix": ask, "ask-unsent": q("backoff", "fix"),
  "ask-failed": ask, lint: q("pod", "fix"), screenshots: ask, revision: q("runner", "implement"), "revision-failed": ask, "implement-question": ask,
  "implement-stuck": ask, "implement-off": q("switch", "implement"), "implement-ended": ask, "implement-room": q("slot", "implement"),
  "implement-start-retry": q("backoff", "implement"), "implement-retry": q("backoff", "implement"), "issue-review-retry": q("backoff", "review"),
  "issue-reporter": author, "open-pr": ext("item"), draft: author, mirror: ext("mirror"), triage: q("runner", "triage"), "open-request": unpicked,
  "outside-hold": q("limit"),
};

/** The class of a wait, with who it is on: a contributor's wait is the author's; a person's wait that needs a question is a question. */
function classOf(code: WaitCode | null, who: Who | null, approved: boolean): WaitClass | null {
  if (who === "contributor") return author;
  if (code === null) return who === "person" ? ask : null;
  if (who === "person" && needsQuestion(code, "person", approved)) return ask;
  return WAIT[code];
}

/** Plan states nobody picked: the repo's pipeline is off, nobody started it, or the review stopped the automatic path. */
const UNPICKED_STATES: ReadonlySet<string> = new Set(["out-of-scope", "not-started", "opus-close", "opus-hold"]);
const BACKLOG_STATES: ReadonlySet<string> = new Set(["backlog", "held-backlog"]);

/** The gate's note for a step, as the resource that holds it. */
function noteResource(why: string): Resource {
  if (/^paused|pipeline is (off|draining)|switched off/i.test(why)) return "switch";
  if (/limit|cap\b/i.test(why)) return "limit";
  if (/^failed \d+ time/.test(why)) return "backoff";
  if (/Task Runner/i.test(why)) return "runner";
  if (/breaker/i.test(why)) return "breaker";
  return "planner";
}

/** The jobs of the pass, indexed once. */
export type ExecIndex = Executors & { byRef: Map<string, JobRef[]>; byRepo: Map<string, JobRef[]>; global: JobRef[] };
export function indexExecutors(ex: Executors): ExecIndex {
  const byRef = new Map<string, JobRef[]>(), byRepo = new Map<string, JobRef[]>(), global: JobRef[] = [];
  const push = (m: Map<string, JobRef[]>, k: string, j: JobRef) => { const l = m.get(k); if (l) l.push(j); else m.set(k, [j]); };
  for (const j of ex.jobs) {
    if (j.repo === null) global.push(j);
    else if (j.number === null) push(byRepo, j.repo, j);
    else push(byRef, `${j.repo}#${j.number}`, j);
  }
  return { ...ex, byRef, byRepo, global };
}

const RANK = { running: 0, queued: 1, proposed: 2 } as const;
/** The job that carries the item's action: its own job first, then its repo's, then one across repos; running before queued before proposed. */
function carrier(ex: ExecIndex, ref: string, repo: string, kind: string): JobRef | null {
  const fits = (j: JobRef) => ex.kindsOfStep(j.step).includes(kind);
  const all = [...(ex.byRef.get(ref) ?? []), ...(ex.byRepo.get(repo) ?? []), ...ex.global].filter(fits);
  return all.sort((a, b) => RANK[a.state] - RANK[b.state])[0] ?? null;
}

type Core = Omit<StatusRow, "repo" | "number" | "kind" | "key" | "since" | "deadlineAt" | "owner"> & { started: boolean };
const core = (state: StateKind, o: Partial<Core> & { started: boolean }): Core =>
  ({ state, step: null, resource: null, external: null, executorKind: null, executorId: null, who: null, waitCode: null, invariant: null, detail: null, background: null, ...o });

/** The state before the invariants that need time are applied: what the plan and the executors say now. */
function classify(i: StateInput, ex: ExecIndex): Core {
  const ref = `${i.repo}#${i.number}`;
  const wf = i.workflow, started = wf !== null, approved = !!wf?.approved;
  const background = i.actions.filter((a) => BACKGROUND.has(a.kind) && !a.refused).map((a) => STEP_OF[a.kind] ?? a.kind)[0] ?? null;
  const base = { started, background };
  if (i.gh === "MERGED") return core("merged", base);
  if (i.gh === "CLOSED") return core("closed", base);
  if (i.ended === "backlog" || BACKLOG_STATES.has(i.planState) || i.itemState === "held-backlog") return core("backlog", base);
  if (i.ended === "stopped") {
    const h = ex.holds?.get(ref);
    if (ex.holds && (!h?.by || !h.at)) return core("fault", { ...base, invariant: "I7", detail: "held, and the hold names nobody or no time" });
    return core("held", { ...base, who: h?.by ?? null, detail: h?.at ? `held since ${h.at}` : null });
  }
  if (wf && (wf.state === "recommending" || wf.state === "blocked")) {
    // The loaded questions name everyone asked; without them, the workflow's starter and approver.
    const to = ex.questions ? ex.questions.get(ref) ?? [] : askedLogins({ startedBy: wf.startedBy, approvedBy: wf.approvedBy });
    // A row the automatic merge rule started and nobody took over asks nobody by design: it is back with the items nobody picked.
    if (to.length === 0 && wf.startedBy === RULE_STARTER) return core("unpicked", { ...base, detail: "the automatic merge rule stopped for a person; nobody took it over" });
    return core("asking", { ...base, who: to.join(","), waitCode: i.waitCode, detail: i.wait });
  }
  if (wf?.waitsForAuthor) return core("author", { ...base, detail: i.wait });
  if (i.train) return core("in-train", { ...base, step: "merge" });

  const main = i.actions.filter((a) => !BACKGROUND.has(a.kind));
  const free = main.find((a) => !a.refused);
  if (free) return dueState(i, ex, free.kind, base);
  if (main.length) {
    const r = main[0]!.refused!;
    return fromClass(i, ex, classOf(r, refusalWho(r), approved), base, STEP_OF[main[0]!.kind], r);
  }
  if (i.wait !== null) return fromClass(i, ex, classOf(i.waitCode, i.waitKind, approved), base, null, i.waitCode);
  const tri = i.actions.find((a) => BACKGROUND.has(a.kind) && STEP_OF[a.kind] === "triage" && !a.refused);
  if (UNPICKED_STATES.has(i.planState) && !started) return core("unpicked", base);
  if (i.planState === "draft") return core("author", base);
  if (tri) return dueState(i, ex, tri.kind, { ...base, background: null });
  if (UNPICKED_STATES.has(i.planState)) return core("unpicked", base);
  // An item with no PR plan that nobody started and that has nothing due: triaged, and in the pool of items a person picks from.
  if (!i.hasPr && !started) return core("unpicked", base);
  return core("fault", { ...base, invariant: "I1", detail: `plan state ${i.planState}${i.itemState ? `/${i.itemState}` : ""}: nothing is due and nothing is awaited` });
}

/** A due action that may run: the job that carries it, or what holds it back. */
function dueState(i: StateInput, ex: ExecIndex, kind: ActionKind, base: { started: boolean; background: string | null }): Core {
  const ref = `${i.repo}#${i.number}`, step = STEP_OF[kind];
  const job = carrier(ex, ref, i.repo, kind);
  if (job?.state === "running") return core("running", { ...base, step, executorKind: "job", executorId: job.id, detail: job.step });
  if (job) return core("queued", { ...base, step, resource: "runner", executorKind: job.state === "queued" ? "job" : null, executorId: job.state === "queued" ? job.id : null, detail: job.state === "proposed" ? `${job.step} proposed this pass` : job.step });
  const mark = ex.lanes?.get(ref)?.find((m) => m.kind === kind && m.blocked !== null);
  if (mark) {
    if (/outside the pipeline scope/.test(mark.blocked!)) return core("unpicked", { ...base, detail: mark.blocked });
    if (mark.refusal) return fromClass(i, ex, classOf(mark.refusal as WaitCode, refusalWho(mark.refusal as RefusalCode), !!i.workflow?.approved), base, step, mark.refusal as WaitCode);
    return core("queued", { ...base, step, resource: "runner", detail: mark.blocked });
  }
  const note = ex.stepsOfKind(kind).map((s) => ex.notes?.[s]).find((n) => n !== undefined);
  if (note !== undefined) return core("queued", { ...base, step, resource: noteResource(note), detail: note });
  return core("queued", { ...base, step, resource: "planner", detail: `${kind} due; no job proposed this pass` });
}

function fromClass(i: StateInput, ex: ExecIndex, c: WaitClass | null, base: { started: boolean; background: string | null }, step: Step | null, code: WaitCode | null): Core {
  const o = { ...base, waitCode: code, detail: i.wait };
  if (c === null) return core("fault", { ...o, invariant: "I1", detail: `wait ${code ?? "-"} of kind ${i.waitKind ?? "-"} maps to no state` });
  switch (c.to) {
    case "asking": {
      if (!i.workflow) return core("unpicked", o);
      const to = ex.questions?.get(`${i.repo}#${i.number}`) ?? [];
      return core("asking", { ...o, step, who: to.join(",") });
    }
    case "author": return core("author", { ...o, step });
    case "unpicked": return core("unpicked", o);
    case "backlog": return core("backlog", o);
    case "in-train": return core("in-train", { ...o, step: "merge" });
    case "external": return core("external", { ...o, step, external: c.kind });
    case "queued": {
      const s = c.step ?? step;
      // Work of ours the wait says is going on: a job of the item carries it when one is live.
      const job = s ? [...(ex.byRef.get(`${i.repo}#${i.number}`) ?? [])].find((j) => j.state === "running" && ex.kindsOfStep(j.step).some((k) => STEP_OF[k as ActionKind] === s)) : undefined;
      if (job) return core("running", { ...o, step: s, executorKind: "job", executorId: job.id });
      return core("queued", { ...o, step: s, resource: c.resource });
    }
  }
}

/** The stored row's fields `since` is carried across passes by: the same state, step, holder and (running) executor. */
const keyOf = (c: Core): string => [c.state, c.step ?? "", c.resource ?? "", c.external ?? "", c.state === "running" ? `${c.executorKind}:${c.executorId}` : "", c.invariant ?? ""].join("|");

const iso = (ms: number): string => new Date(ms).toISOString();

/** The item's row: its state, `since` carried from `prev` while the key holds, its deadline, and the invariants checked on it. */
export function deriveStatus(i: StateInput, ex: ExecIndex, prev: Pick<StatusRow, "key" | "since"> | undefined, nowMs: number): StatusRow {
  const c = classify(i, ex);
  const key = keyOf(c);
  const ref = `${i.repo}#${i.number}`;
  let since = prev?.key === key ? prev.since : iso(nowMs);
  const job = c.executorId !== null ? ex.byRef.get(ref)?.find((j) => j.id === c.executorId) ?? [...(ex.byRepo.get(i.repo) ?? []), ...ex.global].find((j) => j.id === c.executorId) : undefined;
  if (c.state === "running" && job?.startedAt) since = job.startedAt;
  const age = nowMs - Date.parse(since);
  const stepMaxMs = job ? ex.stepMaxMs(job.step) : null;
  let fault: { invariant: Invariant; detail: string } | null = null;
  if (c.state === "queued" && c.resource === "planner" && c.executorId === null && age > NO_EXECUTOR_MS) fault = { invariant: "I3", detail: `${c.step} due since ${since}; no job, call or block names it (${c.detail ?? "-"})` };
  else if (c.state === "asking" && !c.who && age > NO_QUESTION_MS) fault = { invariant: "I4", detail: `a person must act since ${since} and nobody is asked: ${c.detail ?? c.waitCode ?? "-"}` };
  else if (c.state === "running" && job && job.number !== null && stepMaxMs !== null && age > LOST_FACTOR * stepMaxMs) fault = { invariant: "I2", detail: `job ${job.id} (${job.step}) running since ${since}, past ${LOST_FACTOR} times its limit` };
  if (!fault) {
    // A queued job of this item for work it does not have due: its start finds nothing, and it holds the item's lane meanwhile.
    const due = new Set(i.actions.filter((a) => !a.refused).map((a) => a.kind as string));
    const stale = (ex.byRef.get(ref) ?? []).find((j) => j.state === "queued" && j.requestedAt !== null && nowMs - Date.parse(j.requestedAt) > STALE_JOB_MS
      && ex.kindsOfStep(j.step).length > 0 && !ex.kindsOfStep(j.step).some((k) => due.has(k)));
    if (stale) fault = { invariant: "I6", detail: `job ${stale.id} (${stale.step}) queued since ${stale.requestedAt} for work the item does not have due (it is ${c.state})` };
  }
  const state: StateKind = fault ? "fault" : c.state;
  const def = STATES[state];
  const owner = "terminal" in def ? null : def.owner;
  const deadline = deadlineOf(state, { started: c.started, resource: c.resource, external: c.external, stepMaxMs }, Date.parse(since));
  return {
    repo: i.repo, number: i.number, kind: i.kind, state, step: c.step, resource: c.resource, external: c.external, executorKind: c.executorKind, executorId: c.executorId,
    owner, who: c.who, waitCode: c.waitCode, invariant: fault?.invariant ?? c.invariant, detail: fault?.detail ?? c.detail, background: c.background,
    key, since, deadlineAt: deadline === null ? null : iso(deadline),
  };
}

/** Every item's row; `prev` holds the stored rows by `repo#number`. */
export function deriveAll(inputs: readonly StateInput[], ex: Executors, prev: ReadonlyMap<string, Pick<StatusRow, "key" | "since">>, nowMs: number): StatusRow[] {
  const idx = indexExecutors(ex);
  return inputs.map((i) => deriveStatus(i, idx, prev.get(`${i.repo}#${i.number}`), nowMs));
}

/** Past its deadline at `nowMs`; faults count apart. */
export const overdue = (r: Pick<StatusRow, "state" | "deadlineAt">, nowMs: number): boolean => r.state !== "fault" && r.deadlineAt !== null && Date.parse(r.deadlineAt) < nowMs;
