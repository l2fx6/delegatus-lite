import type { NextRequest, NextResponse } from "next/server";

import { lifecycleAgentResponse } from "@/lib/agents/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Archive: `{ expectedRevision }`. No new runs until it is restored. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return lifecycleAgentResponse(req, (await ctx.params).id, "archive");
}
