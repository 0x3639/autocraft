// The gate (design 3.2): one for every push. Head lease, mechanical checks, dependency rule, lint on a fresh build pod,
// the push check call, then the push through src/github/write.ts. A refusal names every problem.
import type { Db } from "../db/index.ts";
import { GATE_STEPS, type GateInput, type GateProblem, type GateProblemCode, type GateResult, type GateStep, type TaskKind } from "./contract.ts";
import { loadItems, refKey } from "../data/mirror/index.ts";
import { infraLayerOf } from "../effects/infra.ts";
import { nameGiveaway, patchGiveaway, QUIET_PATCH_REFUSAL } from "../security/rules.ts";
import { isLicenceOrOwnership, trustPath } from "./protected.ts";
import { rustAttrChange, TEST_PATH } from "./test-guard.ts";
import { notBuilt } from "../item/not-built.ts";

export type GateDeps = {
  /** fmt and clippy for the changed crates on a fresh build pod. */
  lint(input: GateInput): Promise<GateProblem[]>;
  /** One read-only model call judging the diff against the scope sentence. */
  pushCheck(input: GateInput): Promise<GateProblem[]>;
  /** The push with the head lease, recorded in own_pushes. */
  push(input: GateInput): Promise<{ ok: true; head: string } | { ok: false; detail: string }>;
  /** The licence (an SPDX expression) of each named crate as Cargo resolves it on a fresh build pod; null when it has none. */
  licences(input: GateInput, crates: string[]): Promise<Map<string, string | null>>;
};

/** The real seam: lint on a build pod, the push check call, the push through src/github/write.ts. */
export const gateDeps: GateDeps = {
  lint: async () => notBuilt("gateDeps.lint"),
  pushCheck: async () => notBuilt("gateDeps.pushCheck"),
  push: async () => notBuilt("gateDeps.push"),
  licences: async () => notBuilt("gateDeps.licences"),
};

/**
 * Runs the steps in order. The harness steps (lease, mechanical, dependencies) all run, so a refusal there names every problem
 * they find, at the first step that refused. Lint, the push check and the push run only on a change the harness passed, each
 * after the one before it passed. A failure a layer raises (InfraError) ends the pass with that layer and no problems.
 */
export async function gate(db: Db, input: GateInput, deps: GateDeps): Promise<GateResult> {
  let step: GateStep = "lease";
  const found: GateProblem[] = [];
  try {
    const harness: [GateStep, () => Promise<GateProblem[]> | GateProblem[]][] = [
      ["lease", () => headLease(db, input)], ["mechanical", () => mechanical(input)],
      // The licence lookup needs a build pod: only for a change the earlier steps passed.
      ["dependencies", () => dependencies(input, deps, { lookup: found.length === 0 })],
    ];
    let refused: GateStep | null = null;
    for (const [s, run] of harness) {
      step = s;
      const problems = await run();
      if (problems.length && refused === null) refused = s;
      found.push(...problems);
    }
    if (refused !== null) return { pass: false, step: refused, problems: found };
    for (const [s, run] of [["lint", deps.lint], ["push-check", deps.pushCheck]] as const) {
      step = s;
      const problems = await run(input);
      if (problems.length) return { pass: false, step: s, problems };
    }
    step = "push";
    const pushed = await deps.push(input);
    if (!pushed.ok) return { pass: false, step, problems: [problem(step, "push-refused", pushed.detail)] };
    return { pass: true, head: pushed.head, steps: GATE_STEPS.map((s) => ({ step: s, ok: true as const })) };
  } catch (e) {
    const layer = infraLayerOf(e);
    if (layer === null) throw e;
    return { pass: false, step, problems: [], infra: { layer, error: String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300) } };
  }
}

/**
 * The gate of a clean merge of the default branch that the harness made (kind `update`, design 3.3): the head lease, then the push
 * with the lease. Steps 2–5 do not run: the merge adds no change of its own, and its diff is the default branch's changes, which
 * those checks would refuse for the wrong reason. A merge a session resolved (kind `conflict`) goes through `gate` with the diff
 * of its resolution against the merge commit.
 */
export async function mergeGate(db: Db, input: GateInput, deps: Pick<GateDeps, "push">): Promise<GateResult> {
  let step: GateStep = "lease";
  try {
    const moved = await headLease(db, input);
    if (moved.length) return { pass: false, step, problems: moved };
    step = "push";
    const pushed = await deps.push(input);
    if (!pushed.ok) return { pass: false, step, problems: [problem(step, "push-refused", pushed.detail)] };
    return { pass: true, head: pushed.head, steps: [{ step: "lease", ok: true }, { step: "push", ok: true }] };
  } catch (e) {
    const layer = infraLayerOf(e);
    if (layer === null) throw e;
    return { pass: false, step, problems: [], infra: { layer, error: String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300) } };
  }
}

const problem = (step: GateStep, code: GateProblemCode, detail: string, at: { path?: string; line?: number } = {}): GateProblem =>
  ({ step, code, ...(at.path !== undefined && { path: at.path }), ...(at.line !== undefined && { line: at.line }), detail });
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 8) : "none");

/** Step 1: the item's head is still the one the task started from. An issue has no head: its task opens a PR of its own. */
export async function headLease(db: Db, input: GateInput): Promise<GateProblem[]> {
  const { repo, number } = input.task.item;
  const row = (await loadItems(db, [{ repo, number }], "pr")).get(refKey(repo, number));
  if (row?.kind === "issue") return [];
  const moved = (detail: string) => [problem("lease", "head-moved", detail)];
  if (!row) return moved(`${repo}#${number} is not a pull request AutoCraft knows`);
  if (row.state !== "OPEN") return moved(`${repo}#${number} is ${row.state.toLowerCase()}`);
  if (row.head_oid !== input.base) return moved(`the head moved from ${short(input.base)} to ${short(row.head_oid)} since the task started`);
  return [];
}

/** What a task's instruction asks for in so many words: the one way past the attribute and test checks. */
function asked(instruction: string | null) {
  const t = instruction ?? "";
  const removes = /\b(delete|remove|drop|rename)\b/i.test(t);
  return {
    allow: /#!?\[\s*(allow|expect)\b|\b(allow|expect)\s*\(|\b(silence|suppress|allow)\b[^.\n]*\b(lint|warning|clippy)/i.test(t),
    ignore: (test: string | null): boolean => /#\[\s*ignore\b/i.test(t) || (/\bignore\b/i.test(t) && (/\btests?\b/i.test(t) || (test !== null && t.includes(test)))),
    deletes: (name: string): boolean => (removes && t.includes(name)) || /\b(delete|remove|drop)\b[^.\n]*\btests?\b/i.test(t),
  };
}

const MANIFEST = /(^|\/)Cargo\.toml$/;
/** A manifest line that sets a lint level to allow (`[lints]`, `[workspace.lints]`, a `level = "allow"` table). */
const LINT_ALLOW = /=\s*["']allow["']/i;

/** A file the change leaves with a mode other than it had: any mode git reports, except a new plain file's. */
const modeChanged = (f: GateInput["diff"][number]): boolean => f.status !== "deleted" && f.mode !== undefined && !(f.status === "added" && f.mode === "100644");

/** Step 2: protected paths, symlinks, binaries, modes, allow attributes, deleted or ignored tests, giveaway wording. Pure. */
export function mechanical(input: GateInput): GateProblem[] {
  const out: GateProblem[] = [];
  const add = (code: GateProblemCode, detail: string, at: { path?: string; line?: number } = {}) => out.push(problem("mechanical", code, detail, at));
  const asks = asked(input.task.instruction);
  const before = new Map<string, number>(), after = new Map<string, number>();
  const count = (m: Map<string, number>, names: string[]) => { for (const n of names) m.set(n, (m.get(n) ?? 0) + 1); };
  for (const f of input.diff) {
    for (const p of new Set([f.from, f.path].filter((x): x is string => !!x)))
      if (trustPath(p) || isLicenceOrOwnership(p)) add("protected-path", `${p} is a protected file`, { path: p });
    if (f.symlink) add("symlink", `${f.path} is a symbolic link`, { path: f.path });
    if (f.binary) add("binary", `${f.path} is a binary file`, { path: f.path });
    if (modeChanged(f)) add("mode-change", `${f.path} gets file mode ${f.mode}`, { path: f.path });
    if (input.quiet && (patchGiveaway(f.patch) || (f.status !== "modified" && nameGiveaway(f.path)))) add("giveaway-wording", QUIET_PATCH_REFUSAL, { path: f.path });
    const gone = f.status === "deleted" ? f.path : f.status === "renamed" && f.from && !TEST_PATH.test(f.path) ? f.from : null;
    if (gone !== null && TEST_PATH.test(gone)) {
      if (!asks.deletes(gone)) add("test-deleted", `the test file ${gone} is deleted`, { path: gone });
      continue;
    }
    if (MANIFEST.test(f.path) && !asks.allow)
      for (const l of changedLines(f.patch)) if (l.added && LINT_ALLOW.test(l.text)) add("allow-attribute", `${f.path}:${l.line} sets a lint to allow: ${l.text.trim().slice(0, 120)}`, { path: f.path, line: l.line });
    if (!f.path.endsWith(".rs") && !f.from?.endsWith(".rs")) continue;
    const r = rustAttrChange(f.patch);
    count(before, r.testsBefore);
    count(after, r.testsAfter);
    if (!asks.allow) for (const s of r.silencing) add("allow-attribute", `${f.path}:${s.line} adds \`${s.text}\`, which switches a lint off`, { path: f.path, line: s.line });
    for (const g of r.ignored) if (!asks.ignore(g.test)) add("test-ignored", `${f.path}:${g.line} marks ${g.test ? `test \`${g.test}\`` : "a test"} as ignored`, { path: f.path, line: g.line });
  }
  for (const [name, n] of before)
    if (n > (after.get(name) ?? 0) && !asks.deletes(name)) add("test-deleted", `test \`${name}\` is removed, renamed or no longer marked as a test`);
  return out;
}

type ChangedLine = { text: string; line: number; added: boolean; table: string | null };

/** The added and removed lines of one file's patch, with their file line (new side for added, old side for removed) and the hunk's latest table header. */
function changedLines(patch: string): ChangedLine[] {
  const out: ChangedLine[] = [];
  let old = 0, now = 0, inHunk = false, table: string | null = null;
  for (const l of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { inHunk = true; old = Number(h[1]); now = Number(h[2]); table = null; continue; }
    if (!inHunk || l.startsWith("\\")) continue;
    if (l.startsWith("diff --git ")) { inHunk = false; continue; }
    const text = l.slice(1);
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(text);
    if (header) table = header[1]!.replace(/["'\s]/g, "");
    if (l.startsWith("+")) out.push({ text, line: now++, added: true, table });
    else if (l.startsWith("-")) out.push({ text, line: old++, added: false, table });
    else { old++; now++; }
  }
  return out;
}

/** Task kinds that may change dependencies (design 3.2 step 3, open question 2); the others may change only Cargo.lock. */
const DEPENDENCY_KINDS: readonly TaskKind[] = ["do", "implement"];
/** Manifest tables that name dependencies or where their code comes from. */
const DEP_TABLE = /(^|\.)(dev-|dev_|build-|build_)?dependencies(\.|$)|^(patch|replace)(\.|$)/;
/** Keys of a manifest's own tables, which a line outside a dependency table may set with a string or inline table. */
const MANIFEST_KEYS = new Set(["name", "version", "edition", "authors", "license", "license-file", "description", "readme", "homepage", "repository",
  "documentation", "publish", "rust-version", "build", "links", "resolver", "workspace", "default-run", "metadata", "path", "crate-type"]);

/**
 * The dependencies a manifest patch changes: a changed line in a dependency table (its key, the table's own name for a
 * `[dependencies.x]` table, a `package = "..."` rename), and a dependency-looking line whose table the hunk does not show.
 */
export function manifestDependencies(patch: string): { crate: string; line: number; added: boolean }[] {
  const out: { crate: string; line: number; added: boolean }[] = [];
  for (const l of changedLines(patch)) {
    const t = l.text.replace(/#.*$/, "").trim();
    if (!t || t.startsWith("[")) continue;
    const kv = /^("[^"]+"|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(t);
    if (!kv) continue;
    const key = kv[1]!.replace(/"/g, ""), value = kv[2]!;
    const named = l.table === null ? null : /dependencies\.([^.]+)$/.exec(l.table);
    const dep = l.table !== null ? DEP_TABLE.test(l.table) : !MANIFEST_KEYS.has(key) && /^["{]/.test(value);
    if (!dep) continue;
    const crate = /\bpackage\s*=\s*"([^"]+)"/.exec(value)?.[1] ?? (named ? named[1]! : key);
    out.push({ crate, line: l.line, added: l.added });
  }
  return out;
}

/** Step 3: a changed dependency only for do and implement, and only with an allowed licence. */
export async function dependencies(input: GateInput, deps: Pick<GateDeps, "licences">, o: { lookup?: boolean } = {}): Promise<GateProblem[]> {
  const changes = input.diff.filter((f) => MANIFEST.test(f.path)).flatMap((f) => manifestDependencies(f.patch).map((d) => ({ ...d, path: f.path })));
  if (!changes.length) return [];
  const kind = input.task.kind;
  if (!DEPENDENCY_KINDS.includes(kind))
    return changes.map((c) => problem("dependencies", "dependency-kind", `${c.path}:${c.line} changes dependency ${c.crate}; a ${kind} task may change only Cargo.lock`, { path: c.path, line: c.line }));
  const added = [...new Set(changes.filter((c) => c.added).map((c) => c.crate))];
  if (!added.length || o.lookup === false) return [];
  const licences = await deps.licences(input, added);
  return added.flatMap((crate) => {
    const l = licences.get(crate) ?? null;
    if (l === null) return [problem("dependencies", "dependency-licence", `${crate} names no licence`)];
    return licenceAllowed(l) ? [] : [problem("dependencies", "dependency-licence", `${crate} is licensed ${l}, which is not on the allowed list`)];
  });
}

/** The licences a new dependency may carry (SPDX identifiers): permissive licences only. */
export const ALLOWED_LICENCES: ReadonlySet<string> = new Set([
  "MIT", "MIT-0", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Zlib", "0BSD", "Unicode-3.0", "Unicode-DFS-2016", "CC0-1.0", "Unlicense", "BSL-1.0",
]);

/** Whether an SPDX expression lets us use the crate under allowed licences: one side of each OR, every side of each AND. `A/B` is the old spelling of `A OR B`. */
export function licenceAllowed(expr: string): boolean {
  const toks = expr.replace(/\//g, " OR ").match(/[()]|[^\s()]+/g) ?? [];
  let i = 0, bad = false;
  const op = (t: string | undefined) => t?.toUpperCase();
  const atom = (): boolean => {
    const t = toks[i++];
    if (t === "(") {
      const v = or();
      if (toks[i++] !== ")") bad = true;
      return v;
    }
    if (t === undefined || t === ")" || ["AND", "OR", "WITH"].includes(op(t)!)) { bad = true; return false; }
    // An exception only adds permissions: the licence it modifies decides.
    if (op(toks[i]) === "WITH") i += 2;
    return ALLOWED_LICENCES.has(t.replace(/\+$/, ""));
  };
  const and = (): boolean => { let v = atom(); while (op(toks[i]) === "AND") { i++; v = atom() && v; } return v; };
  const or = (): boolean => { let v = and(); while (op(toks[i]) === "OR") { i++; v = and() || v; } return v; };
  const v = or();
  return v && !bad && i === toks.length;
}
