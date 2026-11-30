// Task Runner routing for core tasks (design 3.1, "Where the model runs"), in one place: `runnerRoute` says what a queued
// task of an item waits for (the facts), `routeTasks` binds queued tasks to logins in claim order (the claim), and
// `giveBackCheck` says when a bound call's runner can no longer take it. A person's own `do` task goes to their own runner,
// outside its calls-at-once limit; any other task a person asked for to their runner first; then to the approver's or
// starter's runner, then to a runner whose user opted in for the repo, the task kind and the item, never one that did not opt
// in. The automatic autorepin of a found link (a `do` next() starts) counts as a fix-up for the opt-in. A login takes a task only through a runner of a maintainer or operator that reports ready, is claiming (a live lease or
// a recent empty claim), offers the models the task needs and whose harness login is not about to refresh; and only while
// its free slots, less every lease it holds and the tasks bound to it that have no lease yet, leave room.
import type { Db } from "../db/index.ts";
import { AUTO_RULE, type ItemRow, type RunnerFacts, type RunnerWhy } from "../item/contract.ts";
import { pushesOf, type Task, type TaskKind, type TaskScope } from "../task/contract.ts";
import { taskPromptId } from "../task/kinds/prompt-text.ts";
import { loadPermissionDenials } from "../data/access/index.ts";
import { loadRunnerSnapshot, STATUS_FRESH_MS, type UserSettings } from "../data/runners/index.ts";
import type { RunnerRow, RunnerSnapshot } from "../data/runners/types.ts";
import { liveRuns } from "../data/task/index.ts";
import { ensurePrompts } from "../data/prompts/index.ts";
import { claudePromptOf } from "../prompts/index.ts";
import { acceptedModels, tierOfModel } from "../remote/mode.ts";
import type { Tier } from "../remote/protocol.ts";
import { callsLeftOf, canWriteOf, freeSlotsOf, freshReady, isActive, settingsOf, takesCalls, tiersOf } from "../remote/view.ts";
import { fixRedMainCovers } from "../remote/fix-red-main.ts";
import { skipsIn, taskChoiceOf } from "../remote/my-tasks.ts";

const lower = (s: string) => s.toLowerCase();
const person = (login: string | undefined | null): login is string => !!login && login !== AUTO_RULE;

/** The person whose runner a task of the row goes to first: the approver, else the starter; never the automatic rule. */
const firstLogin = (row: ItemRow): string | null => [row.approved?.login, row.started?.login].find(person) ?? null;

/** What the routing reads: the runners, the accepted model families, and the core tasks each login holds that have no lease yet. */
export type RouteView = { snapshot: RunnerSnapshot; accepted: Record<Tier, string[]>; pending: Map<string, number>; now: number };

/**
 * The runners, the accepted models and the tasks bound to each login: a login's live runs, less the calls bound to it that
 * a runner leased (those count among its leases), are runs that will take a slot (a run claimed before its workspace is
 * ready, or a turn queued for its runner). A person's own `do` run counts too, although it runs outside their limit.
 */
export async function loadRouteView(db: Db, nowMs: number): Promise<RouteView> {
  const [snapshot, accepted, runs] = await db.together(() => Promise.all([
    loadRunnerSnapshot(db, nowMs, { started: async () => ({ live: [], prs: [] }), denials: loadPermissionDenials }),
    acceptedModels(db),
    liveRuns(db),
    ensurePrompts(db),
  ]));
  const pending = new Map<string, number>();
  for (const r of runs) if (r.runner) pending.set(lower(r.runner.login), (pending.get(lower(r.runner.login)) ?? 0) + 1);
  for (const [login, n] of pending) pending.set(login, Math.max(0, n - (snapshot.leasedByLogin.get(login)?.bound ?? 0)));
  return { snapshot, accepted, pending, now: nowMs };
}

// ---- what a task needs, and whether a login's runners give it ------------------------------------------------------------------

/** The model tiers a task's calls need on one login: its kind's prompt first, then the gate's push check for a pushing task. */
export function tiersFor(kind: TaskKind, scope: TaskScope | null): Tier[] {
  const id = taskPromptId({ kind, scope });
  if (!id) return [];
  const tiers = new Set<Tier>([tierOfModel(claudePromptOf(id).models[0]!)]);
  if (pushesOf(kind, scope)) tiers.add(tierOfModel(claudePromptOf("task.push-check").models[0]!));
  return [...tiers];
}

type LoginState = { ok: true; room: number } | { ok: false; why: RunnerWhy; offlineSince?: string };

/**
 * Whether the login's runners can take a task needing `tiers` (the first is its turn's) on `repo` now, and the room they have
 * for it; else the first reason in the order a person fixes them: offline, not ready (cooling off, quota-held, its harness
 * login about to refresh, or reporting but not claiming), no model of a needed tier, or every slot taken. Pure.
 */
function loginState(v: RouteView, login: string, repo: string, tiers: readonly Tier[]): LoginState {
  const s = v.snapshot, key = lower(login), now = v.now;
  const mine = s.runners.filter((r) => lower(r.login) === key && takesCalls(r));
  const fresh = mine.filter((r) => r.reportedAt !== null && r.reportedAt >= now - STATUS_FRESH_MS);
  if (!fresh.length) {
    const seen = mine.flatMap((r) => (r.reportedAt ? [r.reportedAt] : []));
    return { ok: false, why: "offline", ...(seen.length && { offlineSince: new Date(Math.max(...seen)).toISOString() }) };
  }
  if (!canWriteOf(s)(login, repo)) return { ok: false, why: "not-ready" };
  const ready = fresh.filter((r) => freshReady(s, r, now));
  if (!ready.length) {
    const why = s.cooled.has(key) ? "not-ready" : fresh.some((r) => r.readiness === "quota-held") ? "quota-held" : fresh.some((r) => r.readiness === "login-refresh") ? "login-refresh" : "not-ready";
    return { ok: false, why };
  }
  // A harness login that renews soon leaves every core turn (an hour's limit) for after its refresh (src/remote/calls.ts LOGIN_CUT_MIN_MS).
  const roomy = ready.filter((r) => (r.loginRenewsAt ?? 0) <= now);
  if (!roomy.length) return { ok: false, why: "login-refresh" };
  const active = roomy.filter((r) => isActive(r, now));
  if (!active.length) return { ok: false, why: "not-ready" };
  const offers = (r: RunnerRow, t: Tier) => tiersOf(r.models, v.accepted).has(t);
  const turn = tiers[0];
  const takers = turn ? active.filter((r) => offers(r, turn)) : active;
  if (!takers.length || tiers.some((t) => !active.some((r) => offers(r, t)))) return { ok: false, why: "no-model" };
  const free = takers.reduce((n, r) => n + freeSlotsOf(r), 0);
  const room = Math.min(free, callsLeftOf(s, login)) - (v.pending.get(key) ?? 0);
  return room > 0 ? { ok: true, room } : { ok: false, why: "busy" };
}

/**
 * Whether a user's Task Runner settings let their runners take the repo's task of `kind` and `scope` on the row that nobody
 * asked them for: My repos, My tasks (taskChoiceOf), the item choice (All; Started: a person started or approved the item;
 * Mine: this user did) and Manual only. Any task on a red-main PR also passes the Fix red main opt-in for the repo, whatever
 * the rest says (owner, 11-28). A null row is automatic work not yet taken up. Pure.
 */
function takesUnasked(st: UserSettings, login: string, o: { repo: string; kind: TaskKind; scope: TaskScope | null; row: ItemRow | null; redMain?: boolean; preset?: "autorepin" }): boolean {
  if ((o.redMain ?? !!o.row?.redMain) && st.fixRedMain && fixRedMainCovers(st, [o.repo])) return true;
  if (st.manualOnly || (st.repos.length > 0 && !st.repos.includes(o.repo))) return false;
  const choice = o.kind === "do" && o.preset === "autorepin" ? taskChoiceOf("fix", null) : taskChoiceOf(o.kind, o.scope);
  if (choice === null || skipsIn(st.skipTasks).has(choice)) return false;
  if (st.taskItems === "all") return true;
  const by = [o.row?.approved?.login, o.row?.started?.login];
  return st.taskItems === "mine" ? by.some((l) => !!l && lower(l) === lower(login)) : by.some(person);
}

/** The logins with a runner of a maintainer or operator, sorted. */
const loginsOf = (s: RunnerSnapshot): string[] => [...new Set(s.runners.filter(takesCalls).map((r) => r.login))].sort();

// ---- what an item waits for (the facts) -------------------------------------------------------------------------------------

/** Whether one person's own runner can take a task of `kind` on the repo now, and why not; their own `do` takes no room. */
export function ownRunner(v: RouteView, login: string, repo: string, kind: TaskKind, scope: TaskScope | null = null): RunnerFacts {
  const st = loginState(v, login, repo, tiersFor(kind, scope));
  if (st.ok || (kind === "do" && st.why === "busy")) return { first: login, ready: true };
  return { first: login, ready: false, why: st.why, ...(st.offlineSince && { offlineSince: st.offlineSince }) };
}

/**
 * Whether the automatic merge rule takes up a PR with this review route (design 2.4, 10.4): an opted-in runner can review it
 * now, or every opted-in runner that could is busy, so the review waits for a slot. Offline, not ready or without the model,
 * the PR stays idle. The reducer's `auto-eligible` and the cut-over's rule check both go by it.
 */
export function ruleTakesUp(r: RunnerFacts | undefined): boolean {
  return r?.ready === true || (r?.first === null && r.why === "busy");
}

/**
 * The route of one model kind of an item: the approver's or starter's runner first, then the opted-in runners. Ready while one
 * of them can take the task now; opted-in runners whose slots are all taken read `busy`. `redMain`: the item is a red-main PR
 * (the row's mark when absent). `preset`: a `do` next() starts (the automatic autorepin). A null row is automatic work not yet
 * taken up.
 */
export function runnerRoute(v: RouteView, o: { row: ItemRow | null; repo: string; kind: TaskKind; scope?: TaskScope | null; redMain?: boolean; preset?: "autorepin" }): RunnerFacts {
  const scope = o.scope ?? null, tiers = tiersFor(o.kind, scope);
  const first = o.row ? firstLogin(o.row) : null;
  const own = first ? ownRunner(v, first, o.repo, o.kind, scope) : null;
  if (own?.ready) return own;
  const opted = loginsOf(v.snapshot).filter((l) => takesUnasked(settingsOf(v.snapshot, l), l, { repo: o.repo, kind: o.kind, scope, row: o.row, redMain: o.redMain, preset: o.preset }));
  const states = opted.map((l) => loginState(v, l, o.repo, tiers));
  if (states.some((x) => x.ok)) return { first, ready: true };
  if (own) return own;
  if (states.some((x) => !x.ok && x.why === "busy")) return { first: null, ready: false, why: "busy" };
  const manual = loginsOf(v.snapshot).some((l) => settingsOf(v.snapshot, l).manualOnly && loginState(v, l, o.repo, tiers).ok);
  return { first: null, ready: false, why: manual ? "manual-only" : "not-opted-in" };
}

// ---- which runner claims a run ------------------------------------------------------------------------------------------------

export type Route = { login: string; ownLane: boolean };

/** Counts a claim on `login`, so one pass does not over-fill its runners. */
const take = (v: RouteView, login: string, ownLane: boolean): Route => {
  if (!ownLane) v.pending.set(lower(login), (v.pending.get(lower(login)) ?? 0) + 1);
  return { login, ownLane };
};

/**
 * The login whose runner claims the task now, among the people it belongs to: its requester's own `do` (their own lane, no
 * room), what a person asked for on their own runner, then the approver's or starter's. Null when none of them can (the task
 * may still go to an opted-in runner). Counts the claim in `v`.
 */
function ownRoute(v: RouteView, task: Task, row: ItemRow): Route | null {
  const repo = task.item.repo, tiers = tiersFor(task.kind, task.scope);
  const asked = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  if (asked && task.kind === "do") {
    const st = loginState(v, asked, repo, tiers);
    return st.ok || st.why === "busy" ? take(v, asked, true) : null;
  }
  // What a person asked for runs on their own runner first: their request is their permission (owner, 11-24).
  for (const login of [asked, firstLogin(row)]) if (login && loginState(v, login, repo, tiers).ok) return take(v, login, false);
  return null;
}

/**
 * An opted-in runner for the task: the login with the most room first, so the work spreads. A person's `do` runs only on their
 * own runner; the automatic autorepin (a `do` nobody asked for) goes to runners opted in to fix-ups. Counts the claim in `v`.
 */
function optedInRoute(v: RouteView, task: Task, row: ItemRow): Route | null {
  const preset = task.kind === "do" && task.requestedBy === null && task.trigger.preset === "autorepin" ? "autorepin" as const : undefined;
  if (task.kind === "do" && !preset) return null;
  const repo = task.item.repo, tiers = tiersFor(task.kind, task.scope);
  let best: { login: string; room: number } | null = null;
  for (const login of loginsOf(v.snapshot)) {
    if (!takesUnasked(settingsOf(v.snapshot, login), login, { repo, kind: task.kind, scope: task.scope, row, preset })) continue;
    const st = loginState(v, login, repo, tiers);
    if (st.ok && (!best || st.room > best.room)) best = { login, room: st.room };
  }
  return best ? take(v, best.login, false) : null;
}

/**
 * Binds queued tasks to logins, in the order given (heaviest item first): first every task that goes to the runner of a
 * person it belongs to, then the rest to opted-in runners, so a maintainer's own work takes their runner's room before work
 * nobody asked them for (owner, 11-24). A task left out keeps its runner wait. Pure; counts the claims in `v`.
 */
export function routeTasks(v: RouteView, tasks: readonly { task: Task; row: ItemRow }[]): Map<number, Route> {
  const out = new Map<number, Route>();
  for (const { task, row } of tasks) {
    const r = ownRoute(v, task, row);
    if (r) out.set(task.id, r);
  }
  for (const { task, row } of tasks) {
    if (out.has(task.id)) continue;
    const r = optedInRoute(v, task, row);
    if (r) out.set(task.id, r);
  }
  return out;
}

// ---- a bound call whose runner went away ---------------------------------------------------------------------------------------

/** How long a bound runner must stay unable to take its queued call before the call is given back. */
export const GIVE_BACK_AFTER_MS = 2 * 60_000;
const GIVE_BACK_CHECK_MS = 15_000;

/**
 * For a turn queued for `login`'s runners: a check that returns why the call goes back (none of the login's runners can take
 * it: offline, not ready, quota-held, its harness login refreshing, not claiming, or without the turn's model) once that has
 * held for GIVE_BACK_AFTER_MS, else null. Busy runners keep the call: a slot frees. Given back, the run ends as infra on the
 * runner layer, and after the retry rule's backoff the task is bound again to whichever runner can take it then.
 */
export function giveBackCheck(db: Db, login: string, repo: string, tier: Tier): (nowMs: number) => Promise<string | null> {
  let since: number | null = null, checked = -Infinity, why: RunnerWhy | null = null;
  return async (nowMs) => {
    if (nowMs - checked >= GIVE_BACK_CHECK_MS) {
      checked = nowMs;
      const [snapshot, accepted] = await db.together(() => Promise.all([loadRunnerSnapshot(db, nowMs), acceptedModels(db)]));
      const st = loginState({ snapshot, accepted, pending: new Map(), now: nowMs }, login, repo, [tier]);
      why = st.ok || st.why === "busy" ? null : st.why;
      if (why === null) since = null;
      else since ??= nowMs;
    }
    return why !== null && since !== null && nowMs - since >= GIVE_BACK_AFTER_MS ? `${login}'s Task Runner can no longer take it (${why})` : null;
  };
}
