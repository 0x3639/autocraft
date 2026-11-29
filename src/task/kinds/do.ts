// Task kind `do` (design 3.3): do what the maintainer says, as their own harness would; read-only for ask. T2.5.
import type { KindModule } from "../contract.ts";
import { notBuilt } from "../../item/not-built.ts";

export const doKind: KindModule = {
  kind: "do",
  seed: () => notBuilt("doKind.seed"),
  prompt: () => notBuilt("doKind.prompt"),
  scopeSentence: () => notBuilt("doKind.scopeSentence"),
  end: () => notBuilt("doKind.end"),
};

/** The autorepin preset of `do` (design 7.1): its fixed instruction. */
export const AUTOREPIN_INSTRUCTION = "Update the pins and rebuild the lockfile in the pod.";
