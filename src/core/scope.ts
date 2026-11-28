// Which tracked repos the pipeline works, and which build tasks it runs. Pure.

/**
 * What a repo is in scope for. Every kind of work needs the repo's switch on: off, AutoCraft syncs and reads the repo only.
 * - `work`: the steps on items, the merge steps among them;
 * - `cards`: what people asked for one by one, closes and the action cards of conversations;
 * - `cleanup`: taking back what the pipeline left in it, and the last word on what it did;
 * - `builds`: build tasks and merge batches.
 */
export type ScopeFor = "work" | "cards" | "cleanup" | "builds";

/** A tracked repo: its switch. */
export type RepoScope = { on: boolean };

/** `r` undefined: the repo is not tracked. */
export const repoInScope = (r: RepoScope | undefined, _what: ScopeFor): boolean => r?.on === true;

/** Whether a build task for the items of a repo runs: its repo is on. */
export const taskInScope = (r: RepoScope | undefined): boolean => r?.on === true;

/** Why AutoCraft does nothing in a repo whose switch is off, as a person reads it. */
export const repoOffText = (repo: string): string => `AutoCraft is off for ${repo}`;
