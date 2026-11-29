// Task kind `review` (design 3.3): the five scopes; findings as parts; one decision; follow-ups. T2.3.
import type { KindModule } from "../contract.ts";
import { notBuilt } from "../../item/not-built.ts";

export const reviewKind: KindModule = {
  kind: "review",
  seed: () => notBuilt("reviewKind.seed"),
  prompt: () => notBuilt("reviewKind.prompt"),
  scopeSentence: () => notBuilt("reviewKind.scopeSentence"),
  end: () => notBuilt("reviewKind.end"),
};
