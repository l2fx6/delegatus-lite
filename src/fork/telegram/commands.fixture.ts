import fs from "node:fs";
import path from "node:path";
import { loadTasksForList } from "@/lib/tasks/store";
import { EMPTY_DENY_LIST } from "@/lib/bridge/publicSafe";
import { TelegramBotService, productionTelegramBotDependencies } from "@/lib/telegram/bot/service";
import { TelegramBotStore, type TgUpdate } from "@/lib/telegram/bot/store";
import { FakeBotTransport, fakeBotToken, ok, unreachable } from "@/lib/telegram/bot/fakeTransport";
import { optionalTelegramCommands } from "@/lib/telegram/optionalCommands";
import { BotSelector } from "@/lib/telegram/bot/multiBot";
import { reportReplyOperatorId } from "@/lib/telegram/bot/reportReplies";
import { destinationRelay } from "@/lib/externalRelay/ownerDestination.fixture";
import { updateRelayStore } from "@/lib/externalRelay/store";
import { teamStore, resetTeamStoreForTests } from "@/lib/team/store";

const root = process.env.COMMAND_FIXTURE_ROOT!;
const mode = process.env.COMMAND_FIXTURE_MODE;
const botId = "4242424", chatId = -1000000000101, ownerId = "700000505";
const now = new Date("2026-11-07T12:00:00Z"), date = now.getTime() / 1000;
fs.mkdirSync(root, { recursive: true });
const store = new TelegramBotStore(path.join(root, "bot.sqlite"));
const transport = new FakeBotTransport();
let token: string | null = null, owner: string | null = ownerId, deliveries = 0;
let selectionChecks = 0;
const screenshotBots: (string | null)[] = [];
let sendsBeforeScreenshot: number | null = null;
let destination = { project: "fixture", projectName: "Delegatus-own", topicId: 2, chat: String(chatId) };
const productionOwner = mode?.startsWith("solo-") || mode?.startsWith("team-");
if (productionOwner) {
  const paired = destinationRelay();
  paired.owner = { ...paired.owner, id: ownerId, handle: "fixture_owner" };
  if (mode === "solo-username-only") paired.owner.id = "";
  updateRelayStore(s => ({ ...s, relays: mode === "solo-unpaired" ? [] : [paired] }));
  if (mode === "solo-empty-team") teamStore();
  if (mode?.startsWith("team-")) teamStore().insertMember({ id: "fixture-owner", name: "Fixture owner", role: "owner",
    status: mode === "team-revoked" ? "revoked" : "active", color: "sky", createdAt: now.toISOString(), createdBy: "operator", revokedAt: null,
    telegram: mode === "team-unlinked" ? null : { userId: String(Number(ownerId) + 1), username: null, firstName: null, linkedAt: now.toISOString() } });
}
function revokePairing() { updateRelayStore(s => ({ ...s, relays: [] })); }
const hook = await optionalTelegramCommands();
if (hook) Object.assign(hook.productionCommandRuntime, {
  destinations: () => [destination],
  board: async () => {
    if (mode === "read-failure") throw new Error("private diagnostic");
    if (mode === "revoke-read") owner = null;
    if (mode === "solo-revoke-read") revokePairing();
    return { tasks: [{ id: "a", text: "Implement commands", status: "inbox" }], runningLanes: 1, waitingDecisions: 2, agents: 3 };
  },
  deny: () => EMPTY_DENY_LIST, locale: () => process.env.COMMAND_FIXTURE_LOCALE === "uk" ? "uk" : "en",
  screenshot: async (...args: unknown[]) => {
    screenshotBots.push(args.at(-1) as string | null);
    sendsBeforeScreenshot = transport.callsOf("sendMessage").length;
    if (mode === "capture-failure") throw new Error("private diagnostic");
    if (mode === "solo-revoke-capture") revokePairing();
    return false;
  },
});
if (hook && mode?.startsWith("task-before-")) {
  const create = hook.productionCommandRuntime.createTask;
  hook.productionCommandRuntime.createTask = async (...args: Parameters<typeof create>) => {
    await Promise.resolve();
    if (mode === "task-before-owner") owner = null;
    if (mode === "task-before-project") destination = { ...destination, project: "other" };
    if (mode === "task-before-chat") destination = { ...destination, chat: "-1000000000202" };
    if (mode === "task-before-topic") destination = { ...destination, topicId: 4 };
    if (mode === "task-before-disabled") process.env.LLV_TELEGRAM_COMMANDS = "0";
    return create(...args);
  };
}
const service = new TelegramBotService({ ...productionTelegramBotDependencies(), openStore: () => store, removeStoreFiles: () => {},
  clones: undefined, publicationTarget: () => null, publishMessage: () => {},
  saveToken: value => { token = value; }, removeToken: () => { token = null; }, withStoredToken: callback => token ? callback(token, botId) : null,
  transportFor: () => transport, now: () => now, sleep: async () => {},
  reportReplies: { operatorId: productionOwner ? reportReplyOperatorId : () => owner,
    reports: () => [{ id: "fixture-report", key: "fixture-report", seq: 7, at: now.toISOString(), class: "question", body: "Proceed?", project: "fixture",
      targetSeatConversationId: "conversation_fixture", origin: { kind: "manager", conversationId: "conversation_fixture", role: "orchestrator" },
      telegram: { chat: "fixture-reports", html: "Proceed?", state: "sent", messageIds: [10], attempts: 1, at: now.toISOString() } }],
    destination: () => ({ chat: "fixture-reports", topicId: 2 }), seat: () => ({ conversationId: "conversation_fixture", path: null }), ready: async () => true,
    original: async () => ({ kind: "absent" }), deliver: async () => { deliveries++; return { ok: true, delivered: true }; }, withdraw: async () => "unknown" },
});
try {
  transport.script("getMe", ok({ id: Number(botId), is_bot: true, first_name: "Fixture Bot", username: "fixture_bot" }));
  await service.connect(fakeBotToken(botId)); await service.stopPoller();
  const chat = { id: chatId, type: "supergroup", is_forum: true, title: "Fixture Reports" };
  store.applyUpdates([{ update_id: 1, my_chat_member: { chat, date, new_chat_member: { status: "member" } } }], now);
  service.setChat(String(chatId), "fixture-reports", true);
  transport.script("sendMessage", ok({ message_id: 10, date }));
  await service.send({ conversationId: "conversation_fixture", clientRequestId: "bridge-report:fixture-report", chat: "fixture-reports", text: "Proceed?", topicId: 2 });
  const before = transport.callsOf("sendMessage").length;
  if (mode?.startsWith("select-") || mode === "solo-revoke-select" || mode === "solo-replace-select") {
    const check = BotSelector.prototype.check;
    BotSelector.prototype.check = async function (...args) {
      const result = await check.apply(this, args);
      selectionChecks++;
      if (mode === "select-owner") owner = null;
      if (mode === "solo-revoke-select") revokePairing();
      if (mode === "solo-replace-select") updateRelayStore(s => ({ ...s, relays: s.relays.map(r => ({ ...r, owner: { ...r.owner, id: String(Number(ownerId) + 1) } })) }));
      if (mode === "select-disabled") process.env.LLV_TELEGRAM_COMMANDS = "0";
      if (mode === "select-project") destination = { ...destination, project: "other" };
      if (mode === "select-chat") destination = { ...destination, chat: "-1000000000202" };
      if (mode === "select-topic") destination = { ...destination, topicId: 4 };
      if (mode === "select-posting") service.setChat(String(chatId), "fixture-reports", false);
      return result;
    };
  }
  if (mode === "media-revoke") {
    const pending = service.sendMedia({ conversationId: null, clientRequestId: "fixture-media", chat: "fixture-reports", images: [] }, () => {
      if (!owner) throw new Error("authority changed");
    });
    owner = null;
    const refusal = await pending.then(() => "sent", error => error.message);
    console.log(JSON.stringify({ refusal, mediaCalls: transport.callsOf("sendPhoto").length }));
    process.exitCode = refusal === "authority changed" ? 0 : 1;
  } else {
  const update: TgUpdate = { update_id: 2, message: { message_id: 20, date, chat, from: { id: Number(ownerId), is_bot: false },
    text: process.env.COMMAND_FIXTURE_TEXT ?? "/tasks", reply_to_message: { message_id: 10, ...(mode === "task-reply" ? { text: "Quoted context" } : {}) }, message_thread_id: 2, is_topic_message: true } };
  if (mode === "other-member" || mode === "solo-other-member" || mode === "team-owner") update.message!.from!.id++;
  if (productionOwner) update.message!.from!.username = "fixture_owner";
  if (mode === "forward") update.message!.forward_origin = {};
  if (mode === "other-topic") update.message!.message_thread_id = 4;
  if (mode === "other-chat") update.message!.chat = { ...chat, id: -1000000000202 };
  transport.script("getUpdates", ok([update]));
  transport.script("sendMessage", mode === "send-failure" ? unreachable() : ok({ message_id: 21, date }));
  await service.pollOnce(new AbortController().signal);
  console.log(JSON.stringify({ hook: !!hook, deliveries, selectionChecks, screenshotBots, sendsBeforeScreenshot, reportReplies: service.status().reportReplies, pending: store.pendingReportReplies().length,
    tasks: loadTasksForList().map(t => ({ id: t.id, project: t.project, text: t.text, details: t.details, priority: t.priority, status: t.status, note: t.note?.text })),
    replies: transport.callsOf("sendMessage").slice(before).map(c => c.params) }));
  }
} finally { await service.stopPoller(); store.close(); resetTeamStoreForTests(); }
