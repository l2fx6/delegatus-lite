import { workspaceRoute, requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import { NextRequest, NextResponse } from "next/server";

import { requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { validAgentMemoryMax } from "@/lib/runtime/agentMemoryConfig";
import { projectAgentMemoryMax, setProjectAgentMemoryMax } from "@/lib/projects/settings";
import { githubRepositoryOfRemote } from "@/lib/projects/githubRemote";
import { canonicalProject, recordedProjectRemote } from "@/lib/projects/aliases";
import {
  bridgeReportsSetting,
  projectTimeTargets,
  setBridgeReports,
  setProjectTimeTargets,
  setTrackTime,
  trackTimeSetting,
  validTicketProject,
  type BridgeReportsSetting,
  type ProjectSwitchSetting,
} from "@/lib/projects/settings";
import { validTicketKey } from "@/lib/timeTracking/tickets";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { recordTeamEvent, teamActor } from "@/lib/team";
import path from "node:path";
import { listFiles } from "@/lib/scanner";
import { lastScannedProjectCatalog } from "@/lib/scanner/scanCache";
import { projectCurationSnapshot } from "@/lib/projects/curation";
import { projectPresentation, setProjectPresentation, validProjectName } from "@/lib/projects/presentation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

/** What the board's setting rows draw: the project's presentation, its agent
    memory cap, the bridge report switch, and its GitHub repository. */
export interface ProjectSettingsResponse {
  /** Null uses the folder-derived name; an explicit name is display-only. */
  name: string | null;
  archived: boolean;
  agentMemoryMaxBytes?: number | null;
  ok: true;
  project: string;
  bridgeReports: BridgeReportsSetting;
  /** `<owner>/<repo>` of the project's recorded remote, null without one. */
  github: string | null;
  /** Time tracking (docs/design/time-tracking.md §2): on unless turned off. */
  trackTime: ProjectSwitchSetting;
  ticketProject: string | null;
  defaultTicket: string | null;
}

function answer(project: string): ProjectSettingsResponse {
  const key = canonicalProject(project);
  const presentation = projectPresentation(key);
  return {
    ok: true,
    project: key,
    name: presentation.name?.value ?? null,
    archived: presentation.archived?.value ?? false,
    agentMemoryMaxBytes: projectAgentMemoryMax(key),
    bridgeReports: bridgeReportsSetting(key),
    github: githubRepositoryOfRemote(recordedProjectRemote(key)),
    trackTime: trackTimeSetting(key),
    ...projectTimeTargets(key),
  };
}

function projectParam(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function workspaceGET(request: NextRequest): Promise<NextResponse> {
  const project = projectParam(request.nextUrl.searchParams.get("project"));
  if (!project || project.length > 256) {
    return NextResponse.json({ error: "INVALID_REQUEST", message: "project is required" }, { status: 400, headers });
  }
  return NextResponse.json(answer(project), { headers });
}

/** The operator's switches, any of them in one write. Agents read the
    settings and have no write path (§9). */
async function workspacePUT(request: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) { rejection.headers.set("Cache-Control", "no-store"); return rejection; }
  let payload: unknown = null;
  try {
    payload = await request.json();
  } catch {
    // fall through to the shape check
  }
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  const project = projectParam(record?.project);
  const bridge = record?.bridgeReports;
  const memory = record?.agentMemoryMaxBytes;
  const name = record?.name;
  const archived = record?.archived;
  const trackTime = record?.trackTime;
  const ticketProject = record?.ticketProject;
  const defaultTicket = record?.defaultTicket;
  const timeOk = (trackTime === undefined || typeof trackTime === "boolean")
    && (ticketProject === undefined || ticketProject === "" || validTicketProject(ticketProject))
    && (defaultTicket === undefined || defaultTicket === null || defaultTicket === "" || validTicketKey(defaultTicket));
  if (!validAgentMemoryMax(memory)) return NextResponse.json({ error: "INVALID_REQUEST", message: "agentMemoryMaxBytes must be null or integer bytes from 1 GiB through 1 TiB" }, { status: 400, headers });
  const shapeOk = (name === undefined || validProjectName(name))
    && (archived === undefined || typeof archived === "boolean")
    && (bridge === undefined || typeof bridge === "boolean")
    && timeOk
    && (name !== undefined || archived !== undefined || bridge !== undefined || memory !== undefined
      || trackTime !== undefined || ticketProject !== undefined || defaultTicket !== undefined);
  if (!project || project.length > 256 || !shapeOk) {
    return NextResponse.json({ error: "INVALID_REQUEST", message: "project and a valid setting are required; name must be 1-80 characters or null, archived must be boolean" }, { status: 400, headers });
  }
  if (name !== undefined || archived !== undefined) {
    const authority = requireOperatorAuthority(request);
    if (!authority.ok) return NextResponse.json({ error: authority.error, code: "operator_only" }, { status: authority.status, headers });
    if (archived === true) {
      let files;
      try { files = await listFiles({ fresh: true }); }
      catch { return NextResponse.json({ error: "ACTIVITY_UNAVAILABLE", message: "could not verify project activity" }, { status: 503, headers }); }
      if (files.some(file => canonicalProject(file.project) === canonicalProject(project) && (file.proc === "running" || file.activity === "live"))) {
        return NextResponse.json({ error: "PROJECT_ACTIVE", message: "a running project cannot be archived" }, { status: 409, headers });
      }
    }
    const scope = requestWorkspaceScope(request);
    if (!requireOperatorAuthority(request).ok || (scope && (!scope.canAct(project) || !["owner", "manager"].includes(scope.access(project))))) {
      return NextResponse.json({ error: "project access changed", code: "workspace_denied" }, { status: 403, headers });
    }
  }
  if (trackTime !== undefined || ticketProject !== undefined || defaultTicket !== undefined) {
    const authority = requireOperatorAuthority(request);
    if (!authority.ok) return NextResponse.json({ error: authority.error, code: "operator_only" }, { status: authority.status, headers });
    const targets: { ticketProject?: string | null; defaultTicket?: string | null } = {};
    if (ticketProject !== undefined) targets.ticketProject = (ticketProject as string | null) || null;
    if (defaultTicket !== undefined) targets.defaultTicket = (defaultTicket as string | null) || null;
    if ((typeof trackTime === "boolean" && !setTrackTime(project, trackTime, "operator"))
      || (Object.keys(targets).length && !setProjectTimeTargets(project, targets))) {
      return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the setting" }, { status: 500, headers });
    }
  }
  if (memory !== undefined) {
    const authority = requireOperatorAuthority(request);
    if (!authority.ok) return NextResponse.json({ error: authority.error, code: "operator_only" }, { status: authority.status, headers });
  }
  if ((typeof bridge === "boolean" && !setBridgeReports(project, bridge, "operator"))
    || (memory !== undefined && !setProjectAgentMemoryMax(project, memory))) {
    return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the setting" }, { status: 500, headers });
  }
  if (name !== undefined || archived !== undefined) {
    const actor = teamActor(request);
    const key = canonicalProject(project);
    const root = name === null ? projectCurationSnapshot().manualProjects.find(row => canonicalProject(row.project) === key)?.root
      ?? lastScannedProjectCatalog()?.find(row => canonicalProject(row.project) === key)?.projectRoot : undefined;
    try {
      await setProjectPresentation(key, { ...(name !== undefined ? { name: name as string | null } : {}),
        ...(typeof archived === "boolean" ? { archived } : {}), ...(root ? { folderName: path.basename(root) } : {}) },
      actor.kind === "member" ? actor.memberId : "operator", () => {
        const scope = requestWorkspaceScope(request);
        if (!requireOperatorAuthority(request).ok || (scope && (!scope.canAct(key) || !["owner", "manager"].includes(scope.access(key))))) throw new Error("PROJECT_ACCESS_CHANGED");
      });
    } catch (error) {
      if (error instanceof Error && error.message === "PROJECT_ACCESS_CHANGED") return NextResponse.json({ error: "project access changed", code: "workspace_denied" }, { status: 403, headers });
      return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the project presentation" }, { status: 500, headers });
    }
    if (name !== undefined) recordTeamEvent({ actor, action: "project.renamed", project: key });
    if (archived !== undefined) recordTeamEvent({ actor, action: archived ? "project.archived" : "project.unarchived", project: key });
  }
  return NextResponse.json(answer(project), { headers });
}

export const GET = workspaceRoute("/api/projects/settings", workspaceGET);

export const PUT = workspaceRoute("/api/projects/settings", workspacePUT);

/** Activity restores a shelved project for every member who can act in it.
 * The browser supplies only identity; the scanner supplies the activity proof.
 * Manual settings remain owner/manager writes through PUT. */
async function workspacePOST(request: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  const authority = requireOperatorAuthority(request);
  if (!authority.ok) return NextResponse.json({ error: authority.error, code: "operator_only" }, { status: authority.status, headers });
  let body: unknown;
  try { body = await request.json(); } catch { /* invalid below */ }
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const project = canonicalProject(projectParam(record?.project));
  if (!project || project.length > 256 || Object.keys(record ?? {}).some(key => key !== "project")) {
    return NextResponse.json({ error: "INVALID_REQUEST" }, { status: 400, headers });
  }
  const allowed = () => {
    const scope = requestWorkspaceScope(request);
    if (!requireOperatorAuthority(request).ok || (scope && !scope.canAct(project))) throw new Error("PROJECT_ACCESS_CHANGED");
  };
  try {
    allowed();
    const before = projectPresentation(project).archived;
    if (!before?.value) return NextResponse.json({ ok: true }, { headers });
    const files = await listFiles({ fresh: true });
    if (!files.some(file => canonicalProject(file.project) === project && (file.proc === "running" || file.activity === "live"))) {
      return NextResponse.json({ error: "PROJECT_INACTIVE" }, { status: 409, headers });
    }
    await setProjectPresentation(project, { archived: false }, "activity", () => {
      allowed();
      if (JSON.stringify(projectPresentation(project).archived) !== JSON.stringify(before)) throw new Error("PROJECT_PRESENTATION_CHANGED");
    });
    return NextResponse.json({ ok: true }, { headers });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    if (reason === "PROJECT_ACCESS_CHANGED") return NextResponse.json({ code: "workspace_denied" }, { status: 403, headers });
    if (reason === "PROJECT_PRESENTATION_CHANGED") return NextResponse.json({ error: reason }, { status: 409, headers });
    return NextResponse.json({ error: "ACTIVITY_UNAVAILABLE" }, { status: 503, headers });
  }
}

export const POST = workspaceRoute("/api/projects/settings", workspacePOST);
