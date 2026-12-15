import { NextRequest, NextResponse } from "next/server";

import { readApiKey } from "@/lib/keys/reading";
import { keysOwnerGate } from "@/lib/keys/access";
import { operatorTimeZone } from "@/lib/operator/settings";
import { readLedger, type LedgerDay, type LedgerRun, type TicketWrite, type TaskBinding } from "@/lib/timeTracking/ledger";
import { localDate } from "@/lib/timeTracking/schedule";
import {
  readTimeTrackingSettings,
  validTimeTrackingChange,
  writeTimeTrackingSettings,
  type TimeTrackingSettings,
} from "@/lib/timeTracking/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

/** What the time tracking page draws (docs/design/time-tracking.md §8). The token's value never leaves the server. */
export interface TimeTrackingResponse {
  ok: true;
  settings: TimeTrackingSettings;
  token: "file" | "env" | "missing" | "failed";
  lastRun: LedgerRun | null;
  ticketWrites?: TicketWrite[];
  /** The latest days first, at most 31. */
  days: (LedgerDay & { date: string })[];
  bindings: (TaskBinding & { taskId: string })[];
}

function answer(): TimeTrackingResponse {
  const ledger = readLedger();
  return {
    ok: true,
    settings: readTimeTrackingSettings(),
    token: readApiKey("taskflow").source,
    lastRun: ledger.lastRun,
    ticketWrites: Object.values(ledger.ticketWrites).filter(write => write.status !== "created"),
    days: Object.entries(ledger.days).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 31).map(([date, day]) => ({ date, ...day })),
    bindings: Object.entries(ledger.bindings).sort((a, b) => b[1].at.localeCompare(a[1].at)).slice(0, 100).map(([taskId, binding]) => ({ taskId, ...binding })),
  };
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const refusal = keysOwnerGate(request);
  if (refusal) { refusal.headers.set("Cache-Control", "no-store"); return refusal; }
  return NextResponse.json(answer(), { headers });
}

/** The operator's change to any of the settings. */
export async function PUT(request: NextRequest): Promise<NextResponse> {
  const refusal = keysOwnerGate(request);
  if (refusal) { refusal.headers.set("Cache-Control", "no-store"); return refusal; }
  let payload: unknown = null;
  try { payload = await request.json(); } catch { /* shape check below */ }
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  if (!record || !validTimeTrackingChange(record)) {
    return NextResponse.json({ error: "INVALID_REQUEST", message: "a valid time tracking setting is required" }, { status: 400, headers });
  }
  const now = new Date();
  if (!await writeTimeTrackingSettings(record, now, localDate(now, operatorTimeZone()))) {
    return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the setting" }, { status: 500, headers });
  }
  return NextResponse.json(answer(), { headers });
}
