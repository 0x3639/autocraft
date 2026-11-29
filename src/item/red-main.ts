// The red-main PR (design 4.4): one ordinary PR per repo with the Fix red main approval, opened with an empty commit when
// the default branch settles red and closed when it is green by any route. T2.6.
import type { Db } from "../db/index.ts";
import type { FailingTest, ItemKey } from "./contract.ts";
import { notBuilt } from "./not-built.ts";

/** Opens the repo's red-main PR (as effects) when the default branch settled red, or closes it when it is green. */
export async function onMainCi(db: Db, repo: string, head: string, red: boolean, failing: FailingTest[], at: string): Promise<void> {
  return notBuilt("onMainCi");
}

/** The repo's open red-main PR, if any. */
export async function openRedMainPr(db: Db, repo: string): Promise<ItemKey | null> {
  return notBuilt("openRedMainPr");
}

/** The branch name a red-main PR uses; it names the default-branch head the PR was cut from. */
export function redMainBranch(repo: string, head: string): string {
  return notBuilt("redMainBranch");
}

/** The default-branch head a red-main PR's branch was cut from; null for any other branch. Its targets are that head's stored failures. */
export function redMainHead(branch: string): string | null {
  return notBuilt("redMainHead");
}
