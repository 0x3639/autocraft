// Event intake (design 2.6): the one entry point emitters call (mirror, runners, pods, switches, sign-ins, due times,
// merge events). It stores nothing itself beyond what the reducer needs and runs nothing while core_v2 is off. T1.3.
import type { Db } from "../db/index.ts";
import type { Event, EventKind, ItemEvent, RecheckEvent, State } from "./contract.ts";
import { notBuilt } from "./not-built.ts";

/** Hands events to the reducer (now, or through the item job when called inside another transaction). */
export async function emit(db: Db, ...events: Event[]): Promise<void> {
  return notBuilt("emit");
}

export function isRecheck(event: Event): event is RecheckEvent {
  return "keys" in event;
}

export function isItemEvent(event: Event): event is ItemEvent {
  return "item" in event;
}

/** The sentence people read for a state change caused by an event (item_events.line), in English for i18n. */
export function eventLine(event: ItemEvent, before: State | null, after: State): string {
  return notBuilt("eventLine");
}

/** The event kinds that always write a history line, even without a state change. */
export const LINE_KINDS: readonly EventKind[] = ["command", "answer", "head-moved", "run-ended", "merge-event", "merged", "closed", "reopened"];
