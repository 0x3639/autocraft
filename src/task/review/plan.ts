// The production full review's plan (review_variant `auto`, src/task/review/variant.ts), read from the diff alone with no
// model call. The review eval (AUTO-178) found one Opus review covers small changes and misses much on changes over 100
// lines, where specialist passes (arm M) found about 59 of the 63 real defects all-Sonnet passes found, at a third of the
// cost. So:
// - small: at most SMALL_LINES changed lines in at most SMALL_FILES files: one Opus review with the checklist (arm-a);
// - normal: arm M's passes over the whole change;
// - large: the change split into areas of about AREA_LINES lines each, arm M's passes per area, one integrator over all.
// Lockfiles, generated and vendored files count for neither size nor areas. The build lens runs only where build or CI files
// changed, the specs lens only where documents or doc comments changed or the pull request's body has claims to check.
import type { ReviewLens } from "../../prompts/tasks.ts";
import { isSkimPath, splitDiff } from "./diff.ts";

export const SMALL_LINES = 100, SMALL_FILES = 4;
/** The changed lines one area's passes take at most; a single file larger than this is an area of its own. */
export const AREA_LINES = 1500;
/** The most specialist passes one review runs: past it the smallest areas merge with a neighbour. */
export const PASSES_MAX = 24;
/** An area smaller than this merges with a neighbour, so a few lines past AREA_LINES do not get a full set of passes of their own. */
export const AREA_MIN_LINES = 300;
/** A pull request body at least this long has claims for the specs lens to check, even with no document changed. */
export const BODY_CLAIMS_CHARS = 500;

export type ReviewTier = "small" | "normal" | "large";
/** One area: its name (the directories and files it holds), changed files in path order, changed lines, and its passes' lenses. */
export type PlanArea = { name: string; files: string[]; lines: number; lenses: ReviewLens[] };
/** `lines`, `files`: the change's size as counted (no lockfiles, generated or vendored files). A small plan has no areas. */
export type ReviewPlan = { tier: ReviewTier; lines: number; files: number; areas: PlanArea[] };

type FileFacts = { path: string; lines: number; doc: boolean; build: boolean };

const DOC_FILE = [/\.(md|mdx|markdown|rst|adoc)$/i, /(^|\/)(docs?|specs?|rfcs?)\//i, /(^|\/)(README|CHANGELOG|CONTRIBUTING|AGENTS|CLAUDE)(\.[^/]*)?$/i];
/** Doc comments and docstrings among a file's changed lines. */
const DOC_LINE = /^[+-]\s*(\/\/\/|\/\/!|\/\*\*|\*\s|\*$|"""|'''|#\[doc\b)/;
const BUILD_FILE = [
  /(^|\/)\.(github|circleci|buildkite|cargo|ci)\//, /(^|\/)ci\//, /(^|\/)scripts\/ci[^/]*$/, /(^|\/)(\.gitlab-ci\.ya?ml|Jenkinsfile|azure-pipelines\.ya?ml)$/,
  /(^|\/)(Cargo\.toml|build\.rs|rust-toolchain(\.toml)?|deny\.toml|\.?clippy\.toml|\.?rustfmt\.toml)$/,
  /(^|\/)(package\.json|pnpm-workspace\.yaml|tsconfig[^/]*\.json|\.npmrc|\.nvmrc)$/,
  /(^|\/)(pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt|go\.mod|CMakeLists\.txt|meson\.build|pom\.xml|(build|settings)\.gradle(\.kts)?|gradle\.properties)$/,
  /(^|\/)(Dockerfile|Containerfile|Makefile|GNUmakefile|[Jj]ustfile|(flake|default|shell)\.nix|BUILD(\.bazel)?|WORKSPACE(\.bazel)?)$/, /\.(dockerfile|mk|cmake|bzl)$/,
];

/** The changed files a plan counts, in path order. */
function factsOf(diff: string): FileFacts[] {
  return splitDiff(diff).filter((f) => !isSkimPath(f.path)).map((f) => ({
    path: f.path, lines: f.lines,
    doc: DOC_FILE.some((r) => r.test(f.path)) || f.body.some((l) => DOC_LINE.test(l)),
    build: BUILD_FILE.some((r) => r.test(f.path)),
  })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

type Group = { keys: string[]; files: FileFacts[]; lines: number };
const sum = (fs: readonly FileFacts[]): number => fs.reduce((n, f) => n + f.lines, 0);

/**
 * The files in groups of at most `limit` lines along the directory tree, in path order: a directory over the limit splits into
 * its subdirectories and files; a file is never split.
 */
function groups(files: readonly FileFacts[], depth: number, limit: number): Group[] {
  const out: Group[] = [];
  const dirs = new Map<string, FileFacts[]>();
  for (const f of files) {
    const segs = f.path.split("/");
    if (segs.length <= depth + 1) {
      out.push({ keys: [f.path], files: [f], lines: f.lines });
      continue;
    }
    const key = `${segs.slice(0, depth + 1).join("/")}/`;
    let d = dirs.get(key);
    if (!d) {
      dirs.set(key, d = []);
      out.push({ keys: [key], files: d, lines: 0 });
    }
    d.push(f);
  }
  return out.flatMap((g) => {
    g.lines = sum(g.files);
    return g.lines > limit && g.files.length > 1 && g.keys[0]!.endsWith("/") ? groups(g.files, depth + 1, limit) : [g];
  });
}

const join = (a: Group, b: Group): Group => ({ keys: [...a.keys, ...b.keys], files: [...a.files, ...b.files], lines: a.lines + b.lines });

/** The lenses of an area's passes: `lenses` without build where no build or CI file changed, and without specs where there is nothing for it. */
function lensesOf(g: Group, lenses: readonly ReviewLens[], claims: boolean): ReviewLens[] {
  const build = g.files.some((f) => f.build), specs = claims || g.files.some((f) => f.doc);
  return lenses.filter((l) => (l !== "build" || build) && (l !== "specs" || specs));
}

/** An area's name: its groups (directories and files), the first two and a count past three. */
const nameOf = (g: Group): string => (g.keys.length > 3 ? `${g.keys.slice(0, 2).join(", ")} and ${g.keys.length - 2} more` : g.keys.join(", "));

/**
 * The plan of a full review of `diff`. `lenses`: the specialist passes one area gets (arm M's, one per entry), before the build
 * and specs lenses are trimmed. `body`: the pull request's body. Groups are packed in path order into areas of at most
 * AREA_LINES lines; while the passes come to more than PASSES_MAX, or an area has fewer than AREA_MIN_LINES lines, the smallest
 * area merges with its smaller neighbour.
 */
export function reviewPlan(diff: string, body: string, lenses: readonly ReviewLens[]): ReviewPlan {
  const files = factsOf(diff);
  const lines = sum(files);
  if (lines <= SMALL_LINES && files.length <= SMALL_FILES) return { tier: "small", lines, files: files.length, areas: [] };
  const claims = body.trim().length >= BODY_CLAIMS_CHARS;
  const packed: Group[] = [];
  for (const g of groups(files, 0, AREA_LINES)) {
    const last = packed.at(-1);
    if (last && last.lines + g.lines <= AREA_LINES) packed[packed.length - 1] = join(last, g);
    else packed.push(g);
  }
  const passes = (): number => packed.reduce((n, g) => n + lensesOf(g, lenses, claims).length, 0);
  for (;;) {
    let i = 0;
    for (let k = 1; k < packed.length; k++) if (packed[k]!.lines < packed[i]!.lines) i = k;
    if (packed.length < 2 || (passes() <= PASSES_MAX && packed[i]!.lines >= AREA_MIN_LINES)) break;
    const j = i === 0 ? 1 : i === packed.length - 1 ? i - 1 : packed[i - 1]!.lines <= packed[i + 1]!.lines ? i - 1 : i + 1;
    const [a, b] = i < j ? [i, j] : [j, i];
    packed.splice(a, 2, join(packed[a]!, packed[b]!));
  }
  const areas = packed.map((g) => ({ name: nameOf(g), files: g.files.map((f) => f.path), lines: g.lines, lenses: lensesOf(g, lenses, claims) }));
  return { tier: areas.length > 1 ? "large" : "normal", lines, files: files.length, areas };
}
