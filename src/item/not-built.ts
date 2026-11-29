// The body of a core v2 seam until its track builds it (core-v2 plan, wave 0). Every such seam is registered here, so the
// core never runs on its real seams while one remains (src/runner/core-steps.ts) and the `core` health check names them.

/**
 * A seam that is not built yet. Neither an infra failure nor a work failure: a caller that classes run ends (runTask) rethrows it,
 * so a missing seam never counts as a try or a layer's failure.
 */
export class NotBuiltError extends Error {
  readonly what: string;
  constructor(what: string) {
    super(`core v2: ${what} is not built`);
    this.what = what;
    this.name = "NotBuiltError";
  }
}

export function notBuilt(what: string): never {
  throw new NotBuiltError(what);
}

/** The real dependency set a seam belongs to: the gate's (`gateDeps`) or the item session's (`sessionDeps`). */
export type SeamGroup = "gate" | "session";

const unbuilt = new Map<string, SeamGroup>();

/** Registers a real seam that is not built and returns its body, which throws NotBuiltError. Called once, where the seam is defined. */
export function unbuiltSeam(group: SeamGroup, what: string): () => Promise<never> {
  unbuilt.set(what, group);
  return async () => notBuilt(what);
}

/** The registered seams that are not built, of the given groups (all when none is given). */
export function unbuiltSeams(groups?: readonly SeamGroup[]): string[] {
  return [...unbuilt].filter(([, g]) => !groups || groups.includes(g)).map(([what]) => what).sort();
}
