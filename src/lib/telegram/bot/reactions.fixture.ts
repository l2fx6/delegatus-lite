import { TelegramBotService, productionTelegramBotDependencies } from "./service";
import { TelegramBotStore } from "./store";
import { FakeBotTransport, fakeBotToken, ok } from "./fakeTransport";

export const reactionChat = { id: -42, type: "supergroup", title: "Fixture" };
export const check = { type: "custom_emoji", custom_emoji_id: "fixture-check" } as const;
export const reactionTime = new Date("2026-11-01T00:00:00Z");
/** A connected service with exclusively scripted transport, including in a child. */
export function reactionService(filename: string) {
  const store = new TelegramBotStore(filename);
  store.applyUpdates([{ update_id: 1, message: { message_id: 1, date: reactionTime.getTime() / 1000, chat: reactionChat, text: "hello" } }], reactionTime);
  const transport = new FakeBotTransport();
  transport.handlers.getChatMember = () => ok({ status: "administrator" });
  transport.handlers.getChat = () => ok({ available_reactions: [check] });
  transport.handlers.getCustomEmojiStickers = () => ok([{ ...check, emoji: "✅" }]);
  transport.handlers.setMessageReaction = () => ok(true);
  let connected = true;
  const service = new TelegramBotService({ ...productionTelegramBotDependencies(), openStore: () => store,
    withStoredToken: consume => connected ? consume(fakeBotToken("42"), "42") : null,
    transportFor: () => transport, now: () => reactionTime, clones: undefined, withSendingTokens: undefined });
  return { store, transport, service, disconnect: () => { connected = false; } };
}
