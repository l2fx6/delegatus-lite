import type { NextRequest, NextResponse } from "next/server";

import { addKnowledgeResponse } from "@/lib/agents/knowledgeHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A new version: multipart `file` (+ effectiveDate, expectedRevision, clientRequestId,
    allowCredential) for a file source, JSON `{ text, … }` for a text source. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string; sourceId: string }> }): Promise<NextResponse> {
  const { id, sourceId } = await ctx.params;
  return addKnowledgeResponse(req, id, sourceId);
}
