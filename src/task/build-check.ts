// The gate's build-pod steps (design 3.2 steps 3 and 4): the licences of new dependencies (cargo metadata) and the lint (rustfmt
// and clippy on the changed files and crates) each run as a build task on a fresh build pod, never in the session's pod. The
// gate waits for the task's end as an event (src/data/build/ended.ts), with no timer, and then reads its result.
import type { Db } from "../db/index.ts";
import type { GateInput, GateProblem } from "./contract.ts";
import type { TreeReader } from "./protected.ts";
import { BuildError } from "../build/envs.ts";
import { createTask, warmKeyOf } from "../build/tasks.ts";
import { loadTasks, TERMINAL } from "../data/build/index.ts";
import { onTaskEnded } from "../data/build/index.ts";
import { loadLatestMainHeads } from "../data/mirror/index.ts";
import { InfraError } from "../effects/infra.ts";
import { slugOf } from "../owners.ts";
import { artifactText, changedRsFiles, lintPlan, readLint } from "./lint/index.ts";

/** The build step names of the gate's tasks. */
export const LINT_STEP = "gate-lint";
export const LICENCES_STEP = "gate-licences";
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

/** The change as one patch on the task's base, as AutoCraft's clone has it: what the build task applies before its steps. */
async function patchOf(tree: TreeReader, input: GateInput): Promise<string> {
  const r = await tree.git(["diff", "--no-renames", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", input.base, input.commit]);
  if (r.code !== 0) throw new Error(`the change ${input.commit.slice(0, 8)} could not be read from AutoCraft's clone`);
  return r.stdout;
}

/**
 * Queues a gate build task on the change's tree, in the repo's CI environment as the default branch's latest head defines it
 * (the pod reads the CI gate at `baseSha`, never at the PR's own commits). A full build queue is the lint layer's failure, which passes.
 */
async function queue(db: Db, input: GateInput, step: string, plan: NonNullable<ReturnType<typeof lintPlan>>, tree: TreeReader): Promise<number> {
  const main = (await loadLatestMainHeads(db, [input.repo])).get(input.repo)?.head_sha ?? await remoteHead(tree, input.repo);
  const patch = await patchOf(tree, input);
  try {
    return await createTask(db, {
      step, repo: input.repo, number: input.task.item.number, headSha: input.base, baseSha: main, requires: { os: "linux", toolchains: ["rust-stable"] },
      warm: { key: warmKeyOf(input.repo), role: "use" }, plan, ...(patch && { patch }),
    });
  } catch (e) {
    if (e instanceof BuildError && e.status === 429) throw new InfraError("lint", e.message, { cause: e });
    throw e;
  }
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
 * is the lint layer's failure.
 */
export async function lintOnPod(db: Db, input: GateInput, tree: TreeReader): Promise<GateProblem[]> {
  const own = input.diff.map((f) => f.patch).join("");
  const plan = lintPlan(changedRsFiles(own));
  if (!plan) return [];
  const id = await queue(db, input, LINT_STEP, plan, tree);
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

type Package = { name?: unknown; license?: unknown };

/**
 * Step 3's licence lookup: `cargo metadata` on the change, on a fresh build pod, and each named crate's licence (an SPDX
 * expression) as Cargo resolves it; null for a crate it gives none. Of several versions of one crate the first one not on the
 * allowed list counts (`allowed`). `failed` when Cargo could not resolve the dependencies: a problem of the change.
 */
export async function licencesOnPod(db: Db, input: GateInput, crates: string[], tree: TreeReader, allowed: (spdx: string) => boolean): Promise<Map<string, string | null> | { failed: string }> {
  const plan = [{ name: "metadata", cmd: ["sh", "-c", METADATA_SCRIPT], network: "fetch" as const, timeoutSec: 900, artifacts: [METADATA_ARTIFACT, METADATA_ERR_ARTIFACT] }];
  const id = await queue(db, input, LICENCES_STEP, plan, tree);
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
