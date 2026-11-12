import type { NextRequest, NextResponse } from "next/server";

import { restoreKnowledgeResponse } from "@/lib/agents/knowledgeHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Restore what one removal took, within its 30 days. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string; removalId: string }> }): Promise<NextResponse> {
  const { id, removalId } = await ctx.params;
  return restoreKnowledgeResponse(req, id, removalId);
}
