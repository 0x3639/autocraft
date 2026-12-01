// Text other review tools write into items. Imports nothing, because the sandbox mounts just this directory.

/** Review bots whose accounts do not carry GitHub's Bot type or a `[bot]` suffix. */
export const DEFAULT_REVIEW_BOTS = ["coderabbitai", "dependabot", "renovate"];

const START = /<!--[^\n]*this is an auto-generated comment[^\n]*-->/i;
const END = /<!--[^\n]*end of auto-generated comment[^\n]*-->/i;

/**
 * An item body without the blocks other tools generate into it: from a line with an "auto-generated comment" marker
 * through the matching "end of auto-generated comment" line, for any tool. A start without an end drops the rest of the
 * body. Models see only what people wrote, so a review stands on its own.
 */
export function withoutBotBlocks(body: string | null | undefined): string {
  if (!body) return "";
  const kept: string[] = [];
  let inside = false;
  for (const line of body.split("\n")) {
    if (inside) { if (END.test(line)) inside = false; continue; }
    if (START.test(line)) { inside = true; continue; }
    kept.push(line);
  }
  return kept.join("\n").replace(/(?:[ \t]*\r?\n){3,}/g, "\n\n").trim();
}
