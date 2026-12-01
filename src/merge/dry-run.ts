// A repo's merge queue in dry run (setting merge_dry_run): direct merges and the train work out what they would do, record it on
// each item, and push, open and merge nothing. One switch covers the whole queue.
import type { Db } from "../db/index.ts";
import { freshConfig, REPO_SETTINGS, saveSettings, settingKey } from "../data/control/index.ts";
import { mergeQueueRows } from "../data/item/index.ts";
import { refs } from "../item/contract.ts";

/** Whether the repo's merge queue runs dry, read past any snapshot: it guards GitHub writes. */
export async function mergeDryRun(db: Db, repo: string): Promise<boolean> {
  return (await freshConfig(db, [settingKey(REPO_SETTINGS.mergeDryRun.name, repo)])).repo(repo).mergeDryRun;
}

/**
 * Turns the repo's dry run on or off, audited as `merge-dry-run`. Its queued items are re-checked: they hold on the dry run
 * while it is on (`paused`, ref `dry-run:<repo>`), and go back to the queue's own wait once it is off.
 */
export async function setMergeDryRun(db: Db, repo: string, on: boolean, by: string): Promise<void> {
  if ((await mergeDryRun(db, repo)) === on) return;
  await saveSettings(db, [{ key: REPO_SETTINGS.mergeDryRun.name, repo, value: on ? "on" : null }], by, { action: "merge-dry-run", target: repo, details: { on } });
  try {
    const { emit } = await import("../item/events.ts");
    // A queued item holds on the queue (`ci`), on GitHub's mergeable report (`github`, a direct merge) or on the dry run.
    const queued = (await mergeQueueRows(db, repo)).map((r) => ({ kind: "github" as const, ref: refs.item(r.item) }));
    await emit(db, { kind: "switch-changed", repo, at: new Date().toISOString(), keys: [{ kind: "paused", ref: refs.dryRun(repo) }, { kind: "ci", ref: refs.queue(repo) }, ...queued] });
  } catch (e) {
    // The sweep re-runs every waiting item: a lost re-check is a delay.
    console.error(`merge: dry-run re-check not sent: ${e instanceof Error ? e.message : String(e)}`);
  }
}
