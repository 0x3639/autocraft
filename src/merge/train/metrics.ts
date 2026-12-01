// What a repo's recent cars and approvals measure: CI time C, approval rate, ejection share, runner queue time and CI minutes. The
// close rule and the layer target adapt to these, and the merge report shows them.
import type { Db } from "../../db/index.ts";
import { notBuilt, type TrainMetrics } from "./types.ts";

export async function loadMetrics(db: Db, repo: string, now: Date): Promise<TrainMetrics> {
  return notBuilt("the train metrics");
}
