// Each user's "Max calls at once" for their Task Runners (runners user settings, `max_calls`): the most calls all their
// helpers hold leases on together (claimCall), and the calls each helper runs at once (ClaimReply.maxCalls). No row means
// DEFAULT_MAX_CALLS.
import type { Db } from "../db/index.ts";
import { runnerChanged } from "./core-events.ts";
import { DEFAULT_MAX_CALLS, loadUserSettings, MAX_CALLS_MAX, saveUserSettings } from "../data/runners/index.ts";

export { DEFAULT_MAX_CALLS, MAX_CALLS_MAX };
export const MAX_CALLS_KEY = "max_calls";

/** The user's limit. */
export async function userMaxCalls(db: Db, login: string): Promise<number> {
  return (await loadUserSettings(db, [login])).get(login.toLowerCase())!.maxCalls;
}

/** A limit from a request body, checked: a whole number from 1 to MAX_CALLS_MAX; throws with the reason for a bad one. */
export function parseMaxCalls(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_CALLS_MAX) throw new Error(`maxCalls must be a whole number from 1 to ${MAX_CALLS_MAX}`);
  return raw;
}

/** Stores the user's limit; a change is audited, and the items waiting on their runners are re-checked. */
export async function setUserMaxCalls(db: Db, login: string, max: number): Promise<number> {
  const saved = (await saveUserSettings(db, login, { maxCalls: max }, login)).maxCalls;
  await runnerChanged(db, login);
  return saved;
}
