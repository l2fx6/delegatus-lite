import os from "node:os";

import { workspaceRoute } from "@/lib/team/workspaceRoute";
import { NextRequest, NextResponse } from "next/server";

import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { createMergeReadinessReader, type MergeReadinessReader } from "@/lib/forge/mergeReadiness";
import { githubRunner } from "@/lib/monitor/githubEvidence";
import { getPipeline } from "@/lib/pipelines/engine";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { refuseAnonymous, teamActor } from "@/lib/team";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/* docs/design/board-columns.md §7.3: the review screen reads a lane's merge
   readiness once per open. One reader per server process, so reads coalesce
   per lane and answers are kept 30 s; the read holds no lock. */
const READ_TIMEOUT_MS = 30_000;
const host = globalThis as typeof globalThis & { __llvMergeReadiness?: MergeReadinessReader };
function reader(): MergeReadinessReader {
  return host.__llvMergeReadiness ??= createMergeReadinessReader({ run: githubRunner(os.tmpdir(), READ_TIMEOUT_MS) });
}

async function workspaceGET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  /* The operator's screen reads it; an agent reads its lane through get_pipeline. */
  if (req.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)) return NextResponse.json({ error: "merge readiness is read by the operator's review screen" }, { status: 403 });
  const anonymous = refuseAnonymous(teamActor(req));
  if (anonymous) return anonymous;
  const { id } = await ctx.params;
  const authority = directOperatorActivityAuthority(req);
  if (!authority.ok) return NextResponse.json({ error: authority.error }, { status: authority.status });
  const pipeline = getPipeline(id);
  if (!pipeline) return NextResponse.json({ error: "pipeline not found" }, { status: 404 });
  const readiness = await reader().read(pipeline);
  const still = directOperatorActivityAuthority(req);
  if (!still.ok) return NextResponse.json({ error: still.error }, { status: still.status });
  return NextResponse.json(readiness, { headers: { "cache-control": "private, no-store" } });
}

export const GET = workspaceRoute("/api/pipelines/[id]/merge-readiness", workspaceGET);
