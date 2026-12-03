import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { TelegramBotService, productionTelegramBotDependencies } from "./service";
import { TelegramBotStore, type TgMessage } from "./store";
import { FakeBotTransport, fakeBotToken, ok, refused, unreachable } from "./fakeTransport";
import { telegramRound, telegramTask } from "@/lib/prototypeReview/telegram.fixture";
import { renderPrototypeTelegram } from "@/lib/prototypeReview/telegramPost";
import { loadTasks, saveTasks } from "@/lib/tasks/store";
import { destinationRelay, destinationTarget } from "@/lib/externalRelay/ownerDestination.fixture";
import { updateRelayStore } from "@/lib/externalRelay/store";
import { resetPrototypeDeliveryWorkerForTests } from "@/lib/prototypeReview/deliveryWorker";
import { clearSeatRoundsForTests, insertSeatRound, findSeatRound } from "@/lib/prototypeReview/seatRounds";
import { prototypeReference } from "@/lib/prototypeReview/telegramAnswer";
import { admitPrototypeReply, answerPrototypeReply, storedPrototypeMatch } from "./prototypeReplies";
import { runPrototypeAnswer } from "@/lib/externalRelay/prototypeAnswer";
import * as botService from "./service";
import { startTestRelay } from "@/lib/externalRelay/testRelay";
import { answerLateTelegramPrototype, runClaimedRequest } from "@/lib/externalRelay/runner";
import { contextRequest } from "@/lib/externalRelay/request.fixture";
import { recordSentRelayReference } from "@/lib/externalRelay/publishedReferences";
import { teamStore, teamStoreFile, resetTeamStoreForTests } from "@/lib/team/store";
import { EMPTY_DENY_LIST } from "@/lib/bridge/publicSafe";
import type { Member } from "@/lib/team/contract";

const now = new Date("2026-10-11T13:00:00Z");
const chat = { id: -42, type: "supergroup", title: "Project", is_forum: true };
let root: string;
let service: TelegramBotService;
let store: TelegramBotStore;
let transport: FakeBotTransport;
let token: string | null;
beforeEach(async () => {
  setSystemTime(now);
  root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "prototype-reply-"));
  clearSeatRoundsForTests();
  store = new TelegramBotStore(path.join(root, "bot.sqlite"));
  transport = new FakeBotTransport();
  token = null;
  service = new TelegramBotService({ ...productionTelegramBotDependencies(), openStore: () => store,
    removeStoreFiles: () => {}, transportFor: () => transport, now: () => now,
    saveToken: value => { token = value; }, removeToken: () => { token = null; },
    withStoredToken: consume => token ? consume(token, "42") : null, publishMessage: () => {},
    reportReplies: undefined, clones: undefined, publicationTarget: () => null });
  transport.script("getMe", ok({ id: 42, is_bot: true, first_name: "Fixture" }));
  await service.connect(fakeBotToken());
  await service.stopPoller();
  transport.script("getUpdates", ok([{ update_id: 1, message: { message_id: 1, date: now.getTime() / 1000, chat, text: "hello" } }]));
  await service.pollOnce(new AbortController().signal);
  service.setChat("-42", "reports", true);
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  saveTasks([telegramTask([telegramRound()])]);
});
afterEach(async () => {
  await resetPrototypeDeliveryWorkerForTests();
  await service.remove();
  store.close();
  setSystemTime();
  fs.rmSync(root, { recursive: true, force: true });
});

async function post() {
  transport.script("sendRichMessage", ok({ message_id: 10, date: now.getTime() / 1000 }));
  await service.sendRichMessage({ chat: "reports", topicId: 7, clientRequestId: telegramRound().id,
    message: renderPrototypeTelegram(telegramRound(), []) });
}
function reply(text = "1b, 2a", overrides: Partial<TgMessage> = {}): TgMessage {
  return { message_id: 11, date: now.getTime() / 1000, chat, message_thread_id: 7,
    from: { id: 41, is_bot: false }, text, reply_to_message: { message_id: 10 }, ...overrides };
}
async function poll(message: TgMessage) {
  transport.script("getUpdates", ok([{ update_id: 2, message }]));
  transport.handlers.sendMessage = () => ok({ message_id: 12, date: now.getTime() / 1000, chat });
  await service.pollOnce(new AbortController().signal);
}

async function replayInFreshProcess() {
  const child = Bun.spawn([process.execPath, "--eval", `
    import { TelegramBotStore } from ${JSON.stringify(import.meta.resolve("./store"))};
    import { answerPrototypeReply, prototypeReplyOwner } from ${JSON.stringify(import.meta.resolve("./prototypeReplies"))};
    const store = new TelegramBotStore(${JSON.stringify(path.join(root, "bot.sqlite"))});
    const row = store.prototypeReply("-42", 11);
    if (!store.postedPrototype("-42", 10, 7)) throw new Error("missing posted receipt");
    if (!prototypeReplyOwner(row.userId)) throw new Error("owner no longer authorized in child");
    const answer = await answerPrototypeReply(store, row);
    if (answer !== row.reply) throw new Error("replay changed the answer");
    store.close();
  `], { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  const err = await new Response(child.stderr).text();
  expect(await child.exited, err).toBe(0);
}

test("owner short reply to a directly posted form records the decision without relay parent context", async () => {
  await post();
  await poll(reply());
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toMatchObject({ originalReply: "1b, 2a",
    answers: [{ questionId: "place", options: [1] }, { questionId: "scope", options: [0] }, { questionId: "timing", options: [] }] });
});

for (const storage of ["task", "seat"] as const) test.each([
  "1b, 2a", "рекомендовані", "recommended", "Залишаємо справжній інтерфейс", "Keep the existing interface",
])(`${storage} form accepts an owner reply: %s`, async text => {
  const round = telegramRound();
  if (storage === "seat") { round.taskId = null; saveTasks([]); insertSeatRound(round); }
  transport.script("sendRichMessage", ok({ message_id: 10, date: now.getTime() / 1000 }));
  await service.sendRichMessage({ chat: "reports", topicId: 7, clientRequestId: round.id, message: renderPrototypeTelegram(round, []) });
  await poll(reply(text));
  const decision = storage === "seat" ? findSeatRound(round.id)?.decision : loadTasks()[0]!.prototypeReviews![0]!.decision;
  expect(decision?.originalReply).toBe(text);
  if (text === "recommended" || text === "рекомендовані") expect(decision?.skipped).toBe(true);
  else if (text !== "1b, 2a") expect(decision?.comment).toBe(text);
});

test.each(["1z", "так", "yes"])("invalid form answer gets a localized hint and no decision: %s", async text => {
  await post();
  await poll(reply(text));
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
  const answer = String(transport.callsOf("sendMessage")[0]!.params.text);
  expect(answer).toContain(prototypeReference(telegramRound()));
  expect(answer).toContain(text === "yes" ? "Reply to the form" : "Дайте reply на форму");
  expect(store.prototypeReply("-42", 11)?.reply).toBeTruthy();
});

test.each([
  { from: { id: 77, is_bot: false } }, { from: { id: 41, is_bot: true } },
  { from: { id: 41 } }, { sender_chat: chat }, { forward_origin: { type: "user" } },
  { edit_date: now.getTime() / 1000 }, { message_thread_id: 8 },
  { reply_to_message: { message_id: 9 } }, { chat: { ...chat, id: -43 } },
])("untrusted or unrelated reply cannot decide a form: %j", async overrides => {
  await post();
  await poll(reply("1b, 2a", overrides));
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
  expect(transport.callsOf("sendMessage")).toHaveLength(0);
  expect(store.prototypeReply(String(overrides.chat?.id ?? -42), 11)).toBeNull();
});

test("explicit reference works without a parent and never grants authority to a non-owner", async () => {
  const text = `${prototypeReference(telegramRound())} recommended`;
  await poll(reply(text, { from: { id: 77, is_bot: false }, reply_to_message: undefined }));
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
  await poll(reply(text, { reply_to_message: undefined }));
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.skipped).toBe(true);
});

test("every committed part of a form is indexed, while an ordinary outgoing message stays ordinary", async () => {
  const round = telegramRound();
  store.claimSend("prototype-review", round.id, "-42", now);
  store.completeSend({ callerKey: "prototype-review", clientRequestId: round.id, chatId: "-42", conversationId: null,
    prototype: round, now, sent: [10, 20].map(messageId => ({ messageId, date: now.getTime() / 1000,
      text: "A form part", topicId: 7, replyToMessageId: null })) });
  await poll(reply("1b, 2a", { reply_to_message: { message_id: 20 } }));
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.originalReply).toBe("1b, 2a");
  expect(store.postedPrototype("-42", 10, 7)).toEqual(store.postedPrototype("-42", 20, 7));
});

test("forms posted before indexing still match their durable send receipt", async () => {
  const round = telegramRound();
  store.claimSend("prototype-review", round.id, "-42", now);
  store.completeSend({ callerKey: "prototype-review", clientRequestId: round.id, chatId: "-42", conversationId: null,
    now, sent: [{ messageId: 10, date: now.getTime() / 1000, text: renderPrototypeTelegram(round, []).markdown,
      topicId: 7, replyToMessageId: null }] });
  await poll(reply());
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.originalReply).toBe("1b, 2a");
});

test("form and answer receipts follow chat migration and the bot's retention horizon", async () => {
  await post();
  await poll(reply());
  store.migrateChat("-42", "-43");
  expect(store.postedPrototype("-42", 10, 7)).toBeNull();
  expect(store.prototypeReply("-42", 11)).toBeNull();
  expect(store.postedPrototype("-43", 10, 7)?.reviewId).toBe(telegramRound().id);
  expect(store.prototypeReply("-43", 11)?.chatId).toBe("-43");
  store.retain(["-43"], new Date(now.getTime() + 31 * 86400_000));
  expect(store.postedPrototype("-43", 10, 7)).toBeNull();
  expect(store.prototypeReply("-43", 11)).toBeNull();
});

test.each(["1b, 2a", "yes"])("private fallback form replies get an answer without granting general agent posting: %s", async text => {
  const privateChat = { id: 41, type: "private", first_name: "Owner" };
  transport.script("getChat", ok(privateChat));
  transport.script("sendRichMessage", ok({ message_id: 10, date: now.getTime() / 1000 }));
  expect(await service.sendOwnerReview({ project: "project-a", clientRequestId: telegramRound().id,
    message: renderPrototypeTelegram(telegramRound(), []) })).toMatchObject({ chatId: "41", messageIds: [10] });
  await poll(reply(text, { chat: privateChat, message_thread_id: undefined }));
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.originalReply).toBe(text === "yes" ? undefined : text);
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
  const answer = String(transport.callsOf("sendMessage")[0]!.params.text);
  expect(answer).toContain(text === "yes" ? "Reply to the form" : "✅ Записав");
  await expect(service.send({ conversationId: null, clientRequestId: "ordinary-private-send", chat: "41", text: "Ordinary" }))
    .rejects.toMatchObject({ code: "chat_not_allowed" });
});

test("stored answers correlate with parentless relay delivery only for the same owner, text, chat and topic", async () => {
  await post();
  await poll(reply());
  const delivery = { chat_id: -42, reply_to_message_id: 11, message_thread_id: 7 };
  expect(service.prototypeReply(delivery, "41", "1b, 2a")?.recordedReply()).toContain("✅ Записав");
  for (const invalid of [{ ...delivery, chat_id: -43 }, { ...delivery, reply_to_message_id: 12 }, { ...delivery, message_thread_id: 8 }])
    expect(service.prototypeReply(invalid, "41", "1b, 2a")).toBeNull();
  expect(service.prototypeReply(delivery, "77", "1b, 2a")).toBeNull();
  expect(service.prototypeReply(delivery, "41", "different")).toBeNull();
  expect(service.prototypeReply(undefined, "41", "1b, 2a")).toBeNull();
});

test.each(["/help", "/help@other_fixture_bot"])("command reply %s is never admitted as a form decision when commands are disabled", async text => {
  const prior = process.env.LLV_TELEGRAM_COMMANDS;
  process.env.LLV_TELEGRAM_COMMANDS = "0";
  try {
    await post();
    await poll(reply(text));
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
    expect(store.prototypeReply("-42", 11)).toBeNull();
  } finally {
    if (prior === undefined) delete process.env.LLV_TELEGRAM_COMMANDS;
    else process.env.LLV_TELEGRAM_COMMANDS = prior;
  }
});

test("replayed intake survives a real process restart and cannot overwrite a later answer", async () => {
  await post();
  await poll(reply("1b, 2a, 3a"));
  const original = store.prototypeReply("-42", 11)!;
  expect(original.reply).toContain("✅ Записав");
  await poll(reply("1a, 2b, 3b", { message_id: 13 }));
  const before = loadTasks()[0]!.prototypeReviews![0]!.decision;
  await replayInFreshProcess();
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toEqual(before);
  expect(store.prototypeReply("-42", 11)).toEqual(original);
});

test("a stale completion cannot replace the first terminal reply receipt", async () => {
  await post();
  await poll(reply());
  const row = store.prototypeReply("-42", 11)!;
  const receipt = row.reply!;
  const newer = "✅ A newer terminal result";
  expect(store.completePrototypeReply(row, newer)).toBe(receipt);
  expect(store.prototypeReply("-42", 11)?.reply).toBe(receipt);
});

test("a form classified by polling during the owner run replaces the unrelated LLM answer", async () => {
  await post();
  await poll(reply());
  const row = store.prototypeReply("-42", 11)!;
  const match = (await import("@/lib/prototypeReview/telegramAnswer")).parsePrototypeAnswer(telegramRound(), row.text, true);
  const llmAnswer = { status: "done" as const, answer: { action: "reply" as const, text: "What do 1b and 2a refer to?", reply_to: "11" },
    durationMs: 1, code: null, signal: null };
  const result = await answerLateTelegramPrototype({ ownerMessage: { messageId: "11", text: row.text }, namespace: "telegram",
    alreadyClassified: false, lookup: () => ({ match, recordedReply: () => row.reply,
      recordReply: text => store.completePrototypeReply(row, text) }), userId: row.userId, authorize: () => {} });
  expect(result?.result.answer).toMatchObject({ action: "reply", text: row.reply, reply_to: "11" });
  expect(result?.result.answer).not.toMatchObject(llmAnswer.answer);
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.originalReply).toBe("1b, 2a");
  expect(await answerLateTelegramPrototype({ ownerMessage: { messageId: "12", text: "ordinary" }, namespace: "telegram",
    alreadyClassified: false, lookup: () => null, userId: row.userId, authorize: () => {} })).toBeNull();
});

test("the persisted decision identity blocks a delayed duplicate if its receipt is unavailable", async () => {
  await post();
  await poll(reply());
  const row = store.prototypeReply("-42", 11)!;
  const before = loadTasks()[0]!.prototypeReviews![0]!.decision!;
  expect(before.telegramReplyKeys).toContain(row.replyKey);
  await runPrototypeAnswer(storedPrototypeMatch(row)!, "11", () => {}, { telegramUserId: row.userId,
    telegramReplyKey: row.replyKey, recordedReply: () => undefined,
    recordReply: text => store.completePrototypeReply(row, text) }).done;
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toEqual(before);
  expect(store.prototypeReply("-42", 11)?.reply).toBe(row.reply);
});

test("revocation between admission and saving refuses the answer", async () => {
  await post();
  const row = admitPrototypeReply(store, reply())!;
  const pending = answerPrototypeReply(store, row);
  updateRelayStore(s => ({ ...s, relays: s.relays.map(r => ({ ...r, paused: true })) }));
  expect(await pending).toBeNull();
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
  expect(store.prototypeReply("-42", 11)?.reply).toBeUndefined();
});

test.each(["1b, 2a", "yes"])("parentless relay reuses the polling decision or hint without starting an LLM: %s", async text => {
  await post();
  await poll(reply(text));
  const saved = store.prototypeReply("-42", 11)!;
  const relayServer = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = { ...destinationRelay([destinationTarget("target_1")]), origin: relayServer.origin, api_base: `${relayServer.origin}/v1` };
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
  try {
    const request = { ...contextRequest, request_id: `parentless-form-${text === "yes" ? "hint" : "answer"}`, answer: { ...contextRequest.answer, max_chars: 4000 },
      owner_delivery: { chat_id: -42, reply_to_message_id: 11, message_thread_id: 7 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true }, respond_to: "incoming-trigger",
        conversation: [{ ...contextRequest.input.conversation[0]!, id: "incoming-trigger", text, reply_to: null }] } };
    const result = await runClaimedRequest(paired, request, undefined, { command: "/missing-agent" });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", text: saved.reply, reply_to: "incoming-trigger" } });
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.originalReply).toBe(text === "yes" ? undefined : text);
  } finally { factory.mockRestore(); await relayServer.close(); }
});

test.each(["1b, 2a", "recommended", "Keep the existing interface", "yes"])("relay alone records replies using a published parent receipt: %s", async text => {
  await post();
  const relayServer = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = { ...destinationRelay([destinationTarget("target_1")]), origin: relayServer.origin, api_base: `${relayServer.origin}/v1` };
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  recordSentRelayReference(paired.api_base, "target_1", { messageKey: "posted-form", chatId: "-42", messageId: 10, topicId: 7 });
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
  try {
    const request = { ...contextRequest, request_id: `relay-only-${["1b, 2a", "recommended", "Keep the existing interface", "yes"].indexOf(text)}`,
      answer: { ...contextRequest.answer, max_chars: 4000 },
      owner_delivery: { chat_id: -42, reply_to_message_id: 11, message_thread_id: 7 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true }, respond_to: "incoming-trigger",
        conversation: [{ ...contextRequest.input.conversation[0]!, id: "incoming-trigger", text, reply_to: "posted-form" }] } };
    const result = await runClaimedRequest(paired, request, undefined, { command: "/missing-agent" });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: "incoming-trigger" } });
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.originalReply).toBe(text === "yes" ? undefined : text);
    expect(store.prototypeReply("-42", 11)?.reply).toBeTruthy();
    if (text === "yes" && result?.outcome === "answered") expect(result.answer.text).toContain("Reply to the form");
  } finally { factory.mockRestore(); await relayServer.close(); }
});

test("explicit proto reference is durably identified before a relay-first decision", async () => {
  const round = telegramRound();
  const text = `${prototypeReference(round)} 1b, 2a`;
  const relayServer = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = { ...destinationRelay([destinationTarget("target_1", true)]), origin: relayServer.origin, api_base: `${relayServer.origin}/v1` };
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
  try {
    const request = { ...contextRequest, request_id: "relay-explicit-proto-reference", answer: { ...contextRequest.answer, max_chars: 4000 },
      owner_delivery: { chat_id: -42, reply_to_message_id: 11, message_thread_id: 7 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true }, respond_to: "incoming-trigger",
        conversation: [{ ...contextRequest.input.conversation[0]!, id: "incoming-trigger", text, reply_to: null }] } };
    const result = await runClaimedRequest(paired, request, undefined, { command: "/missing-agent" });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: "incoming-trigger" } });
    const row = store.prototypeReply("-42", 11)!;
    expect(row).toMatchObject({ messageId: 11, parentId: 0, text, reviewId: round.id });
    expect(row.replyKey).toBeTruthy();
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.telegramReplyKeys).toContain(row.replyKey);
    await poll(reply(text, { reply_to_message: undefined }));
    expect(store.prototypeReply("-42", 11)).toEqual(row);
  } finally { factory.mockRestore(); await relayServer.close(); }
});

test.each(["relay", "polling"])("%s-first identity and receipt survive a later native reply and both intake replays", async firstIntake => {
  const round = telegramRound();
  round.nativeAssociation = {} as never;
  saveTasks([telegramTask([round])]);
  await post();
  const relayServer = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = { ...destinationRelay([destinationTarget("target_1", true)]), origin: relayServer.origin, api_base: `${relayServer.origin}/v1` };
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  recordSentRelayReference(paired.api_base, "target_1", { messageKey: "posted-form", chatId: "-42", messageId: 10, topicId: 7 });
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
  try {
    const request = { ...contextRequest, request_id: `shared-form-answer-${firstIntake}`, answer: { ...contextRequest.answer, max_chars: 4000 },
      owner_delivery: { chat_id: -42, reply_to_message_id: 11, message_thread_id: 7 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true }, respond_to: "incoming-trigger",
        conversation: [{ ...contextRequest.input.conversation[0]!, id: "incoming-trigger", text: "1b, 2a", reply_to: "posted-form" }] } };
    if (firstIntake === "polling") await poll(reply());
    const result = await runClaimedRequest(paired, request, undefined, { command: "/missing-agent" });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply" } });
    const first = store.prototypeReply("-42", 11)!;
    expect(first).toMatchObject({ messageId: 11, parentId: 10, text: "1b, 2a" });
    expect(first.replyKey).toBeTruthy();
    expect(first.reply).toContain("✅ Записав");
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toMatchObject({ revision: 1, telegramReplyKeys: [first.replyKey] });

    await poll(reply("1a, 2b", { message_id: 13 }));
    const laterDecision = loadTasks()[0]!.prototypeReviews![0]!.decision!;
    expect(laterDecision.revision).toBe(2);
    await poll(reply("1b, 2a"));
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toEqual(laterDecision);
    expect(store.prototypeReply("-42", 11)).toEqual(first);
    const replay = await runClaimedRequest(paired, { ...request, request_id: `${request.request_id}-replay` }, undefined, { command: "/missing-agent" });
    expect(replay).toMatchObject({ outcome: "answered", answer: { action: "reply", text: first.reply, reply_to: "incoming-trigger" } });
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toEqual(laterDecision);
    expect(store.prototypeReply("-42", 11)).toEqual(first);
    await replayInFreshProcess();
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toEqual(laterDecision);
    expect(store.prototypeReply("-42", 11)).toEqual(first);
  } finally { factory.mockRestore(); await relayServer.close(); }
});

// Keyless relay copies: no owner_delivery, or one that cannot be reconciled
// with the polling row for the same Telegram message (here: a wrong topic).
const keylessDelivery = { absent: undefined, mismatched: { chat_id: -42, reply_to_message_id: 11, message_thread_id: null } } as const;
async function keylessRelay(request_id: string, text: string, delivery: keyof typeof keylessDelivery, replyTo: string | null = "posted-form") {
  const relayServer = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = { ...destinationRelay([destinationTarget("target_1", true)]), origin: relayServer.origin, api_base: `${relayServer.origin}/v1` };
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  recordSentRelayReference(paired.api_base, "target_1", { messageKey: "posted-form", chatId: "-42", messageId: 10, topicId: 7 });
  const request = { ...contextRequest, request_id, answer: { ...contextRequest.answer, max_chars: 4000 },
    ...(keylessDelivery[delivery] ? { owner_delivery: keylessDelivery[delivery] } : {}),
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true }, respond_to: "incoming-trigger",
      conversation: [{ ...contextRequest.input.conversation[0]!, id: "incoming-trigger", text, reply_to: replyTo }] } };
  return { paired, request, close: () => relayServer.close() };
}

for (const delivery of ["absent", "mismatched"] as const)
  test.each(["late-copy", "explicit"] as const)(`keyless relay %s never amends a later decision (owner_delivery ${delivery})`, async kind => {
    const round = telegramRound();
    round.nativeAssociation = {} as never;
    saveTasks([telegramTask([round])]);
    await post();
    await poll(reply());
    await poll(reply("1a, 2b", { message_id: 13 }));
    const laterDecision = loadTasks()[0]!.prototypeReviews![0]!.decision!;
    expect(laterDecision).toMatchObject({ revision: 2, originalReply: "1a, 2b" });
    const pollingRow = store.prototypeReply("-42", 11);
    const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
    const text = kind === "explicit" ? `${prototypeReference(round)} 1b, 2a` : "1b, 2a";
    const relay = await keylessRelay(`keyless-${kind}-${delivery}`, text, delivery, kind === "explicit" ? null : "posted-form");
    let launches = 0;
    try {
      const result = await runClaimedRequest(relay.paired, relay.request, undefined, { command: "/missing-agent",
        ownerPorts: { launch: async () => { launches++; throw new Error("must not spawn"); },
          observe: async () => ({ state: "failed" as const }), stop: async () => {} } });
      const answer = result?.outcome === "answered" ? result.answer.text ?? "" : "";
      expect(answer).not.toContain("✅");
      expect(launches).toBe(0);
      if (kind === "late-copy") {
        // The published parent classifies it as this form's answer: a hint, no LLM turn.
        expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: "incoming-trigger" } });
        expect(answer).toContain(prototypeReference(round));
        expect(answer).toContain("уже має записане рішення");
      } else expect(result).toMatchObject({ outcome: "declined", reason: "no_capacity" }); // unchanged ordinary route for a decided round
      expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toEqual(laterDecision);
      expect(store.prototypeReply("-42", 11)).toEqual(pollingRow);
    } finally { factory.mockRestore(); await relay.close(); }
  });

test("a keyless relay reply still records the first decision, and concurrent keyless copies record once", async () => {
  const round = telegramRound();
  round.nativeAssociation = {} as never;
  saveTasks([telegramTask([round])]);
  await post();
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
  const first = await keylessRelay("keyless-first-a", "1b, 2a", "absent");
  const second = { ...first.request, request_id: "keyless-first-b", input: { ...first.request.input,
    conversation: first.request.input.conversation.map(message => ({ ...message, text: "1a, 2b" })) } };
  try {
    const results = await Promise.all([runClaimedRequest(first.paired, first.request, undefined, { command: "/missing-agent" }),
      runClaimedRequest(first.paired, second, undefined, { command: "/missing-agent" })]);
    const texts = results.map(result => result?.outcome === "answered" ? result.answer.text : "");
    expect(texts.filter(text => text.includes("✅ Записав"))).toHaveLength(1);
    expect(texts.filter(text => text.includes("уже має записане рішення"))).toHaveLength(1);
    const decision = loadTasks()[0]!.prototypeReviews![0]!.decision!;
    expect(decision.revision).toBe(1);
    expect(decision.originalReply).toBe(texts[0]!.includes("✅") ? "1b, 2a" : "1a, 2b");
    expect(decision.telegramReplyKeys ?? []).toEqual([]);
  } finally { factory.mockRestore(); await first.close(); }
});

for (const enabled of [false, true]) for (const context of ["publication", "conversation", "explicit"] as const)
  test.each(["/help", "/help@other_fixture_bot", "/unknown_command"])(`relay command %s never decides a form (commands=${enabled}, ${context})`, async command => {
    const prior = process.env.LLV_TELEGRAM_COMMANDS;
    process.env.LLV_TELEGRAM_COMMANDS = enabled ? "1" : "0";
    await post();
    const relayServer = await startTestRelay(() => ({ body: { status: "ok" } }));
    const paired = { ...destinationRelay([destinationTarget("target_1", true)]), origin: relayServer.origin, api_base: `${relayServer.origin}/v1` };
    updateRelayStore(s => ({ ...s, relays: [paired] }));
    if (context === "publication") recordSentRelayReference(paired.api_base, "target_1", { messageKey: "posted-form", chatId: "-42", messageId: 10, topicId: 7 });
    const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
    const { productionCommandRuntime } = await import("@/fork/telegram/commandHook");
    const destinations = spyOn(productionCommandRuntime, "destinations").mockReturnValue([{ project: "fixture", projectName: "Fixture", chat: "-42", topicId: 7 }]);
    const locale = spyOn(productionCommandRuntime, "locale").mockReturnValue("en");
    const deny = spyOn(productionCommandRuntime, "deny").mockReturnValue(EMPTY_DENY_LIST);
    try {
      const text = command + (context === "explicit" ? ` ${prototypeReference(telegramRound())}` : "");
      const request = { ...contextRequest, request_id: `command-form-${enabled}-${context}-${command.replace(/[^a-z]/g, "")}`,
        answer: { ...contextRequest.answer, max_chars: 4000 },
        owner_delivery: { chat_id: -42, reply_to_message_id: 11, message_thread_id: 7 },
        input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true }, respond_to: "incoming-trigger",
          conversation: [
            ...(context === "conversation" ? [{ ...contextRequest.input.conversation[0]!, id: "posted-form", text: renderPrototypeTelegram(telegramRound(), []).markdown,
              author: { key: "bot", name: "Bot", self: true }, reply_to: null }] : []),
            { ...contextRequest.input.conversation[0]!, id: "incoming-trigger", text, reply_to: context === "explicit" ? null : "posted-form" },
          ] } };
      const result = await runClaimedRequest(paired, request, undefined, { command: "/missing-agent" });
      expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
      expect(store.prototypeReply("-42", 11)).toBeNull();
      if (enabled && command === "/help") expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: "incoming-trigger" } });
      if (enabled && command.includes("@")) expect(result).toMatchObject({ outcome: "answered", answer: { action: "ignore" } });
    } finally {
      factory.mockRestore(); destinations.mockRestore(); locale.mockRestore(); deny.mockRestore();
      await relayServer.close();
      if (prior === undefined) delete process.env.LLV_TELEGRAM_COMMANDS;
      else process.env.LLV_TELEGRAM_COMMANDS = prior;
    }
  });

test("linked team owner is authoritative over members and conflicting pairings, including revocation", async () => {
  const owner: Member = { id: "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Owner", role: "owner", status: "active", color: "sky",
    telegram: { userId: "99", username: null, firstName: null, linkedAt: now.toISOString() },
    createdAt: now.toISOString(), createdBy: "claim", revokedAt: null };
  const filename = teamStoreFile();
  const team = teamStore();
  try {
    team.insertMember(owner);
    team.insertMember({ ...owner, id: "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", name: "Member", role: "member",
      telegram: { ...owner.telegram!, userId: "77" } });
    await post();
    await poll(reply()); // Paired identity cannot override the linked owner.
    await poll(reply("recommended", { from: { id: 77, is_bot: false } }));
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
    team.updateMember({ ...owner, telegram: { ...owner.telegram!, userId: "41" } });
    await poll(reply("recommended", { message_id: 13 }));
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.skipped).toBe(true);
    const before = loadTasks()[0]!.prototypeReviews![0]!.decision;
    const row = admitPrototypeReply(store, reply("1b, 2a", { message_id: 14 }))!;
    const pending = answerPrototypeReply(store, row);
    team.updateMember({ ...owner, status: "revoked", revokedAt: now.toISOString() });
    expect(await pending).toBeNull();
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toEqual(before);
  } finally {
    resetTeamStoreForTests();
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${filename}${suffix}`, { force: true });
  }
});

/* ---- acknowledgement reaction instead of the confirmation text ------------ */

describe("acknowledgement reactions", () => {
beforeEach(() => {
  transport.handlers.getChatMember = () => ok({ status: "administrator" });
  transport.handlers.getChat = () => ok({ available_reactions: [{ type: "custom_emoji", custom_emoji_id: "fixture-check" }] });
  transport.handlers.getCustomEmojiStickers = () => ok([{ type: "custom_emoji", custom_emoji_id: "fixture-check", emoji: "✅" }]);
});
const reactions = () => transport.callsOf("setMessageReaction");
const ACK = { type: "custom_emoji", custom_emoji_id: "fixture-check" };
async function formRelay(requestId: string, text = "1b, 2a") {
  const relayServer = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = { ...destinationRelay([destinationTarget("target_1", true)]), origin: relayServer.origin, api_base: `${relayServer.origin}/v1` };
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  recordSentRelayReference(paired.api_base, "target_1", { messageKey: "posted-form", chatId: "-42", messageId: 10, topicId: 7 });
  const request = { ...contextRequest, request_id: requestId, answer: { ...contextRequest.answer, max_chars: 4000 },
    owner_delivery: { chat_id: -42, reply_to_message_id: 11, message_thread_id: 7 },
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true }, respond_to: "incoming-trigger",
      conversation: [{ ...contextRequest.input.conversation[0]!, id: "incoming-trigger", text, reply_to: "posted-form" }] } };
  return { paired, request, close: () => relayServer.close() };
}
const IGNORED = { action: "ignore", text: "", reply_to: null };

test("polling: a recorded form answer is confirmed by a reaction and no text", async () => {
  await post();
  transport.handlers.setMessageReaction = () => ok(true);
  await poll(reply());
  expect(reactions().map(c => c.params)).toEqual([{ chat_id: -42, message_id: 11, reaction: [ACK] }]);
  expect(transport.callsOf("sendMessage")).toHaveLength(0);
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.originalReply).toBe("1b, 2a");
  expect(store.reaction("-42", 11)).toBe("fixture-check");
  expect(store.prototypeReply("-42", 11)).toMatchObject({ recorded: true, reply: expect.stringContaining("✅ Записав") });
});

test.each([
  ["refused", () => refused(400, "REACTION_INVALID")],
  ["chat forbids", () => refused(400, "Bad Request: REACTION_INVALID")],
  ["bot not allowed", () => refused(403, "Forbidden: bot was kicked")],
  ["network", () => unreachable("timed_out")],
  ["not confirmed", () => ok(false)],
])("polling: when the reaction cannot be set (%s) the confirmation text stays", async (_name, result) => {
  await post();
  transport.handlers.setMessageReaction = result;
  await poll(reply());
  expect(reactions()).toHaveLength(1);
  expect(String(transport.callsOf("sendMessage")[0]!.params.text)).toContain("✅ Записав");
  expect(store.reaction("-42", 11)).toBeNull();
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision?.originalReply).toBe("1b, 2a");
});

test("polling: a bot that left the chat sets no reaction and the text stays", async () => {
  await post();
  transport.handlers.setMessageReaction = () => ok(true);
  store.applyUpdates([{ update_id: 5, my_chat_member: { chat, date: now.getTime() / 1000, new_chat_member: { status: "kicked" } } }], now);
  await poll(reply());
  expect(reactions()).toHaveLength(0);
  expect(String(transport.callsOf("sendMessage")[0]!.params.text)).toContain("✅ Записав");
});

test.each(["1z", "yes", "так"])("polling: a reply that cannot be recorded (%s) keeps its text and sets no reaction", async text => {
  await post();
  transport.handlers.setMessageReaction = () => ok(true);
  await poll(reply(text));
  expect(reactions()).toHaveLength(0);
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
  expect(store.prototypeReply("-42", 11)?.recorded).toBeUndefined();
  // A replay of the same refused reply stays a text answer.
  await poll(reply(text));
  expect(reactions()).toHaveLength(0);
});

test("polling: revoked owner authority sets no reaction", async () => {
  await post();
  transport.handlers.setMessageReaction = () => ok(true);
  const row = admitPrototypeReply(store, reply())!;
  const controller = new AbortController();
  const answer = await answerPrototypeReply(store, row, async () => { controller.abort(); return service.react({ chatId: "-42", messageId: 11 }, () => { throw new Error("revoked"); }); });
  expect(reactions()).toHaveLength(0);
  expect(answer).toContain("✅ Записав");
});

test.each(["polling", "relay"])("%s first, then the other intake: the reaction is set once and neither posts text", async firstIntake => {
  await post();
  transport.handlers.setMessageReaction = () => ok(true);
  const relay = await formRelay(`reaction-once-${firstIntake}`);
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
  try {
    const viaRelay = () => runClaimedRequest(relay.paired, relay.request, undefined, { command: "/missing-agent" });
    if (firstIntake === "polling") { await poll(reply()); expect(await viaRelay()).toMatchObject({ outcome: "answered", answer: IGNORED }); }
    else { expect(await viaRelay()).toMatchObject({ outcome: "answered", answer: IGNORED }); await poll(reply()); }
    // Both intakes replay once more.
    await poll(reply());
    expect(await runClaimedRequest(relay.paired, { ...relay.request, request_id: `${relay.request.request_id}-replay` }, undefined, { command: "/missing-agent" }))
      .toMatchObject({ outcome: "answered", answer: IGNORED });
    expect(reactions()).toHaveLength(1);
    expect(transport.callsOf("sendMessage")).toHaveLength(0);
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toMatchObject({ revision: 1, originalReply: "1b, 2a" });
  } finally { factory.mockRestore(); await relay.close(); }
});

test("both intakes arriving at the same moment make one reaction call", async () => {
  await post();
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  transport.handlers.setMessageReaction = async () => { entered(); await gate; return ok(true); };
  const relay = await formRelay("reaction-concurrent");
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
  try {
    const viaRelay = runClaimedRequest(relay.paired, relay.request, undefined, { command: "/missing-agent" });
    const polled = poll(reply());
    await started;
    release();
    expect(await viaRelay).toMatchObject({ outcome: "answered", answer: IGNORED });
    await polled;
    expect(reactions()).toHaveLength(1);
    expect(transport.callsOf("sendMessage")).toHaveLength(0);
  } finally { release(); factory.mockRestore(); await relay.close(); }
});

test("relay alone: a recorded form answer is a reaction, and a failed reaction keeps the text", async () => {
  await post();
  const relay = await formRelay("reaction-relay-only");
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
  try {
    transport.handlers.setMessageReaction = () => refused(400, "REACTION_INVALID");
    const failed = await runClaimedRequest(relay.paired, relay.request, undefined, { command: "/missing-agent" });
    expect(failed).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: "incoming-trigger" } });
    expect(failed?.outcome === "answered" ? failed.answer.text : "").toContain("✅ Записав");
    expect(reactions()).toHaveLength(1);
    // The same message later succeeds: the stored answer is confirmed by the reaction.
    transport.handlers.setMessageReaction = () => ok(true);
    expect(await runClaimedRequest(relay.paired, { ...relay.request, request_id: "reaction-relay-retry" }, undefined, { command: "/missing-agent" }))
      .toMatchObject({ outcome: "answered", answer: IGNORED });
    expect(reactions()).toHaveLength(2);
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toMatchObject({ revision: 1 });
  } finally { factory.mockRestore(); await relay.close(); }
});

test("relay: an unparseable answer and a keyless late copy keep their text and set no reaction", async () => {
  await post();
  transport.handlers.setMessageReaction = () => ok(true);
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(service);
  const hint = await formRelay("reaction-relay-hint", "yes");
  try {
    const result = await runClaimedRequest(hint.paired, hint.request, undefined, { command: "/missing-agent" });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply" } });
    expect(result?.outcome === "answered" ? result.answer.text : "").toContain("Reply to the form");
    expect(reactions()).toHaveLength(0);
  } finally { factory.mockRestore(); await hint.close(); }
  await poll(reply("1b, 2a", { message_id: 13 }));
  expect(reactions()).toHaveLength(1);
  const late = await formRelay("reaction-relay-late");
  late.request.input.conversation[0]!.text = "1a, 2b";
  delete (late.request as { owner_delivery?: unknown }).owner_delivery;
  const second = spyOn(botService, "telegramBotService").mockReturnValue(service);
  try {
    const result = await runClaimedRequest(late.paired, late.request, undefined, { command: "/missing-agent" });
    expect(result?.outcome === "answered" ? result.answer.text : "").toContain("уже має записане рішення");
    expect(reactions()).toHaveLength(1);
  } finally { second.mockRestore(); await late.close(); }
});

});
