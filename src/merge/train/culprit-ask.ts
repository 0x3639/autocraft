// The culprit read's input and reply (prompt merge.culprit), kept pure for its tests: the failed checks' log tails and each PR's diff
// against its car's base go in; suspects with confidences, or a flake verdict, come out. The logs and diffs are untrusted data.
import { notBuilt } from "./types.ts";

/** A suspect's confidence from which it is ejected; below it the car is handled as having no culprit. */
export const CULPRIT_SURE = 0.8;

/** One PR of a red car (or of a car stacked above it, for several culprits across cars). */
export type CulpritPr = { number: number; car: number; title: string; files: string[]; diff: string };
/** One read: `ref` names the PRs (`repo#1+2+3`, which routes the call), `checks` the failed checks with their step tails. */
export type CulpritAsk = { ref: string; repo: string; checks: { name: string; steps: { job: string; step: string; tail: string }[] }[]; prs: CulpritPr[] };
export type CulpritSuspect = { number: number; confidence: number; why: string };
/** The reply: the suspects it named, and whether it judges the failure a flake (with its confidence). */
export type CulpritAnswer = { suspects: CulpritSuspect[]; flake: { confidence: number; why: string } | null };

/** The model's input text for an ask, each PR cut to its share of the caps. */
export const culpritState = (a: CulpritAsk): string => notBuilt("the culprit read input");

/** The reply, or undefined when it does not parse or names a PR outside `numbers`. */
export function parseCulpritReply(text: string, numbers: readonly number[]): CulpritAnswer | undefined {
  return notBuilt("the culprit reply parser");
}

/** The suspects sure enough to eject (CULPRIT_SURE), none when that would be every PR of `members`. */
export function sureSuspects(a: CulpritAnswer, members: readonly number[]): CulpritSuspect[] {
  return notBuilt("the sure suspects");
}

/** Whether the reply judges the failure a flake surely (CULPRIT_SURE) and names no sure suspect. */
export function sureFlake(a: CulpritAnswer, members: readonly number[]): boolean {
  return notBuilt("the flake verdict");
}
