// The gate's build-pod steps (design 3.2 steps 3 and 4): the licences of new dependencies (cargo metadata) and the lint (rustfmt
// and clippy on the changed files and crates) each run as a build task on a fresh build pod, never in the session's pod. The
// gate waits for the task's end as an event (src/data/build/ended.ts), with no timer, and then reads its result.
// In a repo with no CI (design Q5) AutoCraft's build and test is the check: the gate runs it on every push, and a PR head no
// gated push made gets its own build task (`queueBuildCheck`, sent as a `build-check` effect), whose end the facts read.
import type { Db } from "../db/index.ts";
import type { GateInput, GateProblem, InfraLayer } from "./contract.ts";
import type { TreeReader } from "./protected.ts";
import { BuildError } from "../build/envs.ts";
import { createTask, warmKeyOf } from "../build/tasks.ts";
import { BUILD_CHECK_STEP, loadLogTails, loadOpenTasks, loadTasks, TERMINAL, type TaskRecord } from "../data/build/index.ts";
import { onTaskEnded } from "../data/build/index.ts";
import { loadLatestMainHeads } from "../data/mirror/index.ts";
import { InfraError } from "../effects/infra.ts";
import { slugOf } from "../owners.ts";
import { gh } from "./review/diff.ts";
import { artifactText, changedRsFiles, FETCH_STEP, lintPlan, LOCKED_REFUSAL, readLint, STEP_TAIL_BYTES } from "./lint/index.ts";
import { buildManifestOf, buildTestPlanOf, DEFAULT_TOOLCHAIN, isNodeToolchain, isRustToolchain, repoToolchain, type ToolchainChoice } from "../build/toolchain-choice.ts";
import { NODE_LICENCES_ARTIFACT, NODE_LICENCES_ERR_ARTIFACT, NODE_LINT_SCRIPTS, nodeLicencePlan, nodePlan } from "../worker/node.ts";
import { itemId, type ItemKey } from "../item/contract.ts";

/** The build step names of the gate's tasks. */
export const LINT_STEP = "gate-lint";
export const LICENCES_STEP = "gate-licences";
export { BUILD_CHECK_STEP };
const METADATA_ARTIFACT = "metadata.json";
const METADATA_ERR_ARTIFACT = "metadata-err.txt";
// Without --locked: the session may have added a dependency, which Cargo resolves and fetches through the crate mirror here.
const METADATA_SCRIPT = `cargo metadata --format-version 1 > /out/${METADATA_ARTIFACT} 2> /out/${METADATA_ERR_ARTIFACT}`;

/** Resolves once build task `id` is in a terminal state or gone: each end signal (or any-task wake) reads it again. */
export async function awaitBuildTask(db: Db, id: number): Promise<void> {
  const ended = async (): Promise<boolean> => {
    const t = (await loadTasks(db, [id])).get(id);
    return !t || TERMINAL.includes(t.state);
  };
  await new Promise<void>((resolve, reject) => {
    let busy = false, again = false, done = false;
    const check = (): void => {
      if (done) return;
      if (busy) { again = true; return; }
      busy = true;
      void ended().then((yes) => {
        busy = false;
        if (yes) { done = true; off(); resolve(); }
        else if (again) { again = false; check(); }
      }, (e: unknown) => { done = true; off(); reject(e); });
    };
    // Subscribed before the first read, so an end between the two is not missed.
    const off = onTaskEnded(db, (ended) => { if (ended === null || ended === id) check(); });
    check();
  });
}

/**
 * The commit a build task checks out before it applies the change: the task's base, or for a merge (update, conflict, a ci-fix
 * seeded at a merge) its default-branch parent. That parent is on GitHub, where the pod fetches from, and the patch from it is
 * the PR's own change plus the session's, not every default-branch change since the PR branched.
 */
const podBaseOf = (input: GateInput): string => input.parents?.[0] ?? input.base;

/** The change as one patch on the pod's base (podBaseOf), as AutoCraft's clone has it: what the build task applies before its steps. */
async function patchOf(tree: TreeReader, input: GateInput): Promise<string> {
  const r = await tree.git(["diff", "--no-renames", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", podBaseOf(input), input.commit]);
  if (r.code !== 0) throw new Error(`the change ${input.commit.slice(0, 8)} could not be read from AutoCraft's clone`);
  return r.stdout;
}

/**
 * Queues a gate build task on the change's tree, in the repo's CI environment as the default branch's latest head defines it
 * (the pod reads the CI gate at `baseSha`, never at the PR's own commits). A full build queue is the lint layer's failure, which passes.
 */
async function queue(db: Db, input: GateInput, step: string, plan: BuildPlan, tree: TreeReader, toolchain: string): Promise<number> {
  const main = (await loadLatestMainHeads(db, [input.repo])).get(input.repo)?.head_sha ?? await remoteHead(tree, input.repo);
  const patch = await patchOf(tree, input);
  try {
    return await createTask(db, {
      step, repo: input.repo, number: input.task.item.number, headSha: podBaseOf(input), baseSha: main, requires: { os: "linux", toolchains: [toolchain] },
      warm: { key: warmKeyOf(input.repo), role: "use" }, plan, ...(patch && { patch }),
    });
  } catch (e) {
    if (e instanceof BuildError && e.status === 429) throw new InfraError("lint", e.message, { cause: e });
    throw e;
  }
}

type BuildPlan = NonNullable<ReturnType<typeof lintPlan>>;

/** The Rust lint and licence steps run in the repo's toolchain when it is a Rust one, else in the default Rust toolchain. */
const rustToolchainOf = (c: ToolchainChoice): string => (isRustToolchain(c.toolchain) ? c.toolchain : DEFAULT_TOOLCHAIN);

/**
 * Whether `commit` in AutoCraft's clone has the build AutoCraft runs in `toolchain` (buildTestPlanOf): a tree without its manifest
 * at the root has no build and test of AutoCraft's, so in a repo with no CI it has no check at all.
 */
export async function hasKnownBuild(tree: TreeReader, commit: string, toolchain: string): Promise<boolean> {
  return (await tree.git(["cat-file", "-e", `${commit}:${buildManifestOf(toolchain)}`])).code === 0;
}

/** Whether a commit has `manifest` (buildManifestOf) at its root, from GitHub; null when GitHub could not be read now. */
export type KnownBuildRead = (repo: string, head: string, manifest: string) => Promise<boolean | null>;

export const readKnownBuild: KnownBuildRead = async (repo, head, manifest) => {
  const r = await gh(["api", `repos/${slugOf(repo)}/contents/${manifest}?ref=${head}`, "--jq", ".type"]);
  if (r.code === 0) return r.out.trim() === "file";
  return /\b404\b|Not Found/i.test(r.err) ? false : null;
};

/**
 * Queues AutoCraft's build and test of a PR head in a repo with no CI, in the CI environment the default branch's latest head
 * defines; a task already queued or running at the head is reused. A full build queue, or a default branch the mirror has not
 * read, fails as a layer's failure, which the outbox sends again.
 */
export async function queueBuildCheck(db: Db, item: ItemKey, head: string): Promise<number> {
  const open = (await loadOpenTasks(db, [item])).get(itemId(item))?.find((t) => t.step === BUILD_CHECK_STEP && t.headSha === head);
  if (open) return open.id;
  const main = (await loadLatestMainHeads(db, [item.repo])).get(item.repo)?.head_sha;
  if (!main) throw new InfraError("github", `the default branch head of ${item.repo} is not read yet`);
  const tc = await repoToolchain(db, item.repo);
  try {
    return await createTask(db, {
      step: BUILD_CHECK_STEP, repo: item.repo, number: item.number, headSha: head, baseSha: main, requires: { os: "linux", toolchains: [tc.toolchain] },
      warm: { key: warmKeyOf(item.repo), role: "use" }, plan: buildTestPlanOf(tc),
    });
  } catch (e) {
    if (e instanceof BuildError && e.status === 429) throw new InfraError("pod", e.message, { cause: e });
    throw e;
  }
}

/**
 * How a build-and-test task ended. `lost`: it could not run its steps (no step ran, a step ran out of memory, a dependency fetch
 * the tree did not break), the layer's failure; `failed`: a build or test step failed or timed out, or cargo refused a stale lock
 * file, with the step's log tail when `tail` is asked for.
 */
export type BuildTestRead = { kind: "pending" } | { kind: "lost"; layer: InfraLayer; reason: string } | { kind: "passed" } | { kind: "failed"; step: string; tail: string | null };

export async function readBuildTest(db: Db, t: TaskRecord, o: { tail?: boolean } = {}): Promise<BuildTestRead> {
  if (!TERMINAL.includes(t.state)) return { kind: "pending" };
  if (t.state === "done") return { kind: "passed" };
  if (t.results.length === 0) return { kind: "lost", layer: "pod", reason: `build task ${t.id} ${t.state} before any step ran${t.summary ? `: ${t.summary.slice(0, 200)}` : ""}` };
  const oom = t.results.find((r) => r.oomKilled);
  if (oom) return { kind: "lost", layer: "pod", reason: `build task ${t.id}: the ${oom.step} step ran out of memory` };
  const bad = t.results.find((r) => r.exitCode !== 0 || r.timedOut);
  if (!bad) return { kind: "lost", layer: "pod", reason: `build task ${t.id} ${t.state} outside its steps${t.summary ? `: ${t.summary.slice(0, 200)}` : ""}` };
  const tail = bad.step === FETCH_STEP || o.tail ? await stepTail(db, t.id, bad.step) : null;
  if (bad.step === FETCH_STEP && !LOCKED_REFUSAL.test(tail ?? "")) {
    const last = (tail ?? "").split("\n").filter((l) => l.trim()).slice(-3).join(" / ").slice(0, 300);
    return { kind: "lost", layer: "network", reason: `build task ${t.id}: the dependency fetch failed${last ? `: ${last}` : ""}` };
  }
  return { kind: "failed", step: bad.step, tail: o.tail ? tail : null };
}

async function stepTail(db: Db, id: number, step: string): Promise<string> {
  return ((await loadLogTails(db, [{ id, step }], { maxBytes: STEP_TAIL_BYTES })).get(id)?.text ?? "").slice(-STEP_TAIL_BYTES).trim();
}

/** The failed step's log of a build-and-test task, for a CI fix in a repo with no CI; empty when it passed or is gone. */
export async function buildTestLog(db: Db, id: number, maxBytes: number): Promise<{ step: string; text: string } | null> {
  const t = (await loadTasks(db, [id])).get(id);
  const bad = t?.results.find((r) => r.exitCode !== 0 || r.timedOut);
  if (!t || !bad) return null;
  const text = ((await loadLogTails(db, [{ id, step: bad.step }], { maxBytes })).get(id)?.text ?? "").slice(-maxBytes);
  return { step: bad.step, text };
}

/**
 * The gate's build and test in a repo with no CI: the change on its base, built and tested on a fresh build pod. A build or test
 * step that fails is a problem that goes back to the session with its log tail; a task that could not run is its layer's failure.
 * A changed tree without the build AutoCraft runs has nothing to build.
 */
export async function buildTestOnPod(db: Db, input: GateInput, tree: TreeReader): Promise<GateProblem[]> {
  const tc = await repoToolchain(db, input.repo);
  if (!(await hasKnownBuild(tree, input.commit, tc.toolchain))) return [];
  const id = await queue(db, input, BUILD_CHECK_STEP, buildTestPlanOf(tc), tree, tc.toolchain);
  await awaitBuildTask(db, id);
  const t = (await loadTasks(db, [id])).get(id);
  if (!t) throw new InfraError("pod", `build task ${id} is gone`);
  const r = await readBuildTest(db, t, { tail: true });
  if (r.kind === "pending") throw new InfraError("pod", `build task ${id} ended without a result`);
  if (r.kind === "lost") throw new InfraError(r.layer, r.reason);
  if (r.kind === "passed") return [];
  return [{ step: "lint", code: "build-test", detail: `The repo has no CI, so AutoCraft builds and tests every push: the ${r.step} step failed on the changed tree:\n${r.tail || "(no output)"}`.slice(0, 6000) }];
}

/** The default branch head on GitHub, for a repo whose main CI the mirror has not polled yet. */
async function remoteHead(tree: TreeReader, repo: string): Promise<string> {
  const r = await tree.git(["ls-remote", `https://github.com/${slugOf(repo)}.git`, "HEAD"]);
  const sha = r.stdout.split(/\s/)[0] ?? "";
  if (r.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) throw new InfraError("github", `the default branch head of ${repo} could not be read`);
  return sha;
}

/** The paths a formatter diff (git format) changes. */
const formatPaths = (diff: string): string[] => [...new Set([...diff.matchAll(/^\+\+\+ b\/(\S+)/gm)].map((m) => m[1]!))];

/**
 * Step 4: rustfmt on the changed `.rs` files and clippy on the patched tree, on a fresh build pod. A file rustfmt would change is
 * a `fmt` problem; a clippy diagnostic on a line the session changed, a build the change broke or a step it made fail is a
 * `clippy` problem; each goes back to the session. A change with no `.rs` file passes. Only a task that could not run its steps
 * is the lint layer's failure. A Node repo runs its check and lint scripts instead (nodeLintOnPod).
 */
export async function lintOnPod(db: Db, input: GateInput, tree: TreeReader): Promise<GateProblem[]> {
  const tc = await repoToolchain(db, input.repo);
  if (isNodeToolchain(tc.toolchain)) return await nodeLintOnPod(db, input, tree, tc);
  const own = input.diff.map((f) => f.patch).join("");
  const plan = lintPlan(changedRsFiles(own));
  if (!plan) return [];
  const id = await queue(db, input, LINT_STEP, plan, tree, rustToolchainOf(tc));
  await awaitBuildTask(db, id);
  // Findings count on the session's own lines: for a conflict those of its resolution, not the merge's.
  const r = await readLint(db, id, { against: own });
  if (r.kind === "pending") throw new InfraError("lint", `lint task ${id} ended without a result`);
  if (r.kind === "infra-failed") throw new InfraError(r.infra === "network" ? "network" : "lint", `lint task ${id}: ${r.reason}`);
  const out: GateProblem[] = [];
  for (const path of r.formatDiff ? formatPaths(r.formatDiff) : [])
    out.push({ step: "lint", code: "fmt", path, detail: `rustfmt changes ${path}: run cargo fmt on it` });
  for (const f of r.findings)
    out.push({ step: "lint", code: "clippy", path: f.file, line: f.line, detail: (f.rendered || f.message).slice(0, 2000) });
  return out;
}

/**
 * Step 4 in a Node repo: the `check` and `lint` scripts of the default branch's package.json (NODE_LINT_SCRIPTS, those it
 * defines) on the changed tree, each after the fetch and the offline install, on a fresh build pod. A script that fails is a
 * `lint-script` problem with its log tail, which goes back to the session; a repo with neither script has no lint step. A task
 * that could not run is its layer's failure.
 */
async function nodeLintOnPod(db: Db, input: GateInput, tree: TreeReader, tc: ToolchainChoice): Promise<GateProblem[]> {
  const scripts = tc.scripts.filter((s) => (NODE_LINT_SCRIPTS as readonly string[]).includes(s));
  if (!scripts.length) return [];
  const id = await queue(db, input, LINT_STEP, nodePlan(scripts), tree, tc.toolchain);
  await awaitBuildTask(db, id);
  const t = (await loadTasks(db, [id])).get(id);
  if (!t) throw new InfraError("lint", `lint task ${id} is gone`);
  const r = await readBuildTest(db, t, { tail: true });
  if (r.kind === "pending") throw new InfraError("lint", `lint task ${id} ended without a result`);
  if (r.kind === "lost") throw new InfraError(r.layer === "network" ? "network" : "lint", r.reason);
  if (r.kind === "passed") return [];
  const what = r.step === FETCH_STEP ? "the package fetch (pnpm fetch --frozen-lockfile)" : `pnpm run ${r.step}`;
  return [{ step: "lint", code: "lint-script", detail: `${what} failed on the changed tree:\n${r.tail || "(no output)"}`.slice(0, 6000) }];
}

type Package = { name?: unknown; license?: unknown };

/**
 * Step 3's licence lookup: `cargo metadata` on the change, on a fresh build pod, and each named crate's licence (an SPDX
 * expression) as Cargo resolves it; null for a crate it gives none. Of several versions of one crate the first one not on the
 * allowed list counts (`allowed`). `failed` when Cargo could not resolve the dependencies: a problem of the change.
 */
export async function licencesOnPod(db: Db, input: GateInput, crates: string[], tree: TreeReader, allowed: (spdx: string) => boolean): Promise<Map<string, string | null> | { failed: string }> {
  const plan = [{ name: "metadata", cmd: ["sh", "-c", METADATA_SCRIPT], network: "fetch" as const, timeoutSec: 900, artifacts: [METADATA_ARTIFACT, METADATA_ERR_ARTIFACT] }];
  const id = await queue(db, input, LICENCES_STEP, plan, tree, rustToolchainOf(await repoToolchain(db, input.repo)));
  await awaitBuildTask(db, id);
  const t = (await loadTasks(db, [id])).get(id);
  if (!t || t.results.length === 0 || t.state === "cancelled" || t.state === "lost") throw new InfraError("lint", `licence task ${id} ${t ? `${t.state} before it ran` : "is gone"}`);
  const text = t.state === "done" ? await artifactText(db, id, METADATA_ARTIFACT) : null;
  if (text === null) {
    const err = (await artifactText(db, id, METADATA_ERR_ARTIFACT)) ?? t.summary ?? "";
    return { failed: `cargo could not resolve the dependencies: ${err.trim().split("\n").slice(-3).join(" / ").slice(0, 400) || "no output"}` };
  }
  let packages: Package[];
  try {
    packages = ((JSON.parse(text) as { packages?: Package[] }).packages ?? []);
  } catch {
    throw new InfraError("lint", `licence task ${id} returned output that is not cargo metadata`);
  }
  const out = new Map<string, string | null>();
  for (const crate of crates) {
    const found = packages.filter((p) => p.name === crate).map((p) => (typeof p.license === "string" && p.license.trim() ? p.license.trim() : null));
    out.set(crate, found.find((l) => l === null || !allowed(l)) ?? found[0] ?? null);
  }
  return out;
}

/** A direct dependency of one importer of pnpm-lock.yaml (`.` the root package). */
export type NpmPackage = { importer: string; name: string };

/**
 * Step 3's licence lookup in a Node repo: the change's pnpm-lock.yaml fetched and installed offline (scripts off) on a fresh
 * build pod, and each package's licence (an SPDX expression) from its package.json, by name; null for a package that names
 * none. Of one name in several importers the first licence not on the allowed list counts (`allowed`). `failed` when the
 * packages could not be fetched or installed, or a package is not in node_modules after the install: a problem of the change.
 */
export async function npmLicencesOnPod(db: Db, input: GateInput, packages: NpmPackage[], tree: TreeReader, allowed: (spdx: string) => boolean): Promise<Map<string, string | null> | { failed: string }> {
  const tc = await repoToolchain(db, input.repo);
  if (!isNodeToolchain(tc.toolchain)) return { failed: `the change adds npm packages, but ${input.repo} builds in ${tc.toolchain}, so their licences could not be read` };
  const id = await queue(db, input, LICENCES_STEP, nodeLicencePlan(packages), tree, tc.toolchain);
  await awaitBuildTask(db, id);
  const t = (await loadTasks(db, [id])).get(id);
  if (!t || t.results.length === 0 || t.state === "cancelled" || t.state === "lost") throw new InfraError("lint", `licence task ${id} ${t ? `${t.state} before it ran` : "is gone"}`);
  const text = t.state === "done" ? await artifactText(db, id, NODE_LICENCES_ARTIFACT) : null;
  if (text === null) {
    const fetch = t.results.find((r) => r.step === FETCH_STEP && r.exitCode !== 0);
    const err = fetch ? await stepTail(db, id, FETCH_STEP) : (await artifactText(db, id, NODE_LICENCES_ERR_ARTIFACT)) ?? t.summary ?? "";
    return { failed: `pnpm could not ${fetch ? "fetch" : "install"} the dependencies: ${err.trim().split("\n").slice(-3).join(" / ").slice(0, 400) || "no output"}` };
  }
  let found: Record<string, string | null>;
  try {
    found = JSON.parse(text) as Record<string, string | null>;
  } catch {
    throw new InfraError("lint", `licence task ${id} returned output that is not a licence list`);
  }
  const missing = packages.filter((p) => !Object.hasOwn(found, `${p.importer}\0${p.name}`));
  if (missing.length) return { failed: `${missing.map((p) => p.name).join(", ")} ${missing.length === 1 ? "is" : "are"} not in node_modules after the install, so the licence could not be read` };
  const out = new Map<string, string | null>();
  for (const name of new Set(packages.map((p) => p.name))) {
    const ls = packages.filter((p) => p.name === name).map((p) => {
      const l = found[`${p.importer}\0${p.name}`];
      return typeof l === "string" && l.trim() ? l.trim() : null;
    });
    out.set(name, ls.find((l) => l === null || !allowed(l)) ?? ls[0] ?? null);
  }
  return out;
}
