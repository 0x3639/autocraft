// The one state line (design 5.1, 8.3), for every state, wait kind and question kind, through i18n. Each names what ends it. T1.9.
import type { ItemRow, Question, Wait } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import { notBuilt } from "./not-built.ts";

export function stateLine(row: ItemRow, o: { question: Question | null; task: Task | null; runner: string | null; locale?: string }): string {
  return notBuilt("stateLine");
}

/** "Waiting for mira's Task Runner (offline since 11-23 14:02)". */
export function waitLine(wait: Wait, locale?: string): string {
  return notBuilt("waitLine");
}

export function questionLine(question: Question, locale?: string): string {
  return notBuilt("questionLine");
}

/** Whether a wait is past its bound (WAIT_TABLE.delayedAfter). */
export function delayed(wait: Wait, now: string, ciMedianMs: number | null): boolean {
  return notBuilt("delayed");
}
