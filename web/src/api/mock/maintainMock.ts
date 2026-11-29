// The Repos page's mock reads: the tracked repos with their counts and paused steps, so each role sees what it may act on.
import type { Api } from "../client";
import type { MaintainRepo, User } from "../types";
import { NOW } from "./fixtures";
import { mayFlipMock, repoOnMock } from "./repoSwitchMock";

const REPOS: Omit<MaintainRepo, "on">[] = [
  { name: "photocraft", canRun: false, open: 186, started: 9, waiting: 3, mergedWeek: 31, trips: [{ key: "cifix:photocraft", text: "CI fixes paused on photocraft: failed 5 times in an hour", since: new Date(NOW - 95 * 60_000).toISOString(), canResume: false }] },
  { name: "designcraft", canRun: false, open: 94, started: 3, waiting: 1, mergedWeek: 12, trips: [] },
  { name: "wordcraft", canRun: false, open: 41, started: 0, waiting: 0, mergedWeek: 6, trips: [] },
  { name: "deckcraft", canRun: false, open: 32, started: 1, waiting: 0, mergedWeek: 3, trips: [] },
];

export function createMaintainMock(me: User): Pick<Api, "maintain"> {
  const repos = structuredClone(REPOS);
  return {
    maintain: {
      async repos(): Promise<MaintainRepo[]> {
        const mine = repos.map((r) => ({ ...r, on: repoOnMock(r.name), canRun: mayFlipMock(me, r.name), trips: r.trips.map((t) => ({ ...t, canResume: me.runRepos.includes(r.name) })) }));
        return new Promise((res) => setTimeout(() => res(structuredClone(mine)), 60));
      },
      async asked() {
        return { count: 0 };
      },
    },
  };
}
