import type { NextRequest } from "next/server";

import { handleBuildStation } from "@/fork/buildstation/server/handler";

/*
 * The mount for the optional BuildStation module: everything lives in
 * `src/fork/buildstation/`. Deleting that folder and this file removes the
 * feature; nothing else imports either.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path: string[] }> };

const handle = async (req: NextRequest, ctx: Context) => handleBuildStation(req, (await ctx.params).path);

export const GET = handle;
export const POST = handle;
