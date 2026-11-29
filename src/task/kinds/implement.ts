// Task kind `implement` (design 3.3): plan, ask what is open, write the change and its tests, open the PR. T2.4.
import type { Db } from "../../db/index.ts";
import type { ItemKey } from "../../item/contract.ts";
import type { KindModule } from "../contract.ts";
import { notBuilt } from "../../item/not-built.ts";

export const implementKind: KindModule = {
  kind: "implement",
  seed: () => notBuilt("implementKind.seed"),
  prompt: () => notBuilt("implementKind.prompt"),
  scopeSentence: () => notBuilt("implementKind.scopeSentence"),
  end: () => notBuilt("implementKind.end"),
};

/** The PR an implement task opened starts with the issue's intent: goal review, or goal merge with a full review approved by the same person. */
export async function handOver(db: Db, issue: ItemKey, pr: number, at: string): Promise<void> {
  return notBuilt("handOver");
}
