// Deterministic limits on what a CI fix may change, applied before the Opus check: a patch that makes a failing check
// pass by changing the check (tests, lints, CI config) is never pushed.
export const TEST_PATH = /(^|\/)(tests?|benches)\/|(^|\/)tests?\.rs$|_tests?\.rs$|(^|\/)test_[^/]*\.rs$/;
const DISABLES = /#\s*!?\s*\[\s*(?:(?:allow|ignore|warn|expect|cfg_attr|should_panic)\b|cfg\s*\()/;
const DROPS_CHECK = /#\s*\[\s*test\b|\bassert(_eq|_ne)?\s*!|\bdebug_assert/;
const EARLY_RETURN = /^\s*return\s*;/;
/** Attribute names that switch off a lint or a test, or choose code by configuration. */
const DISABLING = new Set(["allow", "ignore", "warn", "expect", "cfg_attr", "should_panic", "cfg"]);

type Range = { from: number; to: number };
type Code = { t: string; line: number }[];
/** `block`: for an inner `cfg` attribute with `test`, the lines of the block it sits in (a `mod x { #![...] }`); null at the file's top level. */
type Attr = { inner: boolean; name: string; last: string; idents: Set<string>; span: Range; item: Range | null; block: Range | null };

/** The tokens of `src` other than comments (see rustTokenSpans), each with its 1-based line; null when not tokenizable. */
function codeTokens(src: string): Code | null {
  const spans = rustTokenSpans(src);
  if (!spans) return null;
  const starts = [0];
  for (let i = src.indexOf("\n"); i >= 0; i = src.indexOf("\n", i + 1)) starts.push(i + 1);
  const lineAt = (at: number): number => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= at) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  return spans.filter((x) => !x.t.startsWith("c:") && !x.t.startsWith("C:")).map((x) => ({ t: x.t, line: lineAt(x.at) }));
}

const OPEN = new Set(["p:(", "p:[", "p:{"]), CLOSE = new Set(["p:)", "p:]", "p:}"]);

/** The index of the token that closes the bracket opened at `i`, or -1. */
function closing(code: Code, i: number): number {
  let depth = 0;
  for (let j = i; j < code.length; j++) {
    if (OPEN.has(code[j]!.t)) depth++;
    else if (CLOSE.has(code[j]!.t) && --depth === 0) return j;
  }
  return -1;
}

/** The index of the `{` of the innermost block that holds token `i`, or -1 at the top level. */
function opening(code: Code, i: number): number {
  let depth = 0;
  for (let j = i - 1; j >= 0; j--) {
    const t = code[j]!.t;
    if (CLOSE.has(t)) depth++;
    else if (OPEN.has(t)) { if (depth === 0 && t === "p:{") return j; if (depth > 0) depth--; }
  }
  return -1;
}

/** Where the item after an outer attribute ends: its closing brace, or the `;` of a body-less item; -1 when it does not. */
function itemEnd(code: Code, i: number): number {
  let depth = 0, started = false;
  for (let j = i; j < code.length; j++) {
    const t = code[j]!.t;
    if (t === "p:{" && depth === 0) started = true;
    if (OPEN.has(t)) depth++;
    else if (CLOSE.has(t)) { if (--depth < 0) return -1; if (depth === 0 && started && t === "p:}") return j; }
    else if (t === "p:;" && depth === 0 && !started) return j;
  }
  return -1;
}

const ident = (t: string | undefined): string | null => (t?.startsWith("i:") ? t.slice(2).replace(/^r#/, "") : null);

/**
 * The attributes of a Rust file, read from its tokens wherever line breaks and comments fall: the name, the last path
 * segment (`tokio::test` is `test`), the identifiers inside, the attribute's own lines and, for an outer test attribute
 * (`cfg` with `test`, or a path ending in `test`), the lines of the item it guards. null when such an attribute or its
 * item does not close: the file is then not understood.
 */
function attributes(code: Code): Attr[] | null {
  const out: Attr[] = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i]!.t !== "p:#") continue;
    const inner = code[i + 1]?.t === "p:!";
    const open = inner ? i + 2 : i + 1;
    if (code[open]?.t !== "p:[") continue;
    const close = closing(code, open);
    if (close < 0) return null;
    const body = code.slice(open + 1, close);
    const name = ident(body[0]?.t) ?? "";
    let last = name;
    for (let k = 1; body[k]?.t === "p::" && body[k + 1]?.t === "~:"; k += 3) last = ident(body[k + 2]?.t) ?? last;
    const idents = new Set(body.flatMap((x) => ident(x.t) ?? []));
    // Only test attributes need the item they guard; others may sit where no item follows (a macro pattern).
    let item: Range | null = null;
    if (!inner && ((name === "cfg" && idents.has("test")) || last === "test")) {
      const end = itemEnd(code, close + 1);
      if (end < 0) return null;
      item = { from: code[i]!.line, to: code[end]!.line };
    }
    let block: Range | null = null;
    if (inner && name === "cfg" && idents.has("test")) {
      const b = opening(code, i);
      const end = b < 0 ? -1 : closing(code, b);
      if (b >= 0 && end < 0) return null;
      if (b >= 0) block = { from: code[b]!.line, to: code[end]!.line };
    }
    out.push({ inner, name, last, idents, span: { from: code[i]!.line, to: code[close]!.line }, item, block });
  }
  return out;
}

/** The lines of each `cfg!` macro call. */
function cfgMacros(code: Code): Range[] | null {
  const out: Range[] = [];
  for (let i = 0; i + 2 < code.length; i++) {
    if (ident(code[i]!.t) !== "cfg" || code[i + 1]!.t !== "p:!" || !OPEN.has(code[i + 2]!.t)) continue;
    const close = closing(code, i + 2);
    if (close < 0) return null;
    out.push({ from: code[i]!.line, to: code[close]!.line });
  }
  return out;
}

/** The lines git's own diff changes in one file: removed lines by old number, added lines by new number, and the new line after which old lines were removed. */
type Changes = { removed: Map<number, string>; added: Map<number, string>; cuts: Set<number> };

/** Per file, the lines a git diff changes; null when the diff cannot be read. */
function diffChanges(diff: string): Map<string, Changes> | null {
  const out = new Map<string, Changes>();
  let cur: Changes | null = null, hunk = false, old = 0, now = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) {
      const d = /^diff --git a\/(\S+) b\/(\S+)$/.exec(l);
      if (!d || d[1] !== d[2]) return null;
      cur = { removed: new Map(), added: new Map(), cuts: new Set() };
      out.set(d[1]!, cur);
      hunk = false;
      continue;
    }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h && cur) { hunk = true; old = Number(h[1]); now = Number(h[2]); continue; }
    if (!hunk || !cur) continue;
    if (l.startsWith("-")) { cur.removed.set(old, l.slice(1)); cur.cuts.add(now - 1); old++; }
    else if (l.startsWith("+")) { cur.added.set(now, l.slice(1)); now++; }
    else if (l.startsWith(" ")) { old++; now++; }
  }
  return out;
}

const touches = (c: Changes, r: Range): boolean => {
  for (let k = r.from; k <= r.to; k++) if (c.added.has(k) || (k < r.to && c.cuts.has(k))) return true;
  return false;
};
const isTestCfg = (a: Attr): boolean => a.name === "cfg" && a.idents.has("test");

/**
 * Why the patch may not be pushed, or null. `diff` is git's own diff from the PR head to the tree with the patch
 * applied, and `sides` maps each file it changes to the content at the head and after the patch, so the lines judged
 * are the lines git changed, wherever the patch's hunk headers said they were. A Rust file is judged on its tokens:
 * changed lines inside `#[cfg(test)]` items (before or after the patch) are refused, so is an attribute that switches
 * off a lint or a test (or a `cfg!` call) on a changed line however it is split or commented, and an early `return;`
 * added to a test function. A file whose content is missing or not understood is refused.
 */
export function guardPatch(diff: string, sides: Map<string, { before: string; after: string }>): string | null {
  const changes = diffChanges(diff);
  if (!changes) return "the applied patch could not be read to check it";
  for (const [file, c] of changes) {
    if (TEST_PATH.test(file)) return `the patch edits a test file (${file})`;
    const side = sides.get(file);
    if (!side) return `the content of ${file} could not be read to check it`;
    if ([...c.removed.values()].some((l) => DROPS_CHECK.test(l))) return "the patch removes a test or an assertion";
    if (!file.endsWith(".rs")) {
      if ([...c.added.values()].some((l) => DISABLES.test(l))) return "the patch adds an attribute that disables a lint or a test";
      continue;
    }
    const before = codeTokens(side.before), after = codeTokens(side.after);
    const was = before && attributes(before), is = after && attributes(after), macros = after && cfgMacros(after);
    if (!was || !is || !macros) return `${file} could not be checked for test code`;
    if ([...was, ...is].some((a) => a.inner && isTestCfg(a))) return `${file} is test-only code`;
    if (is.some((a) => DISABLING.has(a.name) && touches(c, a.span)) || macros.some((r) => touches(c, r))) return "the patch adds an attribute that disables a lint or a test";
    if (was.some((a) => a.item && isTestCfg(a) && [...c.removed.keys()].some((k) => k >= a.item!.from && k <= a.item!.to)) || is.some((a) => a.item && isTestCfg(a) && touches(c, a.item))) return `the patch changes test code in ${file}`;
    const tests = is.filter((a) => a.item && a.last === "test");
    if ([...c.added].some(([k, l]) => EARLY_RETURN.test(l) && tests.some((a) => k >= a.item!.from && k <= a.item!.to))) return `the patch adds an early return to a test in ${file}`;
  }
  return null;
}

/**
 * Whether line `line` (1-based) of `path` is test code: a test file (TEST_PATH), a Rust file or module that is test-only
 * (`#![cfg(test)]` at its top), or a line inside an item a test attribute guards (`#[cfg(test)]`, `#[test]`, `#[tokio::test]`; not
 * `cfg(not(test))` or `cfg(any(test, ...))`). False when `src` cannot be read as Rust.
 */
export function isTestLine(path: string, src: string, line: number): boolean {
  if (TEST_PATH.test(path)) return true;
  if (!path.endsWith(".rs")) return false;
  const code = codeTokens(src);
  const attrs = code && attributes(code);
  if (!attrs) return false;
  const onlyTest = (a: Attr): boolean => a.last === "test" || (isTestCfg(a) && !a.idents.has("not") && !a.idents.has("any"));
  const within = (r: Range | null): boolean => r !== null && line >= r.from && line <= r.to;
  return attrs.some((a) => onlyTest(a) && (a.inner ? a.block === null || within(a.block) : within(a.item)));
}

/** Pairs of punctuation characters that form one operator; written apart (`- >`) they are other tokens. Other neighbours (`=&`, `{ }`) may be respaced freely. */
const COMPOUND = new Set(["->", "=>", "==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "+=", "-=", "*=", "/=", "%=", "^=", "&=", "|=", "..", "::", "..=", "...", "<<=", ">>="]);
const RUST_SPACE = /[ \t\n\r\v\f\u0085\u200e\u200f\u2028\u2029]/;
const IDENT = /[\p{L}\p{N}_]/u;
const CHAR_LIT = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|[^\n])|[^\\'\n])'/;
const trimLines = (t: string) => t.split("\n").map((l) => l.trimEnd()).join("\n");

/**
 * Rust tokens of `src`: identifiers and numbers, string, char and raw-string literals with their exact text, comments
 * as tokens (trailing spaces ignored), lifetimes, and single punctuation characters (marked when glued into a two-character operator: `->` is not `- >`). Whitespace is the only thing not kept. null when a string or comment is not closed.
 */
export function rustTokens(src: string): string[] | null {
  return rustTokenSpans(src)?.map((t) => t.t) ?? null;
}

/** rustTokens with each token's start offset in `src`. */
export function rustTokenSpans(src: string): { t: string; at: number }[] | null {
  const spans: { t: string; at: number }[] = [];
  let i = 0;
  // Every push happens at the token's start, before `i` moves past it.
  const out = { push: (t: string) => { spans.push({ t, at: i }); } };
  let lastPunctEnd = -1, run = "";
  const n = src.length;
  // Rust ignores a first-line shebang (`#!` not followed by `[`); it is one comment token here.
  if (src.startsWith("#!") && !/^#!\s*\[/.test(src)) {
    let e = src.indexOf("\n");
    if (e < 0) e = n;
    out.push(`c:${src.slice(0, e).trimEnd()}`);
    i = e;
  }
  while (i < n) {
    const ch = src[i]!;
    // Rust's whitespace is the Pattern_White_Space set; other spaces (NBSP) are not whitespace to rustc and stay as tokens.
    if (RUST_SPACE.test(ch)) { i++; continue; }
    if (src.startsWith("//", i)) {
      let e = src.indexOf("\n", i);
      if (e < 0) e = n;
      out.push(`c:${src.slice(i, e).trimEnd()}`);
      i = e;
      continue;
    }
    if (src.startsWith("/*", i)) {
      let depth = 0, j = i;
      for (; j < n; j++) {
        if (src.startsWith("/*", j)) { depth++; j++; }
        else if (src.startsWith("*/", j)) { depth--; j++; if (depth === 0) break; }
      }
      if (depth !== 0) return null;
      out.push(`C:${trimLines(src.slice(i, j + 1))}`);
      i = j + 1;
      continue;
    }
    const raw = /^(?:br|cr|r)(#*)"/.exec(src.slice(i, i + 260));
    if (raw) {
      const close = `"${raw[1]}`;
      const e = src.indexOf(close, i + raw[0].length);
      if (e < 0) return null;
      out.push(`s:${src.slice(i, e + close.length)}`);
      i = e + close.length;
      continue;
    }
    const pre = /^(?:b|c)?"/.exec(src.slice(i, i + 2));
    if (pre) {
      let j = i + pre[0].length;
      while (j < n && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      if (j >= n) return null;
      out.push(`s:${src.slice(i, j + 1)}`);
      i = j + 1;
      continue;
    }
    if (ch === "'" || (ch === "b" && src[i + 1] === "'")) {
      const at = ch === "b" ? i + 1 : i;
      const m = CHAR_LIT.exec(src.slice(at, at + 14));
      if (m) { out.push(`h:${src.slice(i, at + m[0].length)}`); i = at + m[0].length; continue; }
      if (ch === "'") {
        let j = i + 1;
        while (j < n && IDENT.test(src[j]!)) j++;
        if (j > i + 1) { out.push(`l:${src.slice(i + 1, j)}`); i = j; continue; }
      }
    }
    // A raw identifier is one token; `r #x` is not it. A number with a fraction is one token; `1. 0` is not.
    const rawId = /^r#[\p{L}_][\p{L}\p{N}_]*/u.exec(src.slice(i, i + 80));
    if (rawId && !/[\p{L}\p{N}_]/u.test(src[i - 1] ?? " ")) { out.push(`i:${rawId[0]}`); i += rawId[0].length; continue; }
    const num = /^\d[\d_]*\.\d[\w]*/.exec(src.slice(i, i + 80));
    if (num && !/[\p{L}\p{N}_]/u.test(src[i - 1] ?? " ")) { out.push(`i:${num[0]}`); i += num[0].length; continue; }
    if (IDENT.test(ch)) {
      let j = i;
      while (j < n && IDENT.test(src[j]!)) j++;
      out.push(`i:${src.slice(i, j)}`);
      i = j;
      continue;
    }
    const glued = lastPunctEnd === i && (COMPOUND.has(run.slice(-1) + ch) || COMPOUND.has(run.slice(-2) + ch));
    out.push(`${glued ? "~" : "p:"}${ch}`);
    run = lastPunctEnd === i ? run + ch : ch;
    lastPunctEnd = i + 1;
    i++;
  }
  return spans;
}

/**
 * Why `after` is not `before` reformatted, or null. The token streams (see rustTokens) must be identical: only
 * whitespace between tokens may differ, so a changed token, a changed string or comment, a reordered or moved item
 * and a `/ *` turned into a comment opener are all refused. The diff is never trusted to be formatting because a
 * formatter produced it: a PR controls the files the formatter reads.
 */
export function formattingOnly(path: string, before: string, after: string): string | null {
  const a = rustTokens(before), b = rustTokens(after);
  if (!a || !b) return `${path} could not be tokenized to check the formatting`;
  if (a.length !== b.length || a.some((t, i) => t !== b[i])) return `the formatter changed more than whitespace in ${path}`;
  return null;
}

/** One line of a hunk side: its text, whether the change made it (added on the new side, removed on the old), its file line. */
type SideLine = { text: string; changed: boolean; line: number };
/**
 * An attribute on one side of a hunk: `line` is the file line of its `#`, `fn` the function and `mod` the module it sits on when
 * the hunk shows it, `body` its tokens, `lints` the lint paths an `allow(...)` or `expect(...)` inside it names.
 */
type HunkAttr = {
  name: string; last: string; idents: Set<string>; inner: boolean; changed: boolean; line: number; text: string; fn: string | null; mod: string | null;
  body: string; lints: string[];
};

/** The two sides of each hunk of one file's patch (hunk bodies only; file headers are skipped). */
function hunkSides(patch: string): { old: SideLine[]; now: SideLine[] }[] {
  const out: { old: SideLine[]; now: SideLine[] }[] = [];
  let cur: { old: SideLine[]; now: SideLine[] } | null = null, old = 0, now = 0;
  for (const l of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { cur = { old: [], now: [] }; out.push(cur); old = Number(h[1]); now = Number(h[2]); continue; }
    if (!cur || l.startsWith("\\")) continue;
    if (l.startsWith("diff --git ")) { cur = null; continue; }
    const text = l.slice(1);
    if (l.startsWith("-")) cur.old.push({ text, changed: true, line: old++ });
    else if (l.startsWith("+")) cur.now.push({ text, changed: true, line: now++ });
    else { cur.old.push({ text, changed: false, line: old++ }); cur.now.push({ text, changed: false, line: now++ }); }
  }
  return out;
}

/**
 * The code tokens of a hunk side, each with the index of its side line. A side is a fragment of the file, so it may start inside a
 * string or comment; then each line is read alone, and an attribute split over lines is not seen there.
 */
function sideTokens(lines: SideLine[]): Code {
  const keep = (t: string) => !t.startsWith("c:") && !t.startsWith("C:");
  const text = lines.map((l) => l.text).join("\n");
  const spans = rustTokenSpans(text);
  if (!spans) return lines.flatMap((l, k) => (rustTokenSpans(l.text) ?? []).filter((x) => keep(x.t)).map((x) => ({ t: x.t, line: k })));
  const starts = [0];
  for (const l of lines) starts.push(starts[starts.length - 1]! + l.text.length + 1);
  let k = 0;
  return spans.filter((x) => keep(x.t)).map((x) => { while (starts[k + 1]! <= x.at) k++; return { t: x.t, line: k }; });
}

/** The attributes of a hunk side, an attribute the side cuts off running to the side's end. */
function sideAttrs(lines: SideLine[]): HunkAttr[] {
  const code = sideTokens(lines);
  const out: HunkAttr[] = [];
  /** The index past the attribute whose `#` is at `i`, or -1 when `i` starts none. */
  const past = (i: number): number => {
    const open = code[i + 1]?.t === "p:!" ? i + 2 : i + 1;
    if (code[i]?.t !== "p:#" || code[open]?.t !== "p:[") return -1;
    const close = closing(code, open);
    return close < 0 ? code.length : close + 1;
  };
  for (let i = 0; i < code.length; i++) {
    const end = past(i);
    if (end < 0) continue;
    const body = code.slice(code[i + 1]!.t === "p:!" ? i + 3 : i + 2, code[end - 1]!.t === "p:]" ? end - 1 : end);
    const name = ident(body[0]?.t) ?? "";
    let last = name;
    for (let k = 1; body[k]?.t === "p::" && body[k + 1]?.t === "~:"; k += 3) last = ident(body[k + 2]?.t) ?? last;
    const inner = code[i + 1]!.t === "p:!";
    let fn: string | null = null, mod: string | null = null;
    for (let j = end; !inner && j < code.length; j++) {
      const t = code[j]!.t;
      const skip = past(j);
      if (skip >= 0) { j = skip - 1; continue; }
      if (ident(t) === "fn") { fn = ident(code[j + 1]?.t); break; }
      if (ident(t) === "mod") { mod = ident(code[j + 1]?.t); break; }
      if (t === "p:;" || t === "p:{" || t === "p:}") break;
    }
    const from = code[i]!.line, to = code[Math.min(end, code.length) - 1]!.line;
    out.push({
      name, last, idents: new Set(body.flatMap((x) => ident(x.t) ?? [])), inner, fn, mod, body: body.map((x) => x.t).join(" "), lints: lintPaths(body),
      changed: lines.slice(from, to + 1).some((l) => l.changed), line: lines[from]!.line, text: lines[from]!.text.trim().slice(0, 160),
    });
  }
  return out;
}

/** The lint paths (`dead_code`, `clippy::too_many_arguments`) inside every `allow(...)` and `expect(...)` of an attribute body; a `reason = "..."` is not one. */
function lintPaths(body: Code): string[] {
  const out: string[] = [];
  for (let i = 0; i < body.length; i++) {
    const w = ident(body[i]!.t);
    if ((w !== "allow" && w !== "expect") || body[i + 1]?.t !== "p:(") continue;
    const close = closing(body, i + 1);
    const inside = body.slice(i + 2, close < 0 ? body.length : close);
    let path: string[] = [];
    const flush = (k: number) => { if (path.length && inside[k]?.t !== "p:=") out.push(path.join("::")); path = []; };
    for (let k = 0; k < inside.length; k++) {
      const t = inside[k]!.t, id = ident(t);
      if (id !== null) path.push(id);
      else if (t === "p::" && inside[k + 1]?.t === "~:") k++;
      else if (t === "p:,") flush(k);
      else if (t === "p:=") { path = []; while (k + 1 < inside.length && inside[k + 1]!.t !== "p:,") k++; }
    }
    flush(inside.length);
    if (close >= 0) i = close;
  }
  return out;
}

/** What a change does to one Rust file's lint and test attributes, read from the patch's own hunks. */
export type RustAttrChange = {
  /** Attributes on changed lines that switch a lint off: `allow`, `expect`, or a `cfg_attr` that holds one; `lints` are the lints it names. */
  silencing: { line: number; text: string; lints: string[] }[];
  /** `ignore` attributes, or `cfg_attr`s that hold one, on changed lines, with the test function they sit on when the hunk shows it. */
  ignored: { line: number; test: string | null }[];
  /** The test functions (under an attribute whose last segment is `test`) the hunks show before and after the change. */
  testsBefore: string[];
  testsAfter: string[];
  /** The test modules (a `mod` under `cfg(test)`, or named like a test module) the hunks show before and after the change. */
  testModsBefore: string[];
  testModsAfter: string[];
  /**
   * Configuration attributes on test code that the change alters: a `cfg` with `test` the change removes or rewrites, and a `cfg`
   * (or a `cfg_attr` holding one) it adds on a test function or test module, or, in a test file, at the file's top. `target` is
   * the test function or `mod <name>` it guards when the hunk shows it.
   */
  testCfg: { line: number; text: string; target: string | null }[];
};

const silences = (a: HunkAttr): boolean => a.name === "allow" || a.name === "expect" || (a.name === "cfg_attr" && (a.idents.has("allow") || a.idents.has("expect")));
const ignores = (a: HunkAttr): boolean => a.name === "ignore" || (a.name === "cfg_attr" && a.idents.has("ignore"));
const gates = (a: HunkAttr): boolean => a.name === "cfg" || (a.name === "cfg_attr" && a.idents.has("cfg"));
const testCfg = (a: HunkAttr): boolean => a.name === "cfg" && a.idents.has("test");
/** Names a module holding tests usually has: `tests`, `test`, `foo_tests`, `test_foo`. */
const TEST_MOD = /^tests?$|_tests?$|^tests?_/;

/** The modules a hunk side declares (`mod x;` or `mod x {`), with whether a `cfg(test)` attribute guards them on that side. */
function sideMods(lines: SideLine[], attrs: HunkAttr[]): { name: string; test: boolean }[] {
  const code = sideTokens(lines);
  const out: { name: string; test: boolean }[] = [];
  for (let i = 0; i + 2 < code.length; i++) {
    if (ident(code[i]!.t) !== "mod") continue;
    const name = ident(code[i + 1]!.t);
    if (name === null || (code[i + 2]!.t !== "p:;" && code[i + 2]!.t !== "p:{")) continue;
    out.push({ name, test: TEST_MOD.test(name) || attrs.some((a) => a.mod === name && testCfg(a) && !a.idents.has("not")) });
  }
  return out;
}

/**
 * The lint and test attributes a change to a Rust file adds, and the tests and test modules its hunks show on each side. Read on
 * tokens, so a split or commented attribute counts as written; a test that loses its attribute, or its function, is in
 * `testsBefore` only. `testFile`: the file is a test file (TEST_PATH), so a configuration attribute added at its top switches its tests off.
 */
export function rustAttrChange(patch: string, o: { testFile?: boolean } = {}): RustAttrChange {
  const out: RustAttrChange = { silencing: [], ignored: [], testsBefore: [], testsAfter: [], testModsBefore: [], testModsAfter: [], testCfg: [] };
  for (const h of hunkSides(patch)) {
    const was = sideAttrs(h.old), is = sideAttrs(h.now);
    const wasMods = sideMods(h.old, was), isMods = sideMods(h.now, is);
    for (const a of was) if (a.last === "test" && a.fn) out.testsBefore.push(a.fn);
    for (const m of wasMods) if (m.test) out.testModsBefore.push(m.name);
    for (const m of isMods) if (m.test) out.testModsAfter.push(m.name);
    const tests = new Set(is.filter((a) => a.last === "test" && a.fn).map((a) => a.fn!));
    const mods = new Set(isMods.filter((m) => m.test).map((m) => m.name));
    const target = (a: HunkAttr): string | null => (a.fn ? a.fn : a.mod ? `mod ${a.mod}` : null);
    // A configuration attribute rewritten in place, or only moved, keeps its body: only bodies the other side lacks count.
    const left = new Map<string, number>();
    for (const a of is) if (a.changed && gates(a)) left.set(a.body, (left.get(a.body) ?? 0) + 1);
    const gone = new Map<string, number>();
    for (const a of was) if (a.changed && gates(a)) gone.set(a.body, (gone.get(a.body) ?? 0) + 1);
    for (const a of was) {
      if (!a.changed || !testCfg(a)) continue;
      const n = left.get(a.body) ?? 0;
      if (n > 0) { left.set(a.body, n - 1); continue; }
      out.testCfg.push({ line: a.line, text: a.text, target: target(a) });
    }
    for (const a of is) {
      if (a.last === "test" && a.fn) out.testsAfter.push(a.fn);
      if (!a.changed) continue;
      if (silences(a)) out.silencing.push({ line: a.line, text: a.text, lints: a.lints });
      if (ignores(a)) out.ignored.push({ line: a.line, test: a.fn });
      if (!gates(a)) continue;
      const n = gone.get(a.body) ?? 0;
      if (n > 0) { gone.set(a.body, n - 1); continue; }
      const onTest = (a.fn !== null && tests.has(a.fn)) || (a.mod !== null && mods.has(a.mod)) || (a.inner && !!o.testFile);
      // A test cfg rewritten in place is one change, named once by its old side.
      if (onTest && !out.testCfg.some((c) => c.target !== null && c.target === target(a))) out.testCfg.push({ line: a.line, text: a.text, target: target(a) });
    }
  }
  return out;
}
