// view(item): everything a surface shows (design 8.3). Status comment, Discord, MCP get_item and the dashboard render it. T1.9.
import type { Db } from "../db/index.ts";
import type { EventLine, ItemKey, ItemRow, Question, View, ViewLabel } from "./contract.ts";
import { itemId } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import { ciMedianMsOf, issueOfPr, loadItemRow, loadItemRows, openQuestion, eventLines } from "../data/item/index.ts";
import { liveTasks, runsOf } from "../data/task/index.ts";
import { loadWorkspaces } from "../data/build/index.ts";
import { loadCalls, loadQueue } from "../data/runners/index.ts";
import { queueViewIn } from "../remote/queue-view.ts";
import { loadView } from "../remote/view.ts";
import { t } from "../i18n/index.ts";
import { queueOf } from "../merge/adapter.ts";
import { commandsText, delayed, stateLine } from "./line.ts";

/** The task a row shows: a running one first, the pushing one before read-only ones, else the oldest queued. */
function shownTask(tasks: Task[]): Task | null {
  const rank = (t: Task) => (t.state === "running" ? 0 : 2) + (t.pushes ? 0 : 1);
  return [...tasks].sort((a, b) => rank(a) - rank(b) || a.id - b.id)[0] ?? null;
}

async function runnerOf(db: Db, task: Task | null): Promise<string | null> {
  if (!task || task.state !== "running") return null;
  const runs = await runsOf(db, task.id);
  return runs.find((r) => r.endedAt === null)?.runner?.login ?? null;
}

/**
 * Why the running task's call waits, while its run's workspace is bound to a call no Task Runner took yet (a claimed task whose
 * turn waits in the model queue, as for a runner's login renewal): the model queue's own reason (queue-view.ts whyWaiting). Null
 * when the task runs no queued call.
 */
async function heldCallOf(db: Db, row: ItemRow, task: Task | null): Promise<string | null> {
  if (!task || task.state !== "running") return null;
  const run = (await runsOf(db, task.id)).find((r) => r.endedAt === null);
  if (!run?.workspaceId) return null;
  const ws = (await loadWorkspaces(db, { ids: [Number(run.workspaceId)] })).get(Number(run.workspaceId));
  const callId = ws?.remote_call_id == null ? null : Number(ws.remote_call_id);
  if (callId === null || (await loadCalls(db, [callId])).get(callId)?.state !== "queued") return null;
  const nowMs = Date.now();
  const [v, queue] = await db.together(() => Promise.all([loadView(db, nowMs), loadQueue(db, nowMs)]));
  const why = queueViewIn(v, queue, true, { about: new Set([`${row.item.repo}#${row.item.number}`]) }).calls.find((c) => c.id === callId)?.why.text;
  return why ?? (run.runner ? t("Waiting for {login}'s Task Runner to take the call", { login: run.runner.login }) : t("Waiting for a Task Runner to take the call"));
}

async function queueFor(db: Db, row: ItemRow): Promise<View["queue"]> {
  if (!row.mergeQueued) return null;
  const queue = await queueOf(db, row.item.repo);
  const at = queue.entries.findIndex((e) => itemId(e.item) === itemId(row.item));
  if (at < 0) return null;
  const batch = row.wait?.kind === "ci" ? (row.wait.detail.batch ?? null) : null;
  return { place: at + 1, of: queue.entries.length, batch };
}

async function assemble(db: Db, row: ItemRow, o: { ciMedianMs?: number | null; now?: string }): Promise<View> {
  const [question, tasks, history, queue] = await Promise.all([openQuestion(db, row.item), liveTasks(db, row.item), eventLines(db, row.item), queueFor(db, row)]);
  const task = shownTask(tasks);
  const ciMedianMs = o.ciMedianMs !== undefined ? o.ciMedianMs : row.state === "waiting" && row.wait?.kind === "ci" ? await ciMedianMsOf(db, row.item.repo) : null;
  return viewOf({
    row,
    question,
    task,
    runner: await runnerOf(db, task),
    held: await heldCallOf(db, row, task),
    queue,
    link: row.kind === "issue" ? (row.prNumber !== null ? { repo: row.item.repo, number: row.prNumber } : null) : await issueOfPr(db, row.item),
    history,
    now: o.now ?? new Date().toISOString(),
    ciMedianMs,
  });
}

export async function view(db: Db, item: ItemKey, o: { ciMedianMs?: number | null; now?: string } = {}): Promise<View | null> {
  const row = await loadItemRow(db, item);
  return row ? assemble(db, row, o) : null;
}

export async function views(db: Db, items: ItemKey[], o: { ciMedianMs?: number | null; now?: string } = {}): Promise<Map<string, View>> {
  const rows = await loadItemRows(db, items);
  const out = new Map<string, View>();
  for (const [id, row] of rows) out.set(id, await assemble(db, row, o));
  return out;
}

/** The view from loaded rows. Pure. */
export function viewOf(o: { row: ItemRow; question: Question | null; task: Task | null; runner: string | null; held?: string | null; queue: View["queue"]; link: View["link"]; history: EventLine[]; now: string; ciMedianMs: number | null }): View {
  const { row, question, task } = o;
  const history = [...o.history].sort((a, b) => a.id - b.id);
  const answered = [...history].reverse().find((h) => h.kind === "answer");
  const yes = question?.recommendation ?? [];
  return {
    item: row.item,
    kind: row.kind,
    state: row.state,
    label: labelOf(row),
    line: stateLine(row, { question, task, runner: o.runner, held: o.held ?? null }),
    delayed: row.state === "waiting" && row.wait ? delayed(row.wait, o.now, o.ciMedianMs) : false,
    goal: row.goal,
    fullReview: row.fullReview,
    weight: row.weight,
    people: {
      startedBy: row.started?.login ?? null,
      approvedBy: row.approved?.login ?? null,
      heldBy: row.parked?.kind === "hold" ? row.parked.by : null,
      answeredBy: answered?.actor ?? null,
    },
    question: question ? { id: question.id, kind: question.kind, text: question.text, yesRuns: yes, yesLine: commandsText(yes), options: question.options } : null,
    parts: row.parts,
    task: task ? { id: task.id, kind: task.kind, scope: task.scope, runner: o.runner, since: task.createdAt } : null,
    queue: o.queue,
    link: o.link,
    history: history.map((h) => ({ at: h.at, kind: h.kind, actor: h.actor, line: h.line })),
  };
}

export function labelOf(row: ItemRow): ViewLabel {
  switch (row.state) {
    case "idle": return row.goal === null ? "Not started" : "Waiting";
    case "working": return "Working";
    case "waiting": return row.wait?.kind === "author" ? "Waiting for author" : "Waiting";
    case "asking": return "Needs answer";
    case "parked": return row.parked?.kind === "backlog" ? "Backlog" : "On hold";
    case "merged": return "Merged";
    case "closed": return "Closed";
  }
}
