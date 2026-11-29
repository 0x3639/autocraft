// What a refused push of a fix-up or conflict merge says, from git's stderr, and which exceptions of the two steps pass. Shared by both
// steps so they record the same cause.
import { GithubError, Transient } from "../mirror.ts";
import { KubeError } from "../build/kube-api.ts";
import { WorkspaceInfraError } from "../build/workspaces.ts";
import { WORKFLOWS_REASON, WORKFLOWS_REFUSAL } from "../core/rules.ts";

export { WORKFLOWS_REASON, WORKFLOWS_REFUSAL };

export type PushFailure =
  /** The lease saw another push first: the new head gets its own try. */
  | { kind: "superseded"; reason: string }
  /** GitHub refuses the push for good at this head: the branch is protected, or the token may not write to it. */
  | { kind: "denied"; reason: string }
  /** The push would change CI workflow files, which GitHub lets only an identity with the workflows permission write. */
  | { kind: "workflows"; reason: string }
  /** The branch moved on GitHub, or GitHub or the network failed for a moment (`infra`): nothing about the change itself, so it runs again after a fresh read. */
  | { kind: "retry"; reason: string; infra?: true }
  /** Any other refusal (the fork is gone, the repository is archived, the pack is too large, ...): a failed try with git's own words. */
  | { kind: "failed"; reason: string };


export function pushFailure(stderr: string, denied: string): PushFailure {
  const err = stderr.replace(/\s+/g, " ").trim().slice(0, 200);
  if (/stale info/i.test(err)) return { kind: "superseded", reason: "the branch moved before the push" };
  if (WORKFLOWS_REFUSAL.test(stderr)) return { kind: "workflows", reason: WORKFLOWS_REASON };
  if (/denied|403|permission|not allowed|protected branch|declined|GH013/i.test(err)) return { kind: "denied", reason: denied };
  if (/fetch first|non-fast-forward|\[rejected\]/i.test(err)) return { kind: "retry", reason: "GitHub rejected the push: the branch on GitHub moved since it was read" };
  if (!LASTING_PUSH.test(err) && TRANSIENT_PUSH.test(err)) return { kind: "retry", reason: `the push failed: ${err}`, infra: true };
  return { kind: "failed", reason: `the push failed: ${err}` };
}

/** A refusal that stays, whatever else git says with it (a refused pack also hangs up the connection): an HTTP 4xx but 429, a missing or read-only repository, a pack over GitHub's limits. */
const LASTING_PUSH = /\b(?:HTTP|returned error:?) ?4(?!29)\d\d\b|repository not found|not found|read-only|archived|too large|exceeds|larger than/i;
/** git's words for a server or network failure that passes: HTTP 5xx or 429, a timeout, a dropped or refused connection, a rate limit, DNS. */
const TRANSIENT_PUSH = /\b(?:HTTP|error:?|returned error:?) ?(?:5\d\d|429)\b|\b(?:500|502|503|504) (?:Internal|Bad|Service|Gateway)|timed? ?out|timeout|connection (?:reset|refused|closed|timed)|reset by peer|early EOF|unexpected disconnect|the remote end hung up unexpectedly|could not resolve host|temporary failure in name resolution|rate limit|try again later|ECONN(?:RESET|REFUSED)|ETIMEDOUT|EAI_AGAIN/i;

/**
 * An exception of a fix-up or conflict merge that passes: a GitHub read that timed out or was rate limited, a network error, a
 * workspace or Task Runner that went away. Any other one (a code error among them) is a failed try with its message.
 */
export function transientError(e: unknown): boolean {
  if (e instanceof Transient || infraFailure(e)) return true;
  if (e instanceof GithubError) return e.status === 429 || e.status >= 500;
  const msg = String((e as Error)?.message ?? e);
  return (!LASTING_PUSH.test(msg) && TRANSIENT_PUSH.test(msg)) || TRANSIENT_ERROR.test(msg) || (e as { code?: unknown })?.code === "ECONNRESET";
}
/**
 * An exception of the workspace's infrastructure, by the layer that raised it, whatever its words: the cluster API refused or failed
 * (an exec that could not be opened, an API server or kubelet error), the exec connection closed before the command's exit status, or
 * the workspace's pod is gone or not running. Never the output of a command that ran.
 */
export function infraFailure(e: unknown): boolean {
  return e instanceof WorkspaceInfraError || e instanceof KubeError;
}
/** Words of a workspace pod or Task Runner that went away, and of Node's network errors. */
const TRANSIENT_ERROR = /socket hang up|fetch failed|ENOTFOUND|EPIPE|the workspace did not come back|workspace (?:pod )?(?:was )?(?:lost|gone|evicted|deleted)|pod (?:was )?(?:lost|evicted|deleted)|runner (?:was )?(?:lost|gone)|lease (?:was )?(?:lost|expired)/i;
