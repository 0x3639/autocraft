// Task kind `ci-fix` (design 3.3): read the failing logs, find the cause, fix it; say so when the failure is not the PR's. T2.1.
import type { KindModule } from "../contract.ts";
import { notBuilt } from "../../item/not-built.ts";

export const ciFixKind: KindModule = {
  kind: "ci-fix",
  seed: () => notBuilt("ciFixKind.seed"),
  prompt: () => notBuilt("ciFixKind.prompt"),
  scopeSentence: () => notBuilt("ciFixKind.scopeSentence"),
  end: () => notBuilt("ciFixKind.end"),
};
