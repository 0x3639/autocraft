// Task Runner routing for core tasks (design 3.1, "Where the model runs"), in one place: `runnerRoute` says what a queued
// task of an item waits for (the facts), `pickRunner` picks the login a run is bound to (the claim). A person's own `do`
// task goes to their own runner, outside its calls-at-once limit; any other task a person asked for to their runner first;
// then to the approver's or starter's runner, then to a runner whose user opted in for the repo and the task, never one
// that did not opt in. A runner takes a task only while it has room under its user's calls-at-once limit, and not while its
// harness login has too little room for a task's call before its refresh (RunnerRow.loginRenewsAt, src/remote/calls.ts
// noteLoginRoom): the task then goes to another runner its route allows, or waits for the renewal. Claude Code refreshes a login
// only in its last minutes, so a person with one runner waits that long before each refresh (a known limit; a setup-token has none).
import type { Db } from "../db/index.ts";
import { AUTO_RULE, type ItemRow, type RunnerFacts } from "../item/contract.ts";
import type { Task, TaskKind } from "../task/contract.ts";
import { loadPermissionDenials } from "../data/access/index.ts";
import { loadRunnerSnapshot, STATUS_FRESH_MS, type UserSettings } from "../data/runners/index.ts";
import type { RunnerSnapshot } from "../data/runners/types.ts";
import { liveRuns } from "../data/task/index.ts";
import { canWriteOf, freshReady, settingsOf } from "../remote/view.ts";
import { fixRedMainCovers } from "../remote/fix-red-main.ts";
import { skipsIn } from "../remote/my-tasks.ts";

/** The Task Runner task choice (src/remote/my-tasks.ts, the `core` stage "Item work") every model kind of a core task falls under. */
const TASK_CHOICE = "core";

const lower = (s: string) => s.toLowerCase();

/** The person whose runner a task of the row goes to first: the approver, else the starter; never the automatic rule. */
const firstLogin = (row: ItemRow): string | null => [row.approved?.login, row.started?.login].find((l): l is string => !!l && l !== AUTO_RULE) ?? null;

/**
 * Whether a user's Task Runner settings let their runners take the repo's `kind` tasks that nobody asked them for. A
 * red-main PR's ci-fix also passes the Fix red main opt-in, Manual only or not (owner, 11-28).
 */
function takesUnasked(st: UserSettings, repo: string, kind: TaskKind, redMain: boolean): boolean {
  if (redMain && kind === "ci-fix" && st.fixRedMain && fixRedMainCovers(st, [repo])) return true;
  return !st.manualOnly && (st.repos.length === 0 || st.repos.includes(repo)) && !skipsIn(st.skipTasks).has(TASK_CHOICE);
}

/** Whether a runner's claims leave a task's call for its login's renewal (RunnerRow.loginRenewsAt). */
const renewing = (r: RunnerSnapshot["runners"][number], now: number): boolean => (r.loginRenewsAt ?? 0) > now;

/** A fresh, ready runner that may take a task's call now: not waiting for its login's renewal. */
const takesTasks = (s: RunnerSnapshot, r: RunnerSnapshot["runners"][number], now: number): boolean => freshReady(s, r, now) && !renewing(r, now);

/** A runner of the login that may take a task's call now (takesTasks), which may write to the repo. */
function readyFor(s: RunnerSnapshot, login: string, repo: string, now: number): boolean {
  return s.runners.some((r) => lower(r.login) === lower(login) && takesTasks(s, r, now)) && canWriteOf(s)(login, repo);
}

// ---- what an item waits for (the facts) -------------------------------------------------------------------------------------

/** Whether one person's own runner can take a task of the repo now, and why not. */
export function ownRunner(s: RunnerSnapshot, login: string, repo: string, now: number): RunnerFacts {
  if (readyFor(s, login, repo, now)) return { first: login, ready: true };
  const mine = s.runners.filter((r) => lower(r.login) === lower(login));
  const fresh = mine.filter((r) => r.reportedAt !== null && r.reportedAt >= now - STATUS_FRESH_MS);
  if (fresh.length) {
    // Busy only when a runner is ready, not waiting for its login's renewal, and its slots are full; otherwise the reason it reports.
    const ready = fresh.filter((r) => r.readiness === "ready");
    const why = ready.some((r) => !renewing(r, now)) ? "busy" : ready.length || fresh.some((r) => r.readiness === "login-refresh") ? "login-refresh" : fresh.some((r) => r.readiness === "quota-held") ? "quota-held" : "not-ready";
    return { first: login, ready: false, why };
  }
  const seen = mine.flatMap((r) => (r.reportedAt ? [r.reportedAt] : []));
  return { first: login, ready: false, why: "offline", ...(seen.length && { offlineSince: new Date(Math.max(...seen)).toISOString() }) };
}

/**
 * Whether some Task Runner, online or not, has opted in for the repo's `kind` tasks: the condition of the automatic merge
 * rule (design 2.4), whose work goes only to opted-in runners.
 */
export function optedInFor(s: RunnerSnapshot, repo: string, kind: TaskKind): boolean {
  const canWrite = canWriteOf(s);
  return s.runners.some((r) => canWrite(r.login, repo) && takesUnasked(settingsOf(s, r.login), repo, kind, false));
}

/** The route of one model kind of an item: the approver's or starter's runner first, then the opted-in runners. */
export function runnerRoute(s: RunnerSnapshot, o: { row: ItemRow; repo: string; kind: TaskKind; redMain: boolean; now: number }): RunnerFacts {
  const first = firstLogin(o.row);
  const own = first ? ownRunner(s, first, o.repo, o.now) : null;
  if (own?.ready) return own;
  const canWrite = canWriteOf(s);
  const fresh = s.runners.filter((r) => freshReady(s, r, o.now) && canWrite(r.login, o.repo));
  const opted = fresh.filter((r) => takesUnasked(settingsOf(s, r.login), o.repo, o.kind, o.redMain));
  if (opted.some((r) => !renewing(r, o.now))) return { first, ready: true };
  if (own) return own;
  if (opted.length) return { first: null, ready: false, why: "login-refresh" };
  return { first: null, ready: false, why: fresh.some((r) => settingsOf(s, r.login).manualOnly) ? "manual-only" : "not-opted-in" };
}

// ---- which runner claims a run ------------------------------------------------------------------------------------------------

/** What the claim reads once per task step: the runners and the runs each login holds now. */
export type RouteView = { snapshot: RunnerSnapshot; held: Map<string, number>; now: number };

export async function loadRouteView(db: Db, nowMs: number): Promise<RouteView> {
  const [snapshot, runs] = await Promise.all([
    loadRunnerSnapshot(db, nowMs, { started: async () => ({ live: [], prs: [] }), denials: loadPermissionDenials }),
    liveRuns(db),
  ]);
  const held = new Map<string, number>();
  // A person's own do task counts here too: it runs outside their limit, so this only makes the limit a little tighter.
  for (const r of runs) if (r.runner) held.set(lower(r.runner.login), (held.get(lower(r.runner.login)) ?? 0) + 1);
  return { snapshot, held, now: nowMs };
}

/** Calls the login may run at once: its setting, else the slots its fresh runners report, else one. */
function room(v: RouteView, login: string): number {
  const limit = settingsOf(v.snapshot, login).maxCalls
    ?? v.snapshot.runners.filter((r) => lower(r.login) === lower(login) && freshReady(v.snapshot, r, v.now)).reduce((n, r) => n + (r.slots ?? 0), 0);
  return Math.max(limit || 1, 1) - (v.held.get(lower(login)) ?? 0);
}

/**
 * The login whose runner claims the task now; null when no runner may take it now (the item keeps its runner wait). Counts
 * the claim in `v.held`, so one step does not over-fill a runner. A person's own do task (`ownLane`) takes no room.
 */
export function pickRunner(v: RouteView, task: Task, row: ItemRow, o: { redMain: boolean }): { login: string; ownLane: boolean } | null {
  const repo = task.item.repo;
  const ready = (login: string) => readyFor(v.snapshot, login, repo, v.now);
  const own = task.requestedBy && task.requestedBy.login !== AUTO_RULE ? task.requestedBy.login : null;
  if (own && task.kind === "do") return ready(own) ? { login: own, ownLane: true } : null;
  const take = (login: string) => {
    v.held.set(lower(login), (v.held.get(lower(login)) ?? 0) + 1);
    return { login, ownLane: false };
  };
  // What a person asked for runs on their own runner first: their request is their permission (owner, 11-24).
  if (own && ready(own) && room(v, own) > 0) return take(own);
  const first = firstLogin(row);
  if (first && ready(first) && room(v, first) > 0) return take(first);
  const logins = [...new Set(v.snapshot.runners.filter((r) => takesTasks(v.snapshot, r, v.now)).map((r) => r.login))].sort();
  const takers = logins.filter((login) => canWriteOf(v.snapshot)(login, repo) && room(v, login) > 0
    && takesUnasked(settingsOf(v.snapshot, login), repo, task.kind, o.redMain));
  // The runner with the most room first, so the work spreads.
  takers.sort((a, b) => room(v, b) - room(v, a) || a.localeCompare(b));
  return takers[0] ? take(takers[0]) : null;
}
