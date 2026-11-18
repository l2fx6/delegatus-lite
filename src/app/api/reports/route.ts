import { NextRequest, NextResponse } from "next/server";

import { catalogProjectNames } from "@/lib/reports/projectNames";
import { listReports, type ReportEntry } from "@/lib/reports/listReports";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { filterWorkspaceRows, requestWorkspaceScope, workspaceRoute } from "@/lib/team/workspaceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The Reports tab's list: the HTML and Markdown reports in each known
 * project's top-level `reports/` folder, grouped into logical reports with
 * retained primary/companion files (src/lib/reports/listReports.ts).
 * Read only. Opening one is the artifact route's job, which admits the same
 * roots, so this list names nothing that route would refuse.
 */
export interface ReportsResponse {
  ok: true;
  reports: ReportEntry[];
  truncated: boolean;
  /** Readable project names where the catalog has one; the client falls back to the key. */
  names: Record<string, string>;
}

async function workspaceGET(request: NextRequest): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request);
  if (rejected) { rejected.headers.set("Cache-Control", "no-store"); return rejected; }
  const [list, catalog] = await Promise.all([listReports(), catalogProjectNames()]);
  const reports = filterWorkspaceRows(requestWorkspaceScope(request), list.reports);
  const names: Record<string, string> = {};
  for (const report of reports) {
    const name = catalog.get(report.project);
    if (name) names[report.project] = name;
  }
  return NextResponse.json({ ok: true, reports, truncated: list.truncated, names } satisfies ReportsResponse, { headers: { "Cache-Control": "no-store" } });
}

export const GET = workspaceRoute("/api/reports", workspaceGET, true);
