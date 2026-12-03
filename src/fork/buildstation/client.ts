/**
 * BuildStation API client.
 *
 * Thin wrapper over the Delegatus server's BuildStation routes
 * (`/api/fork/buildstation/…`): the browser never calls BuildStation itself
 * (its CORS preflight answers no `Access-Control-Allow-*` headers). The API
 * key stays in `localStorage`, is never committed to code, and goes to the
 * Delegatus server in a request header each time; the server forwards it and
 * keeps nothing. All methods throw `BuildStationError` on failure; the caller
 * decides how to surface it.
 */

import { getLocale, translate } from "@/lib/i18n";

import type { BSBuild, BSPreset, BSProject, KeyCheck } from "./types";

const API = "/api/fork/buildstation";
const API_KEY_STORAGE = "fork-buildstation-api-key";
/** The header that carries the key to the Delegatus server; the server turns it into `X-API-Key`. */
export const KEY_HEADER = "X-BuildStation-Key";

export type BuildStationErrorCode = "not_configured" | "rejected" | "unreachable" | "upstream" | "failed";

export class BuildStationError extends Error {
  constructor(readonly code: BuildStationErrorCode, message: string) {
    super(message);
    this.name = "BuildStationError";
  }
}

const text = (key: "fork.buildstation.apiKeyNotConfigured" | "fork.buildstation.callRejected" | "fork.buildstation.callUnreachable") => translate(getLocale(), key);

/* ── API key storage ─────────────────────────────────────────── */

export function loadApiKey(): string | null {
  try { return localStorage.getItem(API_KEY_STORAGE); } catch { return null; }
}

export const API_KEY_EVENT = "fork-buildstation-key";

function announceKeyChange(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(API_KEY_EVENT));
}

export function saveApiKey(key: string): void {
  localStorage.setItem(API_KEY_STORAGE, key);
  announceKeyChange();
}

export function clearApiKey(): void {
  localStorage.removeItem(API_KEY_STORAGE);
  announceKeyChange();
}

/** Calls back when the key is saved or cleared here, or changed in another tab. Returns the unsubscribe. */
export function onApiKeyChange(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => { if (event.key === null || event.key === API_KEY_STORAGE) listener(); };
  window.addEventListener(API_KEY_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(API_KEY_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

/* ── Key verification ────────────────────────────────────────── */

/**
 * Asks BuildStation, through the Delegatus server, whether it accepts `key`.
 * "rejected" is BuildStation's 401/403; "unreachable" is no answer that says
 * anything about the key; "failed" means the Delegatus server itself could not
 * be asked. Only "rejected" may be told to the user as a wrong key.
 */
export async function verifyApiKey(key: string): Promise<KeyCheck | "failed"> {
  try {
    const response = await fetch(`${API}/verify`, { headers: { [KEY_HEADER]: key } });
    const body = (await response.json()) as { state?: unknown } | null;
    const state = body?.state;
    if (!response.ok || (state !== "valid" && state !== "rejected" && state !== "unreachable")) return "failed";
    return state;
  } catch {
    return "failed";
  }
}

/* ── HTTP helpers ────────────────────────────────────────────── */

async function failure(response: Response): Promise<BuildStationError> {
  const body = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
  if (body?.code === "rejected") return new BuildStationError("rejected", text("fork.buildstation.callRejected"));
  if (body?.code === "unreachable") return new BuildStationError("unreachable", text("fork.buildstation.callUnreachable"));
  return new BuildStationError(body?.code === "upstream" ? "upstream" : "failed", body?.error ?? `HTTP ${response.status}`);
}

async function send(path: string, options: RequestInit = {}): Promise<Response> {
  const key = loadApiKey();
  if (!key) throw new BuildStationError("not_configured", text("fork.buildstation.apiKeyNotConfigured"));
  const response = await fetch(`${API}/proxy${path}`, {
    ...options,
    headers: { "Content-Type": "application/json", ...options.headers, [KEY_HEADER]: key },
  });
  if (!response.ok) throw await failure(response);
  return response;
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const json = await (await send(path, options)).json();
  return (json as { data: T }).data;
}

/* ── Projects ────────────────────────────────────────────────── */

export async function listProjects(query?: string): Promise<BSProject[]> {
  const params = query ? `?q=${encodeURIComponent(query)}` : "";
  return request<BSProject[]>(`/api/projects${params}`);
}

export async function getProject(projectId: string): Promise<BSProject> {
  return request<BSProject>(`/api/projects/${encodeURIComponent(projectId)}`);
}

/* ── Presets ──────────────────────────────────────────────────── */

export async function listPresets(projectId: string): Promise<BSPreset[]> {
  return request<BSPreset[]>(`/api/projects/${encodeURIComponent(projectId)}/presets`);
}

/* ── Builds ──────────────────────────────────────────────────── */

export async function listBuilds(projectId: string, limit = 20): Promise<BSBuild[]> {
  return request<BSBuild[]>(`/api/projects/${encodeURIComponent(projectId)}/builds?limit=${limit}`);
}

export async function getBuild(projectId: string, buildId: string): Promise<BSBuild> {
  return request<BSBuild>(`/api/projects/${encodeURIComponent(projectId)}/builds/${encodeURIComponent(buildId)}`);
}

export async function triggerBuild(projectId: string, body: { branch: string; platform: string; buildType?: string; notes?: string; presetId?: string }): Promise<BSBuild> {
  return request<BSBuild>(`/api/projects/${encodeURIComponent(projectId)}/builds`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function triggerPreset(projectId: string, presetId: string, body?: { notes?: string; appVersion?: string; bundleVersionCode?: number }): Promise<BSBuild> {
  return request<BSBuild>(`/api/projects/${encodeURIComponent(projectId)}/presets/${encodeURIComponent(presetId)}/trigger`, {
    method: "POST",
    body: JSON.stringify(body ?? {}),
  });
}

export async function cancelBuild(projectId: string, buildId: string): Promise<void> {
  await send(`/api/projects/${encodeURIComponent(projectId)}/builds/${encodeURIComponent(buildId)}/cancel`, { method: "POST" });
}

export async function retryBuild(projectId: string, buildId: string): Promise<BSBuild> {
  return request<BSBuild>(`/api/projects/${encodeURIComponent(projectId)}/builds/${encodeURIComponent(buildId)}/retry`, {
    method: "POST",
  });
}

/** Active builds across all projects the key can see. */
export async function activeBuilds(): Promise<BSBuild[]> {
  return request<BSBuild[]>("/api/builds");
}
