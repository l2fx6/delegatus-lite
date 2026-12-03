import { existingTeamStore } from "@/lib/team/store";
import { pairedTelegramOwner } from "@/lib/externalRelay/store";
import { findPrototypeRound } from "@/lib/prototypeReview/store";
import { matchPrototypeAnswer, parsePrototypeAnswer, type PrototypeAnswerMatch } from "@/lib/prototypeReview/telegramAnswer";
import { runPrototypeAnswer } from "@/lib/externalRelay/prototypeAnswer";
import type { TelegramBotStore, PrototypeReplyRow, TgMessage } from "./store";

/** A linked team owner or a pairing owner; an active ordinary member is never enough. */
export function prototypeReplyOwner(userId: string): boolean {
  const owner = existingTeamStore()?.owner();
  if (owner) return owner.status === "active" && (owner.telegram ? owner.telegram.userId === userId : pairedTelegramOwner(userId));
  return pairedTelegramOwner(userId);
}

export function admitPrototypeReply(store: TelegramBotStore, message: TgMessage): PrototypeReplyRow | null {
  if (message.edit_date != null || message.from?.is_bot !== false || message.sender_chat
    || !Number.isSafeInteger(message.from.id) || message.from.id <= 0
    || !Number.isSafeInteger(message.message_id) || message.message_id <= 0
    || !Number.isSafeInteger(message.chat.id) || !Number.isSafeInteger(message.date) || typeof message.text !== "string"
    || (!message.reply_to_message && !/#proto-[a-f0-9]{8}\b/i.test(message.text))
    || Object.keys(message).some(key => key.startsWith("forward_")) || message.is_automatic_forward
    || !prototypeReplyOwner(String(message.from.id))) return null;
  const chatId = String(message.chat.id), topicId = message.message_thread_id ?? null;
  const held = store.prototypeReply(chatId, message.message_id);
  if (held) return held.userId === String(message.from.id) && held.text === message.text
    && held.topicId === topicId && held.parentId === (message.reply_to_message?.message_id ?? 0) ? held : null;
  const posted = message.reply_to_message && store.postedPrototype(chatId, message.reply_to_message.message_id, topicId);
  const legacy = !posted && message.reply_to_message
    ? store.legacyPrototypeText(chatId, message.reply_to_message.message_id, topicId) : null;
  const explicit = !posted && (legacy || /#proto-[a-f0-9]{8}\b/i.test(message.text))
    ? matchPrototypeAnswer(message.text, undefined, undefined, undefined, legacy ?? undefined) : null;
  const target = posted ?? (explicit ? { reviewId: explicit.round.id, taskId: explicit.round.taskId } : null);
  if (!target) return null;
  return store.admitPrototypeReply({ ...target, chatId, topicId, messageId: message.message_id,
    parentId: message.reply_to_message?.message_id ?? 0, userId: String(message.from.id), text: message.text, date: message.date });
}

export function storedPrototypeMatch(row: PrototypeReplyRow): PrototypeAnswerMatch | null {
  const round = findPrototypeRound(row.taskId, row.reviewId);
  return round ? parsePrototypeAnswer(round, row.text, true) : null;
}

export async function answerPrototypeReply(store: TelegramBotStore, row: PrototypeReplyRow,
  acknowledge?: () => Promise<boolean>): Promise<string | null> {
  const match = storedPrototypeMatch(row);
  const authorize = () => { if (!prototypeReplyOwner(row.userId)) throw new Error("Telegram owner authority revoked"); };
  if (!match) return null;
  const result = await runPrototypeAnswer(match, String(row.messageId), authorize, {
    telegramUserId: row.userId, originalReply: row.text, telegramReplyKey: row.replyKey,
    recordedReply: () => store.prototypeReply(row.chatId, row.messageId)?.reply,
    recordReply: (text, recorded) => store.completePrototypeReply(row, text, recorded),
    recordedOutcome: () => store.prototypeReply(row.chatId, row.messageId)?.recorded === true,
    acknowledge,
  }).done;
  const answer = result.answer;
  return answer && typeof answer === "object" && "text" in answer && typeof answer.text === "string" ? answer.text : null;
}
