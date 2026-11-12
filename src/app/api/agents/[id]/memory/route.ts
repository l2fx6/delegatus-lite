import type { NextRequest, NextResponse } from "next/server";

import { agentMemoryResponse, changeAgentMemoryResponse } from "@/lib/agents/memoryHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The agent's learned rules, its scope `project:agent-<id>` (docs/design/agents-entity.md §6.5). */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return agentMemoryResponse(req, (await ctx.params).id);
}

/** `{ action: "edit" | "remove" | "restore" | "revert", ruleId, expectedRevision, rule?, why? }`. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return changeAgentMemoryResponse(req, (await ctx.params).id);
}
