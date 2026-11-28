// The status input of one plan row (derive.ts StateInput), made where the plan cache makes the row, from the same facts and actions.
import type { ItemFacts, PrFacts, WaitKind } from "../plan.ts";
import type { WaitCode } from "../codes.ts";
import type { DueAction, StateInput } from "./derive.ts";

const workflowOf = (f: PrFacts | ItemFacts): StateInput["workflow"] => {
  const w = f.workflow;
  if (!w) return null;
  const may = "may" in f ? f.may.workflow : null;
  return { state: w.state ?? "running", startedBy: w.startedBy, approvedBy: may?.approvedBy ?? null, approved: w.approved, waitsForAuthor: !!w.authorAsk || !!may?.waitsForAuthor };
};

const inTrain = (f: PrFacts | null): boolean => !!f && (f.integration || f.inActiveBatch || f.batch === "in-batch" || f.batch === "batch-checking");

export function statusInputOf(
  o: { item: ItemFacts | null; itemState: string | null; pr: PrFacts | null; planState: string },
  actions: readonly DueAction[], w: { wait: string | null; waitKind: WaitKind | null; waitCode: WaitCode | null },
): StateInput {
  const f = (o.pr ?? o.item)!;
  return {
    repo: f.repo, number: f.number, kind: o.item?.kind ?? "pr", gh: o.pr?.ghState ?? (o.item?.open === false ? "CLOSED" : "OPEN"), planState: o.planState, itemState: o.itemState, hasPr: o.pr !== null,
    actions: actions.map((a) => (a.refused ? { kind: a.kind, refused: a.refused } : { kind: a.kind })), wait: w.wait, waitKind: w.waitKind, waitCode: w.waitCode,
    workflow: workflowOf(f), ended: o.pr?.endedWorkflow ?? o.item?.endedWorkflow ?? null, train: inTrain(o.pr) || !!o.item?.integration,
  };
}
