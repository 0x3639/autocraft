// The body of a core v2 stub until its track fills it (core-v2 plan, wave 0). Nothing calls a stub while core_v2 is off.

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
