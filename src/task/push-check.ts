// The gate's push check (design 3.2 step 5): one read-only model call, prompt push.check, judges the change against the task's
// scope sentence and answers pass or names what is outside the scope or blocking. It runs on the Task Runner that runs the
// task's session (the run's runner, which the item core's routing chose), in a call of its own with no tools.
import type { Db } from "../db/index.ts";
import type { GateInput, GateProblem } from "./contract.ts";
import { runsOf } from "../data/task/index.ts";
import { ensurePrompts } from "../data/prompts/index.ts";
import { claudeArgs, claudeParts, claudePromptOf, PUSH_CHECK_DIFF_CAP, PUSH_CHECK_MAX_PROBLEMS, withoutTaskBudget, type PushCheckInput } from "../prompts/index.ts";
import { awaitCall, enqueueCall } from "../remote/calls.ts";
import { callLevel } from "../remote/level.ts";
import { tierOfModel } from "../remote/mode.ts";
import { finishCallRun } from "../agents/runs.ts";
import { NoTakerError, WaitLimitError } from "../agents/call.ts";
import { wholeReplyJson } from "../core/reply-json.ts";
import { InfraError } from "../effects/infra.ts";

export const PUSH_CHECK_ID = "push.check";
/** The most a push check waits in the call queue for its Task Runner. */
export const PUSH_CHECK_QUEUE_WAIT_MS = 30 * 60_000;

/** The change as the prompt gets it: the diff up to the cap, the files past it by path. */
export function pushCheckInput(input: GateInput): PushCheckInput {
  let diff = "";
  const past: string[] = [];
  for (const f of input.diff) {
    if (!past.length && diff.length + f.patch.length <= PUSH_CHECK_DIFF_CAP) diff += f.patch;
    else past.push(f.path);
  }
  if (past.length) diff += `\n[the diff is cut at ${PUSH_CHECK_DIFF_CAP} characters; these files also change: ${past.join(", ")}]\n`;
  return { ref: `${input.task.item.repo}#${input.task.item.number}`, kind: input.task.kind, scope: input.scopeSentence, files: input.diff.map((f) => f.path), diff };
}

/** Reads the reply: a pass, or the problems of a refusal; null when it is not the verdict. */
export function parsePushCheck(text: string): GateProblem[] | null {
  const v = wholeReplyJson(text) as { verdict?: unknown; problems?: unknown } | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  if (v.verdict === "pass") return [];
  if (v.verdict !== "refuse" || !Array.isArray(v.problems)) return null;
  const out: GateProblem[] = [];
  for (const p of v.problems.slice(0, PUSH_CHECK_MAX_PROBLEMS) as Record<string, unknown>[]) {
    if (!p || typeof p !== "object" || typeof p.detail !== "string" || !p.detail.trim()) continue;
    const code = p.code === "blocking" ? "blocking" : "out-of-scope";
    out.push({
      step: "push-check", code, detail: p.detail.trim().slice(0, 1000),
      ...(typeof p.path === "string" && p.path && { path: p.path }), ...(typeof p.line === "number" && Number.isInteger(p.line) && p.line > 0 && { line: p.line }),
    });
  }
  return out.length ? out : null;
}

/**
 * Step 5. The call goes to the Task Runner of the task's open run, as the session's turns do: in one of that runner's slots, or
 * in the maintainer's own lane for their own `do` task. No runner, no taker in time or a failed call is infra (runner or call);
 * a reply that is not the verdict is the call's failure too.
 */
export async function pushCheck(input: GateInput, db: Db): Promise<GateProblem[]> {
  const { task } = input;
  const run = (await runsOf(db, task.id)).find((r) => r.endedAt === null && r.runner !== null);
  const login = run?.runner?.login;
  if (!login) throw new InfraError("runner", `task ${task.id} has no open run on a Task Runner for its push check`);
  await ensurePrompts(db);
  const p = claudePromptOf(PUSH_CHECK_ID);
  const model = p.models[0]!;
  const parts = claudeParts(PUSH_CHECK_ID, [pushCheckInput(input)], false);
  const tier = tierOfModel(model);
  const items = [{ repo: task.item.repo, number: task.item.number }];
  const own = task.kind === "do" && task.requestedBy?.login === login;
  const args = claudeArgs(PUSH_CHECK_ID, model, false, undefined, parts.system);
  let out: Awaited<ReturnType<typeof awaitCall>>, id: number;
  try {
    id = await enqueueCall(db, {
      promptId: PUSH_CHECK_ID, promptVersion: parts.version, tier, effort: p.effort, askedModel: model, items, level: await callLevel(db, items[0]!),
      maxAttempts: p.limits.attempts, forLogin: login, boundSlot: !own,
      bundle: {
        promptId: PUSH_CHECK_ID, promptVersion: parts.version, tier, effort: p.effort, timeoutSeconds: p.limits.timeoutSeconds, maxTurns: null,
        stdin: parts.stdin, system: parts.system, mounts: [], mcpServers: [], keepSession: false,
        hints: { claude: { args: withoutTaskBudget(args) } },
      },
    });
    out = await awaitCall(db, id, { log: () => {}, maxWaitMs: PUSH_CHECK_QUEUE_WAIT_MS });
  } catch (e) {
    if (e instanceof NoTakerError || e instanceof WaitLimitError) throw new InfraError("runner", (e as Error).message, { cause: e });
    throw e;
  }
  await finishCallRun(db, out);
  if (out.state === "unclaimed") throw new InfraError("runner", `push check call ${id} was not taken by the task's Task Runner`);
  if (out.state === "failed") throw new InfraError("call", `push check call ${id} failed: ${out.error.slice(0, 300)}`);
  const problems = parsePushCheck(out.text);
  if (problems === null) throw new InfraError("call", `push check call ${id} replied with no verdict`);
  return problems;
}
