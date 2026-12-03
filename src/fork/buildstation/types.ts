/**
 * BuildStation API types.
 *
 * Mirrors the response shapes from the BuildStation REST API
 * (raccoons-builds.fly.dev). Only the fields the fork UI needs.
 */

export interface BSProject {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  framework: "unity" | "react_native";
  repoOwner: string | null;
  repoName: string | null;
  defaultBranch: string | null;
  isFavorite: boolean;
  _count: { members: number; builds: number };
}

export interface BSPreset {
  id: string;
  name: string;
  description: string | null;
  isTemplate: boolean;
  settings: BSBuildSettings;
}

export interface BSBuildSettings {
  platform: BSPlatform;
  branch: string;
  buildProfile?: string;
  buildType?: "apk" | "aab";
  cleanCheckout?: boolean;
  developmentBuild?: boolean;
  sendToGooglePlay?: boolean;
  sendToTestFlight?: boolean;
  includeChangelog?: boolean;
  maxChangelogSize?: number;
  scriptingBackend?: "il2cpp" | "mono";
  targetArchitecture?: string;
  skipPrewarm?: boolean;
  skipAddressables?: boolean;
  packSymbols?: boolean;
  customPrefix?: string;
  customArgs?: Record<string, string>;
}

export type BSPlatform = "android" | "ios" | "windows" | "macos" | "webgl";

export type BSBuildStatus = "scheduled" | "pending" | "queued" | "running" | "success" | "failed" | "cancelled";

export interface BSBuild {
  id: string;
  projectId: string;
  buildNumber: number;
  status: BSBuildStatus;
  platform: BSPlatform;
  branch: string;
  createdAt: string;
  notes?: string;
  appVersion?: string;
  bundleVersionCode?: number;
}

/** What BuildStation said about an API key: accepted, refused (401/403), or no answer that tells. */
export type KeyCheck = "valid" | "rejected" | "unreachable";
