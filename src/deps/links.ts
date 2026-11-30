// Item-to-item relations found without a command: a PR whose head pins a tracked repo to a commit or branch of one of that
// repo's PRs (its manifests, read from GitHub once per head), or whose text says it depends on a PR of another tracked repo.
// The reducer calls refreshItemLinks before the step of an open PR with a goal, outside its transaction (src/item/reduce.ts).
// A manifest link is made only to an open PR, and kept while the head still pins that commit or branch, whatever the other
// PR's state since: next() repins it once that PR merged, or asks once it closed.
import { createHash } from "node:crypto";
import type { Db } from "../db/index.ts";
import { addCommandLink, failPrDeps, ignoreLink, loadLinks, markLinked, loadPrDeps, loadRepoDeps, prsOnOwnBranch, prsWithCommit, replaceLinks, savePrDeps, type LinkSource } from "../data/deps/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { loadItemRows } from "../data/item/index.ts";
import { loadFiles, loadItems, loadLatestMainHeads } from "../data/mirror/index.ts";
import type { ItemKey } from "../item/contract.ts";
import type { Task } from "../task/contract.ts";
import { parsePrRef, repinTarget, trackedDep } from "../task/kinds/repin-manifest.ts";
import { gh } from "../task/review/diff.ts";
import { depsReadDue, DEPS_READ_TIMEOUT_MS, LINKS_FRESH_MS, readsDeps, slugsOf, touchesManifests } from "./policy.ts";
import { DEP_FILES, readDeps, trackedPins, type DepPin, type DepRead } from "./reader.ts";

const SHA = /^[0-9a-f]{40}$/;
const keyOf = (k: ItemKey): string => `${k.repo}#${k.number}`;

/** Words that say a PR needs another one first; the references right after them are what it waits on. */
const NEEDS_WORDS = String.raw`depends\s+on|depend\s+on|dependent\s+on|needs|requires|blocked\s+by|built\s+on`;
const REF_TEXT = String.raw`(?:https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/\d+|(?:[A-Za-z0-9-]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*#\d+)`;
const NEEDS = new RegExp(String.raw`\b(?:${NEEDS_WORDS})\b`, "i");
/** A keyword, then at once one reference, or several joined by commas, `and` or `&`. */
const NEEDS_REFS = new RegExp(String.raw`\b(?:${NEEDS_WORDS})\b:?\s+(${REF_TEXT}(?:\s*(?:,|&|\band\b)\s*${REF_TEXT})*)`, "gi");
const REF = new RegExp(REF_TEXT, "g");

/** The text a person wrote as their own: HTML comments (templates), fenced and inline code, and quoted lines are left out. */
export function ownText(body: string): string {
  return body.replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm, " ")
    .replace(/`[^`\n]*`/g, " ")
    .split("\n").filter((l) => !/^\s*>/.test(l)).join("\n");
}

/**
 * The items of other tracked repos a PR's text says it depends on (`depends on owner/name#12`, `needs name#3`, a PR link):
 * only references right after such words, outside comments, code and quotes. The caller keeps only those that are PRs.
 */
export function bodyRefs(body: string, self: string, tracked: readonly string[]): ItemKey[] {
  const out = new Map<string, ItemKey>();
  for (const m of ownText(body).matchAll(NEEDS_REFS)) {
    for (const r of m[1]!.matchAll(REF)) {
      const ref = parsePrRef(r[0]);
      const k = ref ? trackedDep(tracked, ref) : null;
      if (k && k.repo !== self) out.set(keyOf(k), k);
    }
  }
  return [...out.values()];
}

/** A manifest link: the PR `on` that the commit or branch `pin` names. */
export type PinLink = { on: ItemKey; pin: string };

/**
 * The PRs of tracked repos a head's pins name. A `rev` (or the commit the lockfile resolved) names a PR whose head it is or that
 * holds it among its current commits, never a commit of the upstream's default branch head; a `branch` of the upstream repo
 * itself names that branch's PR only while the PR's head is the commit the lockfile locked. A pin names a PR already linked to
 * it (`kept`) in any state, else the first open one: its head first, then the oldest, which the others were cut from.
 * `mainHead`: the upstream's default branch head in the mirror.
 */
export async function pinnedPrs(db: Db, self: string, byUpstream: ReadonlyMap<string, DepPin[]>, kept: readonly PinLink[] = [], mainHead: (repo: string) => string | null = () => null): Promise<PinLink[]> {
  const out = new Map<string, PinLink>();
  const slugs = await slugsOf(byUpstream.keys());
  for (const [upstream, pins] of byUpstream) {
    if (upstream === self) continue;
    for (const p of pins) {
      let found: { number: number; state: string }[] = [];
      let pin = "";
      if (p.how === "rev") {
        pin = (p.commit ?? p.ref ?? "").toLowerCase();
        if (!SHA.test(pin) || pin === mainHead(upstream)?.toLowerCase()) continue;
        found = await prsWithCommit(db, upstream, pin);
      } else if (p.how === "branch" && p.ref && p.commit && slugs.has(upstream)) {
        pin = p.ref;
        const locked = p.commit.toLowerCase();
        found = (await prsOnOwnBranch(db, upstream, p.ref, slugs.get(upstream)!)).filter((x) => x.headOid?.toLowerCase() === locked);
      }
      const was = found.find((x) => kept.some((k) => k.on.repo === upstream && k.on.number === x.number && k.pin === pin));
      // A linked PR closed without a merge gives way to another that holds the same pin, open first, then merged.
      const instead = was?.state === "CLOSED" ? found.find((x) => x.state === "OPEN") ?? found.find((x) => x.state === "MERGED") : undefined;
      const pick = instead ?? was ?? found.find((x) => x.state === "OPEN");
      if (pick) out.set(`${upstream}#${pick.number}`, { on: { repo: upstream, number: pick.number }, pin });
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
  const r = await gh(args, undefined, DEPS_READ_TIMEOUT_MS);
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
 * Brings the found links of an open PR with a goal up to date before its step (an item nobody started waits on nothing). The
 * head's manifests are read once per head, only where readsDeps says so, within DEPS_READ_TIMEOUT_MS; a failed read is recorded
 * (failPrDeps) and tried again after its backoff, so a GitHub outage never holds the step. The text's references come from the
 * mirror. A refresh at the head and text of the last one, within LINKS_FRESH_MS, reads nothing. Returns the items whose
 * dependents changed.
 */
export async function refreshItemLinks(db: Db, item: ItemKey, o: Partial<LinkDeps> = {}): Promise<ItemKey[]> {
  const d = { ...LINK_DEPS, ...o };
  const it = (await loadItems(db, [item], "text")).get(keyOf(item));
  if (!it || it.kind !== "pr" || it.state !== "OPEN" || !it.head_oid) return [];
  const row = (await loadItemRows(db, [item])).get(keyOf(item));
  if (!row?.goal) return [];
  const head = it.head_oid;
  const body = it.body ?? "";
  const bodyHash = createHash("sha256").update(body).digest("hex").slice(0, 32);
  const [stored, deps, had] = await db.together(() => Promise.all([loadPrDeps(db, [item]), loadRepoDeps(db, { repos: [item.repo] }), loadLinks(db, [item])]));
  const at = d.now();
  let read = stored.get(keyOf(item));
  const own = await slugsOf([item.repo]);
  // A PR on its way to a merge that changes a manifest may add its repo's first pin on a tracked repo.
  const changes = !deps.length && row.goal === "merge" && touchesManifests(((await loadFiles(db, [item])).get(keyOf(item)) ?? []).map((f) => f.path));
  const reads = readsDeps(item.repo, deps.length > 0, own, changes);
  const due = reads && depsReadDue(read, head, Date.parse(at));
  const last = read?.linked;
  if (!due && last?.head === head && last.body === bodyHash && Date.parse(at) - Date.parse(last.at) < LINKS_FRESH_MS) return [];
  if (due) {
    const files = await d.files(own.get(item.repo)!, head).catch(() => null);
    if (files) {
      const r: DepRead = readDeps(files);
      await savePrDeps(db, item, { head, ecosystems: r.ecosystems, pins: r.pins, readAt: at });
      read = { head, ecosystems: r.ecosystems, pins: r.pins, note: null, readAt: at, fail: null, linked: last ?? null };
    } else {
      await failPrDeps(db, item, head, "GitHub did not return the dependency manifests", at);
    }
  }
  const current = read?.head === head ? read.pins : [];
  // Most PRs pin nothing and name nothing: the tracked repos are read only for one that does.
  const tracked = current.length || NEEDS.test(body) ? [...(await loadTrackedRepos(db)).keys()] : [];
  const was = had.from.get(keyOf(item)) ?? [];
  const kept = was.flatMap((l) => (l.source === "manifest" && l.pin ? [{ on: l.on, pin: l.pin }] : []));
  const slugs = current.length ? await slugsOf(tracked) : new Map<string, string>();
  const byUpstream = trackedPins(current, tracked, (n) => slugs.get(n) ?? null);
  const mains = byUpstream.size ? await loadLatestMainHeads(db, [...byUpstream.keys()]) : new Map();
  // A person's ignore keeps a text link out for good, and a pin while the head is the one they said it at.
  const ignores = had.ignored.get(keyOf(item)) ?? [];
  const ignored = new Set(ignores.map((x) => keyOf(x.on)));
  const pinIgnored = new Set(ignores.filter((x) => x.head === head).map((x) => keyOf(x.on)));
  const pinned = (await pinnedPrs(db, item.repo, byUpstream, kept, (r) => mains.get(r)?.head_sha ?? null)).filter((p) => !pinIgnored.has(keyOf(p.on)));
  // Only PRs: an issue or an unknown item it names is not something a merge can wait on.
  const named = bodyRefs(body, item.repo, tracked).filter((k) => !ignored.has(keyOf(k)));
  const kinds = named.length ? await loadItems(db, named, "ref") : new Map<string, { kind: string }>();
  const links: { on: ItemKey; source: LinkSource; head: string | null; pin: string | null }[] = [
    ...pinned.map((p) => ({ on: p.on, source: "manifest" as const, head, pin: p.pin })),
    ...named.filter((k) => kinds.get(keyOf(k))?.kind === "pr").map((on) => ({ on, source: "body" as const, head: null, pin: null })),
  ];
  // A manifest link of an older head stays until this head is read: the pins it found may still hold.
  const sources: LinkSource[] = read?.head === head || !reads ? ["manifest", "body"] : ["body"];
  const changed = await replaceLinks(db, item, sources, links.filter((l) => sources.includes(l.source)), at);
  await markLinked(db, item, head, bodyHash, at);
  return changed;
}

/** Records the relation of a person's autorepin task when it is inserted: the PR waits on the pull request it follows. */
export async function linkAutorepin(db: Db, task: Task, at: string): Promise<void> {
  if (task.kind !== "do" || task.trigger.preset !== "autorepin" || !task.requestedBy) return;
  const target = repinTarget(task.instruction);
  if (!target || target === "off") return;
  const on = trackedDep([...(await loadTrackedRepos(db)).keys()], target.ref);
  if (on) await addCommandLink(db, task.item, on, task.id, at);
}

/**
 * A person's `ignore <pull request>`: the item drops its links to that PR of a tracked repo and keeps them out, the text link
 * for good and a pin while the head stays the current one.
 */
export async function ignoreTextLink(db: Db, item: ItemKey, target: string, at: string): Promise<void> {
  const ref = parsePrRef(target);
  const on = ref ? trackedDep([...(await loadTrackedRepos(db)).keys()], ref) : null;
  const head = (await loadItems(db, [item], "pr")).get(keyOf(item))?.head_oid ?? null;
  if (on) await ignoreLink(db, item, on, head, at);
}
