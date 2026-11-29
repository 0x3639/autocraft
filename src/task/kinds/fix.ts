// Task kind `fix` (design 3.3): make the planned parts. The session starts at the PR's head; the push check holds it to
// "Fixes parts n… and nothing else."; a push marks the trigger's parts fixed.
import { SCOPE_SENTENCES, type KindModule } from "../contract.ts";
import { fixText, listOf } from "./prompt-text.ts";
import { pushingEnd } from "./report.ts";

export const fixKind: KindModule = {
  kind: "fix",
  seed: () => ({ at: "head", ref: null }),
  prompt: (input) => fixText(input),
  scopeSentence: (task) => SCOPE_SENTENCES.fix!.replace("{parts}", listOf(task.trigger.parts ?? [])),
  // The parts the push fixed are the ones the task was given: the gate's push check held the change to them.
  end: (task, report) => pushingEnd(report, task.item.repo, { fixedParts: [...(task.trigger.parts ?? [])] }),
};
