// A formal "changes requested" review by someone with write access holds the PR: no fix-up, CI fix or merge while it stands
// (src/item/next.ts), and every landing reads it live first (src/merge/train/land.ts). Conflict merges go on. GitHub's rule: a
// reviewer's CHANGES_REQUESTED stands, across pushes, until that reviewer approves or the review is dismissed. Comments and
// COMMENTED reviews neither block nor clear it. `reviewDecision` alone cannot decide this: it is null when the repo does not
// require reviews. A reviewer's own command or answer on the item after their review (item_events) is their later instruction:
// their review no longer holds; another writer's still does.
//
// Live reads (GraphQL `latestOpinionatedReviews(writersOnly: true)`) are decided on write access, because
// `authorAssociation` is relative to the viewer: a private org member can show as CONTRIBUTOR or NONE. Each one is stored
// (review_gates). The planner reads the mirror's reviews with it: a login the last live read named is a writer, one a live read
// after the review did not name is not; otherwise the cached repo permission decides, else the association.
import type { Querier } from "../mirror.ts";
import { ownerOf } from "../owners.ts";
import { saveGates } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { AUTO_RULE, type ItemRow } from "../item/contract.ts";

export type ReviewFact = { id?: string | null; author: string | null; association: string | null; state: string | null; at: string | null };

/** Selection of the latest review per reviewer with write access, shared by every live read. */
export const FORMAL_REVIEWS = "latestOpinionatedReviews(first: 100, writersOnly: true) { nodes { id author { login } authorAssociation createdAt submittedAt state } }";

/** Review states that count as a reviewer's opinion; COMMENTED does not. */
const FORMAL_STATES = ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"];
/** Associations taken as write access when no live read or stored permission says. */
const WRITER_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];
const WRITE = new Set(["write", "maintain", "admin"]);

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

/** The last stored live read (review_gates): whether it blocked, the writers whose latest review was CHANGES_REQUESTED, and when. */
export type LiveRead = { blocked: boolean; by: readonly string[]; at: string };

/** Each person's latest command or answer on the item, by lower-case login (src/data/item latestInstructions). */
export type Instructions = ReadonlyMap<string, string>;

const lower = (s: string): string => s.toLowerCase();

/** A person's latest instructions on the item: their commands and answers (`events`), and the approval and start the row keeps. */
export function instructionsOf(events: Instructions | undefined, row: Pick<ItemRow, "approved" | "started">): Map<string, string> {
  const out = new Map(events ?? []);
  for (const by of [row.approved, row.started]) {
    if (!by || by.login === AUTO_RULE) continue;
    const was = out.get(lower(by.login));
    if (was === undefined || by.at > was) out.set(lower(by.login), by.at);
  }
  return out;
}

/** The reviewer gave a command or an answer on the item after `at`, the time of their review. */
const overruled = (login: string, at: string | null, instructed: Instructions): boolean => {
  const i = instructed.get(lower(login));
  return i !== undefined && at !== null && i > at;
};

/**
 * The reviewers whose changes-requested review holds the PR, from the mirror's formal reviews (row order), the last live read
 * and the stored repo permissions (`permission`: undefined when none is stored). An empty list: GitHub's review decision says
 * changes requested and no review names who. Null: nothing holds.
 */
export function standingReviewers(o: {
  reviews: readonly ReviewFact[]; live?: LiveRead | null; permission?: (login: string) => string | undefined; instructed?: Instructions; decision?: string | null;
}): string[] | null {
  const instructed = o.instructed ?? new Map<string, string>();
  const latest = new Map<string, ReviewFact & { author: string }>();
  const ordered = o.reviews.map((r, i) => ({ r, i })).sort((a, b) => (a.r.at ?? "").localeCompare(b.r.at ?? "") || a.i - b.i);
  for (const { r } of ordered) if (r.author && FORMAL_STATES.includes(r.state ?? "")) latest.set(lower(r.author), { ...r, author: r.author });
  const live = o.live ?? null;
  const named = new Set((live?.by ?? []).map(lower));
  const writer = (r: ReviewFact & { author: string }): boolean => {
    if (named.has(lower(r.author))) return true;
    // A live read after the review that does not name the reviewer: no write access, or no longer requesting changes.
    if (live && r.at !== null && live.at > r.at) return false;
    const perm = o.permission?.(r.author);
    return perm !== undefined ? WRITE.has(perm) : WRITER_ASSOCIATIONS.includes(r.association ?? "");
  };
  const by: string[] = [];
  for (const r of latest.values()) if (r.state === "CHANGES_REQUESTED" && writer(r) && !overruled(r.author, r.at, instructed)) by.push(r.author);
  // A review the live read saw and the mirror does not hold yet (none of the reviewer's, or an approval from before the read).
  // Its time is not stored, so only an instruction after the read overrules it.
  for (const login of live?.by ?? []) {
    const m = latest.get(lower(login));
    const lagging = !m || (m.state === "APPROVED" && m.at !== null && m.at < live!.at);
    if (lagging && !overruled(login, live!.at, instructed)) by.push(login);
  }
  if (by.length) return [...new Set(by)].sort();
  const requested = [...latest.values()].some((r) => r.state === "CHANGES_REQUESTED");
  return !requested && o.decision === "CHANGES_REQUESTED" && (!live || live.blocked) ? [] : null;
}

const SMALL_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewDecision ${FORMAL_REVIEWS} } } }`;
type Formal = { id?: string; author?: { login?: string } | null; authorAssociation?: string; submittedAt?: string; createdAt?: string; state?: string };

/** The writers-only reviews as facts. */
const factsOf = (nodes: Formal[]): ReviewFact[] =>
  nodes.map((n) => ({ id: n.id ?? null, author: n.author?.login ?? null, association: n.authorAssociation ?? null, state: n.state ?? null, at: n.submittedAt ?? n.createdAt ?? null }));

/** A small live read of one PR's formal reviews; undefined when it fails. */
async function readReviews(q: Querier, owner: string, repo: string, number: number, log: (line: string) => void): Promise<{ formal: ReviewFact[]; decision: string | null } | undefined> {
  try {
    const res = await q.query(SMALL_QUERY, { owner, name: repo, number });
    const pr = res?.repository?.pullRequest;
    if (!pr) throw new Error("no such PR");
    return { formal: factsOf((pr.latestOpinionatedReviews?.nodes ?? []) as Formal[]), decision: pr.reviewDecision ?? null };
  } catch (e) {
    log(`  ${repo}#${number}: could not read its reviews (${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 200)})`);
    return undefined;
  }
}

/**
 * Just before a merge lands: a live read of the PR's formal reviews, stored for the planner. `blocked`: why a writer's
 * changes-requested review stands, unless that reviewer's own later instruction on the item (`instructed`) overrules it; the
 * caller must not land the PR. Null when the read fails, so the caller skips the PR this pass instead of merging blind.
 */
export async function liveGateChecked(db: Db, q: Querier, repo: string, number: number, log: (line: string) => void, o: { instructed?: Instructions; at?: string } = {}): Promise<{ blocked: string | null } | null> {
  const read = await readReviews(q, ownerOf(repo), repo, number, log);
  if (!read) return null;
  const by = blockedByWriters(read.formal);
  await saveGates(db, [{ repo, number, blocked: refuseLive(read.formal, read.decision) ? 1 : 0, by_login: by.join(","), read_at: o.at ?? new Date().toISOString() }]);
  const instructed = o.instructed ?? new Map<string, string>();
  const standing = read.formal.filter((r) => r.state === "CHANGES_REQUESTED" && r.author && !overruled(r.author, r.at, instructed)).map((r) => r.author!).sort();
  if (standing.length) return { blocked: reasonFor(standing) };
  return { blocked: !by.length && read.decision === "CHANGES_REQUESTED" ? REASON : null };
}
