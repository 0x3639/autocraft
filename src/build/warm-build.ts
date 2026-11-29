// The warm build of a repo's default branch head.
import { createTaskSet, warmKeyOf } from "./tasks.ts";
import { hasWarmBuild, loadEnvs, WARM_PRIORITY } from "../data/build/index.ts";
import { rustPlan } from "../worker/rust.ts";
import { WORKSPACE_TEST_TARGETS } from "../worker/rust-targets.ts";
import type { TaskStep } from "../worker/types.ts";
import type { Db } from "../db/index.ts";

const REQUIRES = { os: "linux", toolchains: ["rust-stable"] } as const;
const WARM_EVERY_MS = 24 * 3600_000;

/**
 * Queues a build-only task for the default branch head when the repo has no warm build for it yet and
 * none in the last 24 hours. Returns the task id, or null when nothing was queued. These builds fill a worker's own warm
 * dirs (src/worker/warm.ts), so none is queued without an enabled worker environment: build pods start from the warm
 * store, which the warm producer fills (src/build/warm-queue.ts).
 */
export async function queueWarmBuild(db: Db, repo: string, mainSha: string, nowMs: number = Date.now()): Promise<number | null> {
  const envs = await loadEnvs(db, { enabled: true });
  if (!envs.some((e) => e.kind !== "kubernetes")) return null;
  // Checked and queued in one write, so parallel per-item Verify jobs of one repo queue one warm build of the head.
  return await db.write(async () => {
    if (await hasWarmBuild(db, repo, mainSha, new Date(nowMs - WARM_EVERY_MS).toISOString())) return null;
    return (await createTaskSet(db, [{
      step: "verify", repo, headSha: mainSha, baseSha: mainSha, requires: { ...REQUIRES, toolchains: [...REQUIRES.toolchains] }, priority: WARM_PRIORITY,
      plan: warmBuildPlan(), warm: { key: warmKeyOf(repo), role: "build" },
    }]))[0] ?? null;
  });
}

/** The worker's warm build: the units a whole-workspace plan builds and tests, as the cluster's warm producer builds them. */
function warmBuildPlan(): TaskStep[] {
  const [fetch, build] = rustPlan({ cargoArgs: ["--workspace"], test: false });
  return [fetch!, build!, { name: "build tests", cmd: ["cargo", "test", "--offline", "--locked", "--no-run", ...WORKSPACE_TEST_TARGETS], network: "none", timeoutSec: 3600 }];
}
