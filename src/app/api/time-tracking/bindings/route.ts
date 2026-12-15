import { NextRequest, NextResponse } from "next/server";

import { keysOwnerGate } from "@/lib/keys/access";
import { mutateLedger } from "@/lib/timeTracking/ledger";
import { validTicketKey } from "@/lib/timeTracking/tickets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

/**
 * The operator's correction of a board task's ticket (docs/design/
 * time-tracking.md §5.3): later days log to the new ticket; time already
 * logged stays where the ticket system holds it. `ticket: null` forgets the
 * binding, so the next pass binds the task again.
 */
export async function PUT(request: NextRequest): Promise<NextResponse> {
  const refusal = keysOwnerGate(request);
  if (refusal) { refusal.headers.set("Cache-Control", "no-store"); return refusal; }
  let payload: unknown = null;
  try { payload = await request.json(); } catch { /* shape check below */ }
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  const taskId = typeof record?.taskId === "string" ? record.taskId.trim() : "";
  const ticket = record?.ticket;
  if (!taskId || taskId.length > 100 || !(ticket === null || validTicketKey(ticket))) {
    return NextResponse.json({ error: "INVALID_REQUEST", message: "taskId and a ticket key (or null) are required" }, { status: 400, headers });
  }
  try {
    await mutateLedger(ledger => {
      const current = ledger.bindings[taskId];
      if (ticket === null) { delete ledger.bindings[taskId]; return; }
      ledger.bindings[taskId] = { ticket, source: "operator", project: current?.project ?? "", title: current?.title ?? "", at: new Date().toISOString() };
    });
  } catch {
    return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the binding" }, { status: 500, headers });
  }
  return NextResponse.json({ ok: true }, { headers });
}
