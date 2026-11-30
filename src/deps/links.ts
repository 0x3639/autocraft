// Item-to-item relations found without a command: a PR whose head pins a tracked repo to a commit or branch of one of that
// repo's open PRs (its manifests, read from GitHub once per head), or whose text says it depends on a PR of another tracked
// repo. The reducer calls refreshItemLinks before an open PR's step, outside its transaction (src/item/reduce.ts).
import type { Db } from "../db/index.ts";
import { addCommandLink, loadPrDeps, loadRepoDeps, openPrsOnOwnBranch, openPrsWithCommit, replaceLinks, savePrDeps, type LinkSource } from "../data/deps/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import type { ItemKey } from "../item/contract.ts";
import { knownOwner } from "../owners.ts";
import type { Task } from "../task/contract.ts";
import { parsePrRef, repinTarget, trackedDep } from "../task/kinds/repin-manifest.ts";
import { gh } from "../task/review/diff.ts";
import { DEP_FILES, readDeps, trackedPins, type DepPin, type DepRead } from "./reader.ts";

const slug = (name: string): string | null => { const o = knownOwner(name); return o ? `${o}/${name}` : null; };
const SHA = /^[0-9a-f]{40}$/;

/** Words that say a PR needs another one first; the references after them on the same line are what it waits on. */
const NEEDS = /\b(?:depends\s+on|depend\s+on|dependent\s+on|needs|requires|blocked\s+by|built\s+on)\b:?/i;
const REF = /(?:https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/\d+|(?:[A-Za-z0-9-]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*#\d+)/g;

/** The items of other tracked repos a PR's text says it depends on (`depends on owner/name#12`, `needs name#3`, a PR link). */
export function bodyRefs(body: string, self: string, tracked: readonly string[]): ItemKey[] {
  const out = new Map<string, ItemKey>();
  for (const line of body.split("\n")) {
    const m = NEEDS.exec(line);
    if (!m) continue;
    for (const r of line.slice(m.index + m[0].length).matchAll(REF)) {
      const ref = parsePrRef(r[0]);
      const k = ref ? trackedDep(tracked, ref) : null;
      if (k && k.repo !== self) out.set(`${k.repo}#${k.number}`, k);
    }
  }
  return [...out.values()];
}

/**
 * The open PRs of tracked repos a head's pins name: a `rev` (or the commit the lockfile resolved) that is an open PR's head or
 * one of its commits, or a `branch` that is an open PR's branch in that repo itself. `pin`: the commit or branch.
 */
export async function pinnedPrs(db: Db, self: string, byUpstream: ReadonlyMap<string, DepPin[]>): Promise<{ on: ItemKey; pin: string }[]> {
  const out = new Map<string, { on: ItemKey; pin: string }>();
  for (const [upstream, pins] of byUpstream) {
    if (upstream === self) continue;
    for (const p of pins) {
      const commit = p.how === "rev" ? (p.commit ?? p.ref ?? "").toLowerCase() : "";
      const numbers = SHA.test(commit) ? await openPrsWithCommit(db, upstream, commit)
        : p.how === "branch" && p.ref && slug(upstream) ? await openPrsOnOwnBranch(db, upstream, p.ref, slug(upstream)!) : [];
      // The newest PR that holds the commit: an older one it was cut from merges with it.
      const n = numbers[0];
      if (n !== undefined) out.set(`${upstream}#${n}`, { on: { repo: upstream, number: n }, pin: commit || p.ref! });
    }
  }
  return [...out.values()];
}

/** Reads the dependency manifests of `owner/name` at a commit from GitHub; null when GitHub could not be read. */
export type HeadFiles = (slug: string, sha: string) => Promise<Map<string, string> | null>;

/** The query of one commit's dependency manifests: `f<j>` is DEP_FILES[j], at the expression `$e<j>` (`<sha>:<path>`). */
export function headFilesQuery(): string {
  const fields = DEP_FILES.map((_, j) => `f${j}: object(expression: $e${j}) { __typename ... on Blob { text isTruncated } }`).join(" ");
  const decl = DEP_FILES.map((_, j) => `$e${j}: String!`).join(", ");
  return `query($o: String!, $n: String!, ${decl}) { repository(owner: $o, name: $n) { ${fields} } }`;
}

export const ghHeadFiles: HeadFiles = async (s, sha) => {
  const [owner, name] = s.split("/") as [string, string];
  const args = ["api", "graphql", "-f", `query=${headFilesQuery()}`, "-f", `o=${owner}`, "-f", `n=${name}`, ...DEP_FILES.flatMap((p, j) => ["-f", `e${j}=${sha}:${p}`])];
  const r = await gh(args);
  if (r.code !== 0) return null;
  type Obj = { __typename?: string; text?: string | null; isTruncated?: boolean } | null;
  const repo = (JSON.parse(r.out) as { data?: { repository?: Record<string, Obj> | null } }).data?.repository;
  if (!repo) return null;
  const out = new Map<string, string>();
  for (const [j, p] of DEP_FILES.entries()) {
    const o = repo[`f${j}`];
    if (o?.__typename === "Blob" && typeof o.text === "string" && !o.isTruncated) out.set(p, o.text);
  }
  return out;
};

export type LinkDeps = { files: HeadFiles; now: () => string };
const LINK_DEPS: LinkDeps = { files: ghHeadFiles, now: () => new Date().toISOString() };

/**
 * Brings an open PR's found links up to date before its step: the head's manifests are read once per head, only in a repo
 * whose default branch depends on a tracked repo; the text's references from the mirror at every call. Returns the items whose
 * dependents changed. A failed GitHub read stores nothing, so the next step reads again; the links of the last read stay.
 */
export async function refreshItemLinks(db: Db, item: ItemKey, o: Partial<LinkDeps> = {}): Promise<ItemKey[]> {
  const d = { ...LINK_DEPS, ...o };
  const it = (await loadItems(db, [item], "text")).get(`${item.repo}#${item.number}`);
  if (!it || it.kind !== "pr" || it.state !== "OPEN" || !it.head_oid) return [];
  const head = it.head_oid;
  const [stored, deps] = await db.together(() => Promise.all([loadPrDeps(db, [item]), loadRepoDeps(db, { repos: [item.repo] })]));
  const at = d.now();
  let read = stored.get(`${item.repo}#${item.number}`) ?? null;
  const s = slug(item.repo);
  if (read?.head !== head && deps.length && s) {
    const files = await d.files(s, head).catch(() => null);
    if (files) {
      const r: DepRead = readDeps(files);
      read = { head, ecosystems: r.ecosystems, pins: r.pins, note: null, readAt: at };
      await savePrDeps(db, item, read);
    }
  }
  const body = it.body ?? "";
  const current = read?.head === head ? read.pins : [];
  // Most PRs pin nothing and name nothing: the tracked repos are read only for one that does.
  const tracked = current.length || NEEDS.test(body) ? [...(await loadTrackedRepos(db)).keys()] : [];
  const pinned = await pinnedPrs(db, item.repo, trackedPins(current, tracked, slug));
  const links: { on: ItemKey; source: LinkSource; head: string | null; pin: string | null }[] = [
    ...pinned.map((p) => ({ on: p.on, source: "manifest" as const, head, pin: p.pin })),
    ...bodyRefs(body, item.repo, tracked).map((on) => ({ on, source: "body" as const, head: null, pin: null })),
  ];
  // A manifest link of an older head stays until this head is read: the pins it found may still hold.
  const sources: LinkSource[] = read?.head === head || !deps.length ? ["manifest", "body"] : ["body"];
  return await replaceLinks(db, item, sources, links.filter((l) => sources.includes(l.source)), at);
}

/** Records the relation of a person's autorepin task when it is inserted: the PR waits on the pull request it follows. */
export async function linkAutorepin(db: Db, task: Task, at: string): Promise<void> {
  if (task.kind !== "do" || task.trigger.preset !== "autorepin" || !task.requestedBy) return;
  const target = repinTarget(task.instruction);
  if (!target || target === "off") return;
  const on = trackedDep([...(await loadTrackedRepos(db)).keys()], target.ref);
  if (on) await addCommandLink(db, task.item, on, task.id, at);
}
