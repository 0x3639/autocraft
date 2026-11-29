// Task kind `fix` (design 3.3): make the planned parts. T2.1.
import type { KindModule } from "../contract.ts";
import { notBuilt } from "../../item/not-built.ts";

export const fixKind: KindModule = {
  kind: "fix",
  seed: () => notBuilt("fixKind.seed"),
  prompt: () => notBuilt("fixKind.prompt"),
  scopeSentence: () => notBuilt("fixKind.scopeSentence"),
  end: () => notBuilt("fixKind.end"),
};
