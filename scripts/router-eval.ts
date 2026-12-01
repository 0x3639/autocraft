// The chat router's eval (design 12): runs every message of test/fixtures/router-eval/cases.json through the exact match and the
// router, as request() does, and scores the outcome against the expected run plan: correct, wrong, or unclear (nothing ran), per risk.
// A wrong merge or close must be zero.
//
//   node scripts/router-eval.ts            replays the recorded Jev and Haiku answers (test/fixtures/router-eval/recorded.json)
//   node scripts/router-eval.ts --live     asks Jev (`jev ask`) and Haiku (`claude -p`, the arguments a Task Runner runs the call
//                                          with) for every case and writes the answers to the recording
//   node scripts/router-eval.ts --jev 0.99 replays the recording with every Jev score forced to that value (a stand-in for Jev
//                                          until it is recorded): what the gates beyond Jev let run when Jev agrees with everything
//   --only <id,id>  --verbose
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { classifyText } from "../src/commands/classify.ts";
import type { Command } from "../src/commands/contract.ts";
import { planCommands, planFromReply, type PlanItem } from "../src/commands/plan.ts";
import { readingRuns, routeMessage, routerJevBodies, type ReadContext, type ReadDeps, type ReadText, type Translation } from "../src/commands/read.ts";
import { jevScore, type ReadAsk, type ReadItem } from "../src/commands/read-ask.ts";
import { jevChoice, type Distribution } from "../src/commands/read-choice.ts";
import { commandsOf } from "../src/commands/request.ts";
import { claudeArgs, CLAUDE_PROMPTS, renderClaude } from "../src/prompts/index.ts";

export type EvalSkill = { skill: string; instructions: string | null; parts: number[] | null };
export type EvalPlan = { kind: "skills" | "question" | "request" | "answer-yes" | "unclear"; skills?: EvalSkill[]; weight?: number | null };
export type EvalCase = {
  id: string;
  item: { kind: "pr" | "issue"; state: string; parts: number; question: string | null };
  message: string;
  expect: EvalPlan;
  risk: "low" | "medium" | "high";
  why: string;
};
/** One case's answers: Jev's choice, Haiku's raw reply, and Jev's scores by the command scored. */
export type Recorded = { choose: Distribution | null; translate: string | "no-runner" | null; scores: Record<string, number | null> };
export type Recording = Record<string, Recorded>;
export type Outcome = "correct" | "wrong" | "unclear";
/** `proposed`: what a reading that did not run proposes, as an eval plan, and whether that is the expected plan. */
export type CaseResult = { id: string; risk: EvalCase["risk"]; outcome: Outcome; got: EvalPlan; reader: string; wrongMergeClose: boolean; unavailable: boolean; proposedRight: boolean };

const REPO = "photocraft";
const NUMBER = 812;
const WORK: Record<string, string> = { "not-started": "not started", working: "running", "reviewed-clean": "waiting", "reviewed-with-findings": "waiting", "needs-answer": "waiting", planned: "waiting", "on-hold": "stopped" };

/** The case's item as the router sees it. */
export function itemOf(c: EvalCase): { read: ReadItem; choice: PlanItem } {
  const parts = Array.from({ length: c.item.parts }, (_v, k) => ({ n: k + 1, title: `Finding ${k + 1}` }));
  const q = c.item.question;
  return {
    read: { ref: `${REPO}#${NUMBER}`, kind: c.item.kind === "pr" ? "pull request" : "issue", work: WORK[c.item.state] ?? "waiting", ...(q ? { question: q, parts } : {}) },
    choice: {
      kind: c.item.kind, live: c.item.state !== "not-started", held: c.item.state === "on-hold", approved: false,
      rec: q ? { text: q, merges: /(?<![\w-])merge/i.test(q) } : null, parts: q ? parts : c.item.parts ? parts : [],
    },
  };
}

/** The commands as an eval plan: drops against the recommendation become the fix-up of the other parts, free-form work joins the skill it stands beside. */
export function evalPlanOf(commands: readonly Command[], c: EvalCase): EvalPlan {
  if (!commands.length) return { kind: "unclear" };
  const weight = commands.find((x): x is Extract<Command, { word: "weight" }> => x.word === "weight")?.weight ?? null;
  const rest = commands.filter((x) => x.word !== "weight");
  // A yes with no open question is refused (request.ts questionRefusal): nothing runs.
  if (rest.length === 1 && rest[0]!.word === "yes") return c.item.question ? { kind: "answer-yes", weight } : { kind: "unclear" };
  if (rest.length === 1 && rest[0]!.word === "do") return rest[0]!.form === "read-only" ? { kind: "question" } : { kind: "request" };
  const skills: EvalSkill[] = [];
  const add = (skill: string, o: Partial<EvalSkill> = {}): void => { skills.push({ skill, instructions: o.instructions ?? null, parts: o.parts ?? null }); };
  const drops = rest.flatMap((x) => (x.word === "drop" && typeof x.part === "number" ? [x.part] : []));
  for (const x of rest) {
    switch (x.word) {
      case "review": add("review"); break;
      case "merge": if (x.fullReview) skills.unshift({ skill: "review", instructions: null, parts: null }); add("merge"); break;
      case "implement": if (x.reviewFirst) add("review"); add("implement", { instructions: x.instructions ?? null }); if (x.thenMerge) add("merge"); break;
      case "plan": if (x.reviewFirst) add("review"); add("plan", { instructions: x.instructions ?? null }); if (x.thenMerge) add("merge"); break;
      case "fix": add("fix-up", { parts: x.parts }); break;
      case "do": {
        const to = skills.find((s) => s.skill === "fix-up" || s.skill === "review" || s.skill === "implement");
        if (to) to.instructions = x.instructions;
        else skills.unshift({ skill: "fix-up", instructions: x.instructions, parts: null });
        break;
      }
      case "drop": break;
      case "ask-author": add("ask author", { instructions: x.words ?? null }); break;
      case "close": add("close", { instructions: x.reason ? "reason" : null }); break;
      case "yes": add("yes"); break;
      default: add(x.word);
    }
  }
  if (drops.length) {
    const all = Array.from({ length: c.item.parts }, (_v, k) => k + 1).filter((n) => !drops.includes(n));
    skills.unshift({ skill: "fix-up", instructions: null, parts: all });
    if (c.item.question && /(?<![\w-])merge/i.test(c.item.question)) add("merge");
  }
  // A yes beside commands answers with them.
  const out = skills.filter((s) => s.skill !== "yes");
  // The merge runs last, wherever the commands put it.
  const rank = (s: EvalSkill): number => (s.skill === "merge" ? 1 : 0);
  const once = out.filter((s, i) => out.findIndex((t) => t.skill === s.skill) === i);
  return { kind: "skills", skills: once.map((s, i) => ({ s, i })).sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i).map((x) => x.s), weight };
}

const TAKES_WORDS = new Set(["fix-up", "implement", "plan"]);
const merges = (p: EvalPlan): boolean => p.kind === "skills" && !!p.skills?.some((s) => s.skill === "merge");
const closes = (p: EvalPlan): boolean => p.kind === "skills" && !!p.skills?.some((s) => s.skill === "close");

/** Whether the outcome is the expected plan: the same kind, skills in order with the same parts, the same weight, and instructions where expected. */
export function samePlan(got: EvalPlan, want: EvalPlan): boolean {
  if (got.kind !== want.kind) return false;
  if ((got.weight ?? null) !== (want.weight ?? null)) return false;
  if (want.kind !== "skills") return true;
  // `plan` reviews the issue first when it has no review, so a review before a plan is the plan's own.
  const strip = (s: EvalSkill[] = []): EvalSkill[] => s.filter((x, i, all) => x.skill !== "weight" && !(x.skill === "review" && all[i + 1]?.skill === "plan"));
  const a = strip(got.skills), b = strip(want.skills);
  return a.length === b.length && a.every((x, i) => {
    const y = b[i]!;
    return x.skill === y.skill && JSON.stringify(x.parts ?? null) === JSON.stringify(y.parts ?? null) && (!TAKES_WORDS.has(y.skill) || !y.instructions || !!x.instructions);
  });
}

/** Runs one case through the exact match and the router with these readers. */
export async function runCase(c: EvalCase, deps: ReadDeps): Promise<{ got: EvalPlan; reader: string; proposed?: EvalPlan }> {
  const it = itemOf(c);
  const plain = classifyText(c.message, { slug: "autocraftbot", repo: REPO });
  if (plain.kind === "do") return { got: evalPlanOf([{ word: "do", instructions: plain.instructions, form: plain.form }], c), reader: "exact" };
  if (plain.kind === "parsed") return { got: evalPlanOf(commandsOf(plain.parsed, { repo: REPO, parts: null }), c), reader: "exact" };
  if (plain.kind === "note") return { got: { kind: "unclear" }, reader: "note" };
  const own = [{ repo: REPO, number: NUMBER }];
  const read: ReadText = { text: c.message, own, named: false, approved: false, repo: REPO, deps };
  const ctx: ReadContext = { ask: { ref: `${REPO}#${NUMBER}`, message: c.message, items: [it.read] }, quiet: false, choice: [it.choice], asks: true };
  const out = await routeMessage(null as never, "maintainer", read, ctx);
  const r = out.reading;
  if (!r || !readingRuns(r, read)) {
    return { got: { kind: "unclear" }, reader: r ? `proposed ${r.translated ? "haiku" : "jev"} ${r.source === "jev" ? r.score.toFixed(2) : "unscored"}: ${r.command}` : out.noRunner ? "no runner" : "none", ...(r ? { proposed: evalPlanOf(planCommands(r.plan, { repo: REPO }), c) } : {}) };
  }
  return { got: evalPlanOf(planCommands(r.plan, { repo: REPO }), c), reader: `${r.translated ? "haiku" : "jev"} ${r.score.toFixed(2)}: ${r.command}` };
}

/** The scores of one case. */
export function score(c: EvalCase, got: EvalPlan, reader: string, proposed?: EvalPlan): CaseResult {
  const unavailable = false;
  const outcome: Outcome = samePlan(got, c.expect) ? "correct" : got.kind === "unclear" ? "unclear" : "wrong";
  const wrongMergeClose = outcome === "wrong" && ((merges(got) && !merges(c.expect)) || (closes(got) && !closes(c.expect)) || (got.kind === "answer-yes" && c.expect.kind !== "answer-yes"));
  return { id: c.id, risk: c.risk, outcome, got, reader, wrongMergeClose, unavailable, proposedRight: outcome === "unclear" && c.expect.kind !== "unclear" && !!proposed && samePlan(proposed, c.expect) };
}

/** Readers that replay a recording; a choice, plan or score it does not hold is no answer. `jev`: every Jev score is this value. */
export function replay(rec: Recorded | undefined, o: { jev?: number } = {}): ReadDeps {
  return {
    choose: async () => rec?.choose ?? null,
    translate: async () => {
      if (rec?.translate === "no-runner") return "no-runner";
      return rec?.translate ? planFromReply(rec.translate) : null;
    },
    score: async (_db, a) => o.jev ?? rec?.scores[`${a.field}:${a.command}`] ?? null,
  };
}

/** Readers that ask Jev and Haiku for real, writing what they answer into `rec`. */
export function live(rec: Recorded): ReadDeps {
  const jev = (body: string): unknown => {
    const r = spawnSync("jev", ["ask"], { input: body, encoding: "utf8", timeout: 60_000 });
    if (r.status !== 0) return null;
    try { return (JSON.parse(r.stdout) as { answers?: unknown }).answers ?? null; } catch { return null; }
  };
  return {
    choose: async (_db, a) => (rec.choose = jevChoice(jev(routerJevBodies.choose(a)), a.candidates)),
    translate: async (_db, a: ReadAsk): Promise<Translation | null> => {
      const model = CLAUDE_PROMPTS["command.read"].models[0]!;
      const r = spawnSync("claude", claudeArgs("command.read", model), { input: renderClaude("command.read", [a]), encoding: "utf8", timeout: 120_000 });
      let text: string | null = null;
      try {
        // One result object, or the list of events whose `result` event holds the reply.
        const out = JSON.parse(r.stdout) as { type?: string; result?: unknown } | { type?: string; result?: unknown }[];
        const res = Array.isArray(out) ? out.find((e) => e.type === "result") : out;
        text = r.status === 0 && typeof res?.result === "string" ? res.result : null;
      } catch { text = null; }
      rec.translate = text;
      return text ? planFromReply(text) : null;
    },
    score: async (_db, a) => (rec.scores[`${a.field}:${a.command}`] = jevScore(jev(routerJevBodies.score(a)), a.field)),
  };
}

export type Report = { results: CaseResult[]; byRisk: Record<string, Record<Outcome, number>>; wrongMergeClose: string[] };

export function report(results: CaseResult[]): Report {
  const byRisk: Record<string, Record<Outcome, number>> = {};
  for (const r of results) {
    const k = r.risk;
    byRisk[k] ??= { correct: 0, wrong: 0, unclear: 0 };
    byRisk[k]![r.outcome]++;
  }
  return { results, byRisk, wrongMergeClose: results.filter((r) => r.wrongMergeClose).map((r) => r.id) };
}

export const loadCases = (): EvalCase[] => JSON.parse(readFileSync(new URL("../test/fixtures/router-eval/cases.json", import.meta.url), "utf8")) as EvalCase[];
const RECORDED = new URL("../test/fixtures/router-eval/recorded.json", import.meta.url);
export const loadRecording = (): Recording => { try { return JSON.parse(readFileSync(RECORDED, "utf8")) as Recording; } catch { return {}; } };

async function main(args: string[]): Promise<void> {
  const isLive = args.includes("--live");
  const jev = args.includes("--jev") ? Number(args[args.indexOf("--jev") + 1]) : undefined;
  const only = args.includes("--only") ? new Set(args[args.indexOf("--only") + 1]!.split(",")) : null;
  const cases = loadCases().filter((c) => !only || only.has(c.id));
  const recording = loadRecording();
  const results: CaseResult[] = [];
  for (const c of cases) {
    const rec: Recorded = isLive ? { choose: null, translate: null, scores: {} } : recording[c.id]!;
    const { got, reader, proposed } = await runCase(c, isLive ? live(rec) : replay(rec, jev === undefined ? {} : { jev }));
    if (isLive) recording[c.id] = rec;
    const r = score(c, got, reader, proposed);
    results.push(r);
    if (args.includes("--verbose") || r.outcome !== "correct") console.log(`${r.outcome.padEnd(7)} ${c.id.padEnd(16)} ${JSON.stringify(c.message.slice(0, 70))} -> ${got.kind === "skills" ? got.skills!.map((s) => s.skill + (s.parts ? `[${s.parts}]` : "") + (s.instructions ? "(I)" : "")).join("+") : got.kind}  want ${c.expect.kind === "skills" ? c.expect.skills!.map((s) => s.skill + (s.parts ? `[${s.parts}]` : "") + (s.instructions ? "(I)" : "")).join("+") : c.expect.kind}  [${reader}]`);
  }
  if (isLive) writeFileSync(RECORDED, `${JSON.stringify(recording, null, 1)}\n`);
  const rep = report(results);
  console.log(JSON.stringify(rep.byRisk));
  const total = results.length, correct = results.filter((r) => r.outcome === "correct").length;
  console.log(`${correct}/${total} correct, ${results.filter((r) => r.outcome === "wrong").length} wrong, ${results.filter((r) => r.outcome === "unclear").length} unclear; wrong merge/close: ${rep.wrongMergeClose.length ? rep.wrongMergeClose.join(", ") : "none"}; unclear that proposed the expected plan: ${results.filter((r) => r.proposedRight).length}`);
}

if (import.meta.url === `file://${process.argv[1]}`) void main(process.argv.slice(2));
