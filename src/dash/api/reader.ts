// What one dashboard reader may see: staff (operators and maintainers) read stored text unless it names a repo hidden from them;
// viewers read plain words without model or log text; a quiet pull request shows viewers none of it.
import type { HiddenRepos } from "../../hidden-sql.ts";
import { listQuietPrs } from "../../data/security/index.ts";
import type { Req } from "../types.ts";
import { canSeeInternals } from "./staff.ts";
import { hiddenRepos } from "./visible.ts";
import type { Db } from "../../db/index.ts";

export type Reader = { staff: boolean; hidden: HiddenRepos; /** Quiet pull requests as `repo#number`; empty for staff, who see them. */ quiet: Set<string> };

export async function readerOf(db: Db, req: Req): Promise<Reader> {
  const staff = canSeeInternals(req);
  return { staff, hidden: await hiddenRepos(db, req), quiet: staff ? new Set() : await listQuietPrs(db) };
}


/** True when the reader gets none of the stored text about `repo#number` (a viewer and a quiet pull request). */
export const veiledFor = (r: Reader, repo: string, number: number): boolean => r.quiet.has(`${repo}#${number}`);
