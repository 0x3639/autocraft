// The item core's `main-ci` event (design 4.4): once per default-branch head that settles red (with its failing tests, as
// main_ci_failures stores them) or green, after the poll stored it. Its re-check opens the repo's red-main PR, or closes it, and
// re-plans the items that wait for the default branch (ci `main:<repo>`).
import type { Db } from "../db/index.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import { loadMainFailures } from "../data/merge/index.ts";
import { emit } from "../item/events.ts";
import { failuresOf } from "../item/facts.ts";
import { refs, type FailingTest } from "../item/contract.ts";
import { ghExec, type Gh } from "../merge/safe-merge.ts";
import { settledMainHeads } from "./index.ts";
import { recordMainFailures, UNREAD_BOUND_MS } from "./no-new.ts";

/** The head and colour each repo's event was last sent for in this process; a restart sends each once more (the re-check is idempotent). */
const sent = new Map<string, string>();
/** When this process first found a red head's logs unread, by `repo@sha`. */
const unreadSince = new Map<string, number>();

/**
 * Sends `main-ci` for each repo whose settled head (or its colour) differs from the one last sent. A red head's failing tests
 * are read first (recordMainFailures); while its logs cannot be read the event waits for the next poll, and past
 * UNREAD_BOUND_MS it goes with no tests named. Returns how many events were sent.
 */
export async function emitMainCi(db: Db, o: { gh?: Gh; nowMs?: number } = {}): Promise<number> {
  if (!(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const nowMs = o.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  let n = 0;
  for (const [repo, head] of await settledMainHeads(db, nowMs)) {
    const mark = `${head.sha}:${head.red ? "red" : "green"}`;
    if (sent.get(repo) === mark) continue;
    let failing: FailingTest[] = [];
    if (head.red) {
      let stored = await loadMainFailures(db, repo, head.sha);
      if (stored?.state !== "read" && stored?.state !== "gone") {
        await recordMainFailures(db, o.gh ?? ghExec, repo, head.sha, new Date(nowMs));
        stored = await loadMainFailures(db, repo, head.sha);
      }
      const key = `${repo}@${head.sha}`;
      if (stored?.state === "read") failing = failuresOf(stored.keys);
      else if (stored?.state !== "gone") {
        const since = unreadSince.get(key) ?? unreadSince.set(key, nowMs).get(key)!;
        if (nowMs - since < UNREAD_BOUND_MS) continue;
      }
      unreadSince.delete(key);
    }
    await emit(db, { kind: "main-ci", repo, head: head.sha, red: head.red, failing, at, keys: [{ kind: "ci", ref: refs.main(repo) }] });
    sent.set(repo, mark);
    n++;
  }
  return n;
}
