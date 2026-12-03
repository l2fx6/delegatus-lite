import { describe, expect, test } from "bun:test";

import { translate, type MessageKey, type TFunction } from "@/lib/i18n/core";
import { filterItems } from "../palette/items";
import { agoText, buildStationItems, buildStationNotices, type BuildStationView, type Loadable } from "./paletteItems";
import type { BSBuild, BSBuildStatus, BSPreset, BSProject } from "./types";

const en: TFunction = (key: MessageKey, params) => translate("en", key, params);
const uk: TFunction = (key: MessageKey, params) => translate("uk", key, params);

const NOW = Date.parse("2026-06-01T12:00:00Z");

const project = (id: string, name: string, repoName: string | null = null): BSProject => ({
  id, name, slug: id, description: null, framework: "unity", repoOwner: null, repoName, defaultBranch: "main", isFavorite: false, _count: { members: 1, builds: 1 },
});
const preset = (id: string, name: string, platform: BSPreset["settings"]["platform"] = "android", branch = "main"): BSPreset => ({ id, name, description: null, isTemplate: false, settings: { platform, branch } });
const build = (n: number, status: string, createdAt = "2026-06-01T11:55:00Z"): BSBuild => ({ id: `b${n}`, projectId: "p1", buildNumber: n, status: status as BSBuildStatus, platform: "ios", branch: "release", createdAt });

const ready = <T,>(data: T): Loadable<T> => ({ status: "ready", data });
const view = (builds: Loadable<BSBuild[]>, presets: Loadable<BSPreset[]>): BuildStationView => ({ level: "project", project: { id: "p1", name: "Game" }, builds, presets });

describe("agoText", () => {
  test("picks the unit by size and never goes negative", () => {
    expect(agoText("2026-06-01T11:59:30Z", NOW, en)).toBe("30s ago");
    expect(agoText("2026-06-01T11:55:00Z", NOW, en)).toBe("5m ago");
    expect(agoText("2026-06-01T09:00:00Z", NOW, en)).toBe("3h ago");
    expect(agoText("2026-05-29T12:00:00Z", NOW, en)).toBe("3d ago");
    expect(agoText("2026-06-01T12:05:00Z", NOW, en)).toBe("0s ago");
  });

  test("is empty when the time cannot be read", () => {
    expect(agoText("not a time", NOW, en)).toBe("");
  });
});

describe("buildStationItems", () => {
  test("lists the projects with their repository, or the slug when there is none", () => {
    const items = buildStationItems({ level: "projects", projects: ready([project("p1", "Game", "game-repo"), project("p2", "Tool")]) }, en, NOW);
    expect(items.map((item) => [item.id, item.label, item.detail])).toEqual([
      ["bs:project:p1", "Game", "game-repo"],
      ["bs:project:p2", "Tool", "p2"],
    ]);
    expect(items[0]!.run).toEqual({ type: "page", page: "buildstation", payload: { kind: "project", id: "p1", name: "Game" } });
  });

  test("shows a project's presets above its builds, each preset carrying what it starts", () => {
    const items = buildStationItems(view(ready([build(7, "running"), build(6, "success")]), ready([preset("s1", "Nightly", "android", "dev")])), en, NOW);
    expect(items.map((item) => item.id)).toEqual(["bs:preset:s1", "bs:build:b7", "bs:build:b6"]);
    expect(items[0]).toMatchObject({ label: "Trigger build: Nightly", detail: "android · dev", run: { type: "page", page: "buildstation", payload: { kind: "trigger", projectId: "p1", presetId: "s1", presetName: "Nightly" } } });
    expect(items[1]).toMatchObject({ label: "#7 Running", detail: "ios · release · 5m ago", run: { type: "page", page: "buildstation", payload: { kind: "build" } } });
  });

  test("shows a status the client does not know as the server wrote it", () => {
    const items = buildStationItems(view(ready([build(1, "exploded")]), ready([])), en, NOW);
    expect(items[0]!.label).toBe("#1 exploded");
  });

  test("shows what has arrived while the other list is still loading or has failed", () => {
    const items = buildStationItems(view({ status: "loading" }, ready([preset("s1", "Nightly")])), en, NOW);
    expect(items.map((item) => item.id)).toEqual(["bs:preset:s1"]);
    const builds = buildStationItems(view(ready([build(1, "failed")]), { status: "error", message: "boom" }), en, NOW);
    expect(builds.map((item) => item.id)).toEqual(["bs:build:b1"]);
  });

  test("shows nothing before the projects arrive", () => {
    expect(buildStationItems({ level: "projects", projects: { status: "loading" } }, en, NOW)).toEqual([]);
  });

  test("a query finds a build by its number, status or branch in either language", () => {
    const items = buildStationItems(view(ready([build(12, "running"), build(11, "failed")]), ready([])), en, NOW);
    expect(filterItems(items, "#12").map((item) => item.id)).toEqual(["bs:build:b12"]);
    expect(filterItems(items, "failed").map((item) => item.id)).toEqual(["bs:build:b11"]);
    expect(filterItems(items, "release")).toHaveLength(2);
    expect(filterItems(items, "Помилка").map((item) => item.id)).toEqual(["bs:build:b11"]);
  });

  test("a query finds a preset by name, platform, or the word for starting a build", () => {
    const items = buildStationItems(view(ready([]), ready([preset("s1", "Nightly", "ios", "dev"), preset("s2", "Store", "android", "main")])), uk, NOW);
    expect(filterItems(items, "nightly").map((item) => item.id)).toEqual(["bs:preset:s1"]);
    expect(filterItems(items, "android").map((item) => item.id)).toEqual(["bs:preset:s2"]);
    expect(filterItems(items, "trigger build")).toHaveLength(2);
  });
});

describe("buildStationNotices", () => {
  test("says each list's own state", () => {
    expect(buildStationNotices({ level: "projects", projects: { status: "loading" } }, en)).toEqual([{ key: "projects-loading", role: "status", text: translate("en", "fork.palette.loading") }]);
    expect(buildStationNotices({ level: "projects", projects: ready([]) }, en)).toEqual([{ key: "projects-empty", role: "status", text: "No projects found" }]);
    expect(buildStationNotices({ level: "projects", projects: { status: "error", message: "401" } }, en)).toEqual([{ key: "projects-error", role: "alert", text: "Could not load from BuildStation: 401" }]);
  });

  test("an empty preset list is not worth a line, an empty build list is", () => {
    expect(buildStationNotices(view(ready([]), ready([])), en).map((notice) => notice.key)).toEqual(["builds-empty"]);
    expect(buildStationNotices(view(ready([build(1, "success")]), ready([])), en)).toEqual([]);
  });

  test("a failed list does not hide the one that loaded", () => {
    const notices = buildStationNotices(view(ready([build(1, "success")]), { status: "error", message: "boom" }), en);
    expect(notices.map((notice) => notice.key)).toEqual(["presets-error"]);
  });
});
