import type { NextRequest, NextResponse } from "next/server";

import { listKnowledgeRunsResponse } from "@/lib/agents/knowledgeHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Each run's definition revision and the knowledge versions it started with, newest first. */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return listKnowledgeRunsResponse((await ctx.params).id);
}
