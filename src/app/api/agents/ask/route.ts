import type { NextRequest, NextResponse } from "next/server";

import { askAgentResponse } from "@/lib/agents/askHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Ask an agent (`ask_agent`); only the Delegatus MCP server calls this. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  return askAgentResponse(req);
}
