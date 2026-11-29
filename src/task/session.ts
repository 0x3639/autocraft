// The item session (design 3.1): one model session per item, in a workspace pod at the item's head, resumed across its
// pushing tasks; the read-only form for reviews and replies, in a workspace of its own that ends with its task. A try runs
// turns until the session reports an outcome; a pushing try reads the change from the pod, passes it through the gate and
// sends a refusal back as a follow-up turn, at most twice. Rebuilt from src/fixsession and src/implement/session.ts.
import type { Db } from "../db/index.ts";
import type { ItemKey, Part, Question } from "../item/contract.ts";
import { loadItemRow, openQuestion } from "../data/item/index.ts";
import { loadComments } from "../data/mirror/comments.ts";
import { loadItems } from "../data/mirror/items.ts";
import { refKey } from "../data/mirror/shared.ts";
import { addGateRecord } from "../data/task/index.ts";
import {
  bindTaskSession, earlierTasks, earlierTries, endSessionRow, insertSession, liveSession, noteRun, updateSession,
} from "../data/task/sessions.ts";
import { awaitCall, type Outcome as CallOutcome } from "../remote/calls.ts";
import { queueWorkspaceCall } from "../build/workspace-call.ts";
import { finishCallRun } from "../agents/runs.ts";
import { NoTakerError, StoppedError, WaitLimitError } from "../agents/call.ts";
import { readFailure } from "../cifix/logs.ts";
import { wholeReplyJson } from "../core/reply-json.ts";
import { InfraError, infraLayerOf } from "../effects/infra.ts";
import { ITEM_SERVER } from "../itemtools/index.ts";
import { relatedStatements } from "../memory/retrieve.ts";
import { tierOfModel } from "../remote/mode.ts";
import type { Tier } from "../remote/protocol.ts";
import { cachedDiff, gh, ghDiff } from "../review/diff.ts";
import { exec, fixupDir, Git } from "../fixup/git.ts";
import {
  GATE_REFUSALS_MAX, HARNESS_KINDS, OUTCOMES,
  type CannotBlock, type GateInput, type GateProblem, type GateRecord, type GateResult, type ItemSession, type KindModule, type RunEnd, type SessionForm, type SessionInput,
  type SessionReport, type Task, type TaskRun,
} from "./contract.ts";
import { gate, gateDeps } from "./gate.ts";
import { notBuilt } from "../item/not-built.ts";
import { slugOf } from "../owners.ts";
import { ciLogPath, PR_DIFF_PATH, splitDiff, workspaceDeps, type InputFile, type Seed, type WorkspaceDeps, type WorkspaceRef } from "./workspace.ts";

/** Turns one try sends at most, whatever they are (the task, report requests, gate follow-ups); past it the try fails. */
export const TRY_TURNS_MAX = 8;
/** A pushing session with more turns than this, or older than a day, is ended at its next task and a fresh one starts. */
export const SESSION_TURNS_MAX = 40;
export const SESSION_AGE_MS = 24 * 3600_000;
/** A failing check's log placed in the pod is cut to its last this many characters per failed step. */
export const CI_LOG_CAP = 400_000;
const SHA = /^[0-9a-f]{40}$/;

/** One model turn asked of the runner seam. `resume`: the call whose harness session the turn continues. */
export type TurnRequest = {
  db: Db; session: ItemSession; task: Task; run: TaskRun; workspace: WorkspaceRef;
  prompt: string; resume: string | null; readOnly: boolean;
};
/** A turn's reply: the report, or null with why the reply was not one. */
export type TurnReply = { callId: string; report: SessionReport | null; error?: string; cost: number };

/** The item's own facts a session's inputs come from; each has a real default, and the simulator and tests replace them. */
export type InputDeps = {
  item(db: Db, item: ItemKey): Promise<SessionInput["item"]>;
  parts(db: Db, item: ItemKey): Promise<Part[]>;
  question(db: Db, item: ItemKey): Promise<Question | null>;
  prDiff(db: Db, task: Task): Promise<string | null>;
  /** The failing checks' logs at the task's head, one text per check. */
  ciLogs(db: Db, task: Task): Promise<{ check: string; text: string }[]>;
  ownerStatements(db: Db, item: ItemKey): Promise<string[]>;
  /** The default branch head, for a seed at `default-head` that names no commit. */
  defaultHead(db: Db, repo: string): Promise<string>;
};

/** What a session needs from outside: the runner call, the workspace pods, the gate and the item's inputs, so tests can stub them. */
export type SessionDeps = {
  /** One model turn on the claimed Task Runner; returns the session's report, or throws an InfraError. */
  turn(o: TurnRequest): Promise<TurnReply>;
  /** The workspace pods; the real ones (`workspaceDeps`) when absent. */
  workspace?: WorkspaceDeps;
  /** The gate; `gate(db, input, gateDeps)` when absent. */
  gate?: (db: Db, input: GateInput) => Promise<GateResult>;
  /** Keeps a gate pass on the run; `addGateRecord` when absent. */
  recordGate?: (db: Db, runId: number, record: GateRecord) => Promise<void>;
  inputs?: Partial<InputDeps>;
  now?: () => string;
};

// ---- sessions ---------------------------------------------------------------------------------------------------------

const ageMs = (s: ItemSession, at: string): number => Date.parse(at) - Date.parse(s.startedAt);

/**
 * The item's session for a task of `form`. Pushing: the live one, unless `fresh` (a later try starts a fresh session, design
 * 3.5) or it is past SESSION_TURNS_MAX or SESSION_AGE_MS, which are ended first. Read-only: always a new one, so a review never
 * shares a tree or a harness session with another task.
 */
export async function sessionFor(db: Db, item: ItemKey, form: SessionForm, at: string, o: { fresh?: boolean; workspace?: WorkspaceDeps } = {}): Promise<ItemSession> {
  if (form === "push") {
    const live = await liveSession(db, item, "push");
    if (live && !o.fresh && live.turns <= SESSION_TURNS_MAX && ageMs(live, at) <= SESSION_AGE_MS) return live;
    if (live) await endSession(db, live, at, o.workspace);
  }
  return await insertSession(db, { item, form, workspaceId: null, head: null, lastCallId: null, startedAt: at });
}

/** Ends a session and releases its workspace. */
export async function endSession(db: Db, session: ItemSession, at: string, workspace: WorkspaceDeps = workspaceDeps): Promise<void> {
  if (!await endSessionRow(db, session.id, at)) return;
  if (session.workspaceId !== null) await workspace.releaseWorkspace(db, { id: session.workspaceId, repo: session.item.repo, head: session.head ?? "" });
}

// ---- inputs -----------------------------------------------------------------------------------------------------------

const ghText = async (args: string[]): Promise<string> => {
  const r = await gh(args);
  if (r.code !== 0) throw new Error(r.err.trim().split("\n")[0] || `gh exited ${r.code}`);
  return r.out;
};

export const inputDeps: InputDeps = {
  async item(db, item) {
    const k = refKey(item.repo, item.number);
    const row = (await loadItems(db, [{ repo: item.repo, number: item.number }], "text")).get(k);
    const comments = (await loadComments(db, [{ repo: item.repo, number: item.number }], { order: "created", body: true })).get(k) ?? [];
    return {
      title: row?.title ?? "", body: row?.body ?? "",
      comments: comments.map((c) => ({ author: c.author ?? "", at: c.created_at ?? "", body: c.body ?? "" })),
    };
  },
  parts: async (db, item) => (await loadItemRow(db, item))?.parts ?? [],
  question: (db, item) => openQuestion(db, item),
  async prDiff(db, task) {
    if (!task.headAtStart) return null;
    const r = await cachedDiff(db, task.item.repo, task.item.number, task.headAtStart, ghDiff);
    if (!r.ok) throw new InfraError("github", `the diff of ${task.item.repo}#${task.item.number} could not be read: ${r.error}`);
    return r.text;
  },
  async ciLogs(_db, task) {
    const want = task.trigger.failingChecks;
    if (!want?.length || !task.headAtStart) return [];
    let r: Awaited<ReturnType<typeof readFailure>>;
    try {
      r = await readFailure(ghText, task.item.repo, task.headAtStart, [], { cap: CI_LOG_CAP });
    } catch (e) {
      throw new InfraError("github", `the CI logs of ${task.item.repo}@${task.headAtStart.slice(0, 8)} could not be read: ${(e as Error).message}`);
    }
    if (r.kind === "skip") return [];
    return r.failure.checks.filter((c) => want.includes(c.name))
      .map((c) => ({ check: c.name, text: c.steps.map((s) => `==> ${s.job} / ${s.step}\n${s.tail}\n`).join("\n") || "(no failed step's log could be read)\n" }));
  },
  ownerStatements: async (db, item) => (await relatedStatements(db, item.repo, item.number)).map((s) => `${s.where} (${s.at.slice(0, 10)}): ${s.text}`),
  async defaultHead(_db, repo) {
    const g = new Git(exec, fixupDir(), repo);
    await g.init();
    const r = await g.git(["ls-remote", `https://github.com/${slugOf(repo)}.git`, "HEAD"]);
    const sha = r.stdout.split(/\s/)[0] ?? "";
    if (r.code !== 0 || !SHA.test(sha)) throw new InfraError("github", `the default branch head of ${repo} could not be read`);
    return sha;
  },
};

/** The note a resumed session or a later try gets: what the session's earlier tasks did, and why earlier tries failed. */
async function earlierNote(db: Db, task: Task, session: ItemSession, run: TaskRun): Promise<string | null> {
  const lines: string[] = [];
  for (const t of await earlierTasks(db, session.id, task.id)) {
    lines.push(`- Task ${t.id} (${t.kind}): ${t.outcome ?? "ended"}${t.pushedHead ? `, pushed ${t.pushedHead.slice(0, 8)}` : ""}${t.summary ? `. ${t.summary}` : ""}`);
  }
  for (const t of await earlierTries(db, task.id, run.try)) lines.push(`- Try ${t.try} of this task ended ${t.outcome ?? "without an outcome"}${t.error ? `: ${t.error}` : ""}`);
  return lines.length ? lines.join("\n") : null;
}

/** The inputs the harness places for a task (design 3.1), with the files written into the pod: CI logs and the PR diff. */
export async function sessionInput(db: Db, task: Task, session: ItemSession, o: { run: TaskRun; inputs?: Partial<InputDeps> }): Promise<{ input: SessionInput; files: InputFile[] }> {
  const d: InputDeps = { ...inputDeps, ...o.inputs };
  const isPr = task.headAtStart !== null && task.kind !== "implement";
  const [item, parts, question, diff, logs, ownerStatements, earlier] = await Promise.all([
    d.item(db, task.item), d.parts(db, task.item), d.question(db, task.item), isPr ? d.prDiff(db, task) : Promise.resolve(null),
    d.ciLogs(db, task), d.ownerStatements(db, task.item), earlierNote(db, task, session, o.run),
  ]);
  const files: InputFile[] = logs.map((l, i) => ({ path: ciLogPath(i + 1, l.check), text: l.text }));
  if (diff !== null) files.push({ path: PR_DIFF_PATH, text: diff });
  const input: SessionInput = {
    task, item, diff, ciLogs: logs.map((l, i) => ({ check: l.check, path: files[i]!.path })), instruction: task.instruction ?? "",
    parts, ownerStatements, earlier, question,
  };
  return { input, files };
}

// ---- the run ----------------------------------------------------------------------------------------------------------

/** Asked of a session whose reply was not the report. */
export const REPORT_MESSAGE = "Your last reply was not the JSON report. Do not use tools. Reply with only the JSON report object, as the instructions describe.";
/** Asked of a session that reported `pushed` with a tree that holds no change. */
export const NO_CHANGE_MESSAGE = "You reported `pushed`, but the tree in /work/src holds no change against the commit it was seeded at. Make the change with your tools, or reply with the report that says what you found instead.";

/** The follow-up turn for a gate refusal: every problem, with its file and line where the gate named one. */
export function refusalMessage(problems: GateProblem[]): string {
  const lines = problems.map((p) => `- ${p.path ? `${p.path}${p.line ? `:${p.line}` : ""}: ` : ""}${p.detail} (${p.step}, ${p.code})`);
  return `AutoCraft's checks refused your change before the push:\n${lines.join("\n")}\n\nFix each problem in /work/src with your tools, or undo the part of the change that causes it, then reply with the JSON report again. If the task cannot be done without the refused change, say so in the report with outcome failed.`;
}

/** The commit message of a pushed change: the kind and the session's summary. */
const commitMessage = (task: Task, report: SessionReport): string => {
  const line = report.summary.split("\n")[0]!.trim().slice(0, 72) || `AutoCraft ${task.kind}`;
  return `${line}\n\n${report.summary.trim()}\n`;
};

const failed = (why: string, cannot?: CannotBlock): RunEnd => ({ end: "outcome", outcome: "failed", why, ...(cannot && { cannot }) });

/** The seed with its commit: the kind's, or the task's head, or the default branch head. */
async function seedOf(db: Db, task: Task, kind: KindModule, d: InputDeps): Promise<Seed & { ref: string }> {
  const s = kind.seed(task);
  const ref = s.ref ?? (s.at === "default-head" ? await d.defaultHead(db, task.item.repo) : task.headAtStart);
  if (!ref) throw new Error(`task ${task.id} (${task.kind}): the seed ${s.at} names no commit`);
  return { at: s.at, ref };
}

/**
 * Runs one try of a task to its end: the session (a fresh one for a later try), the workspace seeded at the kind's seed, the
 * inputs placed, then turns until the session reports. A pushing try's `pushed` report is checked by the harness: the change is
 * read from the pod and passed through the gate; a refusal at steps 2–5 goes back to the same session, at most
 * GATE_REFUSALS_MAX times, and a third ends the try as failed (with `cannot` when a protected path is still named). A moved head
 * or a refused push ends the try as failed; the new head resets the tries. An error a layer raised (InfraError) ends the run as
 * infra. A read-only session ends with its task. A harness kind (`update`) runs no model: the seed commit is the change.
 */
export async function runTask(db: Db, task: Task, run: TaskRun, kind: KindModule, deps: SessionDeps): Promise<RunEnd> {
  const now = deps.now ?? (() => new Date().toISOString());
  const w = deps.workspace ?? workspaceDeps;
  const gateOf = deps.gate ?? ((d: Db, i: GateInput) => gate(d, i, gateDeps));
  const record = deps.recordGate ?? addGateRecord;
  const d: InputDeps = { ...inputDeps, ...deps.inputs };
  const form: SessionForm = task.pushes ? "push" : "read-only";
  let session: ItemSession | null = null, ws: WorkspaceRef | null = null;
  try {
    const seed = await seedOf(db, task, kind, d);
    if (HARNESS_KINDS.includes(task.kind)) return await harnessRun(db, task, run, kind, seed, gateOf, record, now);
    session = await sessionFor(db, task.item, form, now(), { fresh: run.try > 1, workspace: w });
    await bindTaskSession(db, task.id, session.id);
    ws = await w.workspaceFor(db, session, seed);
    await noteRun(db, run.id, { workspaceId: ws.id });
    const { input, files } = await sessionInput(db, task, session, { run, inputs: deps.inputs });
    await w.placeInputs(db, ws, input, files);
    return await turns(db, { task, run, kind, session, ws: ws!, seed, prompt: kind.prompt(input), deps, w, gateOf, record, now });
  } catch (e) {
    if (e instanceof StoppedError) throw e;
    const layer = infraLayerOf(e);
    if (layer) return { end: "infra", layer, error: (e as Error).message };
    return failed(`the harness failed: ${(e as Error).message}`);
  } finally {
    if (session && form === "read-only") await endSession(db, ws ? { ...session, workspaceId: ws.id } : session, now(), w).catch(() => {});
  }
}

type TurnsCtx = {
  task: Task; run: TaskRun; kind: KindModule; session: ItemSession; ws: WorkspaceRef; seed: Seed & { ref: string }; prompt: string;
  deps: SessionDeps; w: WorkspaceDeps; gateOf: (db: Db, i: GateInput) => Promise<GateResult>;
  record: (db: Db, runId: number, r: GateRecord) => Promise<void>; now: () => string;
};

async function turns(db: Db, c: TurnsCtx): Promise<RunEnd> {
  const { task, run, kind, session, ws } = c;
  const readOnly = !task.pushes;
  // A pushing session continues its harness session across tasks; a fresh or read-only one starts its own.
  let resume = readOnly ? null : session.lastCallId;
  let prompt = c.prompt, n = 0, refusals = 0, reportAsks = 0, emptyAsks = 0;
  for (;;) {
    if (n >= TRY_TURNS_MAX) return failed(`the turn limit (${TRY_TURNS_MAX}) was reached`);
    const r = await c.deps.turn({ db, session, task, run, workspace: ws, prompt, resume, readOnly });
    n++;
    await updateSession(db, session.id, { lastCallId: r.callId, addTurns: 1, addCost: r.cost });
    session.lastCallId = r.callId;
    await noteRun(db, run.id, { callId: r.callId });
    resume = r.callId;
    const report = r.report;
    if (!report) {
      if (reportAsks++ >= 1) return failed(`the session's reply was not the report: ${r.error ?? "unreadable"}`);
      prompt = REPORT_MESSAGE;
      continue;
    }
    if (report.outcome !== "pushed") return c.kind.end(task, report);
    if (readOnly) return failed("a read-only task reported a push");

    const change = await c.w.readChange(db, ws, c.seed.ref, commitMessage(task, report));
    if (!change) {
      if (emptyAsks++ >= 1) return failed("the session reported a change, but the tree holds none");
      prompt = NO_CHANGE_MESSAGE;
      continue;
    }
    const input: GateInput = {
      task, repo: task.item.repo, base: task.headAtStart ?? c.seed.ref, commit: change.commit, diff: change.diff,
      scopeSentence: kind.scopeSentence(task) ?? task.instruction ?? "",
    };
    const g = await c.gateOf(db, input);
    await c.record(db, run.id, { at: c.now(), turn: n, result: g });
    if (g.pass) {
      const end = kind.end(task, report);
      return end.end === "outcome" && end.outcome === "pushed" ? { ...end, pushedHead: g.head } : end;
    }
    if (g.infra) return { end: "infra", layer: g.infra.layer, error: g.infra.error };
    const why = g.problems.map((p) => `${p.path ? `${p.path}: ` : ""}${p.detail}`).join("; ");
    if (g.step === "lease" || g.step === "push") return failed(`the gate refused the push at ${g.step}: ${why}`);
    if (refusals >= GATE_REFUSALS_MAX) {
      const prot = g.problems.find((p) => p.code === "protected-path");
      return failed(`the gate refused the change ${refusals + 1} times: ${why}`, prot ? { rule: "protected-file", detail: prot.path ?? prot.detail } : undefined);
    }
    refusals++;
    prompt = refusalMessage(g.problems);
  }
}

/** A harness kind: the seed commit (a clean merge the kind made) is the change; it goes through the gate with no model turn. */
async function harnessRun(db: Db, task: Task, run: TaskRun, kind: KindModule, seed: Seed & { ref: string }, gateOf: TurnsCtx["gateOf"], record: TurnsCtx["record"], now: () => string): Promise<RunEnd> {
  const base = task.headAtStart;
  if (!base) return failed(`task ${task.id} (${task.kind}) has no head to work from`);
  if (seed.ref === base) return kind.end(task, { outcome: "nothing-to-do", summary: "The head already holds the change." });
  const g = new Git(exec, fixupDir(), task.item.repo);
  await g.init();
  const diff = (await g.git(["diff", "--binary", "--no-renames", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", base, seed.ref])).stdout;
  const input: GateInput = { task, repo: task.item.repo, base, commit: seed.ref, diff: splitDiff(diff), scopeSentence: kind.scopeSentence(task) ?? "" };
  const r = await gateOf(db, input);
  await record(db, run.id, { at: now(), turn: 0, result: r });
  if (r.pass) {
    const end = kind.end(task, { outcome: "pushed", summary: `Merged the default branch at ${seed.ref.slice(0, 8)}.` });
    return end.end === "outcome" && end.outcome === "pushed" ? { ...end, pushedHead: r.head } : end;
  }
  if (r.infra) return { end: "infra", layer: r.infra.layer, error: r.infra.error };
  return failed(`the gate refused the push at ${r.step}: ${r.problems.map((p) => p.detail).join("; ")}`);
}

// ---- the real turn ----------------------------------------------------------------------------------------------------

/** The registered prompt an item session's calls run with: its id, version, model, effort and system text. */
export type SessionPrompt = { id: string; version: string; model: string; effort: "low" | "medium" | "high" | "xhigh" | "max"; system: string };
/** Seconds one turn may run, and the harness turns it may take. */
export const TURN_CALL = { timeoutSeconds: 3600, maxTurns: 200 };
/** The most a turn waits in the call queue for its Task Runner. */
export const TURN_QUEUE_WAIT_MS = 30 * 60_000;
/** The workspace tools a read-only session may call: everything but edit and write (the shell builds and tests). */
const READ_ONLY_TOOLS = ["shell", "shell_status", "shell_kill", "read", "glob", "grep", "app_start", "app_stop", "screenshot", "fetch_dependencies"] as const;

/** Reads a reply as the report: one JSON object with a known outcome and a summary. */
export function parseReport(text: string): { report: SessionReport } | { error: string } {
  const v = wholeReplyJson(text) as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "the reply holds no single JSON object" };
  if (!(OUTCOMES as readonly unknown[]).includes(v.outcome)) return { error: `outcome ${JSON.stringify(v.outcome)} is not one of ${OUTCOMES.join(", ")}` };
  if (typeof v.summary !== "string" || !v.summary.trim()) return { error: "the report has no summary" };
  return { report: v as unknown as SessionReport };
}

/** The item session's registered prompt; registering it is a contract request (contract-requests.md, T1.5). */
export async function itemSessionPrompt(): Promise<SessionPrompt> {
  return notBuilt("the item.session prompt");
}

/**
 * The real runner seam: one call in the session's workspace on the run's Task Runner (bound to its login; a person's own do task
 * runs in their own lane, outside the runner's limit), continuing `resume` when given. A follow-up whose harness session its
 * helper no longer holds is sent once as a fresh call. A runner that takes no call, or a call that fails, is infra.
 */
async function turnCall(db: Db, p: SessionPrompt, o: TurnRequest): Promise<TurnReply> {
  const login = o.run.runner?.login;
  if (!login) throw new InfraError("runner", `run ${o.run.id} has no Task Runner`);
  const own = o.task.kind === "do" && o.task.requestedBy?.login === login;
  const tier: Tier = tierOfModel(p.model);
  const queue = async (parent: string | null): Promise<number> => await queueWorkspaceCall(db, {
    workspaceId: Number(o.workspace.id), promptId: p.id, promptVersion: p.version, model: p.model, tier, effort: p.effort, stdin: o.prompt, system: p.system,
    timeoutSeconds: TURN_CALL.timeoutSeconds, maxTurns: TURN_CALL.maxTurns, items: [{ repo: o.task.item.repo, number: o.task.item.number }],
    servers: [ITEM_SERVER], keepSession: true, forLogin: login, boundSlot: !own, maxAttempts: 2,
    ...(parent !== null && { parentId: Number(parent) }), ...(o.readOnly && { tools: READ_ONLY_TOOLS }),
  });
  let id: number, out: CallOutcome;
  try {
    id = await queue(o.resume);
    out = await awaitCall(db, id, { log: () => {}, maxWaitMs: TURN_QUEUE_WAIT_MS });
    if (out.state === "unclaimed" && o.resume !== null) {
      id = await queue(null);
      out = await awaitCall(db, id, { log: () => {}, maxWaitMs: TURN_QUEUE_WAIT_MS });
    }
  } catch (e) {
    if (e instanceof NoTakerError || e instanceof WaitLimitError) throw new InfraError("runner", (e as Error).message, { cause: e });
    throw e;
  }
  await finishCallRun(db, out);
  if (out.state === "unclaimed") throw new InfraError("runner", `call ${id} was not taken by the session's Task Runner`);
  if (out.state === "failed") throw new InfraError("call", `call ${id} failed: ${out.error.slice(0, 300)}`);
  const parsed = parseReport(out.text);
  return { callId: String(id), cost: out.costUsd ?? 0, ...("report" in parsed ? { report: parsed.report } : { report: null, error: parsed.error }) };
}

export const sessionDeps: SessionDeps = { turn: async (o) => await turnCall(o.db, await itemSessionPrompt(), o) };
