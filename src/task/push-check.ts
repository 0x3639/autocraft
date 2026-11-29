// The push check's prompt input and reply (design 3.2 step 5, prompt task.push-check). The gate's seam that makes the call
// (gateDeps.pushCheck) is not built; it renders this input with the catalogue's active revision and reads the reply here.
import { wholeReplyJson } from "../core/reply-json.ts";
import type { PushCheckInput } from "../prompts/tasks.ts";
import type { GateInput, GateProblem } from "./contract.ts";

const DETAIL_CHARS = 1000;

/** The push check's input for a gate pass: the scope sentence, the changed files and their diff. */
export function pushCheckInput(g: GateInput, title: string): PushCheckInput {
  return {
    ref: `${g.task.item.repo}#${g.task.item.number}`, kind: g.task.kind, scope: g.scopeSentence, title,
    files: g.diff.map((f) => ({ path: f.path, status: f.status })),
    diff: g.diff.map((f) => f.patch).join(""),
  };
}

/**
 * The problems a push check's reply names: [] for a pass, null when the reply is no answer (not one object, a pass that is not
 * a boolean, or a refusal that names no problem with a known code and a detail).
 */
export function readPushCheck(text: string): GateProblem[] | null {
  const v = wholeReplyJson(text) as { pass?: unknown; problems?: unknown } | null;
  if (!v || typeof v !== "object" || Array.isArray(v) || typeof v.pass !== "boolean") return null;
  if (v.pass) return [];
  const problems = (Array.isArray(v.problems) ? v.problems : []).flatMap((x): GateProblem[] => {
    const o = x as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || (o.code !== "out-of-scope" && o.code !== "blocking")) return [];
    const detail = typeof o.detail === "string" ? o.detail.replace(/\s+/g, " ").trim().slice(0, DETAIL_CHARS) : "";
    if (!detail) return [];
    const path = typeof o.path === "string" && o.path.trim() ? o.path.trim() : undefined;
    const line = path && typeof o.line === "number" && Number.isInteger(o.line) && o.line > 0 ? o.line : undefined;
    return [{ step: "push-check", code: o.code, detail, ...(path && { path }), ...(line && { line }) }];
  });
  return problems.length ? problems : null;
}
