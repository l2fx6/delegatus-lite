import type { NextRequest, NextResponse } from "next/server";

import { lifecycleAgentResponse } from "@/lib/agents/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Duplicate: `{ clientRequestId? }`. The copy gets the definition, not memory or history. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return lifecycleAgentResponse(req, (await ctx.params).id, "duplicate");
}
