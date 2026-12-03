import { afterEach, expect, spyOn, test } from "bun:test";
import { saveTasks, loadTasks } from "@/lib/tasks/store";
import { telegramRound, telegramTask } from "@/lib/prototypeReview/telegram.fixture";
import { postPrototypeReviewToTelegram } from "@/lib/prototypeReview/telegramPost";
import { telegramPostSignals } from "@/lib/prototypeReview/telegramPostSignals";
import { insertSeatRound, findSeatRound, clearSeatRoundsForTests } from "@/lib/prototypeReview/seatRounds";
import { resetPrototypeDeliveryWorkerForTests, sweepPrototypeDeliveries } from "@/lib/prototypeReview/deliveryWorker";
import { FakeBotTransport } from "./fakeTransport";
import * as bot from "./service";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function connected(key: string) {
  const transport = new FakeBotTransport();
  const service = new bot.TelegramBotService({ ...bot.productionTelegramBotDependencies(), transportFor: () => transport });
  const factory = spyOn(bot, "telegramBotService").mockReturnValue(service);
  cleanups.push(() => factory.mockRestore());
  const round = telegramRound(key);
  saveTasks([telegramTask([round])]);
  return { round, service, transport };
}
const saved = () => loadTasks()[0]!.prototypeReviews![0]!;

test.each([["task", "open"], ["task", "completed"], ["seat", "open"], ["seat", "completed"]] as const)("upgrade sweep preserves historical %s forms (%s) without poll-failure alerts", async (kind, status) => {
  const { round, service, transport } = await connected(`historical-${kind}-${status}`);
  await resetPrototypeDeliveryWorkerForTests();
  cleanups.push(resetPrototypeDeliveryWorkerForTests);
  cleanups.push(clearSeatRoundsForTests);
  round.taskId = kind === "seat" ? null : round.taskId;
  round.telegramPost = { key: round.id, state: "sent", at: round.createdAt };
  if (status === "completed") round.decision = { chosen: [], comment: "Recorded answer", at: round.createdAt,
    delivery: { state: "sent", clientMessageId: "historical-decision", conversationId: null, text: "Recorded answer" } };
  if (kind === "seat") { saveTasks([]); insertSeatRound(round); }
  else saveTasks([telegramTask([round])]);
  const read = () => kind === "seat" ? findSeatRound(round.id)! : saved();
  const before = JSON.stringify(read());
  for (let attempt = 0; attempt < 2; attempt++) {
    await sweepPrototypeDeliveries(undefined, { force: true, rescan: true });
    expect(JSON.stringify(read())).toBe(before);
    expect(telegramPostSignals(round.project, kind === "seat" ? [] : loadTasks(), kind === "seat" ? [read()] : [])).toEqual([]);
  }
  await service.waitForReviewPolls();
  expect(transport.callsOf("sendPoll")).toHaveLength(0);
  expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
});

test.each(["task", "seat"])("restart sweep reconciles %s polls independently of a sent form without sending duplicates", async kind => {
  const { round, service, transport } = await connected(`restart-${kind}`);
  await resetPrototypeDeliveryWorkerForTests();
  cleanups.push(resetPrototypeDeliveryWorkerForTests);
  cleanups.push(clearSeatRoundsForTests);
  round.taskId = kind === "seat" ? null : round.taskId;
  round.telegramPost = { key: round.id, state: "sent", at: round.createdAt };
  round.telegramPolls = { key: round.id, questions: [
    { questionId: "place", state: "sent", messageId: 11 }, { questionId: "scope", state: "pending" },
  ] };
  if (kind === "seat") { saveTasks([]); insertSeatRound(round); }
  else saveTasks([telegramTask([round])]);
  const read = () => kind === "seat" ? findSeatRound(round.id)! : saved();
  await sweepPrototypeDeliveries(undefined, { force: true, rescan: true });
  await postPrototypeReviewToTelegram(round);
  await service.waitForReviewPolls();
  expect(read().telegramPost).toEqual(round.telegramPost);
  expect(read().telegramPolls?.questions).toEqual([
    { questionId: "place", state: "sent", messageId: 11 },
    { questionId: "scope", state: "uncertain", reason: "interrupted" },
    { questionId: "timing", state: "failed", reason: "interrupted_before_send" },
  ]);
  expect(telegramPostSignals(round.project, kind === "seat" ? [] : loadTasks(), kind === "seat" ? [read()] : []))
    .toMatchObject([{ id: expect.stringContaining("prototype-telegram-polls:"), label: expect.stringContaining("interrupted") }]);
  const settled = JSON.stringify(read());
  await sweepPrototypeDeliveries(undefined, { force: true, rescan: true });
  expect(JSON.stringify(read())).toBe(settled);
  expect(transport.callsOf("sendPoll")).toHaveLength(0);
  expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
});

test("recovery accounts for jobs lost before the first claim in batches of sixteen", async () => {
  const { service, transport } = await connected("lost-jobs");
  await resetPrototypeDeliveryWorkerForTests();
  cleanups.push(resetPrototypeDeliveryWorkerForTests);
  const rounds = Array.from({ length: 17 }, (_, i) => {
    const round = telegramRound(`lost-job-${i}`);
    round.telegramPost = { key: round.id, state: "sent", at: round.createdAt };
    round.telegramPolls = { key: round.id, questions: [] };
    return round;
  });
  saveTasks([telegramTask(rounds)]);
  await sweepPrototypeDeliveries(undefined, { force: true, rescan: true });
  const first = loadTasks()[0]!.prototypeReviews!;
  expect(first.filter(round => round.telegramPolls?.questions.length === 3)).toHaveLength(16);
  expect(first.filter(round => round.telegramPolls?.questions.length === 0)).toHaveLength(1);
  expect(first[0]!.telegramPolls?.questions.map(q => q.reason)).toEqual(Array(3).fill("interrupted_before_send"));
  await sweepPrototypeDeliveries(undefined, { force: true, rescan: true });
  expect(loadTasks()[0]!.prototypeReviews!.every(round => round.telegramPolls?.questions.length === 3)).toBe(true);
  await service.waitForReviewPolls();
  expect(transport.callsOf("sendPoll")).toHaveLength(0);
});
