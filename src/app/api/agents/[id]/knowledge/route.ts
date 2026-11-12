import type { NextRequest, NextResponse } from "next/server";

import { addKnowledgeResponse, listKnowledgeResponse, patchShelfResponse } from "@/lib/agents/knowledgeHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

/** The shelf: live sources with versions and provenance, the trash, the budget, usage and limits. */
export async function GET(_req: NextRequest, ctx: Context): Promise<NextResponse> {
  return listKnowledgeResponse((await ctx.params).id);
}

/** Add a source: multipart `file` (+ title, summary, effectiveDate, pinned, clientRequestId,
    allowCredential), or JSON `{ title, text, summary?, effectiveDate?, pinned?, clientRequestId?, allowCredential? }`. */
export async function POST(req: NextRequest, ctx: Context): Promise<NextResponse> {
  return addKnowledgeResponse(req, (await ctx.params).id);
}

/** The feeding switch `{ expectedRevision, feeding }`, or `{ seen: true }`. */
export async function PATCH(req: NextRequest, ctx: Context): Promise<NextResponse> {
  return patchShelfResponse(req, (await ctx.params).id);
}
