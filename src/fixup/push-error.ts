// What a refused push of a fix-up or conflict merge says, from git's stderr. Shared by both steps so they record the same cause.

export type PushFailure =
  /** The lease saw another push first: the new head gets its own try. */
  | { kind: "superseded"; reason: string }
  /** GitHub refuses the push for good at this head: the branch is protected, or the token may not write to it. */
  | { kind: "denied"; reason: string }
  /** The push would change CI workflow files, which GitHub lets only an identity with the workflows permission write. */
  | { kind: "workflows"; reason: string }
  /** The branch moved on GitHub, or GitHub or the network failed: nothing about the change itself, so it runs again after a fresh read. */
  | { kind: "retry"; reason: string };

/** Pushes GitHub refuses because they touch `.github/workflows` without the workflows permission (GitHub App) or scope (OAuth token). */
export const WORKFLOWS_REFUSAL = /refusing to allow an? (GitHub App|OAuth App|Personal Access Token|integration)[^\n]*workflow/i;
/** The reason recorded for such a push; webhooks match it to try again once the GitHub App's permissions change. */
export const WORKFLOWS_REASON = "GitHub refused the push: it changes CI workflow files (.github/workflows), and AutoCraft's GitHub identity has no permission to write workflows. Grant the GitHub App the Workflows permission (read and write), or merge the base branch into the pull request on GitHub";

export function pushFailure(stderr: string, denied: string): PushFailure {
  const err = stderr.replace(/\s+/g, " ").trim().slice(0, 200);
  if (/stale info/i.test(err)) return { kind: "superseded", reason: "the branch moved before the push" };
  if (WORKFLOWS_REFUSAL.test(stderr)) return { kind: "workflows", reason: WORKFLOWS_REASON };
  if (/denied|403|permission|not allowed|protected branch|declined|GH013/i.test(err)) return { kind: "denied", reason: denied };
  if (/fetch first|non-fast-forward|\[rejected\]/i.test(err)) return { kind: "retry", reason: "GitHub rejected the push: the branch on GitHub moved since it was read" };
  return { kind: "retry", reason: `the push failed: ${err}` };
}
