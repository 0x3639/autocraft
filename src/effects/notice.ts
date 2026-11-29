// The channel a `notify` effect reaches a person through. The Discord gateway installs it at start-up in the process that
// runs the effects step (src/discord/index.ts, the alert direct message); without it a notice fails and the outbox retries
// it on its series, then lists it on health.
import type { Db } from "../db/index.ts";

/** Sends one notice to a login: `sent` false with the reason when the person cannot be reached (no linked account with alerts on). */
export type NoticeSender = (db: Db, login: string, text: string) => Promise<{ sent: true } | { sent: false; why: string }>;

let sender: NoticeSender | null = null;

export function installNoticeSender(s: NoticeSender): void {
  sender = s;
}

export const noticeSender = (): NoticeSender | null => sender;
