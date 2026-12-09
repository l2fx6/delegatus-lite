import fs from "node:fs";
import path from "node:path";
import { RuntimeJournal } from "@/runtime-host/journal";
import { RuntimeHost } from "@/runtime-host/host";
import { recordSpawnTurnEnded } from "@/lib/runtime/serverConsumers";
import { SpawnNoticeController, SPAWN_NOTICE_RETRY_MS } from "../controller";
import { spawnNoticeRecipient } from "../production";
import * as store from "../store";
import { sweepSpawnNotices } from "../sweep";

// A synthetic engine boundary and launcher transcript; no engine process or
// operator state is reachable. Each phase is a fresh Viewer process.
const [phase, root] = process.argv.slice(2) as [string, string];
const child = "conversation_child", launcher = "conversation_launcher";
const now = Date.parse("2026-12-04T12:00:00Z");
const sweepTime = now + 1_000 + (phase === "recover" ? SPAWN_NOTICE_RETRY_MS : 0);
let eventTime = now;
const journal = new RuntimeJournal(path.join(root, "events.sqlite"), { now: () => eventTime });
const host = new RuntimeHost(journal, {
  taskDeliveryAcknowledged: () => undefined,
  spawnTurnEnded: turn => { recordSpawnTurnEnded(turn, {
    child: () => ({ conversationId: child, launcher: { conversationId: launcher, notify: true }, contained: false }),
    record: store.recordSpawnNoticeObligation,
  }); },
});
const append = (turnId: string) => host.handle({ id: turnId, method: "append", params: { event: {
  scope: `session:${child}`, kind: "turn-ended", payload: { conversationId: child, turnId, outcome: "completed" },
  producer: { kind: "codex-app-server", eventKey: `engine-host:fixture:${turnId}` },
} } });
if (phase === "follow-up") await append("initial");
let busy = phase === "follow-up", held = false, waits = 0;
let finish!: () => void;
const finished = new Promise<void>(resolve => { finish = resolve; });
const transcript = path.join(root, "launcher.jsonl");
const messages = () => fs.existsSync(transcript) ? fs.readFileSync(transcript, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const controller = new SpawnNoticeController({
  current: () => true,
  now: () => sweepTime,
  source: () => ({
    cursor: async () => journal.publishedSeq(),
    wait: async (after, timeout, signal) => {
      const waiting = journal.waitForEvents(after, timeout, signal);
      waits++;
      if (phase === "follow-up" && waits === 1) {
        held = messages().length === 0 && store.readSpawnNoticeChild(child)?.attempt == null;
        busy = false;
        eventTime += 500;
        await append("follow-up");
      } else finish();
      return waiting;
    },
  }),
  sweep: () => sweepSpawnNotices({
    now: () => sweepTime,
    pending: store.pendingSpawnNotices,
    childRecord: store.readSpawnNoticeChild,
    child: async () => ({ title: "Synthetic child", busy }),
    // The launcher is known but has no live host. Routine host retirement
    // must still resolve it for delivery, unlike an archived conversation.
    recipient: id => spawnNoticeRecipient(id, {
      seats: () => null,
      conversation: () => ({ id: launcher, supersededBy: null, generations: [{ path: transcript, launchProfile: { cwd: root } }] }) as never,
      hiddenPaths: () => [],
    }),
    finalMessage: () => ({ text: "Queued follow-up finished.\nVerdict: pass", error: null }),
    origin: () => ({ kind: "agent", conversationId: child }),
    recordAttempt: store.recordSpawnNoticeAttempt,
    settle: store.settleSpawnNotices,
    deliver: async request => {
      if (!messages().some(message => message.clientMessageId === request.clientMessageId)) fs.appendFileSync(transcript, `${JSON.stringify(request)}\n`);
      return phase === "follow-up" ? { ok: false, error: "receipt connection lost", uncertain: true } : { ok: true, operationId: "notice-operation" };
    },
  }),
  log: error => { throw error; },
});
try {
  controller.start();
  await finished;
  await controller.stop();
  console.log(JSON.stringify({
    rows: ["initial", "follow-up"].map(turn => store.readSpawnNoticeTurn(child, turn)?.state),
    messages: messages().length, attempts: store.readSpawnNoticeChild(child)?.attempt?.attempts ?? null,
    key: messages()[0]?.clientMessageId, held,
  }));
} finally { await controller.stop(); journal.close(); }
