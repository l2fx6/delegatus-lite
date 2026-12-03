import { describe, expect, test } from "bun:test";
import { betterTitle, isScaffoldTitle } from "./betterTitle";
import type { FrameRole } from "@/lib/roleFrames";

describe("isScaffoldTitle", () => {
  test("detects scaffold prefixes", () => {
    expect(isScaffoldTitle("You are a Builder in plain mode. Implement the brief…")).toBe(true);
    expect(isScaffoldTitle("you are an Issue-reporter…")).toBe(true);
    expect(isScaffoldTitle("Do the work in the pinned specification")).toBe(true);
    expect(isScaffoldTitle("Codex session")).toBe(true);
    expect(isScaffoldTitle("Implement the brief for the fork")).toBe(true);
  });

  test("accepts real titles", () => {
    expect(isScaffoldTitle("Personal Delegatus fork")).toBe(false);
    expect(isScaffoldTitle("Fix the login button colour")).toBe(false);
    expect(isScaffoldTitle("UX audit")).toBe(false);
  });
});

describe("betterTitle", () => {
  const base = { fileTitle: "You are a Builder in plain mode.", role: "builder" as FrameRole, cardTitle: null, userRenamed: false };

  test("user rename wins over everything", () => {
    const result = betterTitle({ ...base, fileTitle: "My custom name", userRenamed: true, cardTitle: "Some task" });
    expect(result.name).toBe("My custom name");
    expect(result.card).toBe("Some task");
  });

  test("card title + role when available", () => {
    const result = betterTitle({ ...base, cardTitle: "Personal fork" });
    expect(result.name).toBe("Builder · Personal fork");
    expect(result.card).toBeNull();
  });

  test("non-scaffold file title used when no card", () => {
    const result = betterTitle({ ...base, fileTitle: "Fix login button" });
    expect(result.name).toBe("Fix login button");
    expect(result.card).toBeNull();
  });

  test("scaffold title falls back to role label", () => {
    const result = betterTitle({ ...base });
    expect(result.name).toBe("Builder");
    expect(result.card).toBeNull();
  });

  test("reviewer role label", () => {
    const result = betterTitle({ ...base, role: "reviewer" as FrameRole });
    expect(result.name).toBe("Reviewer");
  });

  test("visual-critic role label", () => {
    const result = betterTitle({ ...base, role: "visual-critic" as FrameRole });
    expect(result.name).toBe("Visual critic");
  });

  test("card same as cleaned name is not repeated", () => {
    const result = betterTitle({ fileTitle: "My task", role: "builder" as FrameRole, cardTitle: "My task", userRenamed: true });
    expect(result.name).toBe("My task");
    expect(result.card).toBeNull();
  });
});
