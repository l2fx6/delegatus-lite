import type { NextRequest, NextResponse } from "next/server";

import { discardAskBranchResponse } from "@/lib/agents/askHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Discard a Work ask's branch: its checkout and its branch are removed. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ runId: string }> }): Promise<NextResponse> {
  return discardAskBranchResponse(req, (await ctx.params).runId);
}
