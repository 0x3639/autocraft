import { test } from "node:test";
import assert from "node:assert/strict";
import { connectDb } from "../src/db/open.ts";
import { discordReplyWriter } from "../src/discord/reply-v2.ts";
import { parseReplyRef, replyRef } from "../src/discord/request-v2.ts";

test("a Discord reply effect is posted in the channel it was asked in, as a reply to the message, and carries no marker", async () => {
  const sent: { channel: string; body: any }[] = [];
  const write = discordReplyWriter({ createMessage: async (channel: string, body: any) => { sent.push({ channel, body }); return { id: "1" }; } } as never);
  const db = await connectDb(":memory:");
  const ref = replyRef({ guildId: "11", channelId: "22", messageId: "33" });
  assert.deepEqual(parseReplyRef(ref), { guildId: "11", channelId: "22", messageId: "33" });
  await write(db, { item: { repo: "o/r", number: 5 }, as: null, key: null, kind: "reply", via: "discord", ref, body: "The answer.\n\n<!-- autocraft-effect:k -->" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.channel, "22");
  assert.equal(sent[0]!.body.message_reference.message_id, "33");
  assert.ok(!sent[0]!.body.content.includes("autocraft-effect"));
  await write(db, { item: { repo: "o/r", number: 5 }, as: null, key: null, kind: "reply", via: "discord", ref: "33", body: "x" });
  assert.equal(sent.length, 1, "a reply with no channel posts nothing");
});
