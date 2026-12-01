// Whether the commit a PR head pins a tracked repo to is on that repo's default branch (an ancestor of its head, or the head
// itself). A merge goes into a car only with every such pin there (src/item/next.ts linkNext); a pin that is not is checked
// again when the upstream's default branch moves. Read from GitHub by the sync, never in an item's step.
import type { Field } from "../github/aliased.ts";
import { perAlias } from "../github/aliased.ts";
import type { Querier } from "../mirror.ts";
import type { DepPin } from "./reader.ts";

/** GitHub's answer for one commit: the default branch head it compared with, and whether that branch holds the commit. */
export type Reading = { main: string; on: boolean };

const SHA = /^[0-9a-f]{40}$/;

/** The commit a pin builds: the one the lockfile resolved, else a full `rev`; null when neither says (a branch with no lockfile). */
export function pinCommit(p: Pick<DepPin, "how" | "ref" | "commit">): string | null {
  const c = (p.commit ?? (p.how === "rev" ? p.ref : null))?.toLowerCase() ?? null;
  return c && SHA.test(c) ? c : null;
}

/** One commit of an upstream to check: `slug` its `owner/name`, `main` its default branch head in the mirror, when known. */
export type DefaultAsk = { slug: string; commit: string; main: string | null };

const compareField = (slug: string, commit: string): Field => {
  const [o, n] = slug.split("/") as [string, string];
  return {
    vars: { o, n, h: commit },
    decl: "$o: String!, $n: String!, $h: String!",
    body: "repository(owner: $o, name: $n) { defaultBranchRef { target { oid } compare(headRef: $h) { status } } }",
  };
};

type CompareNode = { defaultBranchRef?: { target?: { oid?: string } | null; compare?: { status?: string } | null } | null } | null;

/**
 * Whether each commit is on its upstream's default branch, by `<slug>@<commit>`: GitHub's comparison of the default branch with
 * the commit (BEHIND or IDENTICAL: the branch holds it). A commit that is the mirror's default branch head needs no read. A
 * commit GitHub could not compare is left out: the caller counts the read as failed. Rate limits and transient failures throw.
 */
export async function readOnDefault(client: Querier, asks: readonly DefaultAsk[]): Promise<Map<string, Reading>> {
  const out = new Map<string, Reading>();
  const todo: DefaultAsk[] = [];
  for (const a of new Map(asks.map((a) => [defaultKey(a.slug, a.commit), a])).values()) {
    if (a.main && a.main.toLowerCase() === a.commit) out.set(defaultKey(a.slug, a.commit), { main: a.main.toLowerCase(), on: true });
    else todo.push(a);
  }
  for (let i = 0; i < todo.length; i += PER_QUERY) {
    const chunk = todo.slice(i, i + PER_QUERY);
    const answers = await perAlias(client, chunk.map((a) => compareField(a.slug, a.commit)));
    chunk.forEach((a, j) => {
      const got = answers[j]!;
      if ("error" in got) return;
      const ref = (got.node as CompareNode)?.defaultBranchRef;
      const main = ref?.target?.oid?.toLowerCase();
      const status = ref?.compare?.status;
      if (!main || !status) return;
      out.set(defaultKey(a.slug, a.commit), { main, on: status === "BEHIND" || status === "IDENTICAL" });
    });
  }
  return out;
}

const PER_QUERY = 20;

export const defaultKey = (slug: string, commit: string): string => `${slug.toLowerCase()}@${commit.toLowerCase()}`;
