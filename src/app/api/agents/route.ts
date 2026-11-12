import type { NextRequest, NextResponse } from "next/server";

import { createAgentResponse, listAgentsResponse } from "@/lib/agents/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The Agents list (`?includeArchived=true` adds archived agents). */
export async function GET(req: NextRequest): Promise<NextResponse> {
  return listAgentsResponse(req);
}

/** Create an agent: `{ name, …fields, clientRequestId? }`. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  return createAgentResponse(req);
}
