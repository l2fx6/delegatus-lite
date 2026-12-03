import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { effectiveReportTelegram, reportTelegramChoice, setReportTelegram } from "@/lib/projects/settings";
import { saveTasks, loadTasks } from "@/lib/tasks/store";
import { telegramRound, telegramTask } from "@/lib/prototypeReview/telegram.fixture";
import { insertSeatRound, findSeatRound, clearSeatRoundsForTests } from "@/lib/prototypeReview/seatRounds";
import { postPrototypeReviewToTelegram } from "@/lib/prototypeReview/telegramPost";
import { prototypeReference } from "@/lib/prototypeReview/telegramAnswer";
import { updateRelayStore } from "@/lib/externalRelay/store";
import { destinationRelay } from "@/lib/externalRelay/ownerDestination.fixture";
import { startTestRelay } from "@/lib/externalRelay/testRelay";
import { sampleRequest } from "@/lib/externalRelay/request.fixture";
import { requestSchema } from "@/lib/externalRelay/protocol";
import { runClaimedRequest } from "@/lib/externalRelay/runner";
import * as bot from "./service";
import { TelegramBotStore } from "./store";
import { FakeBotTransport, fakeBotToken, ok } from "./fakeTransport";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); clearSeatRoundsForTests(); });

for (const route of ["group", "owner"] as const) test.each(["task", "seat"])(`%s form follows the ${route} route and its owner text reply records a decision once`, async kind => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR!, "review-routing-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const store = new TelegramBotStore(path.join(root, "bot.sqlite"));
  const transport = new FakeBotTransport();
  let token: string | null = null;
  const service = new bot.TelegramBotService({ ...bot.productionTelegramBotDependencies(),
    openStore: () => store, removeStoreFiles: () => {}, transportFor: () => transport,
    withStoredToken: consume => token ? consume(token, "42") : null,
    saveToken: value => { token = value; }, removeToken: () => { token = null; },
    publicationTarget: () => null, publishMessage: () => {}, clones: undefined,
    now: () => new Date("2026-10-11T13:00:00Z"),
  });
  cleanups.push(async () => { await service.remove(); });
  const factory = spyOn(bot, "telegramBotService").mockReturnValue(service);
  cleanups.push(() => factory.mockRestore());
  transport.script("getMe", ok({ id: 42, is_bot: true, first_name: "Fixture" }));
  await service.connect(fakeBotToken()); await service.stopPoller();
  store.recordLookedUpChat({ id: -42, type: "supergroup", title: "Reports", is_forum: true }, "administrator", new Date("2026-10-11T13:00:00Z"));
  transport.handlers.getChatMember = () => ok({ status: "administrator" });
  service.setChat("-42", "reports", true);
  const project = route === "group" ? "project-a" : "unconfigured-project";
  if (route === "group") setReportTelegram(project, { chat: "reports", name: "Reports", topicId: 7 }, "operator");
  else {
    expect(reportTelegramChoice(project)).toBeNull();
    expect(effectiveReportTelegram(project)).toBeNull();
    transport.handlers.getChat = () => ok({ id: 41, type: "private" });
  }
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  cleanups.push(() => server.close());
  const paired = { ...destinationRelay(), api_base: `${server.origin}/v1` };
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const round = { ...telegramRound(`routed-${route}-${kind}`), project };
  if (kind === "seat") { round.taskId = null; saveTasks([]); insertSeatRound(round); }
  else saveTasks([{ ...telegramTask([round]), project }]);
  const saved = () => kind === "seat" ? findSeatRound(round.id)! : loadTasks()[0]!.prototypeReviews![0]!;
  transport.script("sendRichMessage", ok({ message_id: 10, date: 1791724800 }));
  expect((await postPrototypeReviewToTelegram(round))?.state).toBe("sent");
  const sent = transport.callsOf("sendRichMessage")[0]!.params;
  if (route === "group") expect(sent).toMatchObject({ chat_id: -42, message_thread_id: 7 });
  else {
    expect(sent.chat_id).toBe(41);
    expect(sent).not.toHaveProperty("message_thread_id");
    expect(store.chat("41")?.postAllowed).toBe(false);
  }
  expect(transport.callsOf("sendPoll")).toHaveLength(0);
  expect(saved().telegramPolls).toBeUndefined();
  const markdown = (transport.callsOf("sendRichMessage")[0]!.params.rich_message as { markdown: string }).markdown;
  expect(markdown).toContain("текстовий reply");
  const reply = `${prototypeReference(round)} 1b, 2a`;
  const request = requestSchema.parse({ ...sampleRequest, target_id: "first", request_id: `routed-answer-${route}-${kind}`,
    chat: { key: `${route}_fixture` }, answer: { max_chars: 4000, progress: "notes" }, input: { ...sampleRequest.input,
      requester: { key: "owner", is_owner: true, is_admin: false, is_anonymous_admin: false, can_restrict_members: false, can_delete_messages: false },
      // Assigned posting bots need not be the relay's own clone. The prompt
      // includes the round reference, so recording does not depend on self.
      conversation: [{ id: "form", author: { key: "posting-bot", name: "Posting bot", self: false }, sent_at: "2026-10-11T13:20:00Z", text: markdown, reply_to: null },
        { id: "answer", author: { key: "owner", name: "Owner", self: false }, sent_at: "2026-10-11T13:21:00Z", text: reply, reply_to: "form" }], respond_to: "answer" } });
  for (const threat of ["non-owner", "anonymous", "other-author"] as const) {
    const hostile = structuredClone(request);
    hostile.request_id = `hostile-${route}-${kind}-${threat}`;
    if (threat === "non-owner") hostile.input.requester!.is_owner = false;
    else if (threat === "anonymous") hostile.input.requester!.is_anonymous_admin = true;
    else hostile.input.conversation[1]!.author.key = "stranger";
    await runClaimedRequest(paired, hostile, undefined, { command: "/missing-fixture-agent" });
    expect(saved().decision).toBeUndefined();
  }
  completions.length = 0;
  const unclear = structuredClone(request);
  unclear.request_id = `unclear-routed-answer-${route}-${kind}`;
  unclear.input.conversation[1]!.text = `${prototypeReference(round)} b`;
  const hint = await runClaimedRequest(paired, unclear, undefined, { command: "/missing-fixture-agent" });
  expect(hint?.outcome).toBe("answered");
  const hintText = hint?.outcome === "answered" ? hint.answer.text : "";
  expect(hintText).toContain(prototypeReference(round));
  expect(hintText).toContain("Дайте reply на форму");
  expect(saved().decision).toBeUndefined();
  expect(await runClaimedRequest(paired, request, undefined, { command: "/missing-fixture-agent" }))
    .toMatchObject({ outcome: "answered", answer: { text: expect.stringContaining("✅ Записав рішення") } });
  expect(saved().decision).toMatchObject({ originalReply: reply, answers: [
    { questionId: "place", options: [1] }, { questionId: "scope", options: [0] }, { questionId: "timing", options: [], other: true },
  ] });
  const settled = structuredClone(saved().decision);
  await runClaimedRequest(paired, request, undefined, { command: "/missing-fixture-agent" });
  expect(saved().decision).toEqual(settled);
  expect(completions).toHaveLength(2);
});
