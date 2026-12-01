// A repo's train parameters for one pass: its merge settings joined with what its recent cars measure (metrics.ts).
import { readConfig, REPO_SETTINGS, settingKey } from "../../data/control/index.ts";
import type { Db } from "../../db/index.ts";
import { notBuilt, type Params, type TrainMetrics, type TrainSettings } from "./types.ts";

/** The repo's merge settings. */
export async function trainSettings(db: Db, repo: string): Promise<TrainSettings> {
  const defs = [REPO_SETTINGS.mergeQuietMinutes, REPO_SETTINGS.mergeHoldMinutes, REPO_SETTINGS.mergeRuns, REPO_SETTINGS.mergeBeta];
  const c = (await readConfig(db, defs.map((d) => settingKey(d.name, repo)))).repo(repo);
  return { quietMinutes: c.mergeQuietMinutes, holdMinutes: c.mergeHoldMinutes, runs: c.mergeRuns, beta: c.mergeBeta };
}

/** Params from settings and metrics: hold C / 6 clamped 5–15 minutes unless set, pace C / K, layer target 0.7 / ejection share clamped 8–60. */
export function paramsOf(repo: string, s: TrainSettings, m: TrainMetrics): Params {
  return notBuilt("the train parameters");
}

/** The repo's Params now. */
export async function loadParams(db: Db, repo: string, now: Date): Promise<Params> {
  return notBuilt("the train parameters");
}
