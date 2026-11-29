// Which Task Runner claims a queued core task (design 3.1, "Where the model runs"): a person's own `do` task goes to their
// own runner, outside its calls-at-once limit; any other task a person asked for to their runner first; then to the
// approver's or starter's runner, then to a runner whose user opted in for the repo and the task, never one that did not
// opt in. A runner takes a task only while it
// has room under its user's calls-at-once limit. The same rules as the facts' runner route (src/item/facts.ts runnerRoute),
// which says what the item waits for; this picks the login the run is bound to.
import type { Db } from "../db/index.ts";
import { AUTO_RULE, type ItemRow } from "../item/contract.ts";
import type { Task, TaskKind } from "../task/contract.ts";
import { loadPermissionDenials } from "../data/access/index.ts";
import { loadRunnerSnapshot } from "../data/runners/index.ts";
import type { RunnerSnapshot } from "../data/runners/types.ts";
import { liveRuns } from "../data/task/index.ts";
import { canWriteOf, freshReady, settingsOf } from "../remote/view.ts";
import { fixRedMainCovers } from "../remote/fix-red-main.ts";

/** The Task Runner task choice (src/remote/my-tasks.ts) each model kind falls under, for a runner's unticked tasks. */
const TASK_CHOICE: Partial<Record<TaskKind, string>> = { review: "review", fix: "fixup", "ci-fix": "fixup", conflict: "fixup", implement: "fix" };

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

const lower = (s: string) => s.toLowerCase();

/** The person whose runner a task of the row goes to first: the approver, else the starter; never the automatic rule. */
const firstLogin = (row: ItemRow): string | null => [row.approved?.login, row.started?.login].find((l): l is string => !!l && l !== AUTO_RULE) ?? null;

function ready(v: RouteView, login: string, repo: string): boolean {
  const mine = v.snapshot.runners.filter((r) => lower(r.login) === lower(login));
  return mine.some((r) => freshReady(v.snapshot, r, v.now)) && canWriteOf(v.snapshot)(login, repo);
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
  const own = task.requestedBy && task.requestedBy.login !== AUTO_RULE ? task.requestedBy.login : null;
  if (own && task.kind === "do") return ready(v, own, repo) ? { login: own, ownLane: true } : null;
  const take = (login: string) => {
    v.held.set(lower(login), (v.held.get(lower(login)) ?? 0) + 1);
    return { login, ownLane: false };
  };
  // What a person asked for runs on their own runner first: their request is their permission (owner, 11-24).
  if (own && ready(v, own, repo) && room(v, own) > 0) return take(own);
  const first = firstLogin(row);
  if (first && ready(v, first, repo) && room(v, first) > 0) return take(first);
  const choice = TASK_CHOICE[task.kind];
  const logins = [...new Set(v.snapshot.runners.filter((r) => freshReady(v.snapshot, r, v.now)).map((r) => r.login))].sort();
  const takers = logins.filter((login) => {
    if (!canWriteOf(v.snapshot)(login, repo) || room(v, login) <= 0) return false;
    const st = settingsOf(v.snapshot, login);
    if (o.redMain && task.kind === "ci-fix" && st.fixRedMain && fixRedMainCovers(st, [repo])) return true;
    return !st.manualOnly && (st.repos.length === 0 || st.repos.includes(repo)) && !(choice && st.skipTasks.includes(choice));
  });
  // The runner with the most room first, so the work spreads.
  takers.sort((a, b) => room(v, b) - room(v, a) || a.localeCompare(b));
  return takers[0] ? take(takers[0]) : null;
}
