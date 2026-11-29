// Pure rules of the merge queue's integration batches (see batch.ts), and the batch reads other features call. The rows
// live in the merge module (src/data/merge).
import { cancelTasks } from "../data/build/index.ts";
import { getBatch as loadBatch, loadPublishFailures, updateBatches } from "../data/merge/index.ts";
import type { BatchPatch, BatchRow, BatchView } from "../data/merge/types.ts";
import type { Db } from "../db/index.ts";

export { ACTIVE_BATCH, BATCH_STATES, BLOCKED_BY_REVIEW, CLOSED_BY_PERSON, MAX_BATCH, PUBLISH_FAILED, START_BATCH } from "../data/merge/types.ts";
export type { BatchMember, BatchRow, BatchState, BatchView } from "../data/merge/types.ts";
export { setBatchSize } from "../data/merge/index.ts";

/** Push or PR-creation failures after which a batch fails and its PRs go back to the queue, not on hold. */
export const MAX_PUBLISH_FAILURES = 5;
/** Wait before a batch whose push or PR creation failed is tried again: 1, 2, 4, 8 minutes, at most 30. */
export const publishDelayMs = (failures: number): number => (failures === 0 ? 0 : Math.min(60_000 * 2 ** (failures - 1), 30 * 60_000));
/**
 * Wait before a repo's next batch starts after batches in a row failed to push or open their PR (a GitHub outage, a refused push):
 * 30 minutes after the first, doubling up to 4 hours. Their PRs are back in the queue meanwhile; a batch PR that opens ends the run.
 */
export const publishBackoffMs = (failures: number): number => (failures <= 0 ? 0 : Math.min(30 * 60_000 * 2 ** (failures - 1), 4 * 3600_000));
/** How far back the publish failures of a run are read: older ones no longer lengthen the wait. */
const PUBLISH_BACKOFF_WINDOW_MS = 24 * 3600_000;
/** Wait before a batch's build task is queued again after a build-environment error: none for the first retry, then doubling from 5 minutes up to 30 minutes. */
export const retryDelayMs = (retries: number): number => (retries <= 0 ? 0 : Math.min(5 * 60_000 * 2 ** (retries - 1), 30 * 60_000));
/** Builds a batch's task may take, counting every try, before the batch PR opens without the build. */
export const MAX_BUILD_TRIES = 3;
/** How long a batch waits for its build task before the PR opens anyway. */
export const BUILD_MAX_MS = 3 * 3600_000;
/** Shown on a batch PR whose workflow runs wait for a maintainer's approval. */
export const RUNS_WAIT_NOTE = "batch PR runs wait for a maintainer's approval";
/** Changed lines (additions plus deletions) a batch may carry, beyond its first PR. */
export const MAX_BATCH_LINES = 10_000;

export async function getBatch(db: Db, id: number): Promise<BatchView> {
  return (await loadBatch(db, id))!;
}

export async function updateBatch(db: Db, id: number, at: string, set: BatchPatch): Promise<void> {
  await updateBatches(db, [{ id, at, set }]);
}

/** Cancels the build task of a batch that is ending before its build was read; a task that already ended is left alone. */
export async function cancelBuild(db: Db, b: BatchRow, by: string): Promise<void> {
  if (b.build_state !== "pending" || b.task_id === null) return;
  await cancelTasks(db, { ids: [b.task_id] }, by);
}

/** Whether the next candidate may join the PRs taken so far: up to `max` PRs and MAX_BATCH_LINES changed lines. */
export function admits(taken: { lines: number }[], c: { lines: number }, max: number): boolean {
  if (taken.length === 0) return true;
  if (taken.length >= max) return false;
  return taken.reduce((a, t) => a + t.lines, 0) + c.lines <= MAX_BATCH_LINES;
}

/** Per repo whose last batches failed to publish, when its next batch may start (ms); it may be in the past. */
export async function publishBackoffs(db: Db, now = new Date(), repos?: string[]): Promise<Map<string, number>> {
  const runs = await loadPublishFailures(db, new Date(now.getTime() - PUBLISH_BACKOFF_WINDOW_MS).toISOString(), repos);
  return new Map([...runs].map(([repo, r]) => [repo, Date.parse(r.at) + publishBackoffMs(r.count)] as const));
}
