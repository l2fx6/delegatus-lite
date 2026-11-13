import type { NextRequest, NextResponse } from "next/server";

import { feedAgentResponse } from "@/lib/agents/feedHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Add knowledge to an agent (`feed_agent`); only the Delegatus MCP server calls this. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  return feedAgentResponse(req);
}
