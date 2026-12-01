import type { TaskStep } from "./types.ts";

/** The package.json scripts a Node build runs, in this order, when the repo defines them. */
export const NODE_GATE_SCRIPTS = ["check", "lint", "build", "test"] as const;

/** pnpm's package store on the task's volume: the networked fetch fills it and every offline step installs from it. */
const STORE = "/cache/pnpm-store";

/**
 * The networked fetch: `pnpm fetch` reads only pnpm-lock.yaml and downloads every package into the store; it runs no
 * lifecycle script. The repository's pnpmfile is removed and ignored, so no repository code runs with network access, and
 * the environment is empty apart from the paths and the store (the source overlay is discarded after the step).
 */
export const NODE_FETCH_SCRIPT = [
  "cd /src",
  "rm -f .pnpmfile.cjs .pnpmfile.mjs",
  `exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp npm_config_store_dir=${STORE} npm_config_ignore_pnpmfile=true npm_config_ignore_scripts=true ` +
    "npm_config_manage_package_manager_versions=false pnpm_config_manage_package_manager_versions=false npm_config_update_notifier=false pnpm fetch --frozen-lockfile",
].join("\n");

/** An offline step: node_modules from the store (lifecycle scripts run, as in CI), then the script. */
const runScript = (script: string): string =>
  [`export npm_config_store_dir=${STORE} npm_config_offline=true`, "pnpm install --offline --frozen-lockfile || exit $?", `exec pnpm run ${script}`].join("\n");

/**
 * Steps for a Node repo: `fetch deps` is the only step with network; each of the repo's gate scripts (NODE_GATE_SCRIPTS that
 * `scripts` names) then runs offline in its own step. Without any of them the plan installs only, which checks the lockfile.
 */
export function nodePlan(scripts: readonly string[], o: { fetchTimeoutSec?: number; stepTimeoutSec?: number } = {}): TaskStep[] {
  const steps: TaskStep[] = [{ name: "fetch deps", cmd: ["sh", "-c", NODE_FETCH_SCRIPT], network: "fetch", timeoutSec: o.fetchTimeoutSec ?? 900 }];
  const run = NODE_GATE_SCRIPTS.filter((s) => scripts.includes(s));
  for (const s of run) steps.push({ name: s, cmd: ["sh", "-c", runScript(s)], network: "none", timeoutSec: o.stepTimeoutSec ?? 3600 });
  if (!run.length) steps.push({ name: "install", cmd: ["sh", "-c", `export npm_config_store_dir=${STORE} npm_config_offline=true\nexec pnpm install --offline --frozen-lockfile`], network: "none", timeoutSec: o.stepTimeoutSec ?? 3600 });
  return steps;
}
