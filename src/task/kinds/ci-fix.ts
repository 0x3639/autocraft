// Task kind `ci-fix` (design 3.3): read the failing logs, find the cause, fix it; say so when the failure is not the PR's.
// A failure that is not the PR's ends as nothing-to-do, so while CI stays red it counts as a try and the second asks a person
// instead of the same task starting again. On a red-main PR (design 4.4) the failure is the task, never someone else's.
import { SCOPE_SENTENCES, type KindModule, type Task } from "../contract.ts";
import { ciFixText } from "./prompt-text.ts";
import { pushingEnd } from "./report.ts";

/** Whether the task fixes the default branch's failures on its red-main PR (the trigger's `redMain`, set by next() 18). */
const onRedMain = (task: Task): boolean => (task.trigger as { redMain?: boolean }).redMain === true;

export const ciFixKind: KindModule = {
  kind: "ci-fix",
  seed: () => ({ at: "head", ref: null }),
  prompt: (input) => ciFixText(input, { redMain: onRedMain(input.task) }),
  scopeSentence: () => SCOPE_SENTENCES["ci-fix"]!,
  end: (task, report) => pushingEnd(report, task.item.repo, {}, report.notThePrs === true && !onRedMain(task) ? { notThePrs: true } : {}),
};
