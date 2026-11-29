// The outbox worker (design 3.6): sends due effects through src/github/write.ts, idempotently, retried by the infra rule. T1.7.
import type { Db } from "../db/index.ts";
import type { Effect, EffectOutcome, EffectRow } from "./contract.ts";
import { notBuilt } from "../item/not-built.ts";

export type EffectSender = (db: Db, row: EffectRow) => Promise<EffectOutcome>;

/** Adds effects to the outbox (inside the reducer's transaction); an effect whose key is there already is not added again. */
export async function enqueue(db: Db, effects: Effect[], at: string): Promise<number[]> {
  return notBuilt("enqueue");
}

/** Sends the due effects. A failure past the last retry is an `effect-failed` history line; it never changes the item's state. */
export async function runOutbox(db: Db, now: string, o?: { limit?: number; send?: EffectSender }): Promise<{ sent: number; failed: number; retried: number }> {
  return notBuilt("runOutbox");
}

/** The one sender: each effect kind through src/github/write.ts, as the person it runs as. */
export const sendEffect: EffectSender = async (db, row) => notBuilt("sendEffect");
