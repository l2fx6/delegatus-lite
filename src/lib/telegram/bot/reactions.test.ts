import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeBotTransport, ok, refused } from "./fakeTransport";
import { permittedCheck } from "./reactions";
import { check, reactionService, reactionTime } from "./reactions.fixture";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "reactions-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
const target = { chatId: "-42", messageId: 11 };
const allowed = () => {};

test("discovery uses only chat-enabled custom IDs with exact associated ✅ metadata", async () => {
  const transport = new FakeBotTransport();
  transport.handlers.getChat = () => ok({ available_reactions: [
    { type: "emoji", emoji: "✅" }, { type: "custom_emoji", custom_emoji_id: "other" }, check,
  ] });
  transport.handlers.getCustomEmojiStickers = () => ok([
    { type: "custom_emoji", custom_emoji_id: "unlisted", emoji: "✅" },
    { type: "custom_emoji", custom_emoji_id: "other", emoji: "☑️" },
    { ...check, emoji: "✅" },
  ]);
  expect(await permittedCheck(transport, "-42", allowed)).toEqual(check);
  expect(transport.callsOf("getCustomEmojiStickers")[0]!.params).toEqual({ custom_emoji_ids: ["other", "fixture-check"] });
});

for (const scenario of ["omitted", "empty", "standard-only", "unidentified", "different-symbol", "wrong-id", "wrong-type", "chat-error", "metadata-error"])
  test(`no supported custom check: ${scenario}`, async () => {
    const transport = new FakeBotTransport();
    transport.handlers.getChat = () => scenario === "chat-error" ? refused(403, "Forbidden") : ok({
      ...(scenario === "omitted" ? {} : { available_reactions: scenario === "empty" ? []
        : scenario === "standard-only" ? [{ type: "emoji", emoji: "👍" }] : [check] }),
    });
    transport.handlers.getCustomEmojiStickers = () => scenario === "metadata-error" ? refused(400, "Unavailable") : ok([
      { ...check, emoji: scenario === "unidentified" ? undefined : scenario === "different-symbol" ? "✔️" : "✅",
        ...(scenario === "wrong-id" ? { custom_emoji_id: "unlisted" } : {}), ...(scenario === "wrong-type" ? { type: "regular" } : {}) },
    ]);
    expect(await permittedCheck(transport, "-42", allowed)).toBeNull();
    expect(transport.callsOf("setMessageReaction")).toHaveLength(0);
  });

test("success persists a receipt, and two service instances make one reaction", async () => {
  const a = reactionService(path.join(root, "bot.sqlite"));
  const b = reactionService(path.join(root, "bot.sqlite"));
  try {
    expect(await Promise.all([a.service.react(target, allowed), b.service.react(target, allowed)])).toEqual([true, true]);
    const calls = [...a.transport.callsOf("setMessageReaction"), ...b.transport.callsOf("setMessageReaction")];
    expect(calls.map(c => c.params)).toEqual([{ chat_id: -42, message_id: 11, reaction: [check] }]);
    expect(a.store.reaction("-42", 11)).toBe("fixture-check");
  } finally { a.store.close(); b.store.close(); }
});

test.each(["getChatMember", "getChat", "getCustomEmojiStickers"])("revocation during %s prevents reaction", async method => {
  const h = reactionService(path.join(root, "bot.sqlite"));
  let authorized = true;
  const previous = h.transport.handlers[method]!;
  h.transport.handlers[method] = async (params, options) => { const result = await previous(params, options); authorized = false; return result; };
  try {
    expect(await h.service.react(target, () => { if (!authorized) throw new Error("revoked"); })).toBe(false);
    expect(h.transport.callsOf("setMessageReaction")).toHaveLength(0);
  } finally { h.store.close(); }
});

test.each(["getChatMember", "getChat", "getCustomEmojiStickers"])("disconnect during %s prevents reaction", async method => {
  const h = reactionService(path.join(root, "bot.sqlite"));
  const previous = h.transport.handlers[method]!;
  h.transport.handlers[method] = async (params, options) => { const result = await previous(params, options); h.disconnect(); return result; };
  try {
    expect(await h.service.react(target, allowed)).toBe(false);
    expect(h.transport.callsOf("setMessageReaction")).toHaveLength(0);
  } finally { h.store.close(); }
});

test.each(["left", "kicked", "unknown", "restricted"])("a bot without proven membership (%s) never reacts", async status => {
  const h = reactionService(path.join(root, "bot.sqlite"));
  h.transport.handlers.getChatMember = () => ok({ status });
  try {
    expect(await h.service.react(target, allowed)).toBe(false);
    expect(h.transport.callsOf("setMessageReaction")).toHaveLength(0);
  } finally { h.store.close(); }
});

test("failed reaction leaves no success receipt and can be retried", async () => {
  const h = reactionService(path.join(root, "bot.sqlite"));
  h.transport.script("setMessageReaction", refused(400, "REACTION_INVALID"), ok(true));
  try {
    expect(await h.service.react(target, allowed)).toBe(false);
    expect(h.store.reaction("-42", 11)).toBeNull();
    expect(await h.service.react(target, allowed)).toBe(true);
    expect(h.transport.callsOf("setMessageReaction")).toHaveLength(2);
  } finally { h.store.close(); }
});

test("a confirmed receipt survives process restart and sends no further API call", async () => {
  const filename = path.join(root, "bot.sqlite");
  const run = () => Bun.spawn([process.execPath, "--eval", `
    import { reactionService } from ${JSON.stringify(import.meta.resolve("./reactions.fixture"))};
    const h = reactionService(${JSON.stringify(filename)});
    const result = await h.service.react({ chatId: "-42", messageId: 11 }, () => {});
    process.stdout.write(JSON.stringify({ result, calls: h.transport.calls }));
    h.store.close();
  `], { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  const read = async (child: ReturnType<typeof run>) => {
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, error).toBe(0);
    return JSON.parse(output) as { result: boolean; calls: Array<{ method: string }> };
  };
  const first = await read(run());
  expect(first.result).toBe(true);
  expect(first.calls.filter(c => c.method === "setMessageReaction")).toHaveLength(1);
  const replay = await read(run());
  expect(replay).toEqual({ result: true, calls: [] });
});

test("reaction receipts follow chat migration and retention", () => {
  const h = reactionService(path.join(root, "bot.sqlite"));
  try {
    h.store.recordReaction("-42", 11, "fixture-check", reactionTime.getTime() / 1000);
    h.store.migrateChat("-42", "-43");
    expect(h.store.reaction("-42", 11)).toBeNull();
    expect(h.store.reaction("-43", 11)).toBe("fixture-check");
    h.store.retain(["-43"], new Date("2027-01-01T00:00:00Z"));
    expect(h.store.reaction("-43", 11)).toBeNull();
  } finally { h.store.close(); }
});
