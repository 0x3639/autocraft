// A session's report read into a run's end, for the kinds that push (fix, ci-fix). The report is the model's JSON, so every
// field is checked here before the reducer sees it: a question's commands must be commands, a follow-up needs a title, and
// `cannot` is honoured only for the one rule a task can find (a protected file, design 5.2).
import type { Command } from "../../commands/contract.ts";
import { parse } from "../../commands/parse.ts";
import { commandsOf } from "../../commands/request.ts";
import type { CannotBlock, FailedEnd, FollowUp, OutcomeEnd, SessionReport, TaskResult } from "../contract.ts";

const str = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const ints = (v: unknown): v is number[] => Array.isArray(v) && v.every((n) => Number.isInteger(n) && n > 0);

/** One command as the session wrote it: text a maintainer would type ("drop 2"), read by the parser, or a command object. */
function commandsOfOne(v: unknown, repo: string): Command[] {
  if (str(v)) {
    const p = parse(v, { repo });
    return p.kind === "ambiguous" ? [] : commandsOf(p, { repo, parts: null });
  }
  if (!v || typeof v !== "object") return [];
  const c = v as Record<string, unknown>;
  switch (c.word) {
    case "yes": case "review": case "hold": case "backlog": case "resume": case "take": case "release": return [{ word: c.word }];
    case "merge": return [{ word: "merge", fullReview: c.fullReview === true }];
    case "fix": return c.parts === null || ints(c.parts) ? [{ word: "fix", parts: c.parts }] : [];
    case "drop": return Number.isInteger(c.part) || str(c.part) ? [{ word: "drop", part: c.part as number | string }] : [];
    case "do": return str(c.instructions) ? [{ word: "do", instructions: c.instructions, form: c.form === "read-only" ? "read-only" : "push" }] : [];
    case "ask-author": return [{ word: "ask-author", ...(str(c.words) && { words: c.words }) }];
    default: return [];
  }
}

/** The commands of a list the session wrote; an entry that is not a command makes the whole list unreadable (null). */
export function commandsFrom(v: unknown, repo: string): Command[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return null;
  const out: Command[] = [];
  for (const x of v) {
    const c = commandsOfOne(x, repo);
    if (!c.length) return null;
    out.push(...c);
  }
  return out;
}

/**
 * The report's question, checked: its text, and commands that read as commands. Maintainers answer in words (owner, 11-24),
 * so options are optional: a question given as plain text is a decision with none. Null when it is missing or unreadable.
 */
export function questionOf(r: SessionReport, repo: string): NonNullable<TaskResult["question"]> | null {
  const raw: unknown = r.question;
  if (str(raw)) return { kind: "decision", text: raw.trim(), recommendation: [], options: [] };
  const q = raw as Record<string, unknown> | undefined;
  if (!q || typeof q !== "object" || !str(q.text)) return null;
  const recommendation = commandsFrom(q.recommendation, repo);
  if (recommendation === null) return null;
  const options: { label: string; commands: Command[] }[] = [];
  for (const o of Array.isArray(q.options) ? q.options as Record<string, unknown>[] : []) {
    const commands = o && typeof o === "object" && str(o.label) ? commandsFrom(o.commands, repo) : null;
    if (commands === null) return null;
    options.push({ label: (o.label as string).trim(), commands });
  }
  return { kind: q.kind === "author-work" ? "author-work" : "decision", text: q.text.trim(), recommendation, options };
}

export function followUpsOf(r: SessionReport): FollowUp[] | undefined {
  const list = (Array.isArray(r.followUps) ? r.followUps : []).filter((f) => f && str(f.title)).map((f) => ({ title: f.title.trim(), body: str(f.body) ? f.body : "" }));
  return list.length ? list : undefined;
}

/** A failed try; `cannot` only for a protected file the change needs, the one person-only blocker a task finds. */
export function failedOf(r: SessionReport): FailedEnd {
  const c = r.cannot as CannotBlock | undefined;
  const cannot = c && c.rule === "protected-file" && str(c.detail) ? { rule: c.rule, detail: c.detail.trim() } : undefined;
  return { end: "outcome", outcome: "failed", why: r.summary.trim(), result: { summary: r.summary }, ...(cannot && { cannot }) };
}

/** The end of a pushing kind's report: `pushed`, `nothing-to-do`, a checked decision, or a failed try. */
export function pushingEnd(r: SessionReport, repo: string, pushed: Omit<TaskResult, "summary">, quiet: Omit<TaskResult, "summary"> = {}): OutcomeEnd | FailedEnd {
  const followUps = followUpsOf(r);
  const base = { summary: r.summary, ...(followUps && { followUps }) };
  switch (r.outcome) {
    case "pushed": return { end: "outcome", outcome: "pushed", result: { ...base, ...pushed } };
    // A pushing kind that answered in words did not do its work: the reducer counts it as a try while the trigger holds,
    // instead of starting the same task again.
    case "replied":
    case "nothing-to-do": return { end: "outcome", outcome: "nothing-to-do", result: { ...base, ...quiet } };
    case "needs-decision": {
      const question = questionOf(r, repo);
      if (!question) return { end: "outcome", outcome: "failed", why: `the session asked for a decision without a readable question: ${r.summary.trim()}`, result: base };
      return { end: "outcome", outcome: "needs-decision", result: { ...base, question } };
    }
    case "failed": return failedOf(r);
  }
}
