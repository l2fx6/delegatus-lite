import path from "node:path";

import { expect, test } from "bun:test";

import { agentIdFromEncodedCwd, agentIdFromHomePath, mintAgentId } from "./key";
import { isAgentProjectKey, isCanonicalProjectId, isDurableProjectKey } from "@/lib/projects/identity";

const ID = `agent-${"a1".repeat(16)}`;
const abs = (...segments: string[]) => path.join(path.sep, ...segments);

test("an agent id is 16 random bytes in hex behind agent-, and is the agent's key", () => {
  const id = mintAgentId(() => Buffer.alloc(16, 0xab));
  expect(id).toBe(`agent-${"ab".repeat(16)}`);
  expect(isAgentProjectKey(id)).toBeTrue();
  expect(isDurableProjectKey(id)).toBeTrue();
  /* Not a project id: every consumer that tells the two apart asks. */
  expect(isCanonicalProjectId(id)).toBeFalse();
  expect(() => mintAgentId(() => Buffer.alloc(8))).toThrow();
  for (const bad of ["agent-", `agent-${"A1".repeat(16)}`, `agent-${"a1".repeat(15)}`, `x${ID}`, `${ID}-x`]) expect(isAgentProjectKey(bad)).toBeFalse();
});

test("the home recognizer matches agents/agent-<id>/home and below, anywhere, and nothing else", () => {
  expect(agentIdFromHomePath(abs("state", "agents", ID, "home"))).toBe(ID);
  expect(agentIdFromHomePath(abs("elsewhere", "deep", "state", "agents", ID, "home", "runs", "r1"))).toBe(ID);
  /* The agent's own folder, its knowledge and the trash are not the home. */
  expect(agentIdFromHomePath(abs("state", "agents", ID))).toBeNull();
  expect(agentIdFromHomePath(abs("state", "agents", ID, "knowledge"))).toBeNull();
  expect(agentIdFromHomePath(abs("state", "agents", ".trash", `${ID}-20261112`, "home"))).toBeNull();
  expect(agentIdFromHomePath(abs("state", "agent", ID, "home"))).toBeNull();
  expect(agentIdFromHomePath(abs("state", "agents", "agent-not-hex", "home"))).toBeNull();
  /* Lexical: a path that climbs out of the home names no agent. */
  expect(agentIdFromHomePath(abs("state", "agents", ID, "home", "..", ".."))).toBeNull();
  expect(agentIdFromHomePath("")).toBeNull();
});

test("the encoded-cwd recognizer reads Claude's folder names for the same layout", () => {
  expect(agentIdFromEncodedCwd(`-home-u--config-agent-log-viewer-state-agents-${ID}-home`)).toBe(ID);
  expect(agentIdFromEncodedCwd(`-tmp-state-agents-${ID}-home-runs-r1`)).toBe(ID);
  expect(agentIdFromEncodedCwd(`-tmp-state-agents-${ID}-homework`)).toBeNull();
  expect(agentIdFromEncodedCwd(`-tmp-state-agents-${ID}-knowledge`)).toBeNull();
  expect(agentIdFromEncodedCwd("-home-u-Projects-repo")).toBeNull();
});
