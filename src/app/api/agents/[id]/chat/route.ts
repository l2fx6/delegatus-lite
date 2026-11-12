import type { NextRequest, NextResponse } from "next/server";

import { startAgentChatResponse } from "@/lib/agents/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Start the agent's main chat: `{ clientAttemptId, prompt, fresh? }`.
    `fresh: true` is Start fresh; the replaced chat stays linked. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return startAgentChatResponse(req, (await ctx.params).id);
}
