// next(facts): the one pure, total decision for an item (design 2.7 for a PR, 2.8 for an issue). T1.1.
import type { Facts, IssueFacts, Next, PrFacts, Question } from "./contract.ts";
import { notBuilt } from "./not-built.ts";

/** The next step for any item: start a task, merge, one named wait, one question, or done (invariant I6). */
export function next(facts: Facts): Next {
  return facts.kind === "pr" ? nextPr(facts) : nextIssue(facts);
}

/** Design 2.7: the first check that applies decides. */
export function nextPr(facts: PrFacts): Next {
  return notBuilt("nextPr");
}

/** Design 2.8. */
export function nextIssue(facts: IssueFacts): Next {
  return notBuilt("nextIssue");
}

/** Whether an open question's cause still holds at these facts (check 3); a question whose cause is gone is withdrawn. */
export function causeHolds(question: Question, facts: Facts): boolean {
  return notBuilt("causeHolds");
}
