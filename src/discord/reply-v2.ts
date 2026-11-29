// The core v2 `reply` effect writer for Discord (design 3.6, 7.3): posts the answer of an `@AutoCraft ask ...` or a do task where
// the request came from (its channel, as a reply to the message), through sendToFollow, with the same rule as answers.ts: an item of a
// private or quiet repo gets the pointer to its chat instead of the text. Install it with installEffectWriters while core_v2 is on.
import { chatPointer } from "../conversations/ask.ts";
import type { Db } from "../db/index.ts";
import type { Effect } from "../effects/contract.ts";
import { answerText } from "./answers.ts";
import { parseReplyRef } from "./request-v2.ts";
import { MISSING_ACCESS, RestError, UNKNOWN_CHANNEL, type DiscordRest } from "./rest.ts";
import { sendToFollow } from "./threads.ts";
import { discordDetail } from "./visibility.ts";

const MARKER = /\n*<!-- autocraft-effect:[^>]*-->\s*$/;

/** The writer for `reply` effects. A reply on another surface, or one with no Discord target, is nothing to post here and settles. */
export function discordReplyWriter(rest: Pick<DiscordRest, "createMessage">): (db: Db, effect: Extract<Effect, { kind: "reply" }>) => Promise<unknown> {
  return async (db, effect) => {
    if (effect.via !== "discord") return null;
    const at = parseReplyRef(effect.ref);
    if (!at || !at.channelId) return null;
    const body = effect.body.replace(MARKER, "");
    const full = (await discordDetail(db, [effect.item])).get(`${effect.item.repo.split("/").pop()!}#${effect.item.number}`) === "full";
    const content = full ? answerText(body, chatPointer(effect.item.repo, effect.item.number)) : chatPointer(effect.item.repo, effect.item.number);
    try {
      return await sendToFollow(rest, { kind: "reply", guildId: at.guildId, channelId: at.channelId, messageId: at.messageId }, { content });
    } catch (e) {
      // A channel that is gone or closed to the bot never takes the post: settle instead of retrying.
      if (e instanceof RestError && (e.code === UNKNOWN_CHANNEL || e.code === MISSING_ACCESS)) return null;
      throw e;
    }
  };
}
