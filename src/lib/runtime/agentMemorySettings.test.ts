import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { AgentRegistry } from "@/lib/agent/registry";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { spawnResponseForReceipt } from "@/lib/agent/spawnResponse";
import { setProjectAgentMemoryMax, projectAgentMemoryMax } from "@/lib/projects/settings";
import { loadRoleOverrides, saveRoleOverrides, ROLE_OVERRIDES_SCHEMA_VERSION } from "@/lib/roles/store";
import { agentMemoryScopes, agentMemoryCapForPlan } from "./agentMemorySettings";
import { GIB, agentMemoryCeiling, agentMemoryHeadroom, planAgentMemory, invalidateAgentScopeProbe, wrapAgentCommand } from "./agentMemory";
import { assertAgentMemoryMax } from "./agentMemoryConfig";
import { listRoles } from "@/lib/roles/registry";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-settings-"));
const previousState = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = directory;
afterAll(() => {
  if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  invalidateAgentScopeProbe();
  fs.rmSync(directory, { recursive: true, force: true });
});
const env = { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "watchdog", DELEGATUS_AGENT_MEMORY_MAX: "3G", DELEGATUS_AGENT_MEMORY_RESERVE: "8G" } as const;
const ports = { totalBytes: 16 * GIB, probe: () => null, runner: () => "" };

test.skipIf(process.platform === "win32")("scoped settings survive a fresh process and the launch receipt replays its effective cap", async () => {
  expect(setProjectAgentMemoryMax("project-memory", 5 * GIB)).toBe(true);
  saveRoleOverrides({ builder: { config: { agentMemoryMaxBytes: 6 * GIB } } });
  expect(loadRoleOverrides().schemaVersion).toBe(6);
  expect(ROLE_OVERRIDES_SCHEMA_VERSION).toBe(6);
  const profile = emptyLaunchProfile({ cwd: directory, agentMemoryMaxBytes: 12 * GIB, agentMemoryRoleParams: { domain: "frontend" } });
  const scopes = agentMemoryScopes({ cwd: directory, project: "project-memory", role: "builder", profile });
  expect(scopes).toEqual({ automatic: 8 * GIB, project: 5 * GIB, role: 6 * GIB, stage: 12 * GIB });
  const plan = planAgentMemory({ engine: "codex", sessionKey: "memory-fixture", liveAgents: 2, memoryScopes: scopes }, env, ports);
  const cap = agentMemoryCapForPlan(plan);
  expect(cap).toMatchObject({ limitBytes: 8 * GIB, requestedBytes: 12 * GIB, source: "stage", clamped: true, enforced: true });
  const registryFile = path.join(directory, "registry.json");
  const registry = new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: directory, transport: "structured", launchProfile: profile, role: "builder" });
  await registry.recordSpawnMemoryCapOffLoop(begun.receipt.launchId, cap);
  const child = Bun.spawn([process.execPath, "-e", `
    import { AgentRegistry } from './src/lib/agent/registry';
    import { spawnResponseForReceipt } from './src/lib/agent/spawnResponse';
    import { projectAgentMemoryMax } from './src/lib/projects/settings';
    import { agentMemoryScopes } from './src/lib/runtime/agentMemorySettings';
    const registry = new AgentRegistry(process.argv[1], undefined, undefined, { sqliteMode: 'off' });
    const receipt = registry.spawnReceipt(process.argv[2]);
    console.log(JSON.stringify({ response: spawnResponseForReceipt(receipt),
      scopes: agentMemoryScopes({ cwd: receipt.cwd, project: 'project-memory', role: receipt.agentRole, profile: receipt.launchProfile }),
      project: projectAgentMemoryMax('project-memory') }));
  `, registryFile, begun.receipt.launchId], { stdout: "pipe", stderr: "pipe" });
  try {
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const replay = JSON.parse(output);
    expect(replay.response.memoryCap).toEqual(cap);
    expect(replay.scopes).toEqual(scopes);
    expect(replay.project).toBe(5 * GIB);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
  // A subsequent launch reads current defaults; the old receipt is immutable evidence.
  expect(setProjectAgentMemoryMax("project-memory", 7 * GIB)).toBe(true);
  saveRoleOverrides({});
  expect(agentMemoryScopes({ cwd: directory, project: "project-memory", role: "builder" }).project).toBe(7 * GIB);
  expect(spawnResponseForReceipt(registry.spawnReceipt(begun.receipt.launchId)!).memoryCap).toEqual(cap);
});

test("only resource-heavy roles and builder modes receive the automatic cap", () => {
  saveRoleOverrides({});
  for (const { id: role } of listRoles()) {
    const scopes = agentMemoryScopes({ cwd: directory, project: "workload-project", role });
    expect(scopes.automatic ?? null).toBe(["merger", "visual-critic"].includes(role) ? 8 * GIB : null);
    if (scopes.automatic === undefined) {
      expect(agentMemoryCeiling(16 * GIB, 20, {}, scopes).limitBytes).toBe(agentMemoryCeiling(16 * GIB, 20).limitBytes);
    }
  }
  const heavyParams: Record<string, string | number>[] = [{ domain: "frontend" }, { mode: "prototype" }, { mode: "merge-resolve" },
    { domain: "frontend", mode: "apply-fixes", size: "trivial" }];
  for (const params of heavyParams) {
    expect(agentMemoryScopes({ cwd: directory, project: "workload-project", role: "builder", profile: { agentMemoryRoleParams: params } }).automatic).toBe(8 * GIB);
  }
  const standardParams: Record<string, string | number>[] = [{}, { domain: "docs" }, { mode: "apply-fixes" }];
  for (const params of standardParams) {
    const scopes = agentMemoryScopes({ cwd: directory, project: "workload-project", role: "builder", profile: { agentMemoryRoleParams: params } });
    expect(scopes.automatic).toBeUndefined();
  }
});

test.skipIf(process.platform !== "linux")("heavy agent scopes keep the shared aggregate budget", () => {
  invalidateAgentScopeProbe();
  const calls: { command: string; args: string[] }[] = [];
  try {
    const plan = planAgentMemory({ engine: "codex", sessionKey: "heavy-scope", liveAgents: 20,
      memoryScopes: agentMemoryScopes({ cwd: directory, project: "workload-project", role: "merger" }) },
    { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "scope" }, { totalBytes: 16 * GIB, probe: () => 255,
      runner: (command, args) => { calls.push({ command, args }); return ""; } })!;
    expect(calls).toEqual([{ command: "systemctl", args: ["--user", "set-property", "--runtime", "delegatus-agents.slice", `MemoryMax=${12 * GIB}`] }]);
    expect(wrapAgentCommand(plan, "fixture-command", []).args).toContain(`MemoryMax=${8 * GIB}`);
    expect(plan.cap).toMatchObject({ source: "automatic", limitBytes: 8 * GIB });
  } finally { invalidateAgentScopeProbe(); }
});

test.skipIf(process.platform === "win32")("a frontend builder survives resume and restart, and its retry waits for the same cap", async () => {
  saveRoleOverrides({});
  const registryFile = path.join(directory, "workload-registry.json");
  const registry = new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" });
  const profile = emptyLaunchProfile({ cwd: directory, agentMemoryRoleParams: { domain: "frontend" } });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: directory, transport: "structured", role: "builder", launchProfile: profile });
  if (begun.kind !== "created") throw new Error("expected a fresh receipt");
  expect(registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1403" },
    artifactPath: path.join(directory, "workload.jsonl"), cwd: directory, accountId: "default", status: "live", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null }).kind).toBe("settled");
  const resumed = registry.beginSpawnRequest({ engine: "codex", cwd: directory, transport: "structured", conversationId: begun.receipt.conversationId,
    purpose: "resume-successor", origin: { kind: "successor" }, launchProfile: emptyLaunchProfile({ cwd: directory }) });
  if (resumed.kind !== "created") throw new Error("expected a resume receipt");
  const child = Bun.spawn([process.execPath, "-e", `
    import { AgentRegistry } from './src/lib/agent/registry';
    import { agentMemoryScopes, agentMemoryCapForPlan } from './src/lib/runtime/agentMemorySettings';
    import { planAgentMemory, agentMemoryHeadroom, GIB } from './src/lib/runtime/agentMemory';
    const registry = new AgentRegistry(process.argv[1], undefined, undefined, { sqliteMode: 'off' });
    const receipt = registry.spawnReceipt(process.argv[2]);
    const scopes = agentMemoryScopes({ cwd: receipt.cwd, project: 'workload-project', role: receipt.agentRole, profile: receipt.launchProfile });
    const env = { NODE_ENV: 'test', DELEGATUS_AGENT_MEMORY: 'watchdog' };
    const plan = planAgentMemory({ engine: 'codex', sessionKey: 'workload-restart', liveAgents: 20, memoryScopes: scopes }, env,
      { totalBytes: 16 * GIB, probe: () => null, runner: () => { throw new Error('unexpected systemd action'); } });
    console.log(JSON.stringify({ cap: agentMemoryCapForPlan(plan), headroom: agentMemoryHeadroom(20, 4 * GIB, scopes, env,
      { totalBytes: 16 * GIB, availableBytes: 10 * GIB }) }));
  `, registryFile, resumed.receipt.launchId], { stdout: "pipe", stderr: "pipe" });
  try {
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ cap: { limitBytes: 8 * GIB, requestedBytes: 8 * GIB, source: "automatic", clamped: false },
      headroom: { availableBytes: 6 * GIB, requiredBytes: 8 * GIB } });
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test.skipIf(process.platform === "win32")("a resume successor keeps the stage cap and role variant selector its conversation launched with", () => {
  const watchdog = { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "watchdog", DELEGATUS_AGENT_MEMORY_MAX: "3G", DELEGATUS_AGENT_MEMORY_RESERVE: "4G" } as const;
  expect(setProjectAgentMemoryMax("project-memory", null)).toBe(true);
  /* The frontend variant's cap differs from the base row, so a lost selector shows. */
  saveRoleOverrides({ builder: { config: { agentMemoryMaxBytes: 4 * GIB }, variants: { frontend: { agentMemoryMaxBytes: 6 * GIB } } } });
  try {
    const registry = new AgentRegistry(path.join(directory, "resume-registry.json"), undefined, undefined, { sqliteMode: "off" });
    const entry = (sessionId: string) => ({ key: { engine: "codex" as const, sessionId }, artifactPath: `${directory}/${sessionId}.jsonl`, cwd: directory,
      accountId: "default", status: "live" as const, host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
    const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: directory, transport: "structured", role: "builder",
      launchProfile: emptyLaunchProfile({ cwd: directory, agentMemoryMaxBytes: 8 * GIB, agentMemoryRoleParams: { domain: "frontend" } }) });
    if (begun.kind !== "created") throw new Error("expected a fresh receipt");
    expect(registry.settleSpawn(begun.receipt.launchId, entry("019f4906-3f67-\x37b72-9fbc-9ec3b5ad1401")).kind).toBe("settled");
    const plannedCap = (receipt: { launchProfile: ReturnType<typeof emptyLaunchProfile> }, sessionKey: string) => agentMemoryCapForPlan(planAgentMemory({
      engine: "codex", sessionKey, liveAgents: 1,
      memoryScopes: agentMemoryScopes({ cwd: directory, project: "project-memory", role: "builder", profile: receipt.launchProfile }),
    }, watchdog, { totalBytes: 16 * GIB, probe: () => null, runner: () => "" }));
    expect(plannedCap(begun.receipt, "resume-first")).toMatchObject({ limitBytes: 8 * GIB, source: "stage" });

    /* A resume that names no memory fields inherits both. */
    const resumed = registry.beginSpawnRequest({ engine: "codex", cwd: directory, transport: "structured", conversationId: begun.receipt.conversationId,
      purpose: "resume-successor", origin: { kind: "successor" }, launchProfile: emptyLaunchProfile({ cwd: directory }) });
    if (resumed.kind !== "created") throw new Error("expected a resume receipt");
    expect(resumed.receipt.launchProfile).toMatchObject({ agentMemoryMaxBytes: 8 * GIB, agentMemoryRoleParams: { domain: "frontend" } });
    expect(plannedCap(resumed.receipt, "resume-second")).toMatchObject({ limitBytes: 8 * GIB, requestedBytes: 8 * GIB, source: "stage" });
    expect(registry.settleSpawn(resumed.receipt.launchId, entry("019f4906-3f67-\x37b72-9fbc-9ec3b5ad1402")).kind).toBe("settled");

    /* An explicit null clears the stage cap; the variant selector still picks the frontend row. */
    const cleared = registry.beginSpawnRequest({ engine: "codex", cwd: directory, transport: "structured", conversationId: begun.receipt.conversationId,
      purpose: "resume-successor", origin: { kind: "successor" }, launchProfile: emptyLaunchProfile({ cwd: directory, agentMemoryMaxBytes: null }) });
    if (cleared.kind !== "created") throw new Error("expected a second resume receipt");
    expect(cleared.receipt.launchProfile.agentMemoryMaxBytes).toBeNull();
    expect(cleared.receipt.launchProfile.agentMemoryRoleParams).toEqual({ domain: "frontend" });
    expect(plannedCap(cleared.receipt, "resume-third")).toMatchObject({ limitBytes: 6 * GIB, source: "role" });
  } finally {
    saveRoleOverrides({});
    invalidateAgentScopeProbe();
  }
});

test("invalid scope values refuse and null resets inheritance without losing other settings", () => {
  for (const value of [0, -1, GIB - 1, 2 ** 40 + 1, 1.5, Infinity, NaN, "8G", {}, false]) {
    expect(() => assertAgentMemoryMax(value)).toThrow("integer bytes");
    expect(() => setProjectAgentMemoryMax("project-memory", value as number)).toThrow();
    expect(() => saveRoleOverrides({ builder: { config: { agentMemoryMaxBytes: value as number } } })).toThrow();
    expect(() => planAgentMemory({ engine: "codex", sessionKey: "invalid", liveAgents: 1, memoryScopes: { stage: value as number } }, env, ports)).toThrow();
  }
  for (const value of [GIB, 2 ** 40, null]) expect(() => assertAgentMemoryMax(value)).not.toThrow();
  expect(setProjectAgentMemoryMax("project-memory", null)).toBe(true);
  expect(projectAgentMemoryMax("project-memory")).toBeNull();
  expect(agentMemoryScopes({ cwd: directory, project: "project-memory" }).project).toBeNull();
  expect(agentMemoryCapForPlan(planAgentMemory({ engine: "codex", sessionKey: "off", liveAgents: 1, memoryScopes: { stage: 12 * GIB } }, { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "off" }, ports)))
    .toMatchObject({ enforced: false, limitBytes: null });
});

test.skipIf(process.platform === "win32")("an OOM retry waits for the headroom of the scoped cap it will launch with", () => {
  const watchdog = { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "watchdog", DELEGATUS_AGENT_MEMORY_MAX: "3G", DELEGATUS_AGENT_MEMORY_RESERVE: "4G" } as const;
  invalidateAgentScopeProbe();
  saveRoleOverrides({});
  expect(setProjectAgentMemoryMax("project-memory", null)).toBe(true);
  try {
    for (const [scopeName, saveScope, profile] of [
      ["stage", () => {}, { agentMemoryMaxBytes: 8 * GIB }],
      ["role", () => saveRoleOverrides({ builder: { config: { agentMemoryMaxBytes: 8 * GIB } } }), {}],
      ["project", () => expect(setProjectAgentMemoryMax("project-memory", 8 * GIB)).toBe(true), {}],
    ] as const) {
      saveScope();
      const scopes = agentMemoryScopes({ cwd: directory, project: "project-memory", role: "builder", profile: emptyLaunchProfile({ cwd: directory, ...profile }) });
      const plan = planAgentMemory({ engine: "codex", sessionKey: `headroom-${scopeName}`, liveAgents: 1, memoryScopes: scopes }, watchdog, { totalBytes: 16 * GIB, probe: () => null, runner: () => "" });
      expect(agentMemoryCapForPlan(plan)).toMatchObject({ limitBytes: 8 * GIB, source: scopeName, clamped: false });
      /* The killed attempt ran at the 3 GiB installation cap; the scope was
         raised to 8 GiB while recovery waited. 8 GiB of RAM is available,
         4 GiB of it past the reserve: enough for the old cap, not the new one. */
      const tight = agentMemoryHeadroom(1, 3 * GIB, scopes, watchdog, { totalBytes: 16 * GIB, availableBytes: 8 * GIB });
      expect(tight).toEqual({ availableBytes: 4 * GIB, requiredBytes: plan!.limitBytes });
      expect(tight!.availableBytes < tight!.requiredBytes).toBe(true);
      const recovered = agentMemoryHeadroom(1, 3 * GIB, scopes, watchdog, { totalBytes: 16 * GIB, availableBytes: 12 * GIB });
      expect(recovered).toEqual({ availableBytes: 8 * GIB, requiredBytes: 8 * GIB });
      expect(recovered!.availableBytes >= recovered!.requiredBytes).toBe(true);
      saveRoleOverrides({});
      expect(setProjectAgentMemoryMax("project-memory", null)).toBe(true);
    }
    /* Without scopes the requirement is the installation cap, as for an unscoped launch,
       whether the killed attempt ran above or below it. */
    expect(agentMemoryHeadroom(1, 8 * GIB, undefined, watchdog, { totalBytes: 16 * GIB, availableBytes: 8 * GIB })).toEqual({ availableBytes: 4 * GIB, requiredBytes: 3 * GIB });
    expect(agentMemoryHeadroom(1, 2 * GIB, undefined, watchdog, { totalBytes: 16 * GIB, availableBytes: 8 * GIB })).toEqual({ availableBytes: 4 * GIB, requiredBytes: 3 * GIB });
    /* A scope above the shared budget waits for the clamped launch cap, never more. */
    const clamped = { stage: 40 * GIB };
    expect(agentMemoryCapForPlan(planAgentMemory({ engine: "codex", sessionKey: "headroom-clamped", liveAgents: 1, memoryScopes: clamped }, watchdog, { totalBytes: 16 * GIB, probe: () => null, runner: () => "" })).limitBytes).toBe(12 * GIB);
    expect(agentMemoryHeadroom(1, 40 * GIB, clamped, watchdog, { totalBytes: 16 * GIB, availableBytes: 16 * GIB })).toEqual({ availableBytes: 12 * GIB, requiredBytes: 12 * GIB });
  } finally {
    saveRoleOverrides({});
    setProjectAgentMemoryMax("project-memory", null);
    invalidateAgentScopeProbe();
  }
});
