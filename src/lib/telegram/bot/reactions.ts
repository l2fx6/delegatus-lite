import type { BotTransport } from "./transport";

export interface ReactionTarget { chatId: string; messageId: number }
export interface CheckReaction { type: "custom_emoji"; custom_emoji_id: string }

/** ✅ is not a standard Bot API reaction. Discover only custom emoji already
 * allowed by the chat, identified by Telegram's associated-emoji metadata.
 * No sticker appearance, private ID or settings mutation is involved.
 * https://core.telegram.org/bots/api#chatfullinfo
 * https://core.telegram.org/bots/api#getcustomemojistickers */
export async function permittedCheck(transport: BotTransport, chatId: string, authorize: () => void): Promise<CheckReaction | null> {
  authorize();
  const chat = await transport.call<{ available_reactions?: Array<{ type: string; custom_emoji_id?: string }> }>(
    "getChat", { chat_id: Number(chatId) }, { timeoutMs: 5000 });
  authorize();
  if (!chat.ok || !Array.isArray(chat.result?.available_reactions)) return null;
  const ids = [...new Set(chat.result.available_reactions.flatMap(r => r?.type === "custom_emoji"
    && typeof r.custom_emoji_id === "string" && r.custom_emoji_id ? [r.custom_emoji_id] : []))].slice(0, 200);
  if (!ids.length) return null;
  const stickers = await transport.call<Array<{ type: string; custom_emoji_id?: string; emoji?: string }>>(
    "getCustomEmojiStickers", { custom_emoji_ids: ids }, { timeoutMs: 5000 });
  authorize();
  if (!stickers.ok || !Array.isArray(stickers.result)) return null;
  // Select in the chat's order, independent of the metadata response order.
  const id = ids.find(id => stickers.result.some(s => s?.type === "custom_emoji" && s.custom_emoji_id === id && s.emoji === "✅"));
  return id ? { type: "custom_emoji", custom_emoji_id: id } : null;
}
