// The body of a core v2 stub until its track fills it (core-v2 plan, wave 0). Nothing calls a stub while core_v2 is off.
export function notBuilt(what: string): never {
  throw new Error(`core v2: ${what} is not built`);
}
