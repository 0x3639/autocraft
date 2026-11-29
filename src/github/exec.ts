// The one process runner behind every gh and git call (injectable as `Exec`); it reads as the current GitHub identity.
import { spawn } from "node:child_process";
import { readEnvFor } from "./read.ts";
import { markUnsent } from "./unsent.ts";
import { effect } from "../db/effects.ts";

/** `sent: false`: the command failed before any request went out (the app lane could not get its token), so nothing reached GitHub. */
export type ExecResult = { code: number; stdout: string; stderr: string; sent?: false };
/** `replaceEnv`: `env` is the child's whole environment, not an addition to this process's (the app lane, which must not inherit the box account's tokens). */
/** `inherit`: run with this process's own environment and the box account's login, never the app's read token (the security-advisory writes, the pipeline account lookup). */
export type ExecOpts = { cwd?: string; env?: Record<string, string>; input?: string; replaceEnv?: boolean; inherit?: boolean };
/** Runs a command; resolves with its exit code, rejects only when it can't be started. */
export type Exec = (cmd: string, args: string[], opts?: ExecOpts) => Promise<ExecResult>;

export const exec: Exec = async (cmd, args, opts = {}) => {
  effect("process", `${cmd} ${args[0] ?? ""}`);
  // A command that brings its own whole environment (a write lane) or asks to inherit keeps it. Any other gh command and
  // the network reads of git (fetch, ls-remote, clone, pull) read as the current identity: the app's installation token
  // under `app`, the inherited login under `box`. Local git commands and pushes get no token.
  const read = opts.replaceEnv || opts.inherit ? undefined : await readEnvFor(cmd, args).catch((e) => { throw markUnsent(e); });
  const env = opts.replaceEnv ? opts.env : { ...(read ?? process.env), ...opts.env };
  return spawned(cmd, args, opts, env);
};

const spawned = (cmd: string, args: string[], opts: ExecOpts, env: NodeJS.ProcessEnv | undefined): Promise<ExecResult> => new Promise((resolve, reject) => {
  const p = spawn(cmd, args, { cwd: opts.cwd, env, stdio: ["pipe", "pipe", "pipe"], timeout: 300_000 });
  let stdout = "", stderr = "";
  p.stdout.on("data", (d) => (stdout += d));
  p.stderr.on("data", (d) => (stderr += d));
  p.on("error", (e) => reject(p.pid === undefined ? markUnsent(e) : e));
  p.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  p.stdin.on("error", () => {});
  p.stdin.end(opts.input ?? "");
});
