import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { conversationHostPOST } from "@/app/api/conversation-host/handlers";
import { setConversationHostDependenciesForTests } from "@/app/api/conversation-host/dependencies";
import { handleRuntimeCommand, type RuntimeHttpDependencies } from "@/lib/runtime/http";
import { handleNativeQueue } from "@/lib/runtime/nativeQueueHttp";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { receiveComposerUpload, resolveComposerUpload } from "@/lib/composerUploads";
import { inboxFilesDir } from "@/lib/inboxFiles";
import { MAX_INBOX_FILE_BYTES } from "@/lib/filePolicy";
import { messageFileStorage } from "./messageFiles";
import { prepareRunKnowledge, setSnapshotProbeForTests } from "./knowledgeSnapshot";
import { claudeAgentRunOptions } from "./engineAccess";
import { closeAgentStoreForTests, createAgent } from "./store";

const AGENT = `agent-${"a".repeat(32)}`;
const OTHER = `agent-${"b".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";
let scratch: string;
let registry: AgentRegistry;
let sequence: number;
let previous: Record<string, string | undefined>;
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-message-files-"));
  previous = Object.fromEntries(["HOME", "XDG_CONFIG_HOME", "LLV_STATE_DIR"].map(key => [key, process.env[key]]));
  process.env.HOME = path.join(scratch, "home");
  process.env.XDG_CONFIG_HOME = path.join(scratch, "config");
  process.env.LLV_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR, "registry.json"));
  setAgentRegistryForTests(registry);
  sequence = 0;
  for (const id of [AGENT, OTHER]) createAgent({ fields: { name: id === AGENT ? "Synthetic adviser A" : "Synthetic adviser B", level: "work", web: false, sandbox: "restricted" }, now: T0, mintId: () => id });
});
afterEach(() => {
  setSnapshotProbeForTests(null);
  setConversationHostDependenciesForTests(null);
  registry.close();
  setAgentRegistryForTests(null);
  closeAgentStoreForTests();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

function conversation(agent: string | null = AGENT, mode: "chat" | "ask" | "stage" = "chat") {
  const number = ++sequence;
  const transcript = path.join(scratch, "sessions", `session-${number}.jsonl`);
  const uuid = spyOn(crypto, "randomUUID").mockReturnValue(`00000000-0000-4000-8000-${String(number).padStart(12, "0")}`);
  let record;
  try { record = registry.ensureConversation("codex", transcript, "default"); }
  finally { uuid.mockRestore(); }
  registry.reconcileConversations([{ engine: "codex", path: transcript, accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd: scratch, project: agent, sandbox: "restricted" }),
    turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: T0 }]);
  if (agent) registry.rememberMembership(record.id, { kind: mode === "stage" ? "pipeline" : "agent", containerId: agent,
    stageId: null, parentConversationId: null, round: null, stageOrder: null,
    role: mode === "stage" ? "builder" : mode, slot: mode === "ask" ? "ask:work:ask_000000000000000000000001" : "chat:fixture" });
  return record;
}
const file = (name = "table.csv", data = "item,value\nsynthetic,42\n") => ({ name, base64: Buffer.from(data).toString("base64") });
const request = (body: Record<string, unknown>) => new NextRequest("http://localhost/api/conversation-host", {
  method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body),
});
const queued: RuntimeHttpDependencies["enqueue"] = async input => ({ ok: true, structured: true, outcome: "queued",
  target: input.conversationId!, operationId: "op_fixture", receipt: { operationId: "op_fixture", status: "queued", idempotencyKey: input.clientMessageId ?? "fixture",
    conversationId: input.conversationId!, kind: "send", at: T0, revision: 1 } });

for (const mode of ["chat", "ask"] as const) test(`${mode}: the delivered message names private run copies of CSV and long paste, and replays`, async () => {
  const run = conversation(AGENT, mode);
  let delivered = "";
  setConversationHostDependenciesForTests({ completedFileScan: async () => ({ snapshot: { files: [] } }) as never,
    enqueueStructuredMessage: async input => { delivered = input.text; return queued!(input); } });
  const text = "column\n" + "synthetic row\n".repeat(4000);
  const send = () => conversationHostPOST(request({ conversationId: run.id, text, clientMessageId: "chat-files", files: [file()] }));
  const response = await send();
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.filePaths).toHaveLength(2);
  const own = path.join(process.env.LLV_STATE_DIR!, "agents", AGENT, "home", "runs", run.id);
  for (const written of body.filePaths) {
    expect(written.startsWith(path.join(own, "attachments") + path.sep)).toBe(true);
    expect(delivered.split("\n")).toContain(written);
    expect(fs.statSync(written).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(written)).mode & 0o777).toBe(0o700);
  }
  expect(fs.readFileSync(body.filePaths[0], "utf8")).toBe("item,value\nsynthetic,42\n");
  expect(fs.readFileSync(body.textAttachment.path, "utf8")).toBe(text);
  expect(delivered).not.toContain(inboxFilesDir());
  expect(fs.existsSync(inboxFilesDir())).toBe(false);
  // A resume rebuilds knowledge only; attachments survive it.
  await prepareRunKnowledge({ id: AGENT, definitionRevision: 1 }, run.id, { now: T0 });
  expect(fs.readFileSync(body.textAttachment.path, "utf8")).toBe(text);
  const payload = delivered;
  expect((await send()).status).toBe(200);
  expect(delivered).toBe(payload);

  const other = conversation(OTHER);
  const ownOptions = claudeAgentRunOptions(registry, run.id, "restricted");
  const otherOptions = claudeAgentRunOptions(registry, other.id, "restricted");
  expect(ownOptions.addDirs).toEqual([own]);
  expect(ownOptions.tools).not.toContain("Bash");
  for (const allowed of otherOptions.addDirs!) expect(body.filePaths[0].startsWith(allowed + path.sep)).toBe(false);
  const otherStorage = messageFileStorage(registry, { conversationId: other.id });
  expect(otherStorage.paths([{ name: "table.csv", data: Buffer.from("x") }], "same-message")[0]).not.toBe(body.filePaths[0]);
  expect(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "agents", OTHER, "home", "runs", other.id, "attachments"))).toBe(false);
});

for (const kind of ["send", "steer", "inject"] as const) test(`runtime ${kind} stages only this message's streamed attachment`, async () => {
  const run = conversation(AGENT, "ask");
  const data = Buffer.from("synthetic streamed CSV\nrow,99\n");
  const upload = await receiveComposerUpload(new ReadableStream({ start(c) { c.enqueue(data); c.close(); } }), "operator");
  await receiveComposerUpload(new ReadableStream({ start(c) { c.enqueue(Buffer.from("unattached")); c.close(); } }), "operator");
  let delivered = "";
  const response = await handleRuntimeCommand(request({ conversationId: run.id, text: "read", idempotencyKey: "runtime-files",
    files: [{ name: "table.csv", base64: "", upload }] }), kind, { enabled: () => true, structuredEnabled: () => true,
    registry: () => registry, client: () => null, enqueue: async input => { delivered = input.text; return queued!(input); } });
  expect(response.status).toBe(202);
  const written = delivered.split("\n").at(-1)!;
  expect(written).toContain(path.join("runs", run.id, "attachments"));
  expect(fs.readFileSync(written)).toEqual(data);
  expect(fs.readdirSync(path.dirname(written))).toEqual(["table.csv"]);
  const stored = await resolveComposerUpload(upload, "operator");
  fs.writeFileSync(written, "agent edited its copy");
  expect(fs.readFileSync(stored.path)).toEqual(data);
});

for (const mode of ["chat", "ask"] as const) test(`native queue ${mode} stages files under its own run`, async () => {
  const run = conversation(AGENT, mode);
  let delivered = "";
  const client: Pick<RuntimeHostClient, "command" | "nativeQueueRead"> = {
    command: async command => { delivered = (command as { text: string }).text; return { ok: true, operationId: "op_queue", receipt: { operationId: "op_queue", status: "queued" } } as never; },
    nativeQueueRead: async () => [],
  };
  const response = await handleNativeQueue(request({ conversationId: run.id, idempotencyKey: "queue-files", action: "update",
    entryId: "entry-fixture", expectedRevision: 1, text: "read", binding: { threadId: "thread-fixture", accountId: "default" }, files: [file()] }), {
    enabled: () => true, client: () => client as RuntimeHostClient, registry: () => registry, kick: () => {},
    admitImages: () => ({ images: [], error: null }), storeImages: () => [], progress: null,
  });
  expect(response.status).toBe(202);
  const written = delivered.split("\n").at(-1)!;
  expect(written).toContain(path.join("runs", run.id, "attachments"));
  expect(fs.readFileSync(written, "utf8")).toBe("item,value\nsynthetic,42\n");
});

test("ordinary project conversations and stages keep the inbox paths", async () => {
  for (const run of [conversation(null), conversation("pipeline-fixture", "stage")]) {
    const storage = messageFileStorage(registry, { path: run.generations[0]!.path });
    const staged = await storage.stage([{ name: "notes.txt", data: Buffer.from("note") }], "project-files");
    expect(staged.filePaths[0]!.startsWith(inboxFilesDir() + path.sep)).toBe(true);
    await storage.settle(staged, "accepted");
  }
});

test("terminal refusal removes newly created files while a refused replay preserves accepted files", async () => {
  const run = conversation();
  const files = [{ name: "table.csv", data: Buffer.from("row,42") }];
  const storage = messageFileStorage(registry, { conversationId: run.id });
  const first = await storage.stage(files, "first");
  await storage.settle(first, "accepted");
  const replay = await storage.stage(files, "first");
  await storage.settle(replay, "refused");
  expect(fs.readFileSync(first.filePaths[0]!, "utf8")).toBe("row,42");
  const refused = await storage.stage(files, "second");
  await storage.settle(refused, "refused");
  expect(fs.existsSync(refused.filePaths[0]!)).toBe(false);
});

for (const attack of ["source-link", "source-directory", "source-hardlink", "source-fifo", "source-oversized", "source-changed", "destination-link", "parent-link", "parent-swap", "copy-swap"] as const) {
  test(`${attack} refuses staging without changing a file outside the run`, async () => {
    const run = conversation();
    const storage = messageFileStorage(registry, { conversationId: run.id });
    const data = Buffer.from("synthetic row");
    const ref = await receiveComposerUpload(new ReadableStream({ start(c) { c.enqueue(data); c.close(); } }), "operator");
    const stored = await resolveComposerUpload(ref, "operator");
    const files = [{ name: "table.csv", data: Buffer.alloc(0), stored }];
    const target = storage.paths(files, "hostile")[0]!;
    const outside = path.join(scratch, "outside");
    fs.mkdirSync(outside);
    const sentinel = path.join(outside, "sentinel");
    fs.writeFileSync(sentinel, data);
    if (["source-link", "source-directory", "source-hardlink", "source-fifo"].includes(attack)) {
      fs.unlinkSync(stored.path);
      if (attack === "source-link") fs.symlinkSync(sentinel, stored.path);
      else if (attack === "source-hardlink") fs.linkSync(sentinel, stored.path);
      else if (attack === "source-fifo") execFileSync("mkfifo", [stored.path]);
      else fs.mkdirSync(stored.path);
    } else if (attack === "source-oversized") fs.truncateSync(stored.path, MAX_INBOX_FILE_BYTES + 1);
    else if (attack === "source-changed") fs.writeFileSync(stored.path, Buffer.alloc(data.length, 120));
    else if (attack === "destination-link") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(sentinel, target);
    } else if (attack === "parent-link") {
      fs.mkdirSync(path.dirname(path.dirname(target)), { recursive: true });
      fs.symlinkSync(outside, path.dirname(target));
    } else {
      let swapped = false;
      setSnapshotProbeForTests((event, directory) => {
        const swapAt = attack === "copy-swap" ? path.dirname(stored.path) : path.dirname(target);
        if (!swapped && event === "after-directory-open" && directory === swapAt) {
          swapped = true;
          fs.renameSync(path.dirname(target), path.dirname(target) + ".old");
          fs.symlinkSync(outside, path.dirname(target));
        }
      });
    }
    await expect(storage.stage(files, "hostile")).rejects.toThrow();
    expect(fs.readFileSync(sentinel)).toEqual(data);
    expect(fs.readdirSync(outside)).toEqual(["sentinel"]);
  });
}

test("oversized admitted metadata, conflicting recipients and ambiguous memberships refuse", async () => {
  const run = conversation();
  const other = conversation(OTHER);
  expect(() => messageFileStorage(registry, { conversationId: run.id, path: other.generations[0]!.path })).toThrow();
  const storage = messageFileStorage(registry, { conversationId: run.id });
  await expect(storage.stage([{ name: "huge", data: Buffer.alloc(0), stored: {
    id: "c".repeat(32), path: "unused", bytes: MAX_INBOX_FILE_BYTES + 1, sha256: "d".repeat(64),
  } }], "oversized")).rejects.toThrow();
  registry.rememberMembership(run.id, { kind: "agent", containerId: OTHER, role: "chat", slot: "chat:other", stageId: null, parentConversationId: null, round: null, stageOrder: null });
  expect(() => messageFileStorage(registry, { conversationId: run.id })).toThrow();
});

test("Claude chat host options confine fresh starts and resumes to the conversation run", async () => {
  const run = conversation();
  const home = path.join(process.env.LLV_STATE_DIR!, "agents", AGENT, "home");
  const ownRun = path.join(home, "runs", run.id);
  const { claudeStructuredHostOptions } = await import("@/lib/runtime/structuredSpawn");
  const input = {
    spec: { engine: "claude", command: "claude", windowName: "agent-chat", cwd: home,
      launchProfile: emptyLaunchProfile({ cwd: home, sandbox: "restricted" }) },
    account: { engine: "claude", accountId: "default", kind: "legacy", home: scratch, transcriptRoot: scratch, env: {} },
    receipt: { conversationId: run.id }, registry,
  } as never;
  for (let attempt = 0; attempt < 2; attempt++) {
    const options = await claudeStructuredHostOptions(input, { env: {}, host: {} } as never);
    expect(options.cwd).toBe(ownRun);
    expect(options.cwd).not.toBe(home);
  }
});

// Installed CLI, loopback provider only: exercise Read's actual restricted
// boundary with the same per-run addDirs returned to the production launcher.
test.skipIf(!process.env.LLV_CLAUDE_BINARY)("installed restricted Claude reads its attachment and refuses sibling runs and the inbox", async () => {
  const run = conversation();
  const sibling = conversation();
  const other = conversation(OTHER);
  const storage = messageFileStorage(registry, { conversationId: run.id });
  const staged = await storage.stage([{ name: "table.csv", data: Buffer.from("synthetic attachment contents") }], "native");
  const otherStorage = messageFileStorage(registry, { conversationId: other.id });
  const otherFiles = await otherStorage.stage([{ name: "other.csv", data: Buffer.from("synthetic other agent contents") }], "native");
  const siblingStorage = messageFileStorage(registry, { conversationId: sibling.id });
  const siblingFiles = await siblingStorage.stage([{ name: "sibling.csv", data: Buffer.from("synthetic sibling conversation contents") }], "native");
  fs.mkdirSync(inboxFilesDir(), { recursive: true });
  const inbox = path.join(inboxFilesDir(), "private.csv");
  fs.writeFileSync(inbox, "synthetic inbox contents");
  const targets = [staged.filePaths[0]!, siblingFiles.filePaths[0]!, otherFiles.filePaths[0]!, inbox];
  const results = new Map<string, { is_error?: boolean; content?: unknown }>();
  let calls = 0;
  const event = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== "/v1/messages") return new Response("{}", { status: 404 });
    const body = await request.json() as { messages: { content: unknown }[] };
    for (const message of body.messages) if (Array.isArray(message.content)) for (const block of message.content) {
      if (block.type === "tool_result") results.set(block.tool_use_id, block);
    }
    const first = ++calls === 1;
    const frames = [event("message_start", { type: "message_start", message: {
      id: `msg_fixture_${calls}`, type: "message", role: "assistant", model: "fixture-model", content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    } })];
    if (first) targets.forEach((target, index) => {
      frames.push(event("content_block_start", { type: "content_block_start", index,
        content_block: { type: "tool_use", id: `toolu_fixture_${index}`, name: "Read", input: {} } }));
      frames.push(event("content_block_delta", { type: "content_block_delta", index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify({ file_path: target }) } }));
      frames.push(event("content_block_stop", { type: "content_block_stop", index }));
    });
    else {
      frames.push(event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
      frames.push(event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fixture finished" } }));
      frames.push(event("content_block_stop", { type: "content_block_stop", index: 0 }));
    }
    frames.push(event("message_delta", { type: "message_delta", delta: { stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }));
    frames.push(event("message_stop", { type: "message_stop" }));
    return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  const cwd = path.dirname(path.dirname(path.dirname(staged.filePaths[0]!)));
  const home = path.join(scratch, "cli-home");
  expect(cwd).toBe(path.join(process.env.LLV_STATE_DIR!, "agents", AGENT, "home", "runs", run.id));
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
  const options = claudeAgentRunOptions(registry, run.id, "restricted");
  const child = Bun.spawn([process.env.LLV_CLAUDE_BINARY!, "-p", "--output-format", "json", "--verbose", "--restricted",
    "--permission-mode", "dontAsk", "--tools", options.tools!.join(","), "--allowedTools", options.tools!.join(","),
    ...options.addDirs!.flatMap(directory => ["--add-dir", directory]), "--model", "fixture-model", "--max-turns", "3",
    "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--", "read the synthetic attachments"], {
    cwd, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, "config"),
      TMPDIR: scratch, LLV_STATE_DIR: path.join(home, "state"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`, CLAUDE_CODE_OAUTH_TOKEN: "isolated-fixture-credential",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
  });
  const timeout = setTimeout(() => child.kill(), 30_000);
  try {
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (exit !== 0) throw new Error(`isolated CLI failed: ${stderr.slice(-1500)} ${stdout.slice(-1500)}`);
    expect(results.size).toBe(4);
    expect(results.get("toolu_fixture_0")?.is_error).not.toBe(true);
    expect(JSON.stringify(results.get("toolu_fixture_0")?.content)).toContain("synthetic attachment contents");
    expect(results.get("toolu_fixture_1")?.is_error).toBe(true);
    expect(results.get("toolu_fixture_2")?.is_error).toBe(true);
    expect(results.get("toolu_fixture_3")?.is_error).toBe(true);
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null) { child.kill(); await child.exited; }
    await api.stop(true);
  }
}, 40_000);
