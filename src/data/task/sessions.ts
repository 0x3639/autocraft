// Reads and writes of item_sessions (design 8.1; takes over fix_sessions). T1.5.
import type { Db } from "../../db/index.ts";
import type { ItemKey } from "../../item/contract.ts";
import type { ItemSession, SessionForm } from "../../task/contract.ts";
import { notBuilt } from "../../item/not-built.ts";

export async function liveSession(db: Db, item: ItemKey, form: SessionForm): Promise<ItemSession | null> {
  return notBuilt("liveSession");
}

/** Inserts a live session; the unique index refuses a second live pushing session for the item. */
export async function insertSession(db: Db, s: Omit<ItemSession, "id" | "state" | "turns" | "cost" | "endedAt">): Promise<ItemSession> {
  return notBuilt("insertSession");
}

export async function updateSession(db: Db, id: number, patch: { workspaceId?: string | null; head?: string | null; lastCallId?: string | null; addTurns?: number; addCost?: number }): Promise<void> {
  return notBuilt("updateSession");
}

export async function endSessionRow(db: Db, id: number, at: string): Promise<boolean> {
  return notBuilt("endSessionRow");
}

export async function sessionsOf(db: Db, item: ItemKey): Promise<ItemSession[]> {
  return notBuilt("sessionsOf");
}
