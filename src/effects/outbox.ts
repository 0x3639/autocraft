// The outbox worker (design 3.6): sends due effects through src/github/write.ts, idempotently, retried by the infra rule. T1.7.
import type { Db } from "../db/index.ts";
import { claimEffect, dueEffects, hasEarlierPending, insertEffects, recordEffectFailed, settleEffect } from "../data/effects/index.ts";
import { loadItemRow, writeItemRow } from "../data/item/index.ts";
import { setting, SETTINGS } from "../data/control/index.ts";
import { onRegression } from "./followups.ts";
import { EFFECT_BACKOFF_MS, type Effect, type EffectKind, type EffectOutcome, type EffectRow } from "./contract.ts";

export type EffectSender = (db: Db, row: EffectRow) => Promise<EffectOutcome>;

/** Adds effects to the outbox (inside the reducer's transaction); an effect whose key is there already is not added again. */
export async function enqueue(db: Db, effects: Effect[], at: string): Promise<number[]> {
  return insertEffects(db, effects, at);
}

/** How long a claimed effect is left to its worker before another run may send it again. */
export const EFFECT_LEASE_MS = 10 * 60_000;

/** Kinds that must not be sent while an older one of the item is backing off (a stale state line must not overwrite a newer one). */
const ORDERED_KINDS: readonly EffectKind[] = ["status-comment", "comment-edit"];
/** Kinds that no longer make sense once the item is waiting on a person or parked. */
const RUN_KINDS: readonly EffectKind[] = ["approve-runs", "rerun-failed"];

/**
 * Sends the due effects, each claimed first (a lease on next_at) so overlapping runs send a row once. A thrown error is retried
 * on the series; only the writer's explicit `retry: false` is final. A failure past the last retry is an `effect-failed`
 * history line; it never changes the item's state. Does nothing while core_v2 is off.
 */
export async function runOutbox(db: Db, now: string, o?: { limit?: number; send?: EffectSender }): Promise<{ sent: number; failed: number; retried: number }> {
  const out = { sent: 0, failed: 0, retried: 0 };
  if (!SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name))) return out;
  const send = o?.send ?? sendEffect;
  for (const row of await dueEffects(db, now, o?.limit ?? 50)) {
    if (ORDERED_KINDS.includes(row.effect.kind) && (await hasEarlierPending(db, row, now))) continue;
    const leaseUntil = new Date(Date.parse(now) + EFFECT_LEASE_MS).toISOString();
    if (!(await claimEffect(db, row.id, row.nextAt, leaseUntil))) continue;
    if (RUN_KINDS.includes(row.effect.kind)) {
      const it = await loadItemRow(db, row.effect.item);
      if (it && (it.state === "parked" || it.state === "asking")) {
        if (await settleEffect(db, row.id, { state: "done", tries: row.tries, doneAt: now, result: { skipped: `item is ${it.state}` } })) out.sent++;
        continue;
      }
    }
    let outcome: EffectOutcome;
    try {
      outcome = await send(db, row);
    } catch (e) {
      outcome = { ok: false, error: e instanceof Error ? e.message : String(e), retry: true };
    }
    if (outcome.ok) {
      if (await settleEffect(db, row.id, { state: "done", tries: row.tries, doneAt: now, result: outcome.result ?? null })) {
        out.sent++;
        if (row.effect.kind === "open-issue") await afterIssueFiled(db, row.effect, outcome.result, now);
      }
      continue;
    }
    const tries = row.tries + 1;
    if (outcome.retry && tries <= EFFECT_BACKOFF_MS.length) {
      const nextAt = new Date(Date.parse(now) + EFFECT_BACKOFF_MS[tries - 1]).toISOString();
      if (await settleEffect(db, row.id, { state: "pending", tries, nextAt, error: outcome.error })) out.retried++;
    } else {
      const failed = await db.write(async () => {
        if (!(await settleEffect(db, row.id, { state: "failed", tries, doneAt: now, error: outcome.error }))) return false;
        await recordEffectFailed(db, row, outcome.error, now);
        return true;
      });
      if (failed) out.failed++;
    }
  }
  return out;
}

/** A filed follow-up: the part it was filed for records the issue number; a regression starts the automatic fix. Safe to repeat. */
async function afterIssueFiled(db: Db, effect: Extract<Effect, { kind: "open-issue" }>, result: unknown, now: string): Promise<void> {
  const number = (result as { number?: unknown } | null)?.number;
  if (typeof number !== "number") return;
  if (effect.part !== undefined) {
    for (let i = 0; i < 3; i++) {
      const row = await loadItemRow(db, effect.item);
      if (!row || row.parts.every((p) => p.n !== effect.part || p.filedAs === number)) break;
      const next = { ...row, parts: row.parts.map((p) => (p.n === effect.part ? { ...p, filedAs: number } : p)) };
      if (await writeItemRow(db, next, row.version)) break;
    }
  }
  if (effect.regression) await onRegression(db, effect.item, number, now);
}

/**
 * What the one sender calls for each effect kind: the wiring to src/github/write.ts (its grants, queriers and the person it
 * runs as) is installed once at start-up by the code that owns those. A kind with no writer is a failure that no retry helps.
 */
export type EffectWriters = { [K in EffectKind]?: (db: Db, effect: Extract<Effect, { kind: K }>, row: EffectRow) => Promise<unknown> };
/** Per kind: what a write already made for this row (found by its marker on GitHub), or null. A found result settles the row without a second write. */
export type EffectLookups = { [K in EffectKind]?: (db: Db, effect: Extract<Effect, { kind: K }>, row: EffectRow) => Promise<unknown | null> };

/** Whether the writers were installed in this process (the effects step installs the real ones once). */
export const effectWritersInstalled = (): boolean => installed;

let writers: EffectWriters = {};
let lookups: EffectLookups = {};
let installed = false;
export function installEffectWriters(w: EffectWriters, l: EffectLookups = {}): void {
  writers = w;
  lookups = l;
  installed = true;
}

/** Adds writers to the installed ones (a kind installed twice keeps the later one). */
export function addEffectWriters(w: EffectWriters): void {
  writers = { ...writers, ...w };
  installed = true;
}

/** The hidden marker a writer puts in the text it posts (comment, issue, PR) so a resend finds it first. */
export function effectMarker(row: EffectRow): string {
  return `<!-- autocraft-effect:${row.effect.key ?? `id-${row.id}`} -->`;
}

/** Kinds that create something on GitHub; their text carries the marker. */
const MARKED: readonly EffectKind[] = ["comment", "reply", "open-issue", "open-red-main-pr", "ask-author"];

/** The one sender: each effect kind through its writer, as the person it runs as. A missing writer before start-up wiring is retried. */
export const sendEffect: EffectSender = async (db, row) => {
  const kind = row.effect.kind;
  const write = writers[kind] as ((db: Db, e: Effect, row: EffectRow) => Promise<unknown>) | undefined;
  if (!write) return { ok: false, error: installed ? `no writer for ${kind}` : "effect writers are not installed yet", retry: !installed };
  const find = lookups[kind] as ((db: Db, e: Effect, row: EffectRow) => Promise<unknown | null>) | undefined;
  if (find) {
    const found = await find(db, row.effect, row);
    if (found !== null && found !== undefined) return { ok: true, result: found };
  }
  let effect = row.effect;
  if (MARKED.includes(kind) && "body" in effect) effect = { ...effect, body: `${effect.body}\n\n${effectMarker(row)}` } as Effect;
  return { ok: true, result: (await write(db, effect, row)) ?? null };
};
