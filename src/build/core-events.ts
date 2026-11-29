// The item core's re-checks for pods (design 5.1, waits `pod` and `infra` on the workspace layer): an environment whose
// health check stopped failing lets workspace and build pods start again for every repo (environments are not per repo).
import type { Db } from "../db/index.ts";
import { refs, type RecheckEvent } from "../item/contract.ts";
import { emit } from "../item/events.ts";
import { loadTrackedRepos } from "../data/control/index.ts";

export async function podsReady(db: Db): Promise<void> {
  try {
    const at = new Date().toISOString();
    const events = [...(await loadTrackedRepos(db)).keys()].map((repo): RecheckEvent => ({
      kind: "pod-ready", repo, pool: "workspace", at,
      keys: [{ kind: "pod", ref: refs.pool("workspace", repo) }, { kind: "pod", ref: refs.pool("build", repo) }, { kind: "infra", ref: "workspace" }, { kind: "infra", ref: "pod" }],
    }));
    if (events.length) await emit(db, ...events);
  } catch (e) {
    // The sweep re-runs every waiting item: a lost re-check is a delay.
    console.error(`core: pod re-check not sent: ${e instanceof Error ? e.message : String(e)}`);
  }
}
