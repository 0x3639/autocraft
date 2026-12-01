// The Cargo reader: git dependencies on GitHub from the root Cargo.toml (dependencies of every kind and target,
// [workspace.dependencies], [patch]) and Cargo.lock (every git package the build resolved, members' manifests included).
// Only the TOML that dependency tables use is read: table headers, `key = "string"` and one-line inline tables.
import { normalizeRepo } from "../cratemirror/git.ts";
import type { DepPin, DepReader } from "./reader.ts";

const DEP_TABLES = new Set(["dependencies", "dev-dependencies", "build-dependencies"]);
const PIN_KEYS = ["git", "rev", "branch", "tag", "package"] as const;
type Fields = Partial<Record<(typeof PIN_KEYS)[number], string>>;

/** The line without a trailing comment (a `#` outside a string). */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === "\\" && quote === "\"") i++;
      else if (c === quote) quote = null;
    } else if (c === "\"" || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

/** A table header's dotted key, its quoted parts unquoted: `target.'cfg(unix)'.dependencies` → three parts. */
function headerParts(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(?:\.|$)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

/** The pin fields of an inline table or a run of `key = "value"` lines. */
function fieldsOf(text: string): Fields {
  const out: Fields = {};
  for (const m of text.matchAll(/(?:^|[{,\s])(git|rev|branch|tag|package)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g)) out[m[1] as keyof Fields] = m[2] ?? m[3] ?? "";
  return out;
}

const repoOfUrl = (url: string): string | null => {
  const m = /^(?:git\+)?https:\/\/github\.com\/([^?#\s]+)/i.exec(url.trim());
  return m ? normalizeRepo(m[1]!) ?? null : null;
};

const howOf = (f: Fields): Pick<DepPin, "how" | "ref"> =>
  f.rev !== undefined ? { how: "rev", ref: f.rev } : f.branch !== undefined ? { how: "branch", ref: f.branch } : f.tag !== undefined ? { how: "tag", ref: f.tag } : { how: "default", ref: null };

type Found = { repo: string; how: DepPin["how"]; ref: string | null; crate: string; patch: boolean };

/** The GitHub git dependencies a Cargo.toml declares, with the crate name each is known by. */
export function manifestPins(text: string): Found[] {
  const out: Found[] = [];
  // The table a `[dependencies.foo]`-style header opened: its keys are read until the next header.
  let section: { kind: "deps" | "patch"; crate: string | null } | null = null;
  let open: { crate: string; patch: boolean; text: string } | null = null;
  const close = (): void => {
    if (!open) return;
    const f = fieldsOf(open.text);
    const repo = f.git ? repoOfUrl(f.git) : null;
    if (repo) out.push({ repo, ...howOf(f), crate: f.package ?? open.crate, patch: open.patch });
    open = null;
  };
  for (const raw of text.split("\n")) {
    const line = stripComment(raw).trim();
    if (!line) continue;
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      close();
      const parts = headerParts(header[1]!);
      const depAt = parts.findIndex((p) => DEP_TABLES.has(p));
      // [dependencies], [target.X.dependencies], [workspace.dependencies]; one part more names a crate's own table.
      if (depAt >= 0 && depAt >= parts.length - 2) section = { kind: "deps", crate: parts[depAt + 1] ?? null };
      else if (parts[0] === "patch" && parts.length >= 2 && parts.length <= 3) section = { kind: "patch", crate: parts[2] ?? null };
      else section = null;
      if (section?.crate) open = { crate: section.crate, patch: section.kind === "patch", text: "" };
      continue;
    }
    if (!section) continue;
    if (open) { open.text += ` ${line}`; continue; }
    const entry = /^("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*(\{.*\})\s*$/.exec(line);
    if (!entry) continue;
    const crate = entry[1]!.replace(/^["']|["']$/g, "");
    const f = fieldsOf(entry[2]!);
    const repo = f.git ? repoOfUrl(f.git) : null;
    if (repo) out.push({ repo, ...howOf(f), crate: f.package ?? crate, patch: section.kind === "patch" });
  }
  close();
  return out;
}

/** The GitHub git packages a Cargo.lock resolved: `source = "git+https://github.com/o/r?rev=x#<commit>"`. */
export function lockPins(text: string): (Found & { commit: string })[] {
  const out: (Found & { commit: string })[] = [];
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const name = /^name\s*=\s*"([^"]+)"/m.exec(block)?.[1];
    const source = /^source\s*=\s*"git\+(https:\/\/github\.com\/[^"]+)"/m.exec(block)?.[1];
    if (!name || !source) continue;
    const m = /^https:\/\/github\.com\/([^?#]+)(?:\?([^#]*))?#([0-9a-f]{7,64})$/i.exec(source);
    const repo = m ? normalizeRepo(m[1]!) : undefined;
    if (!m || !repo) continue;
    const q = new URLSearchParams(m[2] ?? "");
    const f: Fields = {};
    for (const k of ["rev", "branch", "tag"] as const) { const v = q.get(k); if (v !== null) f[k] = v; }
    out.push({ repo, ...howOf(f), crate: name, patch: false, commit: m[3]!.toLowerCase() });
  }
  return out;
}

/** The root manifest's pins, each with the commit the lockfile resolved it to, and the lockfile's other git packages. */
export function cargoPins(manifest: string | undefined, lock: string | undefined): DepPin[] {
  const byKey = new Map<string, DepPin>();
  const keyOf = (f: { repo: string; how: string; ref: string | null }): string => `${f.repo}\n${f.how}\n${f.ref ?? ""}`;
  const add = (f: Found, commit: string | null): void => {
    const k = keyOf(f);
    const p = byKey.get(k) ?? byKey.set(k, { repo: f.repo, how: f.how, ref: f.ref, commit: null, crates: [], patch: false }).get(k)!;
    if (!p.crates.includes(f.crate)) p.crates.push(f.crate);
    if (f.patch) p.patch = true;
    if (commit && !p.commit) p.commit = commit;
  };
  for (const f of manifestPins(manifest ?? "")) add(f, null);
  for (const f of lockPins(lock ?? "")) add(f, f.commit);
  for (const p of byKey.values()) p.crates.sort();
  return [...byKey.values()];
}

export const cargoReader: DepReader = {
  ecosystem: "cargo",
  files: ["Cargo.toml", "Cargo.lock"],
  read(files) {
    const manifest = files.get("Cargo.toml"), lock = files.get("Cargo.lock");
    if (manifest === undefined && lock === undefined) return null;
    return cargoPins(manifest, lock);
  },
};
