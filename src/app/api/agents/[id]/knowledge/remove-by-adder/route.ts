import type { NextRequest, NextResponse } from "next/server";

import { removeByAdderResponse } from "@/lib/agents/knowledgeHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `{ expectedShelfRevision, adder: { kind?, project?, conversationId?, runId?, memberId? } }`. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return removeByAdderResponse(req, (await ctx.params).id);
}
