// Questions (design 6): ask() is the only function that opens one; answers; withdrawal when the cause is gone; the inbox. T1.8.
import type { Db } from "../db/index.ts";
import type { Ask, By, ItemKey, Question } from "./contract.ts";
import type { Command } from "../commands/contract.ts";
import { notBuilt } from "./not-built.ts";

/** Opens the item's one question (inside the reducer's transaction). */
export async function ask(db: Db, item: ItemKey, a: Ask, at: string): Promise<Question> {
  return notBuilt("ask");
}

/** Records an answer; a second answer to an answered question is refused (null). */
export async function answer(db: Db, questionId: number, by: By, text: string, commands: Command[]): Promise<Question | null> {
  return notBuilt("answer");
}

/** Withdraws an open question whose cause no longer holds. */
export async function withdraw(db: Db, question: Question, why: string, at: string): Promise<void> {
  return notBuilt("withdraw");
}

/** The open questions in one person's inbox: they started, approved or wrote in the item's conversation. */
export async function inbox(db: Db, login: string): Promise<Question[]> {
  return notBuilt("inbox");
}

/** Who a new question goes to: the starter, the approver and the item's chat participants. */
export async function inboxOf(db: Db, item: ItemKey): Promise<string[]> {
  return notBuilt("inboxOf");
}
