// What a fix session's step turns run on: the cluster seen from this runner.
import { assertFence } from "../../db/fence.ts";
import type { Db } from "../../db/index.ts";
import { guardedApi, inClusterApi } from "../../build/kube-api.ts";
import type { StepEnv } from "../fixsession/turn.ts";

/** What a step's session turns run on: the cluster, and for tests the calls, checks and pods. */
export type FixSessionDeps = Omit<StepEnv, "db" | "log" | "movedStat" | "by">;

/** The cluster seen from this runner; null when it is not in the cluster, so no workspace can be reached. */
export function defaultSessionDeps(db: Db): FixSessionDeps | null {
  const cluster = inClusterApi();
  return cluster ? { api: guardedApi(cluster, () => assertFence(db)) } : null;
}
