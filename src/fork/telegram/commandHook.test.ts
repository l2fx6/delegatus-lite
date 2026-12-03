import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { saveTasksFile } from "@/lib/tasks/store";
import { EMPTY_DENY_LIST } from "@/lib/bridge/publicSafe";
import { contextRequest } from "@/lib/externalRelay/request.fixture";
import { requestSchema } from "@/lib/externalRelay/protocol";
import { updateRelayStore, type PairedRelay, type RelayTargetSettings } from "@/lib/externalRelay/store";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { resetProjectSettingsForTests, setReportTelegram } from "@/lib/projects/settings";
import { TelegramBotService, productionTelegramBotDependencies } from "@/lib/telegram/bot/service";
import * as botService from "@/lib/telegram/bot/service";
import { TelegramBotStore } from "@/lib/telegram/bot/store";
import { FakeBotTransport, fakeBotToken, ok, refused } from "@/lib/telegram/bot/fakeTransport";
import { interceptBotUpdates, answerRelayCommand, createCommandTask, taskMessageKey, commandDestinations, commandBoard, commandBoardTasks, productionCommandRuntime, type CommandRuntime } from "./commandHook";
import type { BoardTask } from "@/lib/tasks/types";
import { taskText } from "./commands";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "telegram-command-tests-"));
const previousState = process.env.LLV_STATE_DIR;
const previousSwitch = process.env.LLV_TELEGRAM_COMMANDS;
let caseRoot: string;
beforeEach(async () => {
  caseRoot = await fs.mkdtemp(path.join(root, "case-")); process.env.LLV_STATE_DIR = path.join(caseRoot, "state");
  delete process.env.LLV_TELEGRAM_COMMANDS; resetProjectSettingsForTests();
  // TASKS_FILE is bound at import time; reset only this test process's isolated store.
  saveTasksFile({ tasks: [], recentCreates: [] });
});
afterEach(() => { resetProjectSettingsForTests(); });
afterAll(async () => {
  if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  if (previousSwitch === undefined) delete process.env.LLV_TELEGRAM_COMMANDS; else process.env.LLV_TELEGRAM_COMMANDS = previousSwitch;
  await fs.rm(root, { recursive: true, force: true });
});

test("production destinations reuse report topic names, aliases, chat custody and log-only refusal", () => {
  const project = "repo-" + "a".repeat(32);
  persistProjectAliases([{ source: "fixture-layout", target: project, displayName: "Delegatus-own" }]);
  setReportTelegram(project, { chat: "fixture-reports", name: "Reports" }, "operator", "2026-11-07T12:00:00Z");
  const rows = commandDestinations(chat => chat === "fixture-reports" ? "-1000000000101" : null);
  expect(rows).toEqual([{ project, projectName: "Delegatus-own", chat: "-1000000000101", topicId: 2 }]);
  expect(commandDestinations(() => null)).toEqual([]);
  setReportTelegram(project, null, "operator", "2026-11-07T12:00:00Z");
  expect(commandDestinations(() => "-1000000000101")).toEqual([]);
});

const target: RelayTargetSettings = { id: "target_1", name: "Fixture", answered_by: "install", fallback: "none", enabled: true,
  engine: "codex", model: "fixture", effort: null, project: null, ownerTier: true, concurrency: 1, hardCapMinutes: 1 };
const relay: PairedRelay = { id: "fixture-relay", origin: "https://fixture.invalid", api_base: "https://fixture.invalid/v1", name: "Fixture", description: "", credential: "fixture credential",
  owner: { namespace: "telegram", id: "700000505", display_name: "Fixture owner", handle: null }, paused: false, pairedAt: "2026-11-07T12:00:00Z",
  limits: { max_response_bytes: 16000, max_wait_s: 5, max_answer_chars: 4000 }, targets: [target] };
function relayRequest(text = "/tasks") {
  return requestSchema.parse({ ...contextRequest, answer: { max_chars: 4000, progress: "none" },
    owner_delivery: { chat_id: -1000000000101, reply_to_message_id: 20, message_thread_id: 2 }, input: { ...contextRequest.input,
      requester: { ...contextRequest.input.requester, is_owner: true }, conversation: [{ ...contextRequest.input.conversation[0], text }] } });
}
const productionReact = productionCommandRuntime.react;
function runtime(): CommandRuntime {
  return { destinations: () => [{ project: "fixture", projectName: "Delegatus-own", chat: "-1000000000101", topicId: 2 }],
    board: async () => ({ tasks: [{ id: "a", text: "Implement commands", status: "inbox" }], runningLanes: 1, waitingDecisions: 0, agents: 2 }),
    createTask: createCommandTask, deny: () => EMPTY_DENY_LIST, locale: () => "en", screenshot: async () => false, react: productionReact };
}
test.each(["/tasks", "/status", "/board", "/help", "/task Fix delivery"])("paired relay %s answers without an agent", async command => {
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  const answer = await answerRelayCommand(relay, target, relayRequest(command), runtime());
  expect(answer?.action).toBe("reply"); expect(answer?.reply_to).toBe("m1"); expect(answer!.text.length).toBeLessThan(2401);
});
test.each(["member", "anonymous", "other-author", "assistant", "no-delivery", "bad-delivery", "other-topic", "other-chat", "disabled-tier", "paused", "revoked", "unmapped", "other-bot"])("paired relay ignores %s without reading the board", async threat => {
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  const request = relayRequest(), ports = runtime();
  let selected = target, reads = 0;
  ports.board = async () => { reads++; throw new Error("unexpected read"); };
  if (threat === "member") request.input.requester!.is_owner = false;
  if (threat === "anonymous") request.input.requester!.is_anonymous_admin = true;
  if (threat === "other-author") request.input.conversation[0]!.author.key = "other";
  if (threat === "assistant") request.input.conversation[0]!.author.self = true;
  if (threat === "no-delivery") delete request.owner_delivery;
  if (threat === "bad-delivery") request.owner_delivery!.message_thread_id = 0;
  if (threat === "other-topic") request.owner_delivery!.message_thread_id = 4;
  if (threat === "other-chat") request.owner_delivery!.chat_id = -1000000000202;
  if (threat === "disabled-tier") selected = { ...target, ownerTier: false };
  if (threat === "paused") updateRelayStore(s => ({ ...s, relays: [{ ...relay, paused: true }] }));
  if (threat === "revoked") updateRelayStore(s => ({ ...s, relays: [] }));
  if (threat === "unmapped") ports.destinations = () => [];
  if (threat === "other-bot") request.input.conversation[0]!.text = "/tasks@other_fixture_bot";
  expect(await answerRelayCommand(relay, selected, request, ports)).toEqual({ action: "ignore", text: "", reply_to: null });
  expect(reads).toBe(0);
});
test.each(["read", "capture"])("relay revocation during %s prevents output", async phase => {
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  const ports = runtime();
  if (phase === "read") {
    const read = ports.board; ports.board = async project => { const data = await read(project); updateRelayStore(s => ({ ...s, relays: [] })); return data; };
  } else ports.screenshot = async () => { updateRelayStore(s => ({ ...s, relays: [] })); return false; };
  expect(await answerRelayCommand(relay, target, relayRequest("/board"), ports)).toEqual({ action: "ignore", text: "", reply_to: null });
});
test("disabled module and ordinary relay messages retain existing handling", async () => {
  expect(await answerRelayCommand(relay, target, relayRequest("Please proceed"), runtime())).toBeNull();
  process.env.LLV_TELEGRAM_COMMANDS = "0";
  expect(await answerRelayCommand(relay, target, relayRequest(), runtime())).toBeNull();
});

async function fixture(directory: string, text = "/tasks", mode = "", release?: string) {
  for (const name of ["home", "config", "tmp", "state"]) await fs.mkdir(path.join(directory, name), { recursive: true });
  const child = Bun.spawn([process.execPath, release ? path.join(release, "commands.fixture.mjs") : path.join(import.meta.dir, "commands.fixture.ts")], {
    cwd: release ?? path.resolve(import.meta.dir, "../../.."), stdout: "pipe", stderr: "pipe", env: { ...process.env,
      HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), TMPDIR: path.join(directory, "tmp"), LLV_STATE_DIR: path.join(directory, "state"), LLV_STATE_OWNER: "",
      LLV_TELEGRAM_COMMANDS: mode === "disabled" ? "0" : "1", COMMAND_FIXTURE_ROOT: directory, COMMAND_FIXTURE_TEXT: text, COMMAND_FIXTURE_MODE: mode },
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, stderr).toBe(0);
  return JSON.parse(stdout.trim().split("\n").at(-1)!) as { hook: boolean; deliveries: number; pending: number; reportReplies?: string; selectionChecks?: number; refusal?: string; mediaCalls?: number; screenshotBots?: (string | null)[]; sendsBeforeScreenshot?: number | null; tasks: Array<{ id: string; project: string; text: string; details?: string; priority?: string; status: string; note?: string }>; replies: Array<{ text: string; message_thread_id: number; parse_mode?: string; chat_id: number }> };
}
for (const command of ["/tasks", "/status", "/board", "/help", "/task Fix delivery"]) {
  test.each(["solo-paired", "solo-empty-team", "team-owner"])(`${command} uses the production owner resolver for %s`, async mode => {
    const result = await fixture(caseRoot, command, mode);
    expect(result).toMatchObject({ hook: true, deliveries: 0, pending: 0, reportReplies: "receiving_unavailable" });
    expect(result.replies).toHaveLength(1);
    expect(result.replies[0]).toMatchObject({ chat_id: -1000000000101, message_thread_id: 2 });
  });
  test.each(["solo-unpaired", "solo-username-only", "solo-other-member", "team-relay-sender", "team-unlinked", "team-revoked"])(`${command} consumes unauthorized %s messages`, async mode => {
    const result = await fixture(caseRoot, command, mode);
    expect(result).toMatchObject({ hook: true, deliveries: 0, pending: 0 });
    expect(result.replies).toHaveLength(0); expect(result.tasks).toEqual([]);
    expect(result.reportReplies).toBe(["solo-other-member", "team-relay-sender"].includes(mode) ? "receiving_unavailable" : "operator_unlinked");
  });
}
test.each(["solo-revoke-read", "solo-revoke-select", "solo-replace-select"])("production pairing change during %s prevents output", async mode => {
  const result = await fixture(caseRoot, "/board", mode);
  expect(result).toMatchObject({ deliveries: 0, pending: 0 });
  expect(result.replies).toHaveLength(0);
  expect(result.screenshotBots).toEqual([]);
});
test("a pairing change during the capture comes after the text: the text stands and the capture runs no further", async () => {
  const result = await fixture(caseRoot, "/board", "solo-revoke-capture");
  expect(result).toMatchObject({ deliveries: 0, pending: 0 });
  expect(result.replies).toHaveLength(1);
  expect(result.screenshotBots).toHaveLength(1);
});
test("/board posts one HTML text, then asks for the photo through the bot that posted the text", async () => {
  const result = await fixture(caseRoot, "/board");
  expect(result.replies).toHaveLength(1);
  expect(result.replies[0]).toMatchObject({ parse_mode: "HTML", chat_id: -1000000000101, message_thread_id: 2 });
  expect((result.replies[0] as unknown as { text: string }).text).toStartWith("<b>Delegatus-own</b> · open tasks: 1");
  expect(result.sendsBeforeScreenshot).toBeGreaterThan(0);
  expect(result.screenshotBots).toEqual(["fixture_bot"]);
});
test("the photo is skipped before any capture when the posting bot is not the configured report bot", async () => {
  const previous = process.env.LLV_TELEGRAM_REPORT_BOT;
  process.env.LLV_TELEGRAM_REPORT_BOT = "configured_bot";
  let media = 0;
  try {
    const sent = await productionCommandRuntime.screenshot({ project: "fixture", projectName: "Delegatus-own", chat: "-1000000000101", topicId: 2 },
      ["Implement commands"], "fixture-key", 20, () => true, { sendMedia: async () => { media++; throw new Error("must not send"); } }, "posting_bot");
    expect(sent).toBe(false);
    expect(media).toBe(0);
  } finally {
    if (previous === undefined) delete process.env.LLV_TELEGRAM_REPORT_BOT; else process.env.LLV_TELEGRAM_REPORT_BOT = previous;
  }
});
test.each(["/tasks", "/status", "/board", "/help", "/help@Fixture_bot", "/help invalid"])("real poller consumes %s before report-reply admission", async command => {
  const result = await fixture(caseRoot, command);
  expect(result.hook).toBe(true); expect(result.deliveries).toBe(0); expect(result.pending).toBe(0); expect(result.replies).toHaveLength(1);
  expect(result.replies[0]).toMatchObject({ chat_id: -1000000000101, message_thread_id: 2 });
  // The board answers are HTML; the other answers stay plain text.
  if (command === "/tasks" || command === "/board") expect(result.replies[0]!.parse_mode).toBe("HTML");
  else expect(result.replies[0]!.parse_mode).toBeUndefined();
});
test.each(["other-member", "forward", "other-topic", "other-chat", "revoke-read"])("real poller consumes %s silently", async mode => {
  const result = await fixture(caseRoot, "/tasks", mode);
  expect(result.deliveries).toBe(0); expect(result.pending).toBe(0); expect(result.replies).toHaveLength(0);
});
for (const command of ["/tasks", "/status", "/board", "/help", "/task Fix delivery"]) {
  test.each(["owner", "disabled", "project", "chat", "topic", "posting", "unchanged"])(`${command} rechecks %s authority after bot selection`, async change => {
    const result = await fixture(caseRoot, command, `select-${change}`);
    expect(result.hook).toBe(true); expect(result.selectionChecks).toBeGreaterThan(0);
    expect(result.deliveries).toBe(0); expect(result.pending).toBe(0);
    expect(result.replies).toHaveLength(change === "unchanged" ? 1 : 0);
    if (change === "unchanged") expect(result.replies[0]).toMatchObject({ chat_id: -1000000000101, message_thread_id: 2 });
  });
}
test.each(["read-failure", "capture-failure", "send-failure"])("real poller %s never falls through to seat delivery", async mode => {
  const result = await fixture(caseRoot, "/board", mode);
  expect(result.deliveries).toBe(0); expect(result.pending).toBe(0); expect(result.replies).toHaveLength(1);
  expect(result.replies[0]!.text).not.toContain("private diagnostic");
});
test("real process restart preserves the text receipt and suppresses duplicate replies", async () => {
  expect((await fixture(caseRoot)).replies).toHaveLength(1);
  expect((await fixture(caseRoot)).replies).toHaveLength(0);
});
test("media authority is checked again after asynchronous store preparation", async () => {
  expect(await fixture(caseRoot, "/board", "media-revoke")).toMatchObject({ refusal: "authority changed", mediaCalls: 0 });
});
test("ordinary replies and disabled commands keep the existing report reply path", async () => {
  expect((await fixture(caseRoot, "Please proceed")).deliveries).toBe(1);
  const disabled = await fs.mkdtemp(path.join(root, "disabled-"));
  const result = await fixture(disabled, "/tasks", "disabled");
  expect(result.hook).toBe(false); expect(result.deliveries).toBe(1); expect(result.replies).toHaveLength(0);
});
test("source-free artifact works and its removal preserves ordinary bot handling", async () => {
  const repo = path.resolve(import.meta.dir, "../../..");
  const release = await fs.mkdtemp(path.join(root, "release-"));
  for (const [entry, naming, outdir] of [["src/fork/telegram/commandHook.ts", "commands.mjs", "dist/telegram"], ["src/fork/telegram/commands.fixture.ts", "commands.fixture.mjs", "."]]) {
    const build = await Bun.build({ entrypoints: [path.join(repo, entry!)], outdir: path.join(release, outdir!), naming, target: "node", format: "esm", packages: "external" });
    expect(build.success, build.logs.map(String).join("\n")).toBe(true);
  }
  await fs.symlink(path.join(repo, "node_modules"), path.join(release, "node_modules"));
  expect((await fixture(caseRoot, "/tasks", "", release)).replies).toHaveLength(1);
  const taskCase = await fs.mkdtemp(path.join(root, "release-task-"));
  expect((await fixture(taskCase, "/task Fix delivery", "", release)).tasks).toMatchObject([{ text: "Fix delivery", status: "inbox" }]);
  await fs.rm(path.join(release, "dist/telegram/commands.mjs"));
  const absent = await fs.mkdtemp(path.join(root, "absent-"));
  const result = await fixture(absent, "/tasks", "", release);
  expect(result.hook).toBe(false); expect(result.deliveries).toBe(1);
});

test("board reader keeps task and lane records scoped to the requested project", async () => {
  const { saveTasks } = await import("@/lib/tasks/store");
  const { buildPipeline, savePipelines } = await import("@/lib/pipelines/store");
  const at = "2026-11-07T12:00:00Z";
  saveTasks(["fixture", "other"].map((project, n) => ({ id: `fixture-task-${n}`, project, text: "Implement commands", status: "inbox" as const,
    placement: "unplaced" as const, assignments: [], createdAt: at, updatedAt: at })));
  savePipelines(["running", "needs_decision", "needs_review", "completed"].flatMap((state, n) => ["fixture", "other"].map(project => {
    const lane = buildPipeline({ id: `fixture-lane-${project}-${n}`, task: "Implement commands", project, repoDir: "fixture-repo", stages: [
      { id: "build", kind: "run", prompt: "Implement commands", next: null,
        effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } },
    ], srcPath: null, srcConversationId: null, now: at, state: "draft" });
    lane.state = state as typeof lane.state;
    if (state === "completed") lane.cursor = null;
    return lane;
  })));
  const snapshot = await commandBoard("fixture");
  expect(snapshot.tasks.map(t => t.id)).toEqual(["fixture-task-0"]); expect(snapshot.runningLanes).toBe(1); expect(snapshot.waitingDecisions).toBe(2);
  expect(snapshot.tasks[0]!.key).toMatch(/^FXT-[1-9]\d*$/);
});

test("board rows drop the seat's own task and mark tasks waiting on the operator", () => {
  const at = "2026-11-07T12:00:00Z";
  const task = (id: string, extra: Partial<BoardTask> = {}): BoardTask => ({ id, project: "fixture", text: `Task ${id}`, status: "assigned",
    placement: "unplaced", assignments: [], createdAt: at, updatedAt: at, ...extra });
  const tasks = [
    task("seat", { text: "orchestrator · You are this project's orchestrator", assignments: [{ path: "/sessions/seat.jsonl", panePid: null, state: "delivered", error: null, at, conversationId: "seat-conversation" }] }),
    task("held", { key: "DLG-2", hold: { kind: "operator", note: "Waits for the operator", since: at, by: "agent" } }),
    task("other-hold", { hold: { kind: "pr", note: "Waits for a PR", since: at, by: "agent" } }),
    task("decision", { status: "inbox" }),
    task("running", { key: "DLG-5", progress: { value: 80, setAt: at, by: { kind: "operator" } } as BoardTask["progress"], priority: "high" }),
  ];
  const lanes = [{ state: "needs_decision" as const, taskIds: ["decision"] }, { state: "running" as const, taskIds: ["running"] }];
  const rows = commandBoardTasks(tasks, lanes, "fixture", [{ project: "fixture", conversationId: "seat-conversation", path: null }, { project: "other", conversationId: "x", path: null }]);
  expect(rows).toEqual([
    { id: "held", text: "Task held", status: "assigned", key: "DLG-2", waiting: true },
    { id: "other-hold", text: "Task other-hold", status: "assigned" },
    { id: "decision", text: "Task decision", status: "inbox", waiting: true },
    { id: "running", text: "Task running", status: "assigned", key: "DLG-5", progress: 80, priority: "high" },
  ]);
  // Without an active seat or a readable seat record the task is an ordinary row.
  expect(commandBoardTasks(tasks, [], "fixture", []).map(row => row.id)).toContain("seat");
});

const MANDATE = "orchestrator · You are this project's orchestrator in Delegatus — the agent that runs the board and keeps the notes";
function seatBoardTask(id: string, conversationId: string, extra: Partial<BoardTask> = {}): BoardTask {
  const at = "2026-11-07T12:00:00Z";
  return { id, project: "fixture", text: MANDATE, status: "assigned", placement: "unplaced", createdAt: at, updatedAt: at,
    assignments: [{ path: null, panePid: null, state: "delivered", error: null, at, conversationId }], ...extra };
}
const ordinary = (id: string): BoardTask => ({ ...seatBoardTask(id, "worker"), text: `Task ${id}` });
const refs = (extra: { previous?: string[]; deputies?: string[]; current?: string[] } = {}) => ({
  conversationIds: extra.current ?? [], paths: [],
  previous: { conversationIds: extra.previous ?? [], paths: [] },
  ...(extra.deputies ? { deputies: { conversationIds: extra.deputies, paths: [] } } : {}),
});

test("board rows leave out tasks held only by a revoked, superseded, pending or deputy seat conversation", () => {
  const pending = { origin: { kind: "conversation" as const, key: "seat", refinement: "pending" as const } };
  const tasks = [seatBoardTask("revoked", "old-seat"), seatBoardTask("deputy", "deputy-1"), seatBoardTask("current", "live-seat"),
    seatBoardTask("mixed", "old-seat", { ...pending, assignments: [...seatBoardTask("m", "old-seat").assignments, ...ordinary("w").assignments] }),
    seatBoardTask("in-lane", "old-seat", pending), ordinary("plain")];
  const seatRefs = refs({ current: ["live-seat"], previous: ["old-seat"], deputies: ["deputy-1"] });
  const rows = commandBoardTasks(tasks, [{ state: "running", taskIds: ["in-lane"] }], "fixture", [], seatRefs);
  expect(rows.map(row => row.id)).toEqual(["mixed", "in-lane", "plain"]);
  const text = taskText({ tasks: rows, runningLanes: 0, waitingDecisions: 0, agents: null }, "Fixture", "en", EMPTY_DENY_LIST, { html: true });
  expect(text).not.toContain("You are this project");
  expect(rows.map(row => row.text)).toEqual(["Orchestrator", "Orchestrator", "Task plain"]);
});

test("an unreadable seat record shows a mandate placeholder as Orchestrator and keeps refined titles", () => {
  const origin = (refinement: "pending" | "titled") => ({ kind: "conversation" as const, key: "seat", refinement });
  const tasks = [seatBoardTask("pending", "gone", { origin: origin("pending") }),
    seatBoardTask("titled", "gone", { text: "Keep the notes", origin: origin("titled") }), ordinary("plain")];
  const rows = commandBoardTasks(tasks, [], "fixture", [], null);
  expect(rows.map(row => row.text)).toEqual(["Orchestrator", "Keep the notes", "Task plain"]);
  const text = taskText({ tasks: rows, runningLanes: 0, waitingDecisions: 0, agents: null }, "Fixture", "en", EMPTY_DENY_LIST, { html: true });
  expect(text).not.toContain("You are this project");
});

test.each([false, true])("the real relay runner consumes commands before account selection and owner launch (lease worker: %s)", async leaseWorker => {
  const { startTestRelay } = await import("@/lib/externalRelay/testRelay");
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { accountManager } = await import("@/lib/accounts/manager");
  const { spyOn } = await import("bun:test");
  const original = { ...productionCommandRuntime };
  Object.assign(productionCommandRuntime, runtime());
  const calls: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) { calls.push(body); return { body: { accepted: true } }; }
    return { body: {} };
  });
  const select = spyOn(accountManager, "resolveHeadlessSpawn").mockImplementation(() => { throw new Error("command must not select an account"); });
  const clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-07T12:00:00Z"));
  const cwd = process.cwd(); process.chdir(path.resolve(import.meta.dir, "../../.."));
  try {
    const paired = { ...relay, origin: server.origin, api_base: `${server.origin}/v1` };
    updateRelayStore(s => ({ ...s, relays: [paired] }));
    const request = relayRequest("/tasks"); request.claimed_at = "2026-11-07T12:00:00Z";
    const result = await runClaimedRequest(paired, request, undefined, { leaseWorker });
    expect(result?.outcome).toBe("answered");
    expect(result && "answer" in result ? result.answer.text : "").toContain("Implement commands");
    expect(select).not.toHaveBeenCalled(); expect(calls).toHaveLength(1);
  } finally { process.chdir(cwd); clock.mockRestore(); select.mockRestore(); Object.assign(productionCommandRuntime, original); await server.close(); }
});


test.each(["", "solo-paired", "team-owner", "task-reply"])("real poller creates an Inbox task for %s", async mode => {
  const result = await fixture(caseRoot, "/task !high Fix delivery\nKeep receipts", mode);
  expect(result).toMatchObject({ deliveries: 0, pending: 0 });
  expect(result.tasks).toEqual([{ id: taskMessageKey("-1000000000101", 20), project: "fixture", text: "Fix delivery",
    details: mode === "task-reply" ? "Keep receipts\n\nQuoted context" : "Keep receipts", priority: "high", status: "inbox", note: "Created from Telegram" }]);
  expect(result.replies[0]!.text).toBe("Created in Inbox: Fix delivery");
});
test.each(["other-member", "forward", "other-topic", "other-chat"])("real poller refuses task creation for %s", async mode => {
  const result = await fixture(caseRoot, "/task Fix delivery", mode);
  expect(result).toMatchObject({ deliveries: 0, pending: 0, tasks: [], replies: [] });
});
test("a title over the limit is consumed with the length and the overflow", async () => {
  const result = await fixture(caseRoot, "/task " + "x".repeat(211));
  expect(result).toMatchObject({ deliveries: 0, pending: 0, tasks: [] });
  expect(result.replies[0]!.text).toStartWith("Title is too long: 211 characters, the limit is 200 (11 over)");
});
test.each(["/task", "/task !high", "/task a\u0007" + "x".repeat(210)])("invalid task input is consumed with usage", async text => {
  const result = await fixture(caseRoot, text);
  expect(result).toMatchObject({ deliveries: 0, pending: 0, tasks: [] });
  expect(result.replies[0]!.text).toStartWith("Usage: /task");
});
test("real process restart preserves the created task and suppresses duplicate confirmation", async () => {
  const first = await fixture(caseRoot, "/task Fix delivery");
  const second = await fixture(caseRoot, "/task Fix delivery");
  expect(first.tasks).toHaveLength(1);
  expect(second.tasks).toEqual(first.tasks);
  expect(first.replies).toHaveLength(1); expect(second.replies).toHaveLength(0);
});
test("a failed confirmation and real process restart do not create another task", async () => {
  const first = await fixture(caseRoot, "/task Fix delivery", "send-failure");
  const second = await fixture(caseRoot, "/task Fix delivery");
  expect(first.tasks).toHaveLength(1); expect(second.tasks).toEqual(first.tasks);
  expect(second.deliveries).toBe(0);
});
test("relay creates using reply context and deduplicates across request ids and bot intake", async () => {
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  const request = relayRequest("/task !high Fix delivery\nKeep receipts");
  request.input.conversation[0]!.reply_to = "context-message";
  request.input.conversation.push({ ...request.input.conversation[0]!, id: "context-message", text: "Quoted context", reply_to: null });
  const first = await answerRelayCommand(relay, target, request, runtime());
  expect(first).toEqual({ action: "reply", text: "Created in Inbox: Fix delivery", reply_to: "m1" });
  const { loadTasksForList } = await import("@/lib/tasks/store");
  expect(loadTasksForList()).toMatchObject([{ project: "fixture", text: "Fix delivery", status: "inbox", priority: "high",
    details: "Keep receipts\n\nQuoted context", note: { text: "Created from Telegram" } }]);
  const id = loadTasksForList()[0]!.id;
  request.request_id = "different-request";
  expect(await answerRelayCommand(relay, target, request, runtime())).toEqual(first);
  await createCommandTask({ project: "fixture", projectName: "Fixture", chat: "-1000000000101", topicId: 2 },
    { title: "Fix delivery", description: "" }, taskMessageKey("-1000000000101", 20), () => true);
  expect(loadTasksForList().map(t => t.id)).toEqual([id]);
});
test.each(["member", "anonymous", "other-author", "assistant", "no-delivery", "bad-delivery", "other-topic", "other-chat", "disabled-tier", "paused", "revoked", "unmapped", "other-bot"])("relay task creation refuses %s", async threat => {
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  const request = relayRequest("/task Fix delivery"), ports = runtime();
  let selected = target, writes = 0;
  ports.createTask = async () => { writes++; throw new Error("must not write"); };
  if (threat === "member") request.input.requester!.is_owner = false;
  if (threat === "anonymous") request.input.requester!.is_anonymous_admin = true;
  if (threat === "other-author") request.input.conversation[0]!.author.key = "other";
  if (threat === "assistant") request.input.conversation[0]!.author.self = true;
  if (threat === "no-delivery") delete request.owner_delivery;
  if (threat === "bad-delivery") request.owner_delivery!.message_thread_id = 0;
  if (threat === "other-topic") request.owner_delivery!.message_thread_id = 4;
  if (threat === "other-chat") request.owner_delivery!.chat_id = -1000000000202;
  if (threat === "disabled-tier") selected = { ...target, ownerTier: false };
  if (threat === "paused") updateRelayStore(s => ({ ...s, relays: [{ ...relay, paused: true }] }));
  if (threat === "revoked") updateRelayStore(s => ({ ...s, relays: [] }));
  if (threat === "unmapped") ports.destinations = () => [];
  if (threat === "other-bot") request.input.conversation[0]!.text = "/task@other_fixture_bot Fix delivery";
  expect(await answerRelayCommand(relay, selected, request, ports)).toEqual({ action: "ignore", text: "", reply_to: null });
  expect(writes).toBe(0);
});
test("stable task identity outlives receipt eviction, and different chats/messages remain distinct", async () => {
  const { loadTasksForList, mutateTasksFile } = await import("@/lib/tasks/store");
  const d = { project: "fixture", projectName: "Fixture", chat: "-1000000000101", topicId: 2 };
  const key = taskMessageKey(d.chat, 20);
  await Promise.all([createCommandTask(d, { title: "Fix delivery", description: "" }, key, () => true),
    createCommandTask(d, { title: "Fix delivery", description: "" }, key, () => true)]);
  mutateTasksFile(state => ({ state: { ...state, recentCreates: [] }, result: undefined }));
  await createCommandTask(d, { title: "Fix delivery", description: "" }, key, () => true);
  expect(loadTasksForList()).toHaveLength(1);
  expect(taskMessageKey(d.chat, 21)).not.toBe(key);
  expect(taskMessageKey("-1000000000202", 20)).not.toBe(key);
});
test("store creation refuses lost authority and store validation errors without writing", async () => {
  const { loadTasksForList } = await import("@/lib/tasks/store");
  const d = { project: "fixture", projectName: "Fixture", chat: "-1000000000101", topicId: 2 };
  await expect(createCommandTask(d, { title: "Fix delivery", description: "" }, "fixture-key", () => false)).rejects.toThrow("authority changed");
  await expect(createCommandTask(d, { title: "", description: "" }, "fixture-key", () => true)).rejects.toThrow("task text is required");
  expect(loadTasksForList()).toEqual([]);
});


test.each(["owner", "project", "chat", "topic", "disabled", "unchanged"])("relay task write rechecks %s after asynchronous selection", async change => {
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  const ports = runtime();
  const destinations = ports.destinations;
  ports.createTask = async (...args) => {
    await Promise.resolve();
    if (change === "owner") updateRelayStore(s => ({ ...s, relays: [] }));
    if (["project", "chat", "topic"].includes(change)) ports.destinations = resolve => destinations(resolve).map(d => ({ ...d,
      ...(change === "project" ? { project: "other" } : change === "chat" ? { chat: "-1000000000202" } : { topicId: 4 }) }));
    if (change === "disabled") process.env.LLV_TELEGRAM_COMMANDS = "0";
    return createCommandTask(...args);
  };
  const answer = await answerRelayCommand(relay, target, relayRequest("/task Fix delivery"), ports);
  const { loadTasksForList } = await import("@/lib/tasks/store");
  expect(loadTasksForList()).toHaveLength(change === "unchanged" ? 1 : 0);
  expect(answer?.action).toBe(change === "unchanged" ? "reply" : "ignore");
});
test("relay task creation failure stays a direct error reply and never falls through", async () => {
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  const ports = runtime(); ports.createTask = async () => { throw new Error("private diagnostic"); };
  expect(await answerRelayCommand(relay, target, relayRequest("/task Fix delivery"), ports))
    .toEqual({ action: "reply", text: "Project state is unavailable. Try again later.", reply_to: "m1" });
});
test("relay authority revoked after commit suppresses confirmation and retains exactly one task", async () => {
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  const ports = runtime(); ports.createTask = async (...args) => {
    const title = await createCommandTask(...args);
    updateRelayStore(s => ({ ...s, relays: [] }));
    return title;
  };
  expect(await answerRelayCommand(relay, target, relayRequest("/task Fix delivery"), ports)).toEqual({ action: "ignore", text: "", reply_to: null });
  const { loadTasksForList } = await import("@/lib/tasks/store");
  expect(loadTasksForList()).toHaveLength(1);
});

test.each(["owner", "project", "chat", "topic", "disabled", "unchanged"])("bot task write rechecks %s after asynchronous selection", async change => {
  const result = await fixture(caseRoot, "/task Fix delivery", `task-before-${change}`);
  expect(result).toMatchObject({ deliveries: 0, pending: 0 });
  expect(result.tasks).toHaveLength(change === "unchanged" ? 1 : 0);
  expect(result.replies).toHaveLength(change === "unchanged" ? 1 : 0);
});

/* ---- reaction instead of the /task confirmation --------------------------- */

const taskChat = { id: -1000000000101, type: "supergroup", is_forum: true, title: "Reports" };
async function reactionHarness() {
  const dir = await fs.mkdtemp(path.join(caseRoot, "bot-"));
  const store = new TelegramBotStore(path.join(dir, "bot.sqlite"));
  const transport = new FakeBotTransport();
  let token: string | null = null;
  const now = new Date("2026-11-07T12:00:00Z");
  const service = new TelegramBotService({ ...productionTelegramBotDependencies(), openStore: () => store, removeStoreFiles: () => {},
    transportFor: () => transport, now: () => now, saveToken: value => { token = value; }, removeToken: () => { token = null; },
    withStoredToken: consume => token ? consume(token, "42") : null, publishMessage: () => {}, reportReplies: undefined, clones: undefined,
    publicationTarget: () => null });
  transport.script("getMe", ok({ id: 42, is_bot: true, first_name: "Fixture", username: "fixture_bot" }));
  await service.connect(fakeBotToken());
  await service.stopPoller();
  store.applyUpdates([{ update_id: 1, message: { message_id: 1, date: now.getTime() / 1000, chat: taskChat, text: "hello" } }], now);
  service.setChat("-1000000000101", "fixture-reports", true);
  transport.handlers.sendMessage = () => ok({ message_id: 21, date: now.getTime() / 1000, chat: taskChat });
  transport.handlers.getChatMember = () => ok({ status: "administrator" });
  transport.handlers.getChat = () => ok({ available_reactions: [{ type: "custom_emoji", custom_emoji_id: "fixture-check" }] });
  transport.handlers.getCustomEmojiStickers = () => ok([{ type: "custom_emoji", custom_emoji_id: "fixture-check", emoji: "✅" }]);
  const update = (text: string, message_id = 20) => ({ update_id: 2, message: { message_id, date: now.getTime() / 1000, chat: taskChat, text,
    from: { id: 700000505, is_bot: false }, message_thread_id: 2, is_topic_message: true } });
  const ports = runtime();
  const poll = (text: string, message_id = 20) => interceptBotUpdates({ service, store, updates: [update(text, message_id)], botId: "42",
    operatorId: () => "700000505" }, ports);
  const texts = () => transport.callsOf("sendMessage").map(c => String(c.params.text));
  const reactions = () => transport.callsOf("setMessageReaction");
  return { service, store, transport, ports, poll, texts, reactions, close: async () => { await service.remove(); store.close(); } };
}

test("polling /task confirms with a reaction on the command and posts no text", async () => {
  const h = await reactionHarness();
  try {
    h.transport.handlers.setMessageReaction = () => ok(true);
    await h.poll("/task Fix delivery");
    expect(h.reactions().map(c => c.params)).toEqual([{ chat_id: -1000000000101, message_id: 20, reaction: [{ type: "custom_emoji", custom_emoji_id: "fixture-check" }] }]);
    expect(h.texts()).toEqual([]);
    expect(h.store.reaction("-1000000000101", 20)).toBe("fixture-check");
  } finally { await h.close(); }
});

test.each([["refused", () => refused(400, "REACTION_INVALID")], ["bot not allowed", () => refused(403, "Forbidden")]] as const)(
  "polling /task falls back to the text when the reaction fails (%s)", async (_name, result) => {
    const h = await reactionHarness();
    try {
      h.transport.handlers.setMessageReaction = result;
      await h.poll("/task Fix delivery");
      expect(h.reactions()).toHaveLength(1);
      expect(h.texts()).toEqual(["Created in Inbox: Fix delivery"]);
    } finally { await h.close(); }
  });

test("polling /task failures and content commands keep their text and set no reaction", async () => {
  const h = await reactionHarness();
  try {
    h.transport.handlers.setMessageReaction = () => ok(true);
    for (const [n, text] of ["/task", "/task " + "x".repeat(211), "/tasks", "/status", "/help"].entries()) await h.poll(text, 30 + n);
    expect(h.reactions()).toHaveLength(0);
    expect(h.texts()).toHaveLength(5);
  } finally { await h.close(); }
});

test.each(["polling", "relay"])("the same /task arriving through both intakes (%s first) is reacted to once", async first => {
  const h = await reactionHarness();
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(h.service);
  try {
    h.transport.handlers.setMessageReaction = () => ok(true);
    updateRelayStore(s => ({ ...s, relays: [relay] }));
    const viaRelay = () => answerRelayCommand(relay, target, relayRequest("/task Fix delivery"), runtime());
    if (first === "polling") await h.poll("/task Fix delivery");
    else expect(await viaRelay()).toEqual({ action: "ignore", text: "", reply_to: null });
    if (first === "polling") expect(await viaRelay()).toEqual({ action: "ignore", text: "", reply_to: null });
    else await h.poll("/task Fix delivery");
    await h.poll("/task Fix delivery");
    expect(h.reactions()).toHaveLength(1);
    expect(h.texts()).toEqual([]);
    const created = (await import("@/lib/tasks/store")).loadTasksForList().filter(t => t.text === "Fix delivery");
    expect(created).toHaveLength(1);
  } finally { factory.mockRestore(); await h.close(); }
});

test("relay /task answers with the text when the reaction cannot be set, and ignores a failed command", async () => {
  const h = await reactionHarness();
  const factory = spyOn(botService, "telegramBotService").mockReturnValue(h.service);
  try {
    updateRelayStore(s => ({ ...s, relays: [relay] }));
    h.transport.handlers.setMessageReaction = () => refused(400, "REACTION_INVALID");
    expect(await answerRelayCommand(relay, target, relayRequest("/task Fix delivery"), runtime())).toMatchObject({ action: "reply", text: "Created in Inbox: Fix delivery" });
    expect(await answerRelayCommand(relay, target, relayRequest("/task"), runtime())).toMatchObject({ action: "reply", text: expect.stringContaining("Usage: /task") });
    h.transport.handlers.setMessageReaction = () => ok(true);
    const before = h.reactions().length;
    expect(await answerRelayCommand(relay, target, relayRequest("/tasks"), runtime())).toMatchObject({ action: "reply" });
    expect(await answerRelayCommand(relay, target, relayRequest("/task " + "x".repeat(211)), runtime())).toMatchObject({ action: "reply" });
    expect(h.reactions()).toHaveLength(before);
  } finally { factory.mockRestore(); await h.close(); }
});

for (const intake of ["polling", "relay"] as const)
  for (const phase of ["getChatMember", "getChat", "getCustomEmojiStickers"])
    test(`${intake} /task suppresses reaction and fallback after destination changes during ${phase}`, async () => {
      const h = await reactionHarness();
      const factory = spyOn(botService, "telegramBotService").mockReturnValue(h.service);
      updateRelayStore(s => ({ ...s, relays: [relay] }));
      const previous = h.transport.handlers[phase]!;
      h.transport.handlers[phase] = async (params, options) => {
        const result = await previous(params, options);
        h.ports.destinations = () => [];
        return result;
      };
      try {
        h.transport.handlers.setMessageReaction = () => ok(true);
        if (intake === "polling") await h.poll("/task Fix delivery");
        else expect(await answerRelayCommand(relay, target, relayRequest("/task Fix delivery"), h.ports))
          .toEqual({ action: "ignore", text: "", reply_to: null });
        expect(h.reactions()).toHaveLength(0);
        expect(h.texts()).toEqual([]);
      } finally { factory.mockRestore(); await h.close(); }
    });
