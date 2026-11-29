// The text side of autorepin: the pull request a command names and the branch after `via`. Pure.
import type { ItemKey } from "../../item/contract.ts";
import { ownedBy } from "../../owners.ts";

/** A pull request as a command names it: `owner/name#12`, `name#12` (owner null: whichever owner the tracked repo has) or its GitHub URL. */
export type PrRef = { owner: string | null; name: string; number: number };

const NAME = "[A-Za-z0-9][A-Za-z0-9._-]{0,99}";
const OWNER = "[A-Za-z0-9][A-Za-z0-9-]{0,38}";
const REF = new RegExp(`^(?:(?:(${OWNER})/)?(${NAME})#(\\d{1,9})|https://github\\.com/(${OWNER})/(${NAME})/pull/(\\d{1,9})/?)$`);

export function parsePrRef(s: string): PrRef | null {
  const m = REF.exec(s);
  if (!m) return null;
  const number = Number(m[3] ?? m[6]);
  return number > 0 ? { owner: m[1] ?? m[4] ?? null, name: (m[2] ?? m[5])!, number } : null;
}

/** Path components of a branch: letters, digits, `_`, `-` and inner dots; never a leading dot or `-`, never `..` or `.lock` at the end. */
const COMPONENT = /^(?![.-])(?!.*\.\.)(?!.*\.lock$)[A-Za-z0-9._-]+(?<!\.)$/;

/**
 * The branch a command names after `via`, or null for a name git would refuse or that could be read as anything but a branch
 * (an option, a revision expression, a ref path). It ends up in a fetch refspec, so only plain names pass.
 */
export function parseBranch(s: string): string | null {
  if (s.length > 100 || /^(?:HEAD|refs)(?:\/|$)/.test(s)) return null;
  const parts = s.split("/");
  return parts.every((p) => COMPONENT.test(p)) ? s : null;
}

/** The pull request an autorepin follows, and the branch it pins through. */
export type RepinTarget = { ref: PrRef; via: string | null };

/** The command's argument as written (`<pull request> [via <branch>]`, or `off`); null when it is neither. */
export function repinTarget(text: string | null): RepinTarget | "off" | null {
  const m = /^\s*(\S+)(?:\s+via\s+(\S+))?\s*$/i.exec(text ?? "");
  if (!m) return null;
  if (m[1]!.toLowerCase() === "off") return m[2] === undefined ? "off" : null;
  const ref = parsePrRef(m[1]!);
  const via = m[2] === undefined ? null : parseBranch(m[2]);
  return ref && (m[2] === undefined || via) ? { ref, via } : null;
}

/** The tracked repository a command's pull request names (case-insensitive name; the owner, when written, must match). */
export function trackedDep(tracked: readonly string[], ref: PrRef): ItemKey | null {
  const name = tracked.find((n) => n.toLowerCase() === ref.name.toLowerCase());
  if (!name || (ref.owner !== null && !ownedBy(name, ref.owner))) return null;
  return { repo: name, number: ref.number };
}
