// Which toolchain image a repo's build tasks, workspaces and fetch pods run in. One decision per repo, made from the root files
// of its default branch's latest head (read by the sync's default-branch poll, src/build/mirror-sources.ts, and stored), with
// the per-repo `toolchain` setting as an operator's override:
//  - rust-toolchain.toml or rust-toolchain names a channel: nightly… → rust-nightly, any other → rust-stable;
//  - a root Cargo.toml → rust-stable (also when there is a package.json);
//  - a root package.json → node-<major>, the major from engines.node, else .nvmrc, else .node-version, else NODE_DEFAULT_MAJOR;
//  - nothing of these: no signal.
// A detected toolchain counts only when an enabled environment has an image for it; otherwise, and with no signal or no read
// yet, the repo gets DEFAULT_TOOLCHAIN, which is what every repo ran in before toolchains were detected.
import type { Db } from "../db/index.ts";
import { readConfig, saveSettings } from "../data/control/index.ts";
import { loadRepoToolchains, type StoredToolchain } from "../data/build/index.ts";
import { listEnvs } from "./envs.ts";
import { NODE_GATE_SCRIPTS, nodePlan } from "../worker/node.ts";
import { rustPlan } from "../worker/rust.ts";
import type { TaskStep } from "../worker/types.ts";

export const DEFAULT_TOOLCHAIN = "rust-stable";
export const NODE_DEFAULT_MAJOR = 24;
/** The root files the decision reads. */
export const TOOLCHAIN_FILES: readonly string[] = ["rust-toolchain.toml", "rust-toolchain", "Cargo.toml", "package.json", ".nvmrc", ".node-version"];

export const isNodeToolchain = (t: string): boolean => /^node-\d+$/.test(t);
export const isRustToolchain = (t: string): boolean => t.startsWith("rust-");

/** The channel a rust-toolchain(.toml) file names: `channel = "…"` (TOML form) or the file's one line (legacy form). */
function rustChannel(text: string): string | null {
  const toml = /^\s*channel\s*=\s*["']([^"']+)["']/m.exec(text);
  if (toml) return toml[1]!.trim();
  if (/^\s*\[/m.test(text)) return null;
  const line = text.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
  return line && /^[A-Za-z0-9._-]+$/.test(line) ? line : null;
}

/**
 * The Node major a version spec asks for: an exact or caret/tilde/x spec gives its major; a lower bound only (`>=20`, `>18`)
 * is met by NODE_DEFAULT_MAJOR when that is at least the bound; `lts/*`, `node` and other words give null.
 */
export function nodeMajor(spec: string): number | null {
  const s = spec.trim().split("||")[0]!.trim();
  const lower = /^>=?\s*v?(\d+)/.exec(s);
  if (lower) {
    const n = Number(lower[1]);
    const min = s.startsWith(">=") ? n : n + 1;
    return min <= NODE_DEFAULT_MAJOR && !/<\s*v?\d/.test(s) ? NODE_DEFAULT_MAJOR : n;
  }
  const m = /^(?:[~^=]\s*)?v?(\d+)(?:[.\s]|$)/.exec(s);
  return m ? Number(m[1]) : null;
}

/** `scripts`: the gate scripts (NODE_GATE_SCRIPTS) a root package.json defines. */
export type ToolchainRead = { toolchain: string | null; why: string; scripts?: string[] };

function gateScripts(pkg: unknown): string[] {
  const scripts = (pkg as { scripts?: unknown } | null)?.scripts;
  if (!scripts || typeof scripts !== "object") return [];
  return NODE_GATE_SCRIPTS.filter((n) => typeof (scripts as Record<string, unknown>)[n] === "string");
}

/** The toolchain the root files ask for (path → text; an absent file is not in the map). */
export function detectToolchain(files: ReadonlyMap<string, string>): ToolchainRead {
  const pkg = files.get("package.json");
  let parsed: unknown = null;
  try { parsed = pkg === undefined ? null : JSON.parse(pkg); } catch { parsed = null; }
  const scripts = pkg === undefined ? {} : { scripts: gateScripts(parsed) };
  return { ...readFiles(files, pkg, parsed), ...scripts };
}

function readFiles(files: ReadonlyMap<string, string>, pkg: string | undefined, parsed: unknown): ToolchainRead {
  for (const f of ["rust-toolchain.toml", "rust-toolchain"]) {
    const text = files.get(f);
    if (text === undefined) continue;
    const ch = rustChannel(text);
    if (ch) return { toolchain: ch.startsWith("nightly") ? "rust-nightly" : "rust-stable", why: `${f} names channel ${ch}` };
  }
  if (files.has("Cargo.toml")) return { toolchain: "rust-stable", why: `Cargo.toml at the root${files.has("package.json") ? " (and a package.json)" : ""}` };
  if (pkg === undefined) return { toolchain: null, why: "no Cargo.toml, package.json or rust-toolchain file at the root" };
  const engines = (parsed as { engines?: { node?: unknown } } | null)?.engines?.node;
  const specs: [string, string | undefined][] = [["engines.node", typeof engines === "string" ? engines : undefined], [".nvmrc", files.get(".nvmrc")], [".node-version", files.get(".node-version")]];
  for (const [where, spec] of specs) {
    const major = spec === undefined ? null : nodeMajor(spec);
    if (major !== null) return { toolchain: `node-${major}`, why: `package.json at the root, ${where} ${spec!.trim().slice(0, 40)}` };
  }
  return { toolchain: `node-${NODE_DEFAULT_MAJOR}`, why: "package.json at the root, no Node version named" };
}

/** `setting`: the repo's override; `detected`: the default branch's files; `default`: no usable detection. `scripts`: as read (ToolchainRead). */
export type ToolchainChoice = { toolchain: string; source: "setting" | "detected" | "default"; why: string; scripts: string[] };

/** The decision from the stored read (null: not read yet), the repo's override (null: none) and the toolchains that have an image. */
export function chooseToolchain(read: Pick<StoredToolchain, "toolchain" | "why" | "scripts"> | null, override: string | null, available: ReadonlySet<string>): ToolchainChoice {
  const scripts = read?.scripts ?? [];
  if (override) return { toolchain: override, source: "setting", why: "the repo's toolchain setting", scripts };
  if (!read) return { toolchain: DEFAULT_TOOLCHAIN, source: "default", why: "the default branch's files are not read yet", scripts };
  if (!read.toolchain) return { toolchain: DEFAULT_TOOLCHAIN, source: "default", why: read.why, scripts };
  if (read.toolchain === DEFAULT_TOOLCHAIN || available.has(read.toolchain)) return { toolchain: read.toolchain, source: "detected", why: read.why, scripts };
  return { toolchain: DEFAULT_TOOLCHAIN, source: "default", why: `${read.why}, but no enabled build environment has a ${read.toolchain} image`, scripts };
}

/** The root file a tree needs for AutoCraft's build and test in `toolchain` (buildTestPlanOf). */
export const buildManifestOf = (toolchain: string): string => (isNodeToolchain(toolchain) ? "package.json" : "Cargo.toml");

/** What CI would run for the repo, in its toolchain: the package.json gate scripts for Node, the whole workspace's build and test for Rust. */
export const buildTestPlanOf = (c: Pick<ToolchainChoice, "toolchain" | "scripts">): TaskStep[] =>
  isNodeToolchain(c.toolchain) ? nodePlan(c.scripts) : rustPlan({ cargoArgs: ["--workspace"] });

/** The toolchains an enabled build environment that takes a repo's builds (not a warm writer) has an image for. */
export async function availableToolchains(db: Db): Promise<Set<string>> {
  const out = new Set<string>();
  for (const e of await listEnvs(db)) {
    if (!e.enabled || e.settings?.warmWriter) continue;
    for (const t of Object.keys(e.settings?.toolchainImages ?? {})) out.add(t);
    for (const t of e.capabilities?.toolchains ?? []) out.add(t);
  }
  return out;
}

/** The toolchain of each of `repos`. */
export async function repoToolchains(db: Db, repos: readonly string[]): Promise<Map<string, ToolchainChoice>> {
  const names = [...new Set(repos)];
  const out = new Map<string, ToolchainChoice>();
  if (!names.length) return out;
  const reads = await loadRepoToolchains(db, names);
  const cfg = await readConfig(db, names.map((r) => `toolchain:${r}`));
  const available = await availableToolchains(db);
  for (const r of names) out.set(r, chooseToolchain(reads.get(r) ?? null, cfg.repo(r).toolchain, available));
  return out;
}

/** The toolchain of `repo`. */
export async function repoToolchain(db: Db, repo: string): Promise<ToolchainChoice> {
  return (await repoToolchains(db, [repo])).get(repo)!;
}

const TOOLCHAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;

/** Sets the repo's toolchain override, or clears it with "auto" (the detected one applies again). Returns the stored value. */
export async function setRepoToolchain(db: Db, repo: string, input: string, by: string): Promise<string | null> {
  const v = input.trim();
  const value = v === "auto" ? null : v;
  if (value !== null && !TOOLCHAIN_NAME.test(value)) throw new Error("a toolchain is a short name such as rust-stable or node-24, or auto");
  const was = (await readConfig(db, [`toolchain:${repo}`])).repo(repo).toolchain;
  if (value !== was) await saveSettings(db, [{ key: `toolchain:${repo}`, value }], by, { action: "repo-toolchain", target: repo, details: { toolchain: value, was } });
  return value;
}
