// Builds a car in the bare cache: one merge commit per PR with the PR head as second parent, so contributors' commits reach the
// default branch unchanged. Fixed commit dates make a rebuild of the same base and heads the same commit, so its CI run is reused.
import type { BatchGit } from "../batch-git.ts";
import { notBuilt, type BuiltCar, type ResolutionLookup } from "./types.ts";

export type BuildInput = {
  repo: string;
  /** The commit the car is built on: the tip of the car below, or the default branch. */
  base: string;
  /** In build order; a PR that conflicts onto the commits before it and has no resolution at that base is left out (`unresolved`). */
  prs: readonly { number: number; head: string; title?: string }[];
  /** The author and committer of the merge commits. */
  who: { name: string; email: string };
  resolution: ResolutionLookup;
};

export async function buildCar(git: BatchGit, input: BuildInput): Promise<BuiltCar> {
  return notBuilt("the car builder");
}
