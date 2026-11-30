// When a PR head's dependency manifests are read and how long a PR waits for them: one rule for the reader (src/deps/links.ts)
// and the facts (src/item/facts.ts). Pure.
import type { PrDeps } from "../data/deps/index.ts";
import { ensureOwner } from "../owners.ts";

/** The `owner/name` of each repo whose owner is known (read again on a miss, as ensureOwner does), by name. */
export async function slugsOf(names: Iterable<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of new Set(names)) {
    const o = await ensureOwner(name);
    if (o) out.set(name, `${o}/${name}`);
  }
  return out;
}

/** Whether a PR's head manifests are read: its repo's default branch depends on a tracked repo, and its owner is known. */
export const readsDeps = (repo: string, dependsOnTracked: boolean, slugs: ReadonlyMap<string, string>): boolean => dependsOnTracked && slugs.has(repo);

/** Failed reads of one head after which the PR stops waiting for them: CI built the pins it holds. */
export const DEPS_GIVE_UP_FAILS = 3;
/** How long after the first failed read of one head the PR stops waiting for it. */
export const DEPS_GIVE_UP_MS = 60 * 60_000;
/** A read GitHub does not answer within this is a failed read. */
export const DEPS_READ_TIMEOUT_MS = 20_000;

/** The wait before the next read after `count` failed reads in a row: 1, 2, 4, … minutes, at most 15. */
export const depsBackoffMs = (count: number): number => Math.min(60_000 * 2 ** Math.max(0, count - 1), 15 * 60_000);

/**
 * A head's manifest read: `read` (stored at this head), `due` (not read; a read may go now), `backoff` (its last read failed,
 * the next is not due yet) or `gave-up` (its reads failed DEPS_GIVE_UP_FAILS times or for DEPS_GIVE_UP_MS: the PR goes on
 * without them, and reads keep going at the backoff's pace).
 */
export function depsReadState(stored: PrDeps | undefined, head: string, nowMs: number): "read" | "due" | "backoff" | "gave-up" {
  if (stored?.head === head) return "read";
  const f = stored?.fail;
  if (!f || f.head !== head) return "due";
  if (f.count >= DEPS_GIVE_UP_FAILS || nowMs - Date.parse(f.since) >= DEPS_GIVE_UP_MS) return "gave-up";
  return nowMs - Date.parse(f.at) >= depsBackoffMs(f.count) ? "due" : "backoff";
}

/** Whether a read of the head may go now (not read, and no failure's backoff runs). */
export const depsReadDue = (stored: PrDeps | undefined, head: string, nowMs: number): boolean => {
  if (stored?.head === head) return false;
  const f = stored?.fail;
  return !f || f.head !== head || nowMs - Date.parse(f.at) >= depsBackoffMs(f.count);
};
