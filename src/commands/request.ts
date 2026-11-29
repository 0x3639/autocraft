// request(): the one function every surface calls (design 7.3): identify and authorise the actor, read the text into
// commands, apply them as events, return the confirmation line and the item view. Refuses with core-off while core_v2 is off. T1.8.
import type { Db } from "../db/index.ts";
import type { Reading, Request, RequestResult } from "./contract.ts";
import { notBuilt } from "../item/not-built.ts";

export async function request(db: Db, req: Request): Promise<RequestResult> {
  return notBuilt("request");
}

/** Reads the text: the parser for plain commands, Jev for the rest, Haiku for what Jev is unsure of (design 6.3). */
export async function readText(db: Db, req: Request): Promise<Reading> {
  return notBuilt("readText");
}
