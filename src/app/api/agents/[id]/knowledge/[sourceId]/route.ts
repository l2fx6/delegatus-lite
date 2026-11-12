import type { NextRequest, NextResponse } from "next/server";

import { getKnowledgeSourceResponse, patchKnowledgeSourceResponse, removeKnowledgeResponse } from "@/lib/agents/knowledgeHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string; sourceId: string }> };

export async function GET(_req: NextRequest, ctx: Context): Promise<NextResponse> {
  const { id, sourceId } = await ctx.params;
  return getKnowledgeSourceResponse(id, sourceId);
}

/** `{ expectedRevision, current?, pinned?, locked?, projectWork?, title?, summary? }`. */
export async function PATCH(req: NextRequest, ctx: Context): Promise<NextResponse> {
  const { id, sourceId } = await ctx.params;
  return patchKnowledgeSourceResponse(req, id, sourceId);
}

/** `{ expectedRevision, version? }`: the source, or one version, to the trash for 30 days. */
export async function DELETE(req: NextRequest, ctx: Context): Promise<NextResponse> {
  const { id, sourceId } = await ctx.params;
  return removeKnowledgeResponse(req, id, sourceId);
}
