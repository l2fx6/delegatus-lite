import { expect, test } from "bun:test";
import { EMPTY_DENY_LIST } from "@/lib/bridge/publicSafe";
import type { TgUpdate } from "@/lib/telegram/bot/store";
import { answerCommand, mappedProject, parseCommand, parseTask, safeTitle, taskText, verifiedCommandOwner, type CommandBoard, type CommandPorts } from "./commands";

const destination = { project: "fixture", projectName: "Delegatus-own", chat: "-1000000000101", topicId: 2 };
const board: CommandBoard = { tasks: [{ id: "b", text: "Verify delivery", status: "blocked" }, { id: "a", text: "Implement commands", status: "inbox" },
  { id: "c", text: "Finished", status: "done" }], runningLanes: 2, waitingDecisions: 1, agents: 3 };
function update(): TgUpdate { return { update_id: 1, message: { message_id: 20, date: 1794052800, text: "/tasks", from: { id: 700000505, is_bot: false },
  chat: { id: -1000000000101, type: "supergroup" }, message_thread_id: 2, is_topic_message: true } }; }

test.each(["tasks", "status", "board", "help"])("parses /%s with whitespace, case, bot suffix and arguments", command => {
  expect(parseCommand(`  /${command.toUpperCase()}@Fixture_bot \n`)).toEqual({ command, bot: "fixture_bot", arguments: false });
  expect(parseCommand(`/${command} private data`)).toEqual({ command, arguments: true });
});
test.each(["/task-extra", "/tasks-extra", "/tasks@", "/tasks/foo", "Run /tasks", "//tasks", "/decide", "", undefined])("does not reinterpret %j", value => {
  expect(parseCommand(value)).toBeNull();
});
test("mapping requires both chat and topic and refuses conflicting projects", () => {
  expect(mappedProject([destination], destination.chat, 2)).toEqual(destination);
  expect(mappedProject([destination], "-1000000000202", 2)).toBeNull();
  expect(mappedProject([destination], destination.chat, 4)).toBeNull();
  expect(mappedProject([destination], destination.chat, undefined)).toBeNull();
  expect(mappedProject([destination, { ...destination, project: "other" }], destination.chat, 2)).toBeNull();
  expect(mappedProject([destination, destination], destination.chat, 2)).toEqual(destination);
});

const attacks: Array<[string, (u: TgUpdate) => void]> = [
  ["other member", u => { u.message!.from!.id++; }],
  ["bot", u => { u.message!.from!.is_bot = true; }],
  ["missing bot flag", u => { delete u.message!.from!.is_bot; }],
  ["anonymous admin", u => { u.message!.sender_chat = u.message!.chat; }],
  ["forward origin", u => { u.message!.forward_origin = {}; }],
  ["legacy forward", u => { u.message!.forward_from = {}; }],
  ["automatic forward", u => { u.message!.is_automatic_forward = true; }],
  ["edited envelope", u => { u.edited_message = u.message; }],
  ["edited channel envelope", u => { u.edited_channel_post = u.message; }],
  ["edited message", u => { u.message!.edit_date = 1794052801; }],
  ["missing sender", u => { delete u.message!.from; }],
  ["unsafe sender", u => { u.message!.from!.id = Number.MAX_SAFE_INTEGER + 1; }],
  ["zero sender", u => { u.message!.from!.id = 0; }],
  ["no message", u => { delete u.message; }],
  ["private chat", u => { u.message!.chat.type = "private"; }],
  ["unsafe chat", u => { u.message!.chat.id = Number.MIN_SAFE_INTEGER - 1; }],
  ["positive chat", u => { u.message!.chat.id = 1; }],
  ["no topic marker", u => { delete u.message!.is_topic_message; }],
  ["no topic", u => { delete u.message!.message_thread_id; }],
  ["zero topic", u => { u.message!.message_thread_id = 0; }],
  ["unsafe topic", u => { u.message!.message_thread_id = Number.MAX_SAFE_INTEGER + 1; }],
  ["invalid message id", u => { u.message!.message_id = 0; }],
];
test("only the explicitly linked owner is verified", () => {
  expect(verifiedCommandOwner(update(), "700000505")).toBe(true);
  expect(verifiedCommandOwner(update(), null)).toBe(false);
});
test.each(attacks)("owner verification rejects %s", (_name, alter) => {
  const u = update(); alter(u); expect(verifiedCommandOwner(u, "700000505")).toBe(false);
});

test.each(["en", "uk"] as const)("%s list is ordered, localized, bounded and hides private titles before clipping", locale => {
  const deny = { ...EMPTY_DENY_LIST, people: ["Fixture Person"], accounts: ["Fixture account"] };
  const privatePath = ["", "home", "fixture", "data"].join("/");
  for (const text of ["Ask Fixture Person", "Use Fixture account", "Read " + privatePath, "Message " + ["@", "fixture_member"].join(""),
    "Send " + ["fixture", "example.invalid"].join("@"), "x".repeat(150) + " " + privatePath]) {
    expect(safeTitle(text, locale, deny)).toBe(locale === "en" ? "Private task" : "Приватна задача");
  }
  const long: CommandBoard = { ...board, tasks: Array.from({ length: 1000 }, (_, n) => ({ id: String(n).padStart(4, "0"), key: `DLG-${n + 1}`, text: "😀".repeat(2000), status: "inbox" as const })) };
  const text = taskText(long, "Delegatus-own", locale, deny, { html: false });
  expect(text.length).toBeLessThanOrEqual(3800);
  expect(text).toContain(locale === "en" ? "+985 more" : "+985 ще");
  expect(text.match(/^DLG-\d+ /gm)).toHaveLength(15);
  expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  const compact = taskText(board, "Delegatus-own", locale, deny, { html: false });
  expect(compact.indexOf("Implement commands")).toBeLessThan(compact.indexOf("Verify delivery"));
  expect(compact).not.toContain("Finished");
  expect(compact).not.toContain("task_");
  const hidden = taskText({ ...board, tasks: [{ id: "p", key: "DLG-4", text: "Ask Fixture Person\\nmore", status: "inbox" }] }, "Delegatus-own", locale, deny, { html: true });
  expect(hidden).toContain(`<code>DLG-4</code> ${locale === "en" ? "Private task" : "Приватна задача"}`);
  expect(hidden).not.toContain("Fixture Person");
});

function ports(): { ports: CommandPorts; sent: string[]; captured: string[]; formats: string[]; order: string[]; captures: { titles: readonly string[]; sentBy: string | null }[] } {
  const sent: string[] = [], captured: string[] = [], formats: string[] = [], order: string[] = [];
  const captures: { titles: readonly string[]; sentBy: string | null }[] = [];
  return { sent, captured, formats, order, captures, ports: { locale: "en", authorized: () => true, board: async project => { expect(project).toBe("fixture"); return board; }, deny: () => EMPTY_DENY_LIST,
    screenshot: async (d, titles, sentBy) => { captured.push(d.project); captures.push({ titles, sentBy }); order.push("photo"); return true; },
    reply: async (text, format) => { sent.push(text); formats.push(format); order.push("text"); return { sentBy: "posting_bot" }; } } };
}
test.each(["en", "uk"] as const)("%s commands answer directly, including empty and unavailable counts", async locale => {
  const f = ports(); f.ports.locale = locale;
  await answerCommand(parseCommand("/status")!, destination, f.ports);
  expect(f.sent[0]).toContain(": 2\n"); expect(f.sent[0]).toContain(": 1\n"); expect(f.sent[0]).toEndWith(": 3");
  f.ports.board = async () => ({ ...board, tasks: [], agents: null });
  await answerCommand(parseCommand("/tasks")!, destination, f.ports);
  expect(f.sent[1]).toBe(locale === "en" ? "No open tasks." : "Відкритих задач немає.");
  await answerCommand(parseCommand("/status")!, destination, f.ports);
  expect(f.sent[2]).toContain(locale === "en" ? "unavailable" : "недоступно");
  await answerCommand(parseCommand("/help")!, destination, f.ports);
  expect(f.sent[3]).toContain("/board"); expect(f.sent[3]).not.toContain("/decide");
  await answerCommand(parseCommand("/tasks unexpected")!, destination, f.ports);
  expect(f.sent[4]).toBe(f.sent[3]!);
});
test.each(["board", "tasks", "status", "help"])("revocation before /%s causes no read or reply", async command => {
  const f = ports(); f.ports.authorized = () => false;
  f.ports.board = async () => { throw new Error("must not read"); };
  await answerCommand(parseCommand(`/${command}`)!, destination, f.ports);
  expect(f.sent).toEqual([]); expect(f.captured).toEqual([]);
});
test.each(["read", "capture", "refusal", "revoke-read", "revoke-capture"])("/board handles %s without exposing diagnostics", async failure => {
  const f = ports(); let allowed = true; f.ports.authorized = () => allowed;
  f.ports.board = async () => {
    if (failure === "read") throw new Error("private diagnostic");
    if (failure === "revoke-read") allowed = false;
    return board;
  };
  f.ports.screenshot = async () => {
    if (failure === "capture") throw new Error("private diagnostic");
    if (failure === "revoke-capture") allowed = false;
    return false;
  };
  await answerCommand(parseCommand("/board")!, destination, f.ports);
  if (failure === "revoke-read") expect(f.sent).toEqual([]);
  else {
    expect(f.sent).toHaveLength(1); expect(f.sent[0]).not.toContain("private diagnostic");
    // The text goes before the capture; a failed photo adds nothing to it.
    if (failure === "read") expect(f.sent[0]).toContain("unavailable");
    else { expect(f.sent[0]).toContain("Implement commands"); expect(f.sent[0]).not.toContain("unavailable"); expect(f.sent[0]).not.toContain("Screenshot"); }
  }
});
test("successful /board sends the structured text first, then the capture through the bot that posted it", async () => {
  const f = ports();
  f.ports.board = async () => ({ ...board, tasks: [...board.tasks.map((t, n) => ({ ...t, key: `DLG-${n + 1}` }))] });
  await answerCommand(parseCommand("/board")!, destination, f.ports);
  expect(f.order).toEqual(["text", "photo"]);
  expect(f.captured).toEqual(["fixture"]);
  expect(f.captures[0]!.sentBy).toBe("posting_bot");
  // Keys stay readable in the masked capture beside the filtered titles.
  expect(f.captures[0]!.titles).toEqual(["Verify delivery", "DLG-1", "Implement commands", "DLG-2"]);
  f.ports.reply = async text => { f.sent.push(text); return {}; };
  await answerCommand(parseCommand("/board")!, destination, f.ports);
  expect(f.captures[1]!.sentBy).toBeNull();
  await answerCommand(parseCommand("/tasks")!, destination, f.ports);
  expect(f.captures).toHaveLength(2);
});
test("an HTML connector gets the board as HTML and other answers as plain text", async () => {
  const f = ports(); f.ports.html = true;
  await answerCommand(parseCommand("/tasks")!, destination, f.ports);
  await answerCommand(parseCommand("/status")!, destination, f.ports);
  f.ports.board = async () => ({ ...board, tasks: [] });
  await answerCommand(parseCommand("/tasks")!, destination, f.ports);
  expect(f.formats).toEqual(["html", "plain", "plain"]);
  expect(f.sent[0]).toStartWith("<b>Delegatus-own</b> · open tasks: 2");
  expect(f.sent[2]).toBe("No open tasks.");
});


test("task parsing preserves lines, strips only standalone title flags and appends replied text", () => {
  expect(parseCommand("/TASK@Fixture_bot !high Fix delivery\nKeep receipts"))
    .toEqual({ command: "task", bot: "fixture_bot", arguments: true, text: " !high Fix delivery\nKeep receipts" });
  expect(parseTask(" !high Fix delivery !high\r\nKeep receipts\r\nAcross restarts", "Quoted context"))
    .toEqual({ title: "Fix delivery", priority: "high", description: "Keep receipts\nAcross restarts\n\nQuoted context" });
  expect(parseTask("Fix !highway\n!high")).toEqual({ title: "Fix !highway", description: "!high" });
  expect(parseTask("Fix delivery", "Quoted context")).toEqual({ title: "Fix delivery", description: "Quoted context" });
  expect(parseTask("x".repeat(200), "y".repeat(20000))).not.toBeNull();
});
test.each(["", " ", "!high", "x".repeat(201), "title\n" + "x".repeat(4000), "bad\ttitle"])("task parser refuses empty or oversized input %j", text => {
  expect(parseTask(text)).toBeNull();
});
test("task parser rejects oversized quoted and combined descriptions", () => {
  expect(parseTask("Title", "x".repeat(20001))).toBeNull();
  expect(parseTask("Title\nBody", "x".repeat(20000))).toBeNull();
});
test.each(["en", "uk"] as const)("%s task replies cover success, usage, failure and revocation", async locale => {
  const f = ports(); f.ports.locale = locale;
  let allowed = true, writes = 0;
  f.ports.authorized = () => allowed;
  f.ports.replyText = "Quoted context";
  f.ports.createTask = async draft => {
    writes++;
    expect(draft).toEqual({ title: "Fix delivery", description: "Details\n\nQuoted context", priority: "high" });
    return draft.title;
  };
  await answerCommand(parseCommand("/task !high Fix delivery\nDetails")!, destination, f.ports);
  expect(f.sent.pop()).toBe(locale === "en" ? "Created in Inbox: Fix delivery" : "Створено у Вхідних: Fix delivery");
  for (const text of ["/task", "/task !high", "/task a\u0007" + "x".repeat(210), "/task " + "x".repeat(201) + "\n" + "d".repeat(20001)]) {
    await answerCommand(parseCommand(text)!, destination, f.ports);
    expect(f.sent.pop()).toStartWith(locale === "en" ? "Usage: /task" : "Вживання: /task");
  }
  expect(writes).toBe(1);
  const tooLong = (n: number) => locale === "en"
    ? `Title is too long: ${n} characters, the limit is 200 (${n - 200} over). Put a short title on the first line and the rest on the next lines.`
    : `Назва задовга: ${n} символів, ліміт 200 (на ${n - 200} більше). Напишіть коротку назву в першому рядку, а решту з нового рядка.`;
  await answerCommand(parseCommand("/task " + "x".repeat(211))!, destination, f.ports);
  const reply = f.sent.pop()!;
  expect(reply).toBe(tooLong(211));
  expect(reply).toContain("211");
  expect(reply).toContain("11");
  await answerCommand(parseCommand("/task !high " + "x".repeat(201) + "\nDetails")!, destination, f.ports);
  expect(f.sent.pop()).toBe(tooLong(201));
  expect(writes).toBe(1);
  f.ports.createTask = async draft => { writes++; return draft.title; };
  await answerCommand(parseCommand("/task " + "x".repeat(200))!, destination, f.ports);
  expect(f.sent.pop()).toStartWith(locale === "en" ? "Created in Inbox: " : "Створено у Вхідних: ");
  expect(writes).toBe(2);
  f.ports.createTask = async () => { throw new Error("private diagnostic"); };
  await answerCommand(parseCommand("/task Fix delivery")!, destination, f.ports);
  expect(f.sent.pop()).toBe(locale === "en" ? "Project state is unavailable. Try again later." : "Стан проєкту недоступний. Спробуйте пізніше.");
  f.ports.createTask = async () => { allowed = false; return "Fix delivery"; };
  await answerCommand(parseCommand("/task Fix delivery")!, destination, f.ports);
  expect(f.sent).toEqual([]);
  f.ports.createTask = async () => { throw new Error("must not write"); };
  await answerCommand(parseCommand("/task Fix delivery")!, destination, f.ports);
  expect(f.sent).toEqual([]);
});
test("task confirmation applies the existing title privacy filter", async () => {
  const f = ports(); f.ports.createTask = async () => "Ask Fixture Person";
  f.ports.deny = () => ({ ...EMPTY_DENY_LIST, people: ["Fixture Person"] });
  await answerCommand(parseCommand("/task Ask Fixture Person")!, destination, f.ports);
  expect(f.sent).toEqual(["Created in Inbox: Private task"]);
});

test.each(["en", "uk"] as const)("%s /task confirms with the reaction alone, and every other outcome keeps its text", async locale => {
  const f = ports(); f.ports.locale = locale;
  let acknowledged = 0, reacts: boolean | "throws" = true, allowed = true;
  f.ports.authorized = () => allowed;
  f.ports.createTask = async draft => draft.title;
  f.ports.acknowledge = async () => { acknowledged++; if (reacts === "throws") throw new Error("private diagnostic"); return reacts; };
  await answerCommand(parseCommand("/task Fix delivery")!, destination, f.ports);
  expect(acknowledged).toBe(1); expect(f.sent).toEqual([]);
  // The reaction cannot be set: today's confirmation is posted.
  for (reacts of [false, "throws"] as const) {
    await answerCommand(parseCommand("/task Fix delivery")!, destination, f.ports);
    expect(f.sent.pop()).toBe(locale === "en" ? "Created in Inbox: Fix delivery" : "Створено у Вхідних: Fix delivery");
  }
  expect(acknowledged).toBe(3);
  // Failures never ask for a reaction.
  reacts = true; acknowledged = 0;
  for (const text of ["/task", "/task " + "x".repeat(211)]) {
    await answerCommand(parseCommand(text)!, destination, f.ports);
    expect(f.sent.pop()).toBeTruthy();
  }
  f.ports.createTask = async () => { throw new Error("private diagnostic"); };
  await answerCommand(parseCommand("/task Fix delivery")!, destination, f.ports);
  expect(f.sent.pop()).toContain(locale === "en" ? "unavailable" : "недоступний");
  // Authority revoked after the write: neither reaction nor text.
  f.ports.createTask = async () => { allowed = false; return "Fix delivery"; };
  await answerCommand(parseCommand("/task Fix delivery")!, destination, f.ports);
  expect(f.sent).toEqual([]);
  expect(acknowledged).toBe(0);
});
test.each(["/tasks", "/status", "/board", "/help", "/tasks extra"])("content command %s never asks for a reaction", async command => {
  const f = ports(); let acknowledged = 0;
  f.ports.acknowledge = async () => { acknowledged++; return true; };
  f.ports.screenshot = async () => false;
  await answerCommand(parseCommand(command)!, destination, f.ports);
  expect(acknowledged).toBe(0); expect(f.sent).toHaveLength(1);
});
