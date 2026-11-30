// The one state line (design 5.1, 8.3), for every state, wait kind and question kind, through i18n. Each names what ends it. T1.9.
import type { ItemRow, Question, Wait } from "./contract.ts";
import { delayedAfter, UPSTREAM_POLL_MS } from "./contract.ts";
import { DEPS_GIVE_UP_FAILS } from "../deps/policy.ts";
import type { Command } from "../commands/contract.ts";
import type { Task } from "../task/contract.ts";
import { locale as activeLocale, setLocale, t } from "../i18n/index.ts";

/** Runs `fn` with the given locale active (the i18n module holds one process-wide locale), then restores the previous one. */
function inLocale<T>(locale: string | undefined, fn: () => T): T {
  if (!locale || locale === activeLocale()) return fn();
  const before = activeLocale();
  setLocale(locale);
  try {
    return fn();
  } finally {
    setLocale(before);
  }
}

/** "11-23 14:02" from an ISO time. */
const when = (iso: string): string => `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
const short = (sha: string): string => sha.slice(0, 7);
const oneLine = (text: string, max = 200): string => {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const refTail = (ref: string): string => ref.slice(ref.indexOf(":") + 1);
const itemName = (k: { repo: string; number: number }): string => `${k.repo}#${k.number}`;

/** A command as one short phrase ("fix 1, 3", "review and merge"): what a yes runs. */
export function commandText(c: Command): string {
  switch (c.word) {
    case "yes": return "yes";
    case "review": return "review";
    case "merge": return c.fullReview ? "review and merge" : "merge";
    case "implement": return c.thenMerge ? "implement and merge" : "implement";
    case "fix": return c.parts ? `fix ${c.parts.join(", ")}` : "fix-up";
    case "drop": return `drop ${c.part}`;
    case "do": return `${c.form === "push" ? "do" : "ask"} ${oneLine(c.instructions, 80)}`;
    case "ask-author": return c.words ? `ask author ${oneLine(c.words, 80)}` : "ask author";
    case "weight": return `weight ${c.weight}`;
    case "ignore": return `ignore ${c.target}`;
    case "close": return c.reason?.as === "duplicate" ? `close as duplicate of ${itemName(c.reason.of)}` : c.reason ? `close as ${c.reason.as}` : "close";
    default: return c.word;
  }
}

export function commandsText(commands: Command[]): string {
  return commands.length ? commands.map(commandText).join(", then ") : "nothing";
}

/**
 * What a task is doing, as a phrase; `runner` is the login whose Task Runner has it. `held`: why the task's call waits for a Task
 * Runner to take it (view.ts heldCallOf), which the phrase says instead of naming the runner as running it.
 */
function taskPhrase(task: Task, runner: string | null, held: string | null): string {
  if (held && task.kind !== "update") return t("{why}; ends when a Task Runner takes the {task} task's call.", { why: held, task: task.kind });
  const what = (() => {
    switch (task.kind) {
      case "review":
        switch (task.scope) {
          case "delta": return t("Reviewing the new commits");
          case "final": return t("Making the final check before the merge");
          case "post-merge": return t("Reviewing the merged change");
          case "issue": return t("Reviewing the issue");
          default: return t("Reviewing the PR");
        }
      case "fix": return t("Fixing the planned parts");
      case "ci-fix": return t("Fixing the failing checks");
      case "conflict": return t("Resolving the conflict with the default branch");
      case "update": return t("Updating the branch");
      case "implement": return t("Implementing the issue");
      case "do": return task.scope === "read-only" ? t("Answering a question") : t("Making the requested change");
    }
  })();
  const who = task.kind === "update" ? t("run by AutoCraft") : runner ? t("on {login}'s Task Runner", { login: runner }) : t("waiting for a Task Runner to claim it");
  return t("{what} ({who}); ends when the run finishes.", { what, who });
}

export function stateLine(row: ItemRow, o: { question: Question | null; task: Task | null; runner: string | null; held?: string | null; locale?: string }): string {
  return inLocale(o.locale, () => {
    switch (row.state) {
      case "idle":
        return row.goal === null
          ? t("Not started; begins when a maintainer gives a command.")
          : t("Done for now; the next step starts when a maintainer gives a command.");
      case "working":
        if (o.task) return taskPhrase(o.task, o.runner, o.held ?? null);
        if (row.mergeStarted) return t("Merging at {head}; ends when GitHub reports the merge.", { head: short(row.mergeStarted.head) });
        return t("Working; ends when the current step finishes.");
      case "waiting":
        return row.wait ? waitLine(row.wait) : t("Waiting; ends when its condition clears.");
      case "asking":
        return o.question ? questionLine(o.question) : t("Needs an answer; ends when a maintainer answers.");
      case "parked":
        return row.parked?.kind === "backlog"
          ? t("In the backlog (put there by {login}); ends when a maintainer starts it.", { login: row.parked.by })
          : t("On hold (held by {login}); ends when a maintainer says resume.", { login: row.parked?.by ?? "a maintainer" });
      case "merged":
        return t("Merged.");
      case "closed":
        return t("Closed.");
    }
  });
}

/** "Waiting for mira's Task Runner (offline since 11-23 14:02)". Names the thing and what ends it. */
export function waitLine(wait: Wait, locale?: string): string {
  return inLocale(locale, () => waitText(wait));
}

function waitText(wait: Wait): string {
  switch (wait.kind) {
    case "ci": {
      const d = wait.detail;
      if (d.main) {
        return d.main.checks.length
          ? t("Waiting for {checks} to pass on the default branch; ends when it is green there.", { checks: d.main.checks.join(", ") })
          : t("Waiting for the default branch's failing checks to pass; ends when it is green there.");
      }
      if (d.refused && d.required?.length) {
        return d.required.length === 1
          ? t("Waiting for {check} to pass on the default branch: GitHub requires it to merge; ends when it is green there.", { check: d.required[0]! })
          : t("Waiting for {checks} to pass on the default branch: GitHub requires them to merge; ends when they are green there.", { checks: d.required.join(", ") });
      }
      if (d.refused) return t("The merge found CI not ready ({reason}); ends when the PR's checks or the default branch's CI change.", { reason: oneLine(d.refused, 120) });
      if (d.batch !== undefined && d.reruns && !wait.ref.startsWith("queue:")) return t("Rerunning batch {batch}'s failed CI once; ends when the rerun finishes.", { batch: d.batch });
      const subject = wait.ref.startsWith("queue:")
        ? t("Waiting for the merge queue to place it in a batch; ends when a batch takes it or it merges directly.")
        : d.batch !== undefined
          ? d.total === 0
            ? t("Waiting for CI on batch {batch} to report; ends when the checks settle.", { batch: d.batch })
            : t("Waiting for CI on batch {batch} ({running} of {total} checks running); ends when the checks settle.", { batch: d.batch, running: d.running, total: d.total })
          : d.build
            ? t("Waiting for AutoCraft's build and test of {head} (the repo has no CI); ends when it finishes or the head changes.", { head: short(d.head) })
            : d.total === 0 && d.restart
              ? t("Waiting for CI on {head} to report after AutoCraft restarted its runs; ends when a check reports or the head changes.", { head: short(d.head) })
              : d.total === 0
                ? t("Waiting for CI on {head} to report; ends when the checks settle or the head changes.", { head: short(d.head) })
                : t("Waiting for CI on {head} ({running} of {total} checks running); ends when the checks settle or the head changes.", { head: short(d.head), running: d.running, total: d.total });
      return d.reruns ? `${subject} ${t("Rerun {n}.", { n: d.reruns })}` : subject;
    }
    case "runner": {
      const d = wait.detail;
      const login = d.login ?? (wait.ref.startsWith("login:") ? refTail(wait.ref) : null);
      const ends = t("ends when a runner claims the {task} task.", { task: d.task });
      if (d.why === "offline" && login)
        return t("Waiting for {login}'s Task Runner (offline{since}); {ends}", { login, since: d.offlineSince ? t(" since {at}", { at: when(d.offlineSince) }) : "", ends });
      if (d.why === "quota-held" && login) return t("Waiting for {login}'s Task Runner (holding back for its usage reserve); {ends}", { login, ends });
      if (d.why === "login-refresh" && login) return t("Waiting for {login}'s Task Runner (waiting for its login to refresh); {ends}", { login, ends });
      if (d.why === "not-ready" && login) return t("Waiting for {login}'s Task Runner (not ready to take work); {ends}", { login, ends });
      if (d.why === "busy" && login) return t("Waiting for {login}'s Task Runner (all slots busy); {ends}", { login, ends });
      if (d.why === "no-model" && login) return t("Waiting for {login}'s Task Runner (it offers no model this task needs); {ends}", { login, ends });
      if (d.why === "manual-only" && login) return t("Waiting for {login}'s Task Runner (set to manual only); it ends when they allow this task or another runner claims it.", { login });
      if (d.why === "not-opted-in" || !login) {
        const repo = wait.ref.startsWith("repo:") ? refTail(wait.ref) : null;
        if (d.why === "busy" && repo) return t("Waiting for a Task Runner opted in for {repo} (all slots busy); {ends}", { repo, ends });
        return repo
          ? t("Waiting for a Task Runner opted in for {repo}; {ends}", { repo, ends })
          : t("Waiting for a Task Runner that has opted in; {ends}", { ends });
      }
      return t("Waiting for {login}'s Task Runner; {ends}", { login, ends });
    }
    case "pod": {
      const repo = refTail(wait.ref);
      if (wait.detail.unhealthy)
        return t("Waiting for the workspace environment {env}, whose health check fails; ends when it passes.", { env: wait.detail.unhealthy });
      return t("Waiting for a {pool} pod for {repo}; ends when the pod is ready.", { pool: wait.detail.pool, repo });
    }
    case "github": {
      const d = wait.detail;
      switch (d.what) {
        case "mergeable": return d.reason
          ? t("Waiting for GitHub to report whether the PR can merge ({reason}); ends when it does, read every minute.", { reason: oneLine(d.reason, 120) })
          : t("Waiting for GitHub to report whether the PR can merge; ends when it does.");
        case "refused": {
          // `subject` is the contract request of core-v2-gf7: which call GitHub refused. Without it the line names no call.
          const reason = d.reason ? ` (${oneLine(d.reason, 120)})` : "";
          switch ((d as { subject?: string }).subject) {
            case "merge": return t("GitHub refused the merge{reason}; ends when that rule clears.", { reason });
            case "fork-runs": return t("GitHub refused to approve the fork's CI runs{reason}; ends when the runs start or the head changes.", { reason });
            case "close": return t("GitHub refused to close the issue{reason}; ends when the issue is closed.", { reason });
          }
          return t("GitHub refused the request for this item{reason}; ends when that rule clears.", { reason });
        }
        case "rate-limit": return t("Waiting for GitHub's rate limit to reset; ends when requests are allowed again.");
        case "budget": return t("Waiting for GitHub's write limit ({action}) to lift; ends when it does.", { action: wait.ref.startsWith("budget:") ? refTail(wait.ref) : "write" });
        case "log": return t("Waiting for GitHub to provide the CI log; ends when it is readable.");
        case "changes-requested": return t("{reviewer} requested changes; ends when they approve or dismiss the review.", { reviewer: d.reviewer ?? t("A reviewer") });
        case "mirror": return t("Waiting for the mirror to catch up with GitHub; ends when the next sync arrives.");
        case "deps": return t("Waiting to read the dependency pins of the head from GitHub; ends when they are read, or after {n} failed reads or an hour, when it goes on without them. GitHub is re-read every {minutes} minutes.", { n: DEPS_GIVE_UP_FAILS, minutes: UPSTREAM_POLL_MS / 60_000 });
        case "upstream": {
          const other = d.item ? itemName(d.item) : refTail(wait.ref);
          const reason = d.reason ? ` (${oneLine(d.reason, 120)})` : "";
          return d.branch
            ? t("Waiting for the merge of {other} to reach {branch}{reason}; ends when it does. GitHub is re-read every {minutes} minutes.", { other, branch: d.branch, reason, minutes: UPSTREAM_POLL_MS / 60_000 })
            : t("Waiting for GitHub to report on the upstream PR {other}{reason}; ends when it is merged or closed. GitHub is re-read every {minutes} minutes.", { other, reason, minutes: UPSTREAM_POLL_MS / 60_000 });
        }
      }
      return t("Waiting for GitHub; ends when the data arrives.");
    }
    case "author": {
      const d = wait.detail;
      const login = refTail(wait.ref);
      const what = d.what === "push" ? t("a push") : d.what === "reply" ? t("a reply") : t("the PR to be marked ready for review");
      return t("Waiting for {login} ({what}); ends when they push or comment.", { login, what });
    }
    case "item": {
      const d = wait.detail;
      const other = d.hidden ? t("a private repository's PR") : d.item ? itemName(d.item) : d.batch !== undefined ? t("batch {n}", { n: d.batch }) : refTail(wait.ref);
      switch (d.why) {
        case "implementation-pr": return t("Waiting for the implementation PR {other}; ends when it merges or closes.", { other });
        case "car-ahead": return t("Waiting for {other}, the car ahead in the batch; ends when it merges or leaves the batch.", { other });
        case "blocker": return t("Blocked by {other}; ends when it merges, closes or moves.", { other });
        case "upstream-pr": return t("Waiting for the upstream PR {other}; ends when it merges or closes.", { other });
        case "update-line": return t("Waiting for its turn in the update line behind {other}; ends when that update finishes.", { other });
      }
      return t("Waiting for {other}; ends when it merges, closes or moves.", { other });
    }
    case "access":
      return t("Waiting for {login} to sign in so the {write} runs as them; ends when they sign in.", { login: wait.detail.login, write: wait.detail.write });
    case "paused": {
      if (wait.detail.by === "limit")
        return t("Paused by the daily {action} limit; ends at {until} or when the limit is raised.", { action: refTail(wait.ref), until: when((wait as { until: string }).until) });
      if (wait.detail.by === "switch")
        return wait.ref === "switch:*"
          ? t("Automatic work is switched off everywhere; ends when an operator switches it on.")
          : t("Automatic work is switched off for {repo}; ends when a maintainer switches it on.", { repo: refTail(wait.ref) });
      if (wait.detail.by === "breaker" && wait.ref.startsWith("breaker:merge:")) {
        return t("Merges of {repo} are paused by a post-merge finding; ends when its follow-up issue is fixed, the pull request is reverted, or a maintainer resumes the merges.", { repo: wait.ref.slice("breaker:merge:".length) });
      }
      if (wait.detail.by === "breaker") return t("The {step} breaker is open; ends when a maintainer resumes it.", { step: refTail(wait.ref) });
      return t("The outside-surge breaker is open; ends when an operator resumes it.");
    }
    case "backoff":
      if ("merge" in wait.detail) return t("The merge is tried again at {until} ({reason}).", { until: when(wait.until), reason: wait.detail.merge });
      return t("Retrying after a failure{layer}; ends at {until}.", { layer: wait.detail.layer ? t(" in the {layer} layer", { layer: wait.detail.layer }) : "", until: when(wait.until) });
    case "infra":
      return t("Waiting for the {layer} layer{error}; ends when its health check passes (checked hourly).", {
        layer: wait.detail.layer,
        error: wait.detail.error ? ` (${oneLine(wait.detail.error, 120)})` : "",
      });
  }
}

function cannotWhy(rule: string | null): string {
  switch (rule) {
    case "human-review": return t("A person must review this on GitHub");
    case "protected-file": return t("The fix needs a protected file only a person can change");
    case "too-large": return t("Too large to review automatically: a person reviews it");
    case "approver-access": return t("The approver no longer has access");
    case "base-not-default": return t("The PR's base is not the default branch");
    case "cannot-push": case "fork-workflows": return t("AutoCraft cannot push to the PR's branch");
    case "ci-silent": return t("No check ran at this head");
    case "upstream-closed": return t("A pull request it depends on was closed without merging");
    case "needed-by": return t("Started work waits on this pull request, which nobody started");
    case "dependency-cycle": return t("It and the pull requests it depends on wait on each other");
    default: return t("Only a person can do the next step");
  }
}

export function questionLine(question: Question, locale?: string): string {
  return inLocale(locale, () => {
    const yes = commandsText(question.recommendation);
    const ends = t("ends when a maintainer answers.");
    switch (question.kind) {
      case "recommendation":
        return t("Recommends {yes}: reply yes to run it, or say what to do instead; {ends}", { yes, ends });
      case "decision":
        return t("Needs a decision: {text} Recommended: {yes}; {ends}", { text: oneLine(question.text), yes, ends });
      case "author-work":
        return t("The author's new commits need a decision: {text} Recommended: {yes}; {ends}", { text: oneLine(question.text), yes, ends });
      case "failed-twice": {
        const task = question.cause.kind === "failed-twice" ? question.cause.task : "step";
        return t("The {task} step failed twice at this head: {text} Recommended: {yes}; {ends}", { task, text: oneLine(question.text), yes, ends });
      }
      case "cannot": {
        const rule = question.cause.kind === "cannot" ? question.cause.rule : null;
        return t("{why}: {text} Recommended: {yes}; {ends}", { why: cannotWhy(rule), text: oneLine(question.text), yes, ends });
      }
    }
  });
}

/** Whether a wait is past its bound (WAIT_TABLE.delayedAfter). */
export function delayed(wait: Wait, now: string, ciMedianMs: number | null): boolean {
  const bound = delayedAfter(wait);
  if (bound === null || bound === "follows-item") return false;
  const nowMs = Date.parse(now);
  if (bound === "until") {
    const until = "until" in wait && typeof wait.until === "string" ? Date.parse(wait.until) : NaN;
    return Number.isFinite(until) && nowMs >= until;
  }
  const elapsed = nowMs - Date.parse(wait.since);
  if (bound === "ci-median-x2") return ciMedianMs !== null && elapsed > 2 * ciMedianMs;
  return elapsed >= bound;
}
