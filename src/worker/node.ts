import type { TaskStep } from "./types.ts";

/** Whether a toolchain name (src/build/toolchain-choice.ts) is a Node one: node-<major>. */
export const isNodeToolchain = (t: string): boolean => /^node-\d+$/.test(t);

/** The package.json scripts a Node build runs, in this order, when the repo defines them. */
export const NODE_GATE_SCRIPTS = ["check", "lint", "build", "test"] as const;

/** The package.json scripts the gate runs before AutoCraft pushes a session's change in a Node repo, when the repo defines them. */
export const NODE_LINT_SCRIPTS = ["check", "lint"] as const;

/**
 * pnpm's package store and metadata cache: the networked fetch fills them and every offline install takes its packages from
 * them (pnpm checks the lockfile against the cached registry metadata). A build task keeps them on the task's volume; a
 * workspace on its own volume, beside the tree. Given as flags: pnpm 11 reads its settings from `pnpm_config_*` variables,
 * older releases from `npm_config_*`.
 */
export type PnpmDirs = { store: string; cache: string };
const BUILD_DIRS: PnpmDirs = { store: "/cache/pnpm-store", cache: "/cache/pnpm-cache" };
export const WORKSPACE_PNPM_DIRS: PnpmDirs = { store: "/work/pnpm/store", cache: "/work/pnpm/cache" };
const flags = (d: PnpmDirs): string => `--store-dir ${d.store} --cache-dir ${d.cache}`;
/** pnpm settings as variables, under both prefixes. */
const settings = (o: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).flatMap(([k, v]) => [[`npm_config_${k}`, v], [`pnpm_config_${k}`, v]]));
const assignments = (o: Record<string, string>): string => Object.entries(settings(o)).map(([k, v]) => `${k}=${v}`).join(" ");

/**
 * The networked fetch's hardening, as settings and again as flags (pnpm 11 reads flags where older releases read variables):
 * no lifecycle script, no pnpmfile, the public registry whatever .npmrc names, and no switch to another pnpm version.
 */
const FETCH_SETTINGS = { ignore_pnpmfile: "true", ignore_scripts: "true", pm_on_fail: "ignore", update_notifier: "false" };
const FETCH_FLAGS = "--ignore-pnpmfile --ignore-scripts --registry=https://registry.npmjs.org/";

/** The exit code of a fetch whose pnpm-lock.yaml names a package source outside ALLOWED_SOURCES. */
export const LOCK_SOURCE_EXIT = 4;
/**
 * The package sources a lockfile may name: the default registry, and GitHub (repositories and their tarballs), the git host the
 * crate mirror serves. A registry package's resolution names no URL; a tarball or git package's names it.
 */
const ALLOWED_SOURCES = String.raw`^(https://registry\.npmjs\.org/|https://github\.com/|git\+https://github\.com/|https://codeload\.github\.com/)`;
/** Refuses a pnpm-lock.yaml with a `tarball:` or `repo:` source outside ALLOWED_SOURCES, naming the first few. */
const LOCK_SOURCES_CHECK = [
  String.raw`bad=$(grep -oE '(tarball|repo):[[:space:]]*[^,}[:space:]]+' pnpm-lock.yaml 2>/dev/null | sed -E 's/^(tarball|repo):[[:space:]]*//' | tr -d "\"'" | grep -vE '${ALLOWED_SOURCES}' | sort -u | head -5)`,
  `if [ -n "$bad" ]; then echo "pnpm-lock.yaml names package sources outside the default registry (https://registry.npmjs.org/) and GitHub:"; echo "$bad"; exit ${LOCK_SOURCE_EXIT}; fi`,
].join("\n");

/**
 * The networked fetch in `dir`, a copy of the tree the step may change: `pnpm fetch` reads only pnpm-lock.yaml and downloads
 * every package into the store; it runs no lifecycle script. The repository's pnpmfile is removed and ignored, so no
 * repository code runs with network access, and the environment is empty apart from the paths and those settings. Every
 * .npmrc in the copy is removed, so no scoped registry redirects a package, and a lockfile that names a source outside the
 * default registry and GitHub is refused (LOCK_SOURCES_CHECK, after a resolve, before the fetch).
 * `virtualStore`: where the fetch links its packages (else `dir`'s node_modules), so they can sit on the store's own volume.
 * `resolve`: first `pnpm install --lockfile-only` under the same hardening, so pnpm-lock.yaml takes the packages a changed
 * package.json adds; it resolves from the registry and installs nothing.
 */
export const nodeFetchScript = (dir: string, dirs: PnpmDirs, o: { virtualStore?: string; resolve?: boolean } = {}): string => {
  const pnpm = `env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp ${assignments(FETCH_SETTINGS)} pnpm`;
  return [
    `cd ${dir}`,
    "rm -f .pnpmfile.cjs .pnpmfile.mjs",
    "find . -name .npmrc ! -type d -exec rm -f {} +",
    ...(o.resolve ? [`${pnpm} install --lockfile-only ${FETCH_FLAGS} ${flags(dirs)} || exit $?`] : []),
    LOCK_SOURCES_CHECK,
    `exec ${pnpm} fetch --frozen-lockfile ${FETCH_FLAGS} ${flags(dirs)}${o.virtualStore ? ` --virtual-store-dir ${o.virtualStore}` : ""}`,
  ].join("\n");
};

/** A build task's fetch: the step's source overlay is discarded after it, so the pnpmfile's removal changes nothing else. */
export const NODE_FETCH_SCRIPT = nodeFetchScript("/src", BUILD_DIRS);

/** pnpm never switches to the version a `packageManager` field names (a download, which an offline step cannot do). */
const NO_PM_SWITCH = { pm_on_fail: "ignore" };
/** For a shell step that runs pnpm offline: exports NO_PM_SWITCH. */
export const NODE_OFFLINE_EXPORTS = `export ${assignments(NO_PM_SWITCH)}`;
/** node_modules from the store with no network; lifecycle scripts run, as in CI. Run it after NODE_OFFLINE_EXPORTS. */
export const nodeInstall = (dirs: PnpmDirs): string => `pnpm install --offline --frozen-lockfile ${flags(dirs)}`;
const runScript = (script: string): string => [NODE_OFFLINE_EXPORTS, `${nodeInstall(BUILD_DIRS)} || exit $?`, `exec pnpm run ${script}`].join("\n");

/**
 * The pnpm settings of a workspace pod of a Node repo: the store and cache on its volume, and offline, so the session's own
 * `pnpm install` takes the packages the harness fetched and never waits on a network the pod does not have.
 */
export const nodeWorkspaceEnv = (): Record<string, string> =>
  settings({ store_dir: WORKSPACE_PNPM_DIRS.store, cache_dir: WORKSPACE_PNPM_DIRS.cache, offline: "true", update_notifier: "false", ...NO_PM_SWITCH });

/** The licence step's output: `{"<importer>\u0000<name>": licence | null}`, a package whose package.json is missing left out. */
export const NODE_LICENCES_ARTIFACT = "npm-licences.json";
export const NODE_LICENCES_ERR_ARTIFACT = "npm-licences-err.txt";
/** Reads `license` (a string or `{type}`), else the old `licenses` list, of each `[importer, name]` of argv[1] from node_modules. */
const READ_LICENCES = `const fs = require("node:fs"), path = require("node:path");
const type = (x) => (typeof x === "string" ? x : x && typeof x.type === "string" ? x.type : null);
const out = {};
for (const [importer, name] of JSON.parse(process.argv[1])) {
  let p;
  try { p = JSON.parse(fs.readFileSync(path.join(importer, "node_modules", name, "package.json"), "utf8")); } catch { continue; }
  out[importer + "\\u0000" + name] = type(p.license) ?? (Array.isArray(p.licenses) ? p.licenses.map(type).filter(Boolean).join(" OR ") || null : null);
}
process.stdout.write(JSON.stringify(out));`;

/**
 * The gate's licence lookup for npm packages, each a direct dependency of its importer: the fetch, then an offline install with
 * scripts and the pnpmfile off, and each package's licence read from its package.json (the store's file, linked into node_modules).
 */
export function nodeLicencePlan(packages: readonly { importer: string; name: string }[]): TaskStep[] {
  const script = [
    "cd /src || exit 2",
    NODE_OFFLINE_EXPORTS,
    `pnpm install --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile ${flags(BUILD_DIRS)} > /out/${NODE_LICENCES_ERR_ARTIFACT} 2>&1 || exit $?`,
    `exec node -e "$1" "$2" > /out/${NODE_LICENCES_ARTIFACT} 2>> /out/${NODE_LICENCES_ERR_ARTIFACT}`,
  ].join("\n");
  const list = JSON.stringify(packages.map((p) => [p.importer, p.name]));
  return [
    nodePlan([])[0]!,
    { name: "licences", cmd: ["sh", "-c", script, "licences", READ_LICENCES, list], network: "none", timeoutSec: 900, artifacts: [NODE_LICENCES_ARTIFACT, NODE_LICENCES_ERR_ARTIFACT] },
  ];
}

/**
 * Steps for a Node repo: `fetch deps` is the only step with network; each of the repo's gate scripts (NODE_GATE_SCRIPTS that
 * `scripts` names) then runs offline in its own step. Without any of them the plan installs only, which checks the lockfile.
 */
export function nodePlan(scripts: readonly string[], o: { fetchTimeoutSec?: number; stepTimeoutSec?: number } = {}): TaskStep[] {
  const steps: TaskStep[] = [{ name: "fetch deps", cmd: ["sh", "-c", NODE_FETCH_SCRIPT], network: "fetch", timeoutSec: o.fetchTimeoutSec ?? 900 }];
  const run = NODE_GATE_SCRIPTS.filter((s) => scripts.includes(s));
  for (const s of run) steps.push({ name: s, cmd: ["sh", "-c", runScript(s)], network: "none", timeoutSec: o.stepTimeoutSec ?? 3600 });
  if (!run.length) steps.push({ name: "install", cmd: ["sh", "-c", `${NODE_OFFLINE_EXPORTS}\nexec ${nodeInstall(BUILD_DIRS)}`], network: "none", timeoutSec: o.stepTimeoutSec ?? 3600 });
  return steps;
}
