import { NextRequest, NextResponse } from "next/server";

import { keysOwnerGate } from "@/lib/keys/access";
import { runTimeTrackingNow } from "@/lib/timeTracking/controller";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

/** "Log now" (docs/design/time-tracking.md §8): closes every due workday and today, before its cutoff. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const refusal = keysOwnerGate(request);
  if (refusal) { refusal.headers.set("Cache-Control", "no-store"); return refusal; }
  const result = await runTimeTrackingNow({ includeToday: true });
  return NextResponse.json({ ok: true, result }, { headers });
}
