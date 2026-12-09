import fs from "node:fs";
import path from "node:path";
import { RuntimeHost } from "@/runtime-host/host";
import { RuntimeJournal } from "@/runtime-host/journal";
import { emptyLedgerCursor, readChildLedger } from "@/lib/monitor/seatTickChildLedger";
import { recordSpawnTurnEnded } from "@/lib/runtime/serverConsumers";
import { SpawnNoticeController } from "../controller";
import { spawnNoticeRecipient } from "../production";
import { sweepSpawnNotices } from "../sweep";
import * as store from "../store";

const [phase, root, offset] = process.argv.slice(2) as [string, string, string];
const [mode, damage] = phase.split("-");
const now = Date.parse("2026-12-08T12:00:00Z") + Number(offset);
const damaged = "conversation_damaged", healthy = "conversation_healthy";
const launcher = "conversation_old_seat", recipient = "conversation_current_seat";
const ledger = path.join(root, "damaged.jsonl"), cursorFile = path.join(root, "cursor.json");
const line = (event: object) => `${JSON.stringify(event)}\n`;
let cursor = fs.existsSync(cursorFile) ? JSON.parse(fs.readFileSync(cursorFile, "utf8")) : emptyLedgerCursor();
if (mode === "seed") {
  fs.writeFileSync(ledger, line({ kind: "turn-started", turnId: "unknown", seq: 1 }));
  if (damage === "replaced") {
    cursor = readChildLedger(ledger, cursor, 4096).cursor;
    fs.renameSync(ledger, `${ledger}.old`);
    fs.writeFileSync(ledger, line({ kind: "turn-started", turnId: "replacement", seq: 1 }));
  } else if (damage === "malformed") fs.appendFileSync(ledger, "{malformed}\n");
  else if (damage === "skipped") fs.appendFileSync(ledger, line({ kind: "item", seq: 3 }));
  else if (damage === "torn") fs.appendFileSync(ledger, '{"kind":"turn-ended","turnId":');
}
const observed = readChildLedger(ledger, cursor, 4096);
fs.writeFileSync(cursorFile, JSON.stringify(observed.cursor));
const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { now: () => now });
const host = new RuntimeHost(journal, {
  taskDeliveryAcknowledged: () => undefined,
  spawnTurnEnded: turn => { recordSpawnTurnEnded(turn, {
    child: id => ({ conversationId: id as `conversation_${string}`, launcher: { conversationId: launcher, notify: true }, contained: false }),
    record: store.recordSpawnNoticeObligation,
  }); },
});
await host.recoverConsumers();
const append = (id: string, turnId: string) => host.handle({ id: `${id}:${turnId}`, method: "append", params: { event: {
  scope: `session:${id}`, kind: "turn-ended", payload: { conversationId: id, turnId, outcome: "completed" },
  producer: { kind: "claude-stream-broker", eventKey: `engine-host:fixture:${id}:${turnId}` },
} } });
// Authoritative runtime terminal events exist independently of the damaged
// broker file. Replaying them after restart must not create another notice.
await append(damaged, "validated-turn");
await append(healthy, "validated-turn");
if (mode === "rehost") await append(healthy, "new-generation-turn");
const transcript = path.join(root, "launcher.jsonl");
const messages = () => fs.existsSync(transcript) ? fs.readFileSync(transcript, "utf8").trim().split("\n").filter(Boolean).map(text => JSON.parse(text)) : [];
let finish!: () => void;
const finished = new Promise<void>(resolve => { finish = resolve; });
const controller = new SpawnNoticeController({
  current: () => true, now: () => now,
  source: () => ({
    cursor: async () => journal.publishedSeq(),
    wait: (after, timeout, signal) => { finish(); return journal.waitForEvents(after, timeout, signal); },
  }),
  sweep: () => sweepSpawnNotices({
    now: () => now, pending: store.pendingSpawnNotices, childRecord: store.readSpawnNoticeChild,
    child: async id => {
      if (mode === "seed" && id === damaged) throw new Error("current runtime session unavailable");
      return { title: "Synthetic worker", busy: false };
    },
    recipient: id => spawnNoticeRecipient(id, {
      seats: () => ({ seats: { synthetic: { conversationId: recipient } }, revocations: [{ project: "synthetic", conversationId: launcher, revokedAt: "2026-12-08T11:00:00Z" }] }) as never,
      conversation: id => ({ id, supersededBy: null, generations: [{ path: transcript, launchProfile: { cwd: root } }] }) as never,
      hiddenPaths: () => [],
    }),
    finalMessage: () => ({ text: "Validated final.\nVerdict: pass", error: null }),
    origin: id => ({ kind: "agent", conversationId: id }),
    recordAttempt: store.recordSpawnNoticeAttempt, settle: store.settleSpawnNotices,
    deliver: async request => {
      if (!messages().some(message => message.clientMessageId === request.clientMessageId)) fs.appendFileSync(transcript, `${JSON.stringify(request)}\n`);
      return { ok: true, operationId: request.clientMessageId };
    },
  }),
  log: error => { throw error; },
});
try {
  controller.start();
  await finished;
  await controller.stop();
  console.log(JSON.stringify({
    gap: observed.cursor.gap, atEnd: observed.cursor.atEnd, activeTurn: observed.cursor.activeTurn,
    damaged: store.readSpawnNoticeTurn(damaged, "validated-turn")?.state,
    healthy: store.readSpawnNoticeTurn(healthy, "validated-turn")?.state,
    rehosted: store.readSpawnNoticeTurn(healthy, "new-generation-turn")?.state ?? null,
    messages: messages().map(message => ({ key: message.clientMessageId, recipient: message.conversationId, child: message.origin.conversationId })),
  }));
} finally { await controller.stop(); journal.close(); }
