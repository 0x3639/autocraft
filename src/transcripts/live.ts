// Live transcripts: the events of a running model call as its Task Runner streams them (ROUTES.live), cleaned like a stored
// transcript's lines and kept in the database. The run's transcript page shows them until the stored transcript arrives,
// which replaces them (insertTranscript); those of a run that never gets one are dropped after LIVE_KEEP_MS.
import type { Db } from "../db/index.ts";
import { appendLiveChunk, loadLiveChunks, loadRunTranscripts, pruneLiveChunks } from "../data/inference/index.ts";
import type { RunTranscriptView, TranscriptEntry } from "../../web/src/api/types.ts";
import { HttpError } from "../dash/server/util.ts";
import { LIVE_BATCH_MAX } from "../remote/protocol.ts";
import { ENTRIES_MAX, entriesOf, summaryOf, transcriptsOn } from "./index.ts";
import { storedLine } from "./prepare.ts";

/** Characters of live events kept per run; past it only their count. */
export const LIVE_RUN_MAX = 8 * 1024 * 1024;
/** How long the live events of a run that never got a stored transcript are kept. */
export const LIVE_KEEP_MS = 7 * 24 * 3600_000;
/** The most events one batch may hold. */
const BATCH_EVENTS_MAX = 2000;

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 1e9) : 0);

/**
 * Stores one batch of a running call's events under its agent run. Lines that are no JSON object, or longer than a batch
 * may be, count as left out. Nothing is stored while transcripts are off: no stored transcript would replace them.
 */
export async function addLiveEvents(db: Db, lease: { id: number; runId: number | null; root: string | null }, raw: unknown, nowMs: number): Promise<void> {
  const body = (raw && typeof raw === "object" ? raw : {}) as { events?: unknown; omitted?: unknown };
  if (!Array.isArray(body.events) || body.events.length > BATCH_EVENTS_MAX) throw new HttpError(400, `events must be a list of at most ${BATCH_EVENTS_MAX} transcript lines`);
  if (lease.runId === null || !(await transcriptsOn(db))) return;
  let omitted = count(body.omitted);
  const lines: string[] = [];
  for (const x of body.events) {
    const l = typeof x === "string" && x.length <= LIVE_BATCH_MAX ? storedLine(x, lease.root) : null;
    if (l) lines.push(l.text);
    else omitted++;
  }
  if (lines.length || omitted) await appendLiveChunk(db, { runId: lease.runId, callId: lease.id, lines, omitted, atMs: nowMs }, LIVE_RUN_MAX);
}

/** Drops the live events that no stored transcript replaced within LIVE_KEEP_MS. */
export async function pruneLiveEvents(db: Db, nowMs: number): Promise<void> {
  await pruneLiveChunks(db, nowMs - LIVE_KEEP_MS);
}

/**
 * A run's transcript as its page shows it: the newest stored transcript's summary (its entries are read by id), or, while
 * none is stored, the live events: the latest ENTRIES_MAX entries, with how many came before them.
 */
export async function runTranscript(db: Db, run: { id: number; state: string; progress?: string }): Promise<RunTranscriptView> {
  const running = run.state === "running";
  const base = { runId: run.id, running, progress: running ? run.progress ?? null : null };
  const stored = (await loadRunTranscripts(db, run.id)).at(-1);
  if (stored) return { ...base, transcript: summaryOf(stored), live: null };
  const chunks = await loadLiveChunks(db, run.id);
  if (!chunks.length) return { ...base, transcript: null, live: null };
  const entries: TranscriptEntry[] = [];
  let events = 0;
  for (const c of chunks) {
    if (c.omitted > 0) entries.push({ at: null, kind: "event", text: `${c.omitted} events left out of the live view` });
    events += c.events;
    for (const line of c.lines ? c.lines.split("\n") : []) {
      let v: { at?: string | null; event?: unknown };
      try { v = JSON.parse(line) as typeof v; } catch { continue; }
      entries.push(...entriesOf(v.at ?? null, v.event));
    }
  }
  const earlier = Math.max(0, entries.length - ENTRIES_MAX);
  return { ...base, transcript: null, live: { entries: earlier ? entries.slice(earlier) : entries, events, earlier } };
}
