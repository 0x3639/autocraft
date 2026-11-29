// The CI state merging acts on, read from a PR's stored checks. Pure.

export type CiState = "success" | "failure" | "pending" | "none" | "unknown";
type CheckLike = { name: string; state: string };

/**
 * The CI state merging acts on: the repo's optional checks read as if they had not run, failed or still running
 * (success when nothing else is pending or failing and some other check succeeded). The stored `overall` and
 * `checks` stay as GitHub reported them.
 */
function effectiveOverall(overall: string, checks: CheckLike[], optional: readonly string[]): string {
  if ((overall !== "failure" && overall !== "pending") || !optional.length) return overall;
  const opt = checks.filter((c) => optional.includes(c.name));
  if (!opt.some((c) => c.state === overall)) return overall;
  const rest = checks.filter((c) => !optional.includes(c.name)).map((c) => c.state);
  if (rest.includes("failure")) return "failure";
  if (rest.includes("pending")) return "pending";
  return rest.includes("success") ? "success" : overall === "pending" ? "pending" : "none";
}

/** effectiveOverall with the repo's optional list and the PR's stored checks (JSON text or parsed). */
function effectiveCiWith(optional: readonly string[], overall: string, checks: string | CheckLike[] | null | undefined): string {
  if (overall !== "failure" && overall !== "pending") return overall;
  let list: CheckLike[] = [];
  try { list = typeof checks === "string" ? (JSON.parse(checks) as CheckLike[]) : checks ?? []; } catch { /* unreadable: stays as reported */ }
  return effectiveOverall(overall, list, optional);
}

/**
 * CI at `head` from the stored checks of the PR: "unknown" when they describe another head or none were read, "pending" while workflow
 * runs we approved there have not finished (`approvedRuns`), else what the checks say without the repo's optional ones.
 */
export function ciAt(
  c: { head_oid: string | null; overall: string | null; checks: string | CheckLike[] | null } | null | undefined, head: string, o: { optional: readonly string[]; approvedRuns?: number },
): CiState {
  if (!c || c.head_oid !== head) return "unknown";
  if (o.approvedRuns) return "pending";
  return effectiveCiWith(o.optional, c.overall ?? "none", c.checks) as CiState;
}
