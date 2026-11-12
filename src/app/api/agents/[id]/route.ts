import type { NextRequest, NextResponse } from "next/server";

import { deleteAgentResponse, getAgentResponse, patchAgentResponse } from "@/lib/agents/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, ctx: Context): Promise<NextResponse> {
  return getAgentResponse((await ctx.params).id);
}

/** Edit: `{ expectedRevision, fields }`, or `{ expectedRevision, restoreRevision }`. */
export async function PATCH(req: NextRequest, ctx: Context): Promise<NextResponse> {
  return patchAgentResponse(req, (await ctx.params).id);
}

/** Delete permanently: `{ expectedRevision, confirmName }`; archived agents only. */
export async function DELETE(req: NextRequest, ctx: Context): Promise<NextResponse> {
  return deleteAgentResponse(req, (await ctx.params).id);
}
