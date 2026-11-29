// Event intake (design 2.6): the one entry point emitters call (mirror, runners, pods, switches, sign-ins, due times,
// merge events). It stores nothing itself beyond what the reducer needs and runs nothing while core_v2 is off. T1.3.
import type { Db } from "../db/index.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import type { Event, EventKind, ItemEvent, RecheckEvent, State, Wait } from "./contract.ts";

/**
 * Hands events to the reducer: at once outside a transaction; inside a write transaction once it has committed, so an
 * emitter's own write never waits on the reducer and a rolled-back write sends nothing. A failure is logged and never
 * reaches the emitter: the sweep re-runs every item that is not idle, parked or terminal, so a lost event is a delay.
 */
export async function emit(db: Db, ...events: Event[]): Promise<void> {
  if (!events.length || !(await coreOn(db))) return;
  const apply = async () => {
    // Loaded when an event is applied: emitters (the mirror, runners, the GitHub writer) sit below the item core, and a static
    // import would make every module that reads them load the whole core (an import cycle).
    const { reduce } = await import("./reduce.ts");
    for (const e of events) {
      try {
        await reduce(db, e);
      } catch (err) {
        console.error(`core: event ${e.kind}${isItemEvent(e) ? ` on ${e.item.repo}#${e.item.number}` : ""} not applied: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
  if (db.inTransaction("write")) db.afterCommit(apply);
  else await apply();
}

async function coreOn(db: Db): Promise<boolean> {
  return (await readConfig(db, [SETTINGS.coreV2.name])).coreV2;
}

export function isRecheck(event: Event): event is RecheckEvent {
  return "keys" in event;
}

export function isItemEvent(event: Event): event is ItemEvent {
  return "item" in event;
}

/**
 * The identity of an event whose second application would change something again (a run end counts a try, a head move
 * cancels tasks): the event's own `key` when the emitter gave one, else one derived from what names it. Null for events
 * that are idempotent as they are (checks changed, a merge refusal): applying them twice leaves the row as once.
 */
export function eventKeyOf(event: ItemEvent): string | null {
  if (event.key) return event.key;
  switch (event.kind) {
    case "head-moved": return `head:${event.head}`;
    case "run-claimed": return `run-claimed:${event.runId}`;
    case "run-ended": return `run-ended:${event.runId}`;
    case "run-lost": return `run-lost:${event.runId}`;
    case "answer": return `answer:${event.questionId}`;
    case "merged": return "merged";
    case "closed": return `closed:${event.at}`;
    case "reopened": return `reopened:${event.at}`;
    case "auto-eligible": return `auto-eligible:${event.at}`;
    case "effect-failed": return `effect-failed:${event.effectId}`;
    case "comment": return `comment:${event.commentId}`;
    case "merge-event": {
      const m = event.event;
      if (m.kind === "merged") return `merge:merged:${m.sha}`;
      if (m.kind === "merge-started") return `merge:started:${m.head}:${m.call.by === "job" ? `job:${m.call.job.id}:${m.call.job.resumes}` : `batch:${m.call.batch}`}`;
      return null;
    }
    default: return null;
  }
}

/** The person or thing that caused an event, for item_events.actor. */
export function actorOf(event: ItemEvent): string | null {
  switch (event.kind) {
    case "command": case "answer": return event.by.login;
    case "head-moved": return event.own ? null : event.pusher;
    case "comment": return event.author;
    case "review-submitted": return event.reviewer;
    case "merged": case "closed": return event.by;
    case "run-claimed": return event.runner;
    case "merge-event": return event.event.kind === "merged" ? event.event.by : null;
    default: return null;
  }
}

const short = (sha: string) => sha.slice(0, 7);

const STATE_WORDS: Record<State, string> = {
  idle: "Not started", working: "Working", waiting: "Waiting", asking: "Needs answer", parked: "Parked", merged: "Merged", closed: "Closed",
};

function what(event: ItemEvent): string {
  switch (event.kind) {
    case "opened": return event.itemKind === "pr" ? "Pull request opened" : "Issue opened";
    case "head-moved": return event.own ? `AutoCraft pushed ${short(event.head)}` : `${event.pusher ?? "Someone"} pushed ${short(event.head)}`;
    case "checks-changed": return `Checks changed at ${short(event.head)}`;
    case "draft-changed": return event.draft ? "Marked as draft" : "Marked ready for review";
    case "base-changed": return `Base changed to ${event.base}`;
    case "mergeable-changed": return event.mergeable === "mergeable" ? "GitHub reports the branch can merge" : event.mergeable === "conflicting" ? "GitHub reports a conflict" : "GitHub has no merge state yet";
    case "comment": return `${event.author} commented`;
    case "review-submitted": return `${event.reviewer} reviewed (${event.state.toLowerCase().replace(/_/g, " ")})`;
    case "merged": return event.by ? `Merged by ${event.by}` : "Merged";
    case "closed": return event.by ? `Closed by ${event.by}` : "Closed";
    case "reopened": return "Reopened; goal and approval cleared";
    case "command": return `${event.by.login}: ${event.text}`;
    case "answer": return `${event.by.login} answered: ${event.text}`;
    case "auto-eligible": return "Started by the automatic merge rule";
    case "run-claimed": return event.runner ? `Task ${event.taskId} claimed by ${event.runner}'s Task Runner` : `Task ${event.taskId} started`;
    case "run-ended": return `Task ${event.taskId} ended`;
    case "run-lost": return `Task ${event.taskId} lost (${event.layer}): ${event.error}`;
    case "effect-failed": return `Could not ${event.effect.replace(/-/g, " ")}: ${event.error}`;
    case "sweep": return "Re-checked by the sweep";
    case "migrated": return "Moved to the new core";
    case "merge-event": {
      const m = event.event;
      switch (m.kind) {
        case "merged": return m.by ? `Merged as ${m.by} (${short(m.sha)})` : `Merged (${short(m.sha)})`;
        case "refused": return `Merge refused: ${m.reason}`;
        case "merge-started": return `Merge started at ${short(m.head)}`;
        case "joined-batch": return `Joined merge batch ${m.batch}`;
        case "behind-car": return `In merge batch ${m.batch}, behind batch ${m.ahead}`;
        case "left-batch": return `Left merge batch ${m.batch}: ${m.reason}`;
        case "failed-alone": return `Failed alone in merge batch ${m.batch}`;
      }
    }
  }
}

function transition(before: State | null, after: State): string {
  return before === after ? "" : `; now ${STATE_WORDS[after]}`;
}

/** The sentence people read for a state change caused by an event (item_events.line), in English for i18n. */
export function eventLine(event: ItemEvent, before: State | null, after: State): string {
  return `${what(event)}${transition(before, after)}`;
}

/** The sentence for a re-check or sweep that changed the item's state or wait. */
export function recheckLine(kind: EventKind, before: State | null, after: State, wait: Wait | null): string {
  const cause = kind === "sweep" ? "Re-checked by the sweep" : `Re-checked (${kind.replace(/-/g, " ")})`;
  return `${cause}${wait ? `; now waiting (${wait.kind})` : transition(before, after)}`;
}

/** The event kinds that always write a history line, even without a state change. */
export const LINE_KINDS: readonly EventKind[] = ["command", "answer", "head-moved", "run-ended", "merge-event", "merged", "closed", "reopened"];
