// The direct dependencies a pnpm-lock.yaml records for each importer (the root package and each workspace package), read
// line by line: the gate's dependency step (src/task/gate.ts) compares them between the base and the commit. Pure.

/** A direct dependency of one importer: `version` as the lockfile resolves it (`1.2.3`, `1.2.3(peer@1.0.0)`, `link:../x`). */
export type LockedDependency = { importer: string; name: string; version: string };
/** A direct dependency the change adds or resolves to another version (`kept`), or removes. */
export type NpmDependencyChange = { importer: string; name: string; kept: boolean; version: string | null };

const GROUPS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);
const KEY = /^( *)(?:'((?:[^']|'')*)'|"((?:[^"\\]|\\.)*)"|([^\s'"#][^:]*?)):(?:\s+(.*?))?\s*$/;
const unquote = (v: string): string => v.replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1");

/**
 * The importers' direct dependencies, by `importer\0name`; null when the text is not a pnpm lockfile (no lockfileVersion). A
 * lockfile with an `importers` map (lockfile v6 workspaces and every v9 lockfile) and one with the root's groups at the top
 * level (v5 and v6 single packages, `name: version` or `name: {specifier, version}`) both read.
 */
export function lockedDependencies(yaml: string): Map<string, LockedDependency> | null {
  const lines = yaml.replace(/^﻿/, "").replace(/\r\n/g, "\n").split("\n");
  if (!lines.some((l) => /^lockfileVersion:/.test(l))) return null;
  const out = new Map<string, LockedDependency>();
  let top = "", importer: string | null = null, importerIndent = -1, group = false, groupIndent = -1, dep: LockedDependency | null = null, depIndent = -1;
  for (const l of lines) {
    if (!l.trim() || l.trimStart().startsWith("#")) continue;
    const m = KEY.exec(l);
    if (!m) continue;
    const indent = m[1]!.length, key = m[2]?.replace(/''/g, "'") ?? m[3] ?? m[4]!, value = m[5] ?? "";
    if (indent === 0) {
      top = key;
      importer = top === "importers" ? null : GROUPS.has(top) ? "." : null;
      importerIndent = -1;
      group = GROUPS.has(top);
      groupIndent = group ? 0 : -1;
      dep = null;
      continue;
    }
    if (top !== "importers" && !GROUPS.has(top)) continue;
    if (dep && indent > depIndent) {
      if (key === "version") dep.version = unquote(value);
      continue;
    }
    dep = null;
    if (top === "importers" && (importerIndent < 0 || indent <= importerIndent)) {
      importer = key;
      importerIndent = indent;
      group = false;
      groupIndent = -1;
      continue;
    }
    if (importer === null) continue;
    if (groupIndent < 0 || indent <= groupIndent) {
      group = GROUPS.has(key);
      groupIndent = indent;
      continue;
    }
    if (!group) continue;
    const d: LockedDependency = { importer, name: key, version: value && !value.startsWith("{") ? unquote(value) : "" };
    const inline = /\bversion:\s*([^,}]+)/.exec(value);
    if (inline) d.version = unquote(inline[1]!.trim());
    out.set(`${importer}\0${key}`, d);
    dep = d;
    depIndent = indent;
  }
  return out;
}

/** The direct dependencies that differ between the two sides (null: no such file); null when a side is not a pnpm lockfile. */
export function npmDependencyChanges(before: string | null, after: string | null): NpmDependencyChange[] | null {
  const was = before === null ? new Map<string, LockedDependency>() : lockedDependencies(before);
  const now = after === null ? new Map<string, LockedDependency>() : lockedDependencies(after);
  if (!was || !now) return null;
  const out: NpmDependencyChange[] = [];
  for (const [k, d] of now) if (was.get(k)?.version !== d.version) out.push({ importer: d.importer, name: d.name, kept: true, version: d.version });
  for (const [k, d] of was) if (!now.has(k)) out.push({ importer: d.importer, name: d.name, kept: false, version: null });
  return out;
}
