// A formal "changes requested" review by someone with write access blocks the merge. GitHub's rule: a
// reviewer's CHANGES_REQUESTED stands, across pushes, until that reviewer approves or the review is dismissed.
// Comments and COMMENTED reviews neither block nor clear it. `reviewDecision` alone cannot decide this: it is
// null when the repo does not require reviews.
//
// Live reads (GraphQL `latestOpinionatedReviews(writersOnly: true)`) are decided on write access, because
// `authorAssociation` is relative to the viewer: a private org member can show as CONTRIBUTOR or NONE.
import type { Querier } from "../mirror.ts";
import { ownerOf } from "../owners.ts";

export type ReviewFact = { id?: string | null; author: string | null; association: string | null; state: string | null; at: string | null };

/** Selection of the latest review per reviewer with write access, shared by every live read. */
export const FORMAL_REVIEWS = "latestOpinionatedReviews(first: 100, writersOnly: true) { nodes { id author { login } authorAssociation createdAt submittedAt state } }";

/** Logins of a live writers-only read whose latest review is CHANGES_REQUESTED. */
const blockedByWriters = (formal: ReviewFact[]): string[] => formal.filter((r) => r.state === "CHANGES_REQUESTED" && r.author).map((r) => r.author!).sort();

const REASON = "changes requested by a maintainer";
const reasonFor = (by: string[]): string => `${REASON} (${by.join(", ")})`;

/** Why a live writers-only read blocks the merge, or null. */
export function refuseLive(formal: ReviewFact[], decision?: string | null): string | null {
  const by = blockedByWriters(formal);
  if (by.length) return reasonFor(by);
  return decision === "CHANGES_REQUESTED" ? REASON : null;
}

const SMALL_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewDecision ${FORMAL_REVIEWS} } } }`;
type Formal = { id?: string; author?: { login?: string } | null; authorAssociation?: string; submittedAt?: string; createdAt?: string; state?: string };

/** The writers-only reviews as facts. */
const factsOf = (nodes: Formal[]): ReviewFact[] =>
  nodes.map((n) => ({ id: n.id ?? null, author: n.author?.login ?? null, association: n.authorAssociation ?? null, state: n.state ?? null, at: n.submittedAt ?? n.createdAt ?? null }));

/** A small live read of one PR's formal reviews. Returns the block reason or null; a failed read returns undefined. */
async function readGate(q: Querier, owner: string, repo: string, number: number, log: (line: string) => void = () => {}): Promise<string | null | undefined> {
  try {
    const res = await q.query(SMALL_QUERY, { owner, name: repo, number });
    const pr = res?.repository?.pullRequest;
    if (!pr) throw new Error("no such PR");
    return refuseLive(factsOf((pr.latestOpinionatedReviews?.nodes ?? []) as Formal[]), pr.reviewDecision);
  } catch (e) {
    log(`  ${repo}#${number}: could not read its reviews (${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 200)})`);
    return undefined;
  }
}

/** Just before a merge: a live read of the PR's formal reviews. `blocked`: a maintainer's changes-requested review stands, and the caller must not merge. Null when the read fails, so the caller skips the PR this run instead of merging blind. */
export async function liveGateChecked(q: Querier, repo: string, number: number, log: (line: string) => void): Promise<{ blocked: string | null } | null> {
  const blocked = await readGate(q, ownerOf(repo), repo, number, log);
  return blocked === undefined ? null : { blocked };
}
