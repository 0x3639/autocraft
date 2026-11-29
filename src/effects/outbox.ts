// The outbox worker (design 3.6): sends due effects through src/github/write.ts, idempotently, retried by the infra rule. T1.7.
import type { Db } from "../db/index.ts";
import { dueEffects, insertEffects, recordEffectFailed, settleEffect } from "../data/effects/index.ts";
import { EFFECT_BACKOFF_MS, type Effect, type EffectKind, type EffectOutcome, type EffectRow } from "./contract.ts";
import { infraLayerOf } from "./infra.ts";

export type EffectSender = (db: Db, row: EffectRow) => Promise<EffectOutcome>;

/** Adds effects to the outbox (inside the reducer's transaction); an effect whose key is there already is not added again. */
export async function enqueue(db: Db, effects: Effect[], at: string): Promise<number[]> {
  return insertEffects(db, effects, at);
}

/** Sends the due effects. A failure past the last retry is an `effect-failed` history line; it never changes the item's state. */
export async function runOutbox(db: Db, now: string, o?: { limit?: number; send?: EffectSender }): Promise<{ sent: number; failed: number; retried: number }> {
  const send = o?.send ?? sendEffect;
  const out = { sent: 0, failed: 0, retried: 0 };
  for (const row of await dueEffects(db, now, o?.limit ?? 50)) {
    let outcome: EffectOutcome;
    try {
      outcome = await send(db, row);
    } catch (e) {
      // A layer's error is worth retrying; anything else is the write's own refusal.
      outcome = { ok: false, error: e instanceof Error ? e.message : String(e), retry: infraLayerOf(e) !== null };
    }
    if (outcome.ok) {
      if (await settleEffect(db, row.id, { state: "done", tries: row.tries, doneAt: now, result: outcome.result ?? null })) out.sent++;
      continue;
    }
    const tries = row.tries + 1;
    if (outcome.retry && tries <= EFFECT_BACKOFF_MS.length) {
      const nextAt = new Date(Date.parse(now) + EFFECT_BACKOFF_MS[tries - 1]).toISOString();
      if (await settleEffect(db, row.id, { state: "pending", tries, nextAt, error: outcome.error })) out.retried++;
    } else if (await settleEffect(db, row.id, { state: "failed", tries, doneAt: now, error: outcome.error })) {
      await recordEffectFailed(db, row, outcome.error, now);
      out.failed++;
    }
  }
  return out;
}

/**
 * What the one sender calls for each effect kind: the wiring to src/github/write.ts (its grants, queriers and the person it
 * runs as) is installed once at start-up by the code that owns those. A kind with no writer is a failure that no retry helps.
 */
export type EffectWriters = { [K in EffectKind]?: (db: Db, effect: Extract<Effect, { kind: K }>, row: EffectRow) => Promise<unknown> };

let writers: EffectWriters = {};
export function installEffectWriters(w: EffectWriters): void {
  writers = w;
}

/** The one sender: each effect kind through its writer, as the person it runs as. */
export const sendEffect: EffectSender = async (db, row) => {
  const write = writers[row.effect.kind] as ((db: Db, e: Effect, row: EffectRow) => Promise<unknown>) | undefined;
  if (!write) return { ok: false, error: `no writer for ${row.effect.kind}`, retry: false };
  return { ok: true, result: (await write(db, row.effect, row)) ?? null };
};
