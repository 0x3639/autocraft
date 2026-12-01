import type { TaskStep } from "./types.ts";

/** The package.json scripts a Node build runs, in this order, when the repo defines them. */
export const NODE_GATE_SCRIPTS = ["check", "lint", "build", "test"] as const;

/**
 * pnpm's package store and metadata cache on the task's volume: the networked fetch fills them and every offline step installs
 * from them (pnpm checks the lockfile against the cached registry metadata). Given as flags: pnpm 11 reads its settings from
 * `pnpm_config_*` variables, older releases from `npm_config_*`.
 */
const DIRS = "--store-dir /cache/pnpm-store --cache-dir /cache/pnpm-cache";
/** pnpm settings as variables, under both prefixes. */
const settings = (o: Record<string, string>): string => Object.entries(o).flatMap(([k, v]) => [`npm_config_${k}=${v}`, `pnpm_config_${k}=${v}`]).join(" ");

/**
 * The networked fetch: `pnpm fetch` reads only pnpm-lock.yaml and downloads every package into the store; it runs no
 * lifecycle script. The repository's pnpmfile is removed and ignored, so no repository code runs with network access, and
 * the environment is empty apart from the paths and those settings (the source overlay is discarded after the step).
 */
export const NODE_FETCH_SCRIPT = [
  "cd /src",
  "rm -f .pnpmfile.cjs .pnpmfile.mjs",
  `exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp ${settings({ ignore_pnpmfile: "true", ignore_scripts: "true", manage_package_manager_versions: "false", update_notifier: "false" })} pnpm fetch --frozen-lockfile ${DIRS}`,
].join("\n");

/** An offline step: node_modules from the store (lifecycle scripts run, as in CI), then the script. */
const INSTALL = `pnpm install --offline --frozen-lockfile ${DIRS}`;
const runScript = (script: string): string => [`${INSTALL} || exit $?`, `exec pnpm run ${script}`].join("\n");

/**
 * Steps for a Node repo: `fetch deps` is the only step with network; each of the repo's gate scripts (NODE_GATE_SCRIPTS that
 * `scripts` names) then runs offline in its own step. Without any of them the plan installs only, which checks the lockfile.
 */
export function nodePlan(scripts: readonly string[], o: { fetchTimeoutSec?: number; stepTimeoutSec?: number } = {}): TaskStep[] {
  const steps: TaskStep[] = [{ name: "fetch deps", cmd: ["sh", "-c", NODE_FETCH_SCRIPT], network: "fetch", timeoutSec: o.fetchTimeoutSec ?? 900 }];
  const run = NODE_GATE_SCRIPTS.filter((s) => scripts.includes(s));
  for (const s of run) steps.push({ name: s, cmd: ["sh", "-c", runScript(s)], network: "none", timeoutSec: o.stepTimeoutSec ?? 3600 });
  if (!run.length) steps.push({ name: "install", cmd: ["sh", "-c", `exec ${INSTALL}`], network: "none", timeoutSec: o.stepTimeoutSec ?? 3600 });
  return steps;
}
