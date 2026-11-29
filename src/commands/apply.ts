// Commands to intent (design 7.1): a command sets intent on the item row, queues a task, or both. T1.8.
import type { By, ItemRow, Question } from "../item/contract.ts";
import type { Effect } from "../effects/contract.ts";
import type { TaskSpec } from "../task/contract.ts";
import type { Command } from "./contract.ts";
import { notBuilt } from "../item/not-built.ts";

export type Applied = {
  row: ItemRow;
  /** Tasks a command queues (do, ask, autorepin). */
  tasks: TaskSpec[];
  effects: Effect[];
  /** Live work to cancel (hold, backlog, close). */
  cancel: boolean;
  /** The one-line confirmation, the same on every surface. */
  line: string;
};

/** Applies one person's commands to the row; an answer's commands run against the open question. Pure. */
export function applyCommands(row: ItemRow, commands: Command[], by: By, o: { question: Question | null; head: string | null }): Applied {
  return notBuilt("applyCommands");
}

/** Whether the commands may be applied to this item at all (a merge on an issue, implement on a PR). Pure. */
export function applicable(row: ItemRow, commands: Command[]): { ok: true } | { ok: false; line: string } {
  return notBuilt("applicable");
}
