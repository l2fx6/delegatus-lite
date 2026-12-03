import { expect, test } from "bun:test";

import { MCP_TOOL_NAMES } from "./server";
import { mcpToolsVisibleToRole } from "./toolVisibility";

const STAGE_ROLES = ["builder", "cleaner", "architect", "reviewer", "verifier", "visual-critic", "prod-auditor", "merger"];

test("every stage role lists a duplicate-free subset of the catalog that can report", () => {
  for (const role of STAGE_ROLES) {
    const tools = mcpToolsVisibleToRole(role)!;
    expect(tools, role).toBeDefined();
    expect(new Set(tools).size, role).toBe(tools.length);
    for (const tool of tools) expect(MCP_TOOL_NAMES, `${role}: ${tool}`).toContain(tool);
    expect(tools, role).toContain("stage_report");
    expect(tools.length, role).toBeLessThan(MCP_TOOL_NAMES.length / 3);
  }
});

test("the builder and reviewer sets keep their working tools", () => {
  expect(mcpToolsVisibleToRole("builder")).toEqual(expect.arrayContaining(["stage_report", "get_task", "search_memory", "leave_lesson", "recorded_check"]));
  expect(mcpToolsVisibleToRole("reviewer")).toEqual(expect.arrayContaining(["stage_report", "get_task", "leave_lesson"]));
});

test("the orchestrator, roles with their own tools, unknown and unrecorded roles list the full catalog", () => {
  for (const role of ["orchestrator", "deployer", "maintainer", "curator", "issue-reporter", "made-up-role", "", "constructor", "__proto__", null, undefined]) {
    expect(mcpToolsVisibleToRole(role), String(role)).toBeUndefined();
  }
});
