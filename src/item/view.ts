// view(item): everything a surface shows (design 8.3). Status comment, Discord, MCP get_item and the dashboard render it. T1.9.
import type { Db } from "../db/index.ts";
import type { EventLine, ItemKey, ItemRow, Question, View, ViewLabel } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import { notBuilt } from "./not-built.ts";

export async function view(db: Db, item: ItemKey): Promise<View | null> {
  return notBuilt("view");
}

export async function views(db: Db, items: ItemKey[]): Promise<Map<string, View>> {
  return notBuilt("views");
}

/** The view from loaded rows. Pure. */
export function viewOf(o: { row: ItemRow; question: Question | null; task: Task | null; runner: string | null; queue: View["queue"]; link: View["link"]; history: EventLine[]; now: string; ciMedianMs: number | null }): View {
  return notBuilt("viewOf");
}

export function labelOf(row: ItemRow): ViewLabel {
  return notBuilt("labelOf");
}
