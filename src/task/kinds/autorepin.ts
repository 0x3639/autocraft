// The autorepin preset of `do` (design 7.1). A pull request that pins another tracked repository's crates to a commit of an
// unmerged pull request is repinned, once that pull request is merged, to its merge commit; with `via <branch>`, to the first
// commit of that branch's first-parent history that holds the merge, so nothing else of the branch comes along. The harness
// finds the commit (the pod has no GitHub access); the session sets the revs and rebuilds Cargo.lock in its pod, and the push
// goes through the gate like any other `do` push.
import { createHash } from "node:crypto";
import type { Db } from "../../db/index.ts";
import type { ItemKey } from "../../item/contract.ts";
import { loadTrackedRepos } from "../../data/control/index.ts";
import { InfraError } from "../../effects/infra.ts";
import { exec, fixupDir, Git } from "../../fixup/git.ts";
import { t } from "../../i18n/index.ts";
import { ownedBy, ownerOf, slugOf } from "../../owners.ts";
import { gh } from "../../review/diff.ts";
import { parseBranch, parsePrRef, type PrRef } from "./repin-manifest.ts";

/** The preset's fixed instruction (design 7.1); the harness adds the commit it found. */
export const AUTOREPIN_INSTRUCTION = "Update the pins and rebuild the lockfile in the pod.";
/** How long a merge may take to reach the `via` branch before the autorepin ends. */
export const VIA_MAX_MS = 7 * 86_400_000;

/** The pull request an autorepin follows, and the branch it pins through. */
export type RepinTarget = { ref: PrRef; via: string | null };

/** The command's argument as written (`<pull request> [via <branch>]`, or `off`); null when it is neither. */
export function repinTarget(text: string | null): RepinTarget | "off" | null {
  const m = /^\s*(\S+)(?:\s+via\s+(\S+))?\s*$/i.exec(text ?? "");
  if (!m) return null;
  if (m[1]!.toLowerCase() === "off") return m[2] === undefined ? "off" : null;
  const ref = parsePrRef(m[1]!);
  const via = m[2] === undefined ? null : parseBranch(m[2]);
  return ref && (m[2] === undefined || via) ? { ref, via } : null;
}

/** The pin: the commit to set, a wait on the upstream pull request, or why nothing is repinned. */
export type RepinPin =
  | { state: "ready"; dep: ItemKey; commit: string; what: string }
  | { state: "wait"; on: ItemKey; why: string }
  | { state: "ended"; why: string };

export type MergeRead = { defaultBranch: string | null; state: string; base: string; mergedAt: string | null; mergeCommit: string | null } | null;
/** GitHub and git, so tests can replace them. */
export type RepinDeps = {
  /** The tracked repositories by name. */
  tracked(db: Db): Promise<string[]>;
  /** The upstream pull request as GitHub has it now; null when GitHub returns none. */
  merge(dep: ItemKey): Promise<MergeRead>;
  /** Whether the branch as it is now holds `sha`, and the oldest commit of its first-parent history that does. */
  onBranch(dep: ItemKey, branch: string, sha: string): Promise<{ on: boolean; first: string }>;
  now(): number;
};

const SHA = /^[0-9a-f]{40}$/;
const refText = (dep: ItemKey): string => `${slugOf(dep.repo)}#${dep.number}`;

const MERGE_QUERY = `query($owner: String!, $name: String!, $n: Int!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequest(number: $n) { state baseRefName mergedAt mergeCommit { oid } }
  }
}`;
type MergeJson = { data?: { repository?: { defaultBranchRef?: { name: string } | null; pullRequest?: { state: string; baseRefName: string; mergedAt?: string | null; mergeCommit?: { oid: string } | null } | null } | null } };

/**
 * The oldest commit of `tip`'s first-parent history that holds `sha` (an ancestor of `tip`): `sha` itself when that history
 * passes through it, else the merge that brought it in. Once a commit of that history holds it every later one does, so the
 * history is searched by halves.
 */
async function firstHolding(git: Git, sha: string, tip: string): Promise<string> {
  const chain = (await git.must(["rev-list", "--first-parent", tip, `^${sha}`])).split("\n").map((x) => x.trim()).filter(Boolean);
  if (!chain.length) return sha;
  const holds = async (c: string): Promise<boolean> => {
    const r = await git.git(["merge-base", "--is-ancestor", sha, c]);
    if (r.code !== 0 && r.code !== 1) throw new Error(`git merge-base failed: ${r.stderr.trim()}`);
    return r.code === 0;
  };
  let lo = 0, hi = chain.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (await holds(chain[mid]!)) lo = mid;
    else hi = mid - 1;
  }
  const first = chain[lo]!;
  const parent = (await git.git(["rev-parse", "--verify", "--quiet", `${first}^1`])).stdout.trim();
  return parent === sha ? sha : first;
}

export const repinDeps: RepinDeps = {
  tracked: async (db) => [...(await loadTrackedRepos(db)).keys()],
  async merge(dep) {
    const r = await gh(["api", "graphql", "-f", `query=${MERGE_QUERY}`, "-f", `owner=${ownerOf(dep.repo)}`, "-f", `name=${dep.repo}`, "-F", `n=${dep.number}`]);
    if (r.code !== 0) throw new InfraError("github", `${refText(dep)} could not be read: ${r.err.trim().split("\n")[0] ?? r.code}`);
    const pr = (JSON.parse(r.out) as MergeJson).data?.repository;
    const p = pr?.pullRequest;
    if (!p) return null;
    return { defaultBranch: pr?.defaultBranchRef?.name ?? null, state: p.state, base: p.baseRefName, mergedAt: p.mergedAt ?? null, mergeCommit: p.mergeCommit?.oid ?? null };
  },
  async onBranch(dep, branch, sha) {
    const git = new Git(exec, fixupDir(), dep.repo);
    let tip: string;
    try {
      tip = await git.fetchBase(ownerOf(dep.repo), dep.repo, branch, `refs/repin/branch/${createHash("sha256").update(branch).digest("hex")}`);
    } catch (e) {
      throw new InfraError("github", `${slugOf(dep.repo)}'s branch ${branch} could not be fetched: ${(e as Error).message}`, { cause: e });
    }
    // The fetch brought every commit the branch holds: one that is not here is not on it.
    if ((await git.git(["cat-file", "-e", `${sha}^{commit}`])).code !== 0) return { on: false, first: sha };
    const r = await git.git(["merge-base", "--is-ancestor", sha, tip]);
    if (r.code !== 0 && r.code !== 1) throw new Error(`the merge commit could not be looked up on ${slugOf(dep.repo)}'s ${branch}: ${r.stderr.trim()}`);
    return r.code === 0 ? { on: true, first: await firstHolding(git, sha, tip) } : { on: false, first: sha };
  },
  now: () => Date.now(),
};

/** The tracked repository a command's pull request names (case-insensitive name; the owner, when written, must match). */
async function depOf(db: Db, ref: PrRef, deps: RepinDeps): Promise<ItemKey | null> {
  const name = (await deps.tracked(db)).find((n) => n.toLowerCase() === ref.name.toLowerCase());
  if (!name || (ref.owner !== null && !ownedBy(name, ref.owner))) return null;
  return { repo: name, number: ref.number };
}

/**
 * The commit an autorepin pins to, read from GitHub now: the upstream pull request's merge commit, which must be on the
 * default branch (or, with `via`, on the default branch or the named one); with `via`, the first commit of that branch's
 * first-parent history that holds it. Not merged yet, or not on `via` yet within VIA_MAX_MS of the merge: a wait on the upstream
 * pull request. Closed unmerged, merged elsewhere, or no longer on its branch: ended, with the reason. A GitHub read that fails
 * is an InfraError (layer github).
 */
export async function repinPin(db: Db, target: RepinTarget, deps: RepinDeps = repinDeps): Promise<RepinPin> {
  const dep = await depOf(db, target.ref, deps);
  const written = `${target.ref.owner ? `${target.ref.owner}/` : ""}${target.ref.name}#${target.ref.number}`;
  if (!dep) return { state: "ended", why: t("{ref} is not in a repository AutoCraft tracks.", { ref: written }) };
  const ref = refText(dep);
  const m = await deps.merge(dep);
  if (!m) return { state: "ended", why: t("GitHub has no pull request {ref}.", { ref }) };
  if (m.state === "CLOSED") return { state: "ended", why: t("{ref} was closed without merging.", { ref }) };
  if (m.state !== "MERGED") return { state: "wait", on: dep, why: t("{ref} is not merged yet.", { ref }) };
  const main = m.defaultBranch;
  const via = target.via;
  if (!main) throw new InfraError("github", `GitHub returned no default branch for ${slugOf(dep.repo)}`);
  if (m.base !== main && m.base !== via) {
    return { state: "ended", why: t("{ref} was merged into {base}, not into the default branch {main}.", { ref, base: m.base, main }) };
  }
  const sha = m.mergeCommit ?? "";
  if (!SHA.test(sha)) throw new InfraError("github", `GitHub returned no merge commit for ${ref}`);
  if (m.base === main && !(await deps.onBranch(dep, main, sha)).on) {
    return { state: "ended", why: t("The merge commit of {ref} is no longer on the default branch {main}.", { ref, main }) };
  }
  if (!via) return { state: "ready", dep, commit: sha, what: t("the merge commit of {ref}", { ref }) };
  const b = await deps.onBranch(dep, via, sha);
  if (!b.on) {
    if (m.base === via) return { state: "ended", why: t("The merge commit of {ref} is no longer on {via}.", { ref, via }) };
    const mergedAt = Date.parse(m.mergedAt ?? "");
    if (Number.isFinite(mergedAt) && deps.now() - mergedAt > VIA_MAX_MS) {
      return { state: "ended", why: t("{ref} has not reached {via} within 7 days of its merge.", { ref, via }) };
    }
    return { state: "wait", on: dep, why: t("{ref} is merged but not on {via} yet.", { ref, via }) };
  }
  return {
    state: "ready", dep, commit: b.first,
    what: b.first === sha ? t("the merge commit of {ref}, on {via}", { ref, via }) : t("the first {via} commit that holds {ref}", { ref, via }),
  };
}

/** The instruction an autorepin's session gets once its commit is known: the fixed instruction, made exact. */
export function autorepinInstruction(pin: Extract<RepinPin, { state: "ready" }>): string {
  const dep = slugOf(pin.dep.repo);
  return [
    `Autorepin: ${AUTOREPIN_INSTRUCTION}`,
    `The commit to pin to is ${pin.commit} (${pin.what}).`,
    `In every Cargo.toml, set the \`rev\` of each git dependency on https://github.com/${dep} (dependencies of every kind, [workspace.dependencies], [patch]) to ${pin.commit}. Leave sources on ${dep} without a \`rev\` (a branch, a tag) as they are.`,
    "Then rebuild Cargo.lock in the pod so it matches: fetch the dependencies, update only the repinned packages, and build to check the workspace still compiles. Cargo.lock may change only those packages and what the new commit brings with them.",
    "Change nothing else. If the pull request pins nothing on that repository with a `rev`, change nothing and report failed, saying so.",
  ].join("\n");
}
