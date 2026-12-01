// One pass of a repo's train: outside push, read the cars' runs (to the first failed job), failure handling, landing, the close rule,
// build and start, sweep. Each step is its own module; this one orders them and fans their events out to the core.
import { fixupDir } from "../../github/git.ts";
import { exec } from "../../github/exec.ts";
import { mainHeadOf } from "../../github/fork.ts";
import type { Db } from "../../db/index.ts";
import type { MergeEvent, TrainPassResult } from "./events.ts";
import { notBuilt, type TrainDeps, type Waiting } from "./types.ts";

export type PassOptions = {
  /** Applies each event as it happens and is awaited before the pass goes on; without it the events come back in the result. */
  emit?: (e: MergeEvent) => Promise<void>;
  log?: (line: string) => void;
  /** The repo runs dry (merge_dry_run): work out the next car, write nothing to GitHub. */
  dryRun?: boolean;
};

export async function defaultTrainDeps(): Promise<TrainDeps> {
  const { Client } = await import("../../mirror.ts");
  return { exec, querier: new Client(1000), now: () => new Date(), root: fixupDir(), mainHead: mainHeadOf };
}

/** One pass over `repo` with its queue in rank order. */
export async function trainPass(db: Db, repo: string, queue: readonly Waiting[], o: PassOptions = {}, deps?: TrainDeps): Promise<TrainPassResult> {
  return notBuilt("the train pass");
}
