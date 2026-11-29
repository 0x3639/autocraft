// An author's counts on fake data, over the search pool's items.
import type { AuthorStats } from "../types";
import { MOCK_USERS, SEARCH_POOL } from "./fixtures";

/** An author's counts over every mock item, as GET /api/authors/<login> counts them; the mock users are the team. */
export function authorStatsFor(login: string): AuthorStats {
  const mine = SEARCH_POOL.filter((r) => r.author.toLowerCase() === login.toLowerCase());
  const prs = mine.filter((r) => r.kind === "pr");
  const issues = mine.filter((r) => r.kind === "issue");
  return {
    login: mine[0]?.author ?? login,
    team: Object.values(MOCK_USERS).some((u) => u.login.toLowerCase() === login.toLowerCase()),
    prs: { opened: prs.length, merged: prs.filter((r) => r.state === "merged").length, rejected: prs.filter((r) => r.state === "closed").length, open: prs.filter((r) => r.state === "open").length },
    issues: { opened: issues.length, open: issues.filter((r) => r.state === "open").length, closed: issues.filter((r) => r.state !== "open").length },
  };
}
