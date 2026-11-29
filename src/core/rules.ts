// Constants and pure helpers of the automatic merge rule, the merge queue and the default branch's CI. No imports, so the web
// client can use them.

/** Type labels whose PRs may merge without asking. */
const RULE_LABELS = ["bugfix", "infra"];
/** Sizes that may merge without asking. */
const RULE_SIZES = ["S", "M"];
/** Tiers that count as on the whitelist. */
type Tier = "whitelisted" | "not" | "allow" | "deny";
const RULE_TIERS: Tier[] = ["whitelisted", "allow"];

/**
 * The PRs that go through review, fix-up and merge with nobody starting them: small and
 * medium bug fixes (and infra) from whitelisted authors, the merge rule's own criteria, with a label no unsure referee settled,
 * no needs-decision flag and no duplicate among the repo's open and merged PRs.
 */
export const autoEligible = (p: { label: string | null; size: string; tier: string; labelUnsure?: boolean; needsDecisionFlag: boolean; duplicates?: unknown }): boolean =>
  !p.duplicates && !!p.label && RULE_LABELS.includes(p.label) && RULE_SIZES.includes(p.size) && (RULE_TIERS as string[]).includes(p.tier) && !p.labelUnsure && !p.needsDecisionFlag;

/** A PR whose mergeable state stayed unknown for several checks reads is requested once from GitHub's REST endpoint (src/merge/mergeable.ts); a null answer asks a person. */
export const UNKNOWN_REREADS = 1;

/**
 * The merge step's refusal of a PR that GitHub reports behind its base on a default branch that requires up-to-date branches. The conflict
 * step then merges the base into the branch (an update of ours, which keeps the approval), and the PR merges once CI is green on the new head.
 */
export const BEHIND_REFUSAL = "behind the default branch, which requires branches to be up to date before merging";
/**
 * The merge step's refusal of a PR whose green CI ran on a default branch that has changed since in what the PR touches (src/merge/fresh.ts).
 * The conflict step then merges the base into the branch, as for BEHIND_REFUSAL, and the PR merges once CI is green on the new head.
 */
export const STALE_CI_REFUSAL = "CI ran on an older default branch";
/** GitHub's refusal of a merge because the head is not up to date with its base (gh's and the API's wording). */
export const UP_TO_DATE_REFUSAL = /not up to date with the base branch|head branch is out of date|branch is not up to date|base branch was modified/i;
/** Why a batch whose PR is behind a default branch that requires up-to-date branches is closed and rebuilt on it (the start of its summary). */
export const BEHIND_REBUILT = "the batch PR is behind";
/** Rebuilds of a batch lineage in a row for being behind after which the default branch counts as outrunning its CI (src/merge/batch.ts). */
export const BEHIND_REBUILDS = 3;
/**
 * The summary of an active batch that the default branch outran BEHIND_REBUILDS times in a row: it waits to be rebuilt, and the repo's
 * direct merges and branch updates no longer wait for it. Only that note starts an active batch's summary with BEHIND_REBUILT.
 */
export const batchOutrun = (summary: string | null | undefined): boolean => !!summary?.startsWith(BEHIND_REBUILT);
/** CI lets a head merge only once it passed, also where a person approved the merge and in a repo that has no CI. */
export const ciAllows = (ci: string | null | undefined): boolean => ci === "success";

/**
 * How long a branch AutoCraft updated from the default branch may go with no CI reported at its new head before the repo's update line
 * moves past it: CI_REPORT_FACTOR times the median time the repo's recent default-branch heads took from first seen to settled, within
 * [CI_REPORT_MIN_MS, CI_REPORT_MAX_MS]; with fewer than CI_REPORT_HISTORY_MIN such heads, CI_REPORT_DEFAULT_MS.
 */
const CI_REPORT_DEFAULT_MS = 30 * 60_000;
const CI_REPORT_FACTOR = 2;
const CI_REPORT_MIN_MS = 10 * 60_000;
const CI_REPORT_MAX_MS = 2 * 60 * 60_000;
const CI_REPORT_HISTORY_MIN = 5;
export function ciReportBound(durations: readonly number[]): number {
  if (durations.length < CI_REPORT_HISTORY_MIN) return CI_REPORT_DEFAULT_MS;
  const sorted = [...durations].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.min(CI_REPORT_MAX_MS, Math.max(CI_REPORT_MIN_MS, CI_REPORT_FACTOR * median));
}

type Size = "S" | "M" | "L";

/**
 * The PR's head commit as best known: the checks table's when it was fetched after the mirror last saw the PR change, else the mirror's.
 */
export function headOf(r: { head_oid: string | null; updated_at: string | null; c_head: string | null; c_at: string | null }): string | null {
  if (r.c_head && r.c_at && (!r.updated_at || r.c_at > r.updated_at)) return r.c_head;
  return r.head_oid ?? r.c_head;
}
/** Same S and M bounds as the dashboard's size column; its L and XL are both L here. */
export function sizeOf(linesChanged: number): Size {
  return linesChanged <= 50 ? "S" : linesChanged <= 300 ? "M" : "L";
}

/** Approval attempts per CI run before the PR is left to a person. */
export const MAX_FAILURES = 2;
/** Automatic fix-up rounds of a PR's pre-merge defects over its whole life; a round that brings a defect back stops them sooner. */
export const PREMERGE_FIX_ROUNDS = 3;
/** How long a failed try waits before the next one. */
const RETRY_AFTER_MS = 3600_000;
const SLOW_RETRY_MS = 6 * RETRY_AFTER_MS;
/**
 * Waits before AutoCraft runs an errored verification of a head again (an error is its own: the build, the plan, a lost task), after the
 * 1st, 2nd and later errors there: an hour, then 6 hours, for about a day. After the last one the error is a person's to settle.
 */
const VERIFY_ERROR_RETRY_MS = [RETRY_AFTER_MS, SLOW_RETRY_MS, SLOW_RETRY_MS, SLOW_RETRY_MS, SLOW_RETRY_MS];

/** When an errored verification runs again (ms); null for a verification in another state, and once its retries are used up. `errors`: the runs made over an error at its head so far. */
export function verifyRetryAt(v: { state: string; finishedAt: string | null; errors?: number | null }): number | null {
  if (v.state !== "error" || !v.finishedAt) return null;
  const d = VERIFY_ERROR_RETRY_MS[Number(v.errors ?? 0)];
  return d === undefined ? null : Date.parse(v.finishedAt) + d;
}

/** The checks a repo starts with as optional: SonarCloud's scan and its analysis report fail no merge. */
export const DEFAULT_OPTIONAL_CHECKS: readonly string[] = ["sonarcloud / SonarCloud Scan", "SonarCloud Code Analysis"];

/** The plain line of a PR or batch whose CI passes because its failing checks fail only where the red default branch fails (src/mainci/no-new.ts). */
export const passesNote = (checks: readonly string[]): string => `CI fails only where main fails (${checks.join(", ")})`;

/** Pushes GitHub refuses because they touch `.github/workflows` without the workflows permission (GitHub App) or scope (OAuth token). */
export const WORKFLOWS_REFUSAL = /refusing to allow an? (GitHub App|OAuth App|Personal Access Token|integration)[^\n]*workflow/i;
/** The reason recorded when GitHub refuses a push for changing CI workflow files (src/github/push-error.ts). */
export const WORKFLOWS_REASON = "GitHub refused the push: it changes CI workflow files (.github/workflows), and AutoCraft's GitHub identity has no permission to write workflows. Grant the GitHub App the Workflows permission (read and write), or merge the base branch into the pull request on GitHub";
/** Base branch names a conflict merge accepts. */
export const BASE_NAME = /^[A-Za-z0-9._/-]+$/;

/**
 * A failure log that cannot be read yet (the run still goes on, GitHub has no log to download yet) is recorded as `unread` and
 * read again after these delays, then once per the last delay for as long as the head stays the same (src/mainci/no-new.ts).
 */
export const CIFIX_UNREAD_DELAYS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];

/** The infrastructure layer a failure is proven to come from (src/github/push-error.ts infraOf): a workspace's pod or exec, or GitHub, the network or a model call nobody took. */
export type InfraKind = "workspace" | "service";
/** When the next try after the `n`th (1-based) of a series is due: `delays` in turn, then the last one again for every further try. */
export const repeatAfter = (lastMs: number, n: number, delays: readonly number[]): number => lastMs + delays[Math.min(Math.max(n, 1), delays.length) - 1]!;

/** Setting that holds the pipeline account's login, recorded wherever the pipeline pushes as that account. */
export const PIPELINE_LOGIN_KEY = "pipeline_login";

/** Build-tool (check) calls one patch-writing model call may make, and the wall time they may take in all. */
export const CHECK_MAX_CALLS = 6;
export const CHECK_MAX_WALL_MS = 45 * 60_000;
/** Lines of command output the tool returns to the model. */
export const CHECK_OUTPUT_LINES = 150;

/**
 * Value of the `pipeline_enabled` setting: "1" is on, "drain" is draining (no new jobs; jobs already running keep their writes),
 * anything else is off (running jobs stop writing).
 */
export const PIPELINE_DRAIN = "drain";
/** Whether a job's GitHub writes pass the pipeline switch: on, or draining. */
export const pipelineWrites = (value: string | undefined): boolean => value === "1" || value === PIPELINE_DRAIN;
