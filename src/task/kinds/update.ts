// Task kind `update` (design 3.3): no model; the harness merges the default branch. A conflict turns it into `conflict`. T2.2.
import type { Db } from "../../db/index.ts";
import type { KindModule, RunEnd, Task } from "../contract.ts";
import { notBuilt } from "../../item/not-built.ts";

export const updateKind: KindModule = {
  kind: "update",
  seed: () => notBuilt("updateKind.seed"),
  prompt: () => notBuilt("updateKind.prompt"),
  scopeSentence: () => null,
  end: () => notBuilt("updateKind.end"),
};

/** The harness merge of the default branch: pushed when clean, or a work end that names the conflict. */
export async function runUpdate(db: Db, task: Task): Promise<RunEnd | { conflict: true; files: string[] }> {
  return notBuilt("runUpdate");
}
