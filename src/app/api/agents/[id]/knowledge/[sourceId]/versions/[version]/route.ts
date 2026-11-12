import type { NextRequest, NextResponse } from "next/server";

import { readKnowledgeVersionResponse } from "@/lib/agents/knowledgeHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A version's extracted text (`?as=text`, the default) or its original file (`?as=original`). */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string; sourceId: string; version: string }> }): Promise<NextResponse> {
  const { id, sourceId, version } = await ctx.params;
  return readKnowledgeVersionResponse(req, id, sourceId, version);
}
