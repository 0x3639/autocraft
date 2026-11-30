// Read-only clones of the tracked repos an item's repo depends on (repo_deps), at UPSTREAM_DIR/<repo> in its workspace, so a
// session reads an upstream's code and its history since the pin. A workspace has no network: a mirror pod on the workspace's
// volume (runMirrorPod, src/build/workspace-fetch.ts) fetches them through the crate mirror, which serves the same tracked
// repos to builds. The clones have no credentials, the workspace no network, and they are outside /work/src, so they are
// never part of a change. Each holds the pinned commits and the default branch head, with the history between them: the
// branch is fetched back to the oldest pin's commit time (shallow-since), or UPSTREAM_DEPTH commits when no pin was fetched.
// A clone that fails never fails the task: the session is told what it holds.
import { loadEnvs, addWorkspaceCalls, markCalls, type WorkspaceRow } from "../data/build/index.ts";
import { loadRepoDeps } from "../data/deps/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { envSettings } from "../build/envs.ts";
import { FETCH_CALL_MS, mirrorDown, runMirrorPod } from "../build/workspace-fetch.ts";
import { CALL_GRACE_MS, MAX_CALL_OUTPUT } from "../build/workspaces.ts";
import { slugsOf } from "../deps/policy.ts";
import type { DepPin } from "../deps/reader.ts";
import { parseBranch } from "./kinds/repin-manifest.ts";
import type { WorkspaceEnv } from "./workspace.ts";

export const UPSTREAM_DIR = "/work/deps";
/** Commits of the default branch fetched when no pinned commit could be, so the history has no date to start at. */
export const UPSTREAM_DEPTH = 200;
/** Each git fetch's own time limit in the pod. */
export const UPSTREAM_FETCH_SEC = 240;

/** One upstream to clone: its tracked name, `owner/name`, default branch and pinned commits. */
export type UpstreamSpec = { repo: string; slug: string; branch: string; pins: string[] };
/** What the pod found for one upstream: the branch head it holds (null: not fetched) and the pinned commits it could not fetch. */
export type UpstreamFound = { head: string | null; missing: string[] };

const SHA = /^[0-9a-f]{40}$/;
const NAME = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

/** The commits a default branch pins an upstream at: each pin's locked commit, or a rev that is a full commit id. */
export const pinnedCommits = (pins: readonly DepPin[]): string[] =>
  [...new Set(pins.map((p) => p.commit ?? (p.how === "rev" ? p.ref : null)).filter((c): c is string => !!c && SHA.test(c)))].sort();

/** The spec, or null when a part could reach the script as anything but a plain value (a name, branch or slug git would refuse). */
export function upstreamSpec(repo: string, slug: string, branch: string, pins: readonly DepPin[]): UpstreamSpec | null {
  if (!NAME.test(repo) || !SLUG.test(slug) || parseBranch(branch) === null) return null;
  return { repo, slug, branch, pins: pinnedCommits(pins) };
}

/**
 * The script the mirror pod runs; its arguments are four per upstream (name, url, branch, pins comma-separated). It prints one
 * `UPSTREAM <name> <head|none> <missing pins comma-separated|->` line per upstream and exits 0 whatever a fetch did. The clone's
 * git config is written anew, and hooks and fsmonitor are off, as the session can write the volume. Clones of upstreams no longer
 * named are removed.
 */
export const UPSTREAM_SH = `set -u
root=${UPSTREAM_DIR}
mkdir -p "$root" && chmod u+w "$root" || { echo "ERROR cannot write $root"; exit 2; }
keep=" "
k=0
for a in "$@"; do
  [ $((k % 4)) -eq 0 ] && keep="$keep$a "
  k=$((k + 1))
done
for d in "$root"/* "$root"/.[!.]*; do
  [ -e "$d" ] || continue
  case "$keep" in *" \${d##*/} "*) ;; *) chmod -R u+w "$d" 2>/dev/null; rm -rf "$d" ;; esac
done
g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false -C "$d" "$@"; }
f() { out=$(timeout -k 5 ${UPSTREAM_FETCH_SEC} git -c core.hooksPath=/dev/null -c core.fsmonitor=false -C "$d" fetch --quiet --no-tags --no-recurse-submodules --no-write-fetch-head origin "$@" 2>&1) || { echo "$out" | tail -n 2 >&2; return 1; }; }
while [ $# -ge 4 ]; do
  name=$1 url=$2 branch=$3 pins=$4
  shift 4
  d=$root/$name
  [ -e "$d" ] && chmod -R u+w "$d"
  if [ ! -d "$d/.git" ]; then rm -rf "$d"; git init -q "$d" || { echo "UPSTREAM $name none -"; continue; }; fi
  rm -rf "$d/.git/hooks"
  printf '[core]\\n\\trepositoryformatversion = 0\\n\\tbare = false\\n[remote "origin"]\\n\\turl = %s\\n' "$url" >"$d/.git/config"
  missing=""
  since=""
  for p in $(echo "$pins" | tr , ' '); do
    g cat-file -e "$p^{commit}" 2>/dev/null || f --depth=1 "$p" || { missing="$missing,$p"; continue; }
    t=$(g log -1 --format=%ct "$p" 2>/dev/null) || continue
    if [ -z "$since" ] || [ "$t" -lt "$since" ]; then since=$t; fi
  done
  spec="+refs/heads/$branch:refs/remotes/origin/$branch"
  # A branch head older than the oldest pin selects no commits since it: then a fixed depth.
  if [ -z "$since" ] || ! f --shallow-since="@$since +0000" "$spec"; then f --depth=${UPSTREAM_DEPTH} "$spec"; fi
  head=$(g rev-parse --verify --quiet "refs/remotes/origin/$branch^{commit}") || head=none
  [ "$head" = none ] || g -c advice.detachedHead=false checkout -q -f --detach "$head" || head=none
  chmod -R a-w "$d"
  missing=\${missing#,}
  echo "UPSTREAM $name $head \${missing:--}"
done
exit 0`;

/** The mirror pod's command for `specs`. */
export const upstreamCommand = (specs: readonly UpstreamSpec[]): string[] =>
  ["/bin/sh", "-c", UPSTREAM_SH, "upstreams", ...specs.flatMap((s) => [s.repo, `https://github.com/${s.slug}.git`, s.branch, s.pins.join(",")])];

/** The pod's report per upstream named in `specs`; an upstream without a line, or with one that does not read, holds nothing. */
export function parseUpstreamLog(log: string, specs: readonly UpstreamSpec[]): Map<string, UpstreamFound> {
  const out = new Map<string, UpstreamFound>();
  for (const line of log.split("\n")) {
    const m = /^UPSTREAM (\S+) ([0-9a-f]{40}|none) (\S+)$/.exec(line.trim());
    const spec = m && specs.find((s) => s.repo === m[1]);
    if (!m || !spec) continue;
    const missing = m[3] === "-" ? [] : m[3]!.split(",").filter((c) => spec.pins.includes(c));
    out.set(spec.repo, { head: m[2] === "none" ? null : m[2]!, missing });
  }
  for (const s of specs) if (!out.has(s.repo)) out.set(s.repo, { head: null, missing: s.pins });
  return out;
}

/**
 * One upstream as the session is told of it: where its clone is, the default branch, how the item's default branch pins it, the
 * branch head the clone holds (null: none), the pinned commits it lacks, and why it was not cloned at all (null: it was).
 */
export type Upstream = { repo: string; slug: string; dir: string; branch: string; pins: DepPin[]; head: string | null; missing: string[]; skipped: string | null };
/** The upstreams of a workspace's repo, and why none could be cloned (null: the pod ran). */
export type UpstreamClones = { upstreams: Upstream[]; problem: string | null };

/**
 * Clones the upstreams of workspace `w`'s repo (repo_deps of its default branch) into the workspace through the crate mirror,
 * recorded as a seed call of the workspace. Undefined when the repo depends on no tracked repo. Only public upstreams are
 * cloned: the mirror fetches without credentials.
 */
export async function cloneUpstreams(env: WorkspaceEnv, w: WorkspaceRow): Promise<UpstreamClones | undefined> {
  const db = env.db;
  const deps = await loadRepoDeps(db, { repos: [w.repo] });
  if (!deps.length) return undefined;
  const names = deps.map((d) => d.upstream);
  const [repos, slugs] = await Promise.all([loadRepos(db, { names }), slugsOf(names)]);
  const upstreams: Upstream[] = [];
  const specs: UpstreamSpec[] = [];
  for (const d of deps) {
    const row = repos.get(d.upstream);
    const slug = slugs.get(d.upstream) ?? null;
    const branch = row?.default_branch ?? "main";
    const spec = slug ? upstreamSpec(d.upstream, slug, branch, d.pins) : null;
    const skipped = row?.visibility !== "public" ? "it is not a public repository, and the crate mirror fetches only public ones"
      : spec ? null : "its owner, name or default branch is not known in a form AutoCraft fetches";
    upstreams.push({ repo: d.upstream, slug: slug ?? d.upstream, dir: `${UPSTREAM_DIR}/${d.upstream}`, branch, pins: d.pins, head: null, missing: pinnedCommits(d.pins), skipped });
    if (spec && !skipped) specs.push(spec);
  }
  if (!specs.length) return { upstreams, problem: null };
  const s = envSettings((await loadEnvs(db, { ids: [w.env_id] }))[0] ?? { settings: null });
  if (!s.crateMirror) return { upstreams, problem: "the workspace's environment has no crate mirror" };
  await env.stop?.();
  const now = env.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  const row = (await addWorkspaceCalls(db, [{
    workspace_id: w.id, n: null, tool: "seed", args: JSON.stringify({ upstreams: specs.map((x) => x.repo) }), state: "running", result: null, created_at: iso(), started_at: iso(),
    deadline_at: new Date(now() + FETCH_CALL_MS + CALL_GRACE_MS).toISOString(), finished_at: null, run_id: null,
  }]))[0]!;
  const r = await runMirrorPod(db, env.api, w.id, row, upstreamCommand(specs), { now });
  const problem = "text" in r ? r.text
    : r.pod.status?.phase === "Succeeded" ? null
    : mirrorDown(r.pod) ? "the crate mirror did not accept connections within 30 s"
    : `the clone pod failed: ${r.log.trim().split("\n").slice(-3).join(" / ").slice(0, 400) || r.pod.status?.reason || "no output"}`;
  const found = "text" in r ? new Map<string, UpstreamFound>() : parseUpstreamLog(r.log, specs);
  for (const u of upstreams) {
    const f = found.get(u.repo);
    if (f) Object.assign(u, f);
  }
  await markCalls(db, [{ id: row, set: { state: problem ? "failed" : "done", result: JSON.stringify({ output: ("text" in r ? r.text : r.log).slice(0, MAX_CALL_OUTPUT) }), finished_at: iso() } }]);
  env.log(`workspace ${w.id}: upstream clones ${problem ? "failed" : "made"} (${specs.map((x) => x.repo).join(", ")})`);
  return { upstreams, problem };
}
