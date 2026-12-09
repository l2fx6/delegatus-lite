import fs from "node:fs";
import path from "node:path";
import { recordSpawnTurnEnded } from "@/lib/runtime/serverConsumers";
import { SpawnNoticeController } from "../controller";
import * as store from "../store";
import { sweepSpawnNotices } from "../sweep";

// Every invocation is a fresh Viewer process over one synthetic durable store.
const [phase, root, offset] = process.argv.slice(2) as [string, string, string];
const clock = Date.parse("2026-12-04T12:00:00Z") + Number(offset);
const child = "conversation_retry_child", fresh = "conversation_new_child";
const record = (id: string) => recordSpawnTurnEnded({
  conversationId: id, turnId: "finished", outcome: "completed", startedAt: null, endedAt: new Date(clock).toISOString(),
}, {
  child: () => ({ conversationId: id as `conversation_${string}`, launcher: { conversationId: "conversation_launcher", notify: true }, contained: false }),
  record: store.recordSpawnNoticeObligation,
});
if (phase === "burst") record(child);
const transcript = path.join(root, "launcher.jsonl");
const messages = () => fs.existsSync(transcript) ? fs.readFileSync(transcript, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const requests: { child: string; key: string; text: string }[] = [];
let pages = 0;
let finish!: () => void;
const finished = new Promise<void>(resolve => { finish = resolve; });
const controller = new SpawnNoticeController({
  current: () => true, now: () => clock,
  source: () => ({
    cursor: async () => 0,
    wait: async (_after, _timeout, signal) => {
      if (phase === "burst" && pages < 19) {
        pages++;
        if (pages === 5) record(fresh);
        return { reset: false, floorSeq: 0, events: [{ seq: pages, kind: "turn-ended",
          scope: { type: "session", id: pages === 5 ? fresh : "conversation_unrelated" } } as never] };
      }
      finish();
      return new Promise(resolve => {
        const done = () => resolve({ reset: false, floorSeq: 0, events: [] });
        signal.addEventListener("abort", done, { once: true });
        if (signal.aborted) done();
      });
    },
  }),
  sweep: () => sweepSpawnNotices({
    now: () => clock, pending: store.pendingSpawnNotices, childRecord: store.readSpawnNoticeChild,
    child: async () => ({ title: "Synthetic child", busy: false }),
    recipient: () => ({ kind: "deliver", conversationId: "conversation_launcher", path: transcript }),
    finalMessage: () => ({ text: "Finished.\nVerdict: pass", error: null }),
    origin: id => ({ kind: "agent", conversationId: id }),
    recordAttempt: store.recordSpawnNoticeAttempt, settle: store.settleSpawnNotices,
    deliver: async request => {
      const id = request.origin.conversationId!;
      requests.push({ child: id, key: request.clientMessageId, text: request.text });
      if (id === child && (phase === "burst" || phase === "outage")) return { ok: false, error: "temporary transport outage", uncertain: true };
      if (!messages().some(message => message.clientMessageId === request.clientMessageId)) fs.appendFileSync(transcript, `${JSON.stringify(request)}\n`);
      return { ok: true, operationId: `operation_${id}` };
    },
  }),
  log: error => { throw error; },
});
try {
  controller.start();
  await finished;
  await controller.stop();
  console.log(JSON.stringify({
    pages, requests, messages: messages().length,
    state: store.readSpawnNoticeTurn(child, "finished")?.state,
    reason: store.readSpawnNoticeTurn(child, "finished")?.reason,
    attempt: store.readSpawnNoticeChild(child)?.attempt ?? null,
    freshState: store.readSpawnNoticeTurn(fresh, "finished")?.state,
  }));
} finally { await controller.stop(); }
