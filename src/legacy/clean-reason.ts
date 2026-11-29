// One plain line of model or maintainer text for the legacy fix-up and fix-session asks: no mentions, URLs or Markdown links.
import { scrubMarkdown } from "../task/review/public-text.ts";


export const REASON_MAX = 200;

/** One plain line: no mentions, no URLs or Markdown links, cut to `max` (REASON_MAX by default). */
export function cleanReason(s: string | null | undefined, max = REASON_MAX): string | null {
  const t = scrubMarkdown((s ?? "").replace(/\s+/g, " "), (x) => x
    .replace(/(^|\n)[ \t>]*\[[^\]]*\]:[^\n]*/g, "$1")
    .replace(/!?\[([^[\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/!?\[([^[\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[a-z!][^>]*>/gi, "")
    .replace(/<?(?<![A-Za-z0-9])(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]*>?/gi, "")
    .replace(/(^|\s)\/\/[^\s]*/g, "$1")
    .replace(/(?<![A-Za-z0-9])GH-(\d+)(?![A-Za-z0-9])/gi, "issue $1")
    .replace(/(?<![A-Za-z0-9/&])(?:[\w.-]+\/[\w.-]+)?#(\d+)(?![A-Za-z0-9])/g, "issue $1")
    .replace(/@/g, ""))
    .replace(/\s+/g, " ").trim();
  if (!t) return null;
  const cut = t.length > max ? cutAtBoundary(t, max) : t;
  return /[.!?…]$/.test(cut) ? cut : `${cut}.`;
}

/** Cuts `t` to at most `max` characters: after the last sentence end that fits, else at the last word boundary with "…". Never inside a word. */
function cutAtBoundary(t: string, max: number): string {
  const head = t.slice(0, max);
  const ends = [...head.matchAll(/[.!?](?=\s|$)/g)];
  const last = ends.length ? ends[ends.length - 1]!.index! + 1 : 0;
  if (last >= Math.min(40, max / 2)) return head.slice(0, last);
  const room = t.slice(0, max - 1);
  // A word is whole when the next character is a space.
  const i = t[max - 1] === " " ? room.length : room.lastIndexOf(" ");
  const words = (i > 0 ? room.slice(0, i) : room).trimEnd().replace(/[,;:\-–]+$/, "");
  return `${words}…`;
}
