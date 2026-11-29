// Commands to intent (design 7.1): a command sets intent on the item row, queues a task, or both. T1.8.
import type { By, ItemRow, LiveTasks, Question } from "../item/contract.ts";
import type { Effect } from "../effects/contract.ts";
import type { TaskSpec } from "../task/contract.ts";
import type { Command } from "./contract.ts";
import { notBuilt } from "../item/not-built.ts";

export type Applied = {
  /** The row with the intent set; a pushing request behind a live pushing task is appended to `row.requests`. */
  row: ItemRow;
  /** Tasks to insert now (do, ask, autorepin): read-only ones always; a pushing one only when no pushing task stays live. */
  tasks: TaskSpec[];
  effects: Effect[];
  /** `all`: every live task and request (hold, backlog, close). Else the queued tasks next() started that a person's pushing task replaces. */
  cancel: "all" | number[];
  /**
   * A person's pushing task that waits behind the live pushing task (running, or queued by a person): that task's id. The
   * confirmation line says it runs after it.
   */
  queuedBehind: number | null;
  /** The one-line confirmation, the same on every surface. */
  line: string;
};

/**
 * Applies one person's commands to the row; an answer's commands run against the open question. A pushing task (`do` push
 * form, `autorepin`) meets `live.pushing` by the rule of TaskSpec.pushes. Pure.
 */
export function applyCommands(row: ItemRow, commands: Command[], by: By, o: { question: Question | null; head: string | null; live: LiveTasks }): Applied {
  return notBuilt("applyCommands");
}

/** Whether the commands may be applied to this item at all (a merge on an issue, implement on a PR). Pure. */
export function applicable(row: ItemRow, commands: Command[]): { ok: true } | { ok: false; line: string } {
  return notBuilt("applicable");
}
