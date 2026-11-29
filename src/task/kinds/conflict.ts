// Task kind `conflict` (design 3.3): resolve the merge with the default branch; the PR's own change stays the same. T2.2.
import type { KindModule } from "../contract.ts";
import { notBuilt } from "../../item/not-built.ts";

export const conflictKind: KindModule = {
  kind: "conflict",
  seed: () => notBuilt("conflictKind.seed"),
  prompt: () => notBuilt("conflictKind.prompt"),
  scopeSentence: () => notBuilt("conflictKind.scopeSentence"),
  end: () => notBuilt("conflictKind.end"),
};
