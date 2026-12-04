// The gate's reading of a go.mod (design 3.2 step 3): which direct module requirements and module replacements a change adds,
// changes or drops. A requirement marked `// indirect` is the module graph's, as a pnpm lockfile's indirect packages are.

/** A direct requirement or a module replacement that differs between the two sides; `version` and `kept` as after the change. */
export type GoModChange = { module: string; version: string | null; kept: boolean };

/**
 * The direct requirements (`require path version`, without `// indirect`) and the replacements (`replace path [version] =>
 * target [version]`) of a go.mod, by module path (a replacement as `path => `), each with what it pins.
 */
export function goModEntries(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let block: string | null = null;
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    const indirect = /\/\/\s*indirect\b/.test(raw);
    const line = raw.replace(/\/\/.*$/, "").replace(/"/g, "").trim();
    if (!line) continue;
    if (block !== null) {
      if (line === ")") { block = null; continue; }
      add(block, line, indirect);
      continue;
    }
    const open = /^(\w+)\s*\($/.exec(line);
    if (open) { block = open[1]!; continue; }
    const m = /^(\w+)\s+(.*)$/.exec(line);
    if (m) add(m[1]!, m[2]!, indirect);
  }
  return out;
  function add(verb: string, rest: string, indirect: boolean): void {
    if (verb === "require" && !indirect) {
      const [path, version = ""] = rest.split(/\s+/);
      if (path) out.set(path, version);
    } else if (verb === "replace") {
      const [from = "", to = ""] = rest.split("=>").map((x) => x.trim());
      const path = from.split(/\s+/)[0];
      if (path) out.set(`${path} => `, `${from} => ${to}`);
    }
  }
}

/** The direct requirements and replacements that differ between the two sides of a go.mod (null: no such file). */
export function goModChanges(before: string | null, after: string | null): GoModChange[] {
  const was = before === null ? new Map<string, string>() : goModEntries(before);
  const now = after === null ? new Map<string, string>() : goModEntries(after);
  const out: GoModChange[] = [];
  for (const [module, version] of now) if (was.get(module) !== version) out.push({ module: module.replace(/ => $/, ""), version, kept: true });
  for (const module of was.keys()) if (!now.has(module)) out.push({ module: module.replace(/ => $/, ""), version: null, kept: false });
  return out;
}

/** The file line of the first changed line of a go.mod patch that names `module`, added lines first. */
export function goModLineAt(patch: string, module: string): { line?: number } {
  let at = 0, removed = 0;
  let first: number | undefined, firstRemoved: number | undefined;
  for (const l of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { removed = Number(h[1]); at = Number(h[2]); continue; }
    if (l.startsWith("+++") || l.startsWith("---")) continue;
    const named = l.slice(1).split(/[\s"]+/).includes(module);
    if (l.startsWith("+")) { if (named && first === undefined) first = at; at++; }
    else if (l.startsWith("-")) { if (named && firstRemoved === undefined) firstRemoved = removed; removed++; }
    else if (l.startsWith(" ")) { at++; removed++; }
  }
  const line = first ?? firstRemoved;
  return line === undefined ? {} : { line };
}
