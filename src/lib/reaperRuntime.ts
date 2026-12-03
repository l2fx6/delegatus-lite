import { registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  entryIsLive,
  identityAlive,
  livenessProbe,
  receiptIsLive,
  staleUndeliverableHeldDeliveryIds,
  type AccountLivenessOptions,
  type LivenessProbe,
} from "@/lib/agent/accountLiveness";
import { agentRegistry, type AgentRegistry, type RegistryConversation, type RegistryFile, type TmuxHostEvidence } from "@/lib/agent/registry";
import { readTranscriptHosts, type TranscriptHost, type TranscriptHostSnapshot } from "@/lib/agent/transcriptHost";
import { boardFor } from "@/lib/board/store";
import { statePath } from "@/lib/configDir";
import { forEachCooperatively } from "@/lib/cooperative";
import { reconcileMigrationInventory } from "@/lib/accounts/migration/coordinator";
import {
  MIGRATION_INTENT_PROGRESS_TIMEOUT_MS,
  migrationIntentIsStale,
  ROLLED_BACK_MIGRATION_DELIVERY_REASON,
} from "@/lib/accounts/migration/intentLiveness";
import { procBackend } from "@/lib/proc";
import { readJsonCache, writeJsonDurably } from "@/lib/state/durableJson";
import { runtimeHostClient } from "@/lib/runtime/client";
import { reconcileDeadStructuredRegistryHostsOffLoop } from "@/lib/runtime/registry";
import { terminalizeStaleStructuredSpawns } from "@/lib/runtime/structuredSpawn";
import { listFiles } from "@/lib/scanner";
import { isNativeCodexSubagentTranscript } from "@/lib/scanner/codexNative";
import { scanUserAuthoredMessagesCooperatively } from "@/lib/session/reader";
import { killTmuxHostIfMatches, tmuxEndpoint } from "@/lib/tmux";
import type { FileEntry } from "@/lib/types";

import {
  evaluateReaper,
  runEvaluatedReaper,
  type ReaperAgentReport,
  type ReaperInput,
  type ReaperJournalRecord,
  type ReaperReport,
} from "./reaper";

/* Authorship proof budgets for one controller cycle (#287). */
const AUTHORSHIP_PATH_PASS_BYTES = 4 * 1024 * 1024;
const AUTHORSHIP_CYCLE_BUDGET_BYTES = 32 * 1024 * 1024;

const REPORT_FILE = () => statePath("reaper-report.json");
const STATE_FILE = () => statePath("reaper-state.json");
const JOURNAL_FILE = () => statePath("reaper-journal.ndjson");
const ROTATE_BYTES = 4 * 1024 * 1024;

interface ReaperState {
  version: 1;
  firstObservedAt: Record<string, string>;
  userAuthoredPaths: Record<string, true>;
  /* Path-scoped authorship freshness (issue #112). For every transcript the
     reaper has scanned to completion and found NOT owner-authored, the observed
     transcript mtime (seconds) at that scan. The board clears
     `authorshipUnverified` only when this per-path stamp is at least as fresh as
     the file's current mtime — a global "last cycle" timestamp would falsely
     certify a worker that exited before it was ever scanned, letting an
     unobserved user-authored transcript collapse. */
  scannedAt: Record<string, number>;
}

function hostKey(host: TranscriptHost): string {
  return `${host.paneId}:${host.agentPid}:${host.agentIdentity ?? "unknown"}`;
}

function readState(): ReaperState {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE(), "utf8")) as Partial<ReaperState>;
    if (parsed.version === 1 && parsed.firstObservedAt && typeof parsed.firstObservedAt === "object") {
      return {
        version: 1,
        firstObservedAt: parsed.firstObservedAt,
        userAuthoredPaths: parsed.userAuthoredPaths && typeof parsed.userAuthoredPaths === "object"
          ? parsed.userAuthoredPaths as Record<string, true>
          : {},
        scannedAt: parsed.scannedAt && typeof parsed.scannedAt === "object" && !Array.isArray(parsed.scannedAt)
          ? parsed.scannedAt as Record<string, number>
          : {},
      };
    }
  } catch { /* first run or invalid state */ }
  return { version: 1, firstObservedAt: {}, userAuthoredPaths: {}, scannedAt: {} };
}

function atomicWrite(filename: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, filename);
}

function updateObservationState(hosts: TranscriptHost[], now: number): ReaperState {
  const previous = readState();
  const firstObservedAt: Record<string, string> = {};
  for (const host of hosts) {
    const key = hostKey(host);
    firstObservedAt[key] = previous.firstObservedAt[key] ?? new Date(now).toISOString();
  }
  const state = {
    version: 1 as const,
    firstObservedAt,
    userAuthoredPaths: previous.userAuthoredPaths,
    scannedAt: previous.scannedAt,
  };
  atomicWrite(STATE_FILE(), state);
  return state;
}

function profileForPath(snapshot: ReturnType<AgentRegistry["snapshot"]>, pathname: string) {
  return Object.values(snapshot.entries).find((entry) => entry.artifactPath === pathname)?.launchProfile
    ?? Object.values(snapshot.conversations)
      .flatMap((conversation) => conversation.generations)
      .find((generation) => generation.path === pathname)?.launchProfile
    ?? null;
}

function hasViewerWorkerLaunchPrompt(snapshot: ReturnType<AgentRegistry["snapshot"]>, pathname: string): boolean {
  return registryRowsMatching(snapshot, "receipts", "artifactPath", pathname).some((receipt) =>
    receipt.purpose === "launch"
    && receipt.artifactPath === pathname
    && receipt.launchProfile.role === "worker"
    && receipt.state === "completed");
}

/* A native subagent (a Claude `agent-*` session, or a Codex thread with a
   parent_thread_id) is spawned by its parent AGENT, not the owner, and its first
   turn is the parent's automated assignment — serialized as a user-role message
   with no Viewer receipt or flow delivery to cover it. Left uncounted, that one
   automated prompt marks every agent-spawned subtask owner-authored and pins it
   forever, so the spawned workers #112 targets never collapse. Provenance is
   deterministic from the scan entry (the `subagent` kind / native codex parent),
   so grant exactly one allowance for the assignment; a genuine owner message on
   top is the second and still trips the exemption. */
function viewerNativeSubagentAllowance(file: FileEntry | undefined): number {
  if (!file) return 0;
  if (file.root === "claude-projects" && file.kind === "subagent") return 1;
  if (file.root === "codex-sessions" && file.engine === "codex" && isNativeCodexSubagentTranscript(file.path, file.size)) return 1;
  return 0;
}

async function authorshipEvidence(
  snapshot: ReturnType<AgentRegistry["snapshot"]>,
  hosts: TranscriptHost[],
  files: FileEntry[],
  missingTranscriptPaths: ReadonlySet<string>,
  priorUserAuthoredPaths: Readonly<Record<string, true>>,
  priorScannedAt: Record<string, number>,
): Promise<{
  userAuthoredPaths: Set<string>;
  unverifiedPaths: Set<string>;
  /* Path → observed transcript mtime (seconds) for every transcript scanned to
     completion and found NOT owner-authored. This is the path-scoped freshness
     the board needs to clear `authorshipUnverified` without falsely certifying
     an unscanned worker (issue #112). */
  verifiedCleanAt: Map<string, number>;
}> {
  /* Human authorship is sticky by contract. Re-reading a path after it has
     already crossed the owner-message threshold cannot change that verdict;
     it only burns through the full transcript again because authored paths do
     not receive a clean `scannedAt` stamp. Seed the current evidence from the
     durable map so every later controller cycle skips those files. */
  const userAuthoredPaths = new Set(Object.keys(priorUserAuthoredPaths));
  const unverifiedPaths = new Set<string>();
  const verifiedCleanAt = new Map<string, number>();
  /* Authorship scanning cannot ride live host discovery alone: a finished
     headless reviewer is a detached process (never a tmux host) and an exited
     worker has no host at all, so those paths would never earn a clean stamp and
     the board would pin them unverified forever — defeating the immediate
     reviewer collapse central to #112. Cover every quiet claude/codex transcript
     the scan sees, in addition to the live hosts. A live file is skipped: it is
     board-exempt regardless and its mtime advances every write, so scanning it
     would churn without ever producing a usable stamp. */
  const fileByPath = new Map<string, FileEntry>();
  const targets = new Map<string, "claude" | "codex" | "copilot">();
  await forEachCooperatively(files, (file) => {
    fileByPath.set(file.path, file);
  });
  await forEachCooperatively(hosts, (host) => {
    if (host.primaryPath) targets.set(host.primaryPath, host.engine);
  });
  await forEachCooperatively(files, (file) => {
    if (file.engine !== "claude" && file.engine !== "codex" && file.engine !== "copilot") return;
    if (file.activity === "live" || targets.has(file.path)) return;
    /* Already clean-stamped at or past the current mtime — no need to re-scan;
       the persisted stamp still stands (the caller keeps prior state entries). */
    const stamp = priorScannedAt[file.path];
    if (stamp !== undefined && stamp >= file.mtime) return;
    targets.set(file.path, file.engine);
  });
  /* Hard byte budgets (#287): one multi-gigabyte ownerless transcript may
     consume at most AUTHORSHIP_PATH_PASS_BYTES per controller cycle, and all
     authorship proofs together at most AUTHORSHIP_CYCLE_BUDGET_BYTES. An
     exhausted pass returns incomplete, the path stays protected as
     unverified, and the resumable checkpoint continues in the next cycle. */
  const authorshipReadBudget = { remaining: AUTHORSHIP_CYCLE_BUDGET_BYTES };
  await forEachCooperatively([...targets], async ([pathname, engine]) => {
    if (userAuthoredPaths.has(pathname) || unverifiedPaths.has(pathname)) return;
    if (missingTranscriptPaths.has(pathname)) return;
    const viewerMessageAllowance = (hasViewerWorkerLaunchPrompt(snapshot, pathname) ? 1 : 0)
      + viewerNativeSubagentAllowance(fileByPath.get(pathname));
    /* Stamp the mtime BEFORE reading: a transcript that grows during the scan
       ends up with a newer on-disk mtime than we record, so the board re-pins it
       as unverified until the next cycle rather than certifying content the
       reaper never saw. */
    let observedMtime: number | null = null;
    try {
      observedMtime = fs.statSync(pathname).mtimeMs / 1000;
    } catch {
      unverifiedPaths.add(pathname);
      return;
    }
    const scan = await scanUserAuthoredMessagesCooperatively(pathname, engine, viewerMessageAllowance + 1, {
      resume: true,
      maxBytes: AUTHORSHIP_PATH_PASS_BYTES,
      budget: authorshipReadBudget,
    });
    if (scan.count > viewerMessageAllowance) userAuthoredPaths.add(pathname);
    else if (!scan.complete) unverifiedPaths.add(pathname);
    else verifiedCleanAt.set(pathname, observedMtime);
  });
  return { userAuthoredPaths, unverifiedPaths, verifiedCleanAt };
}

function viewerOwnedPaths(snapshot: ReturnType<AgentRegistry["snapshot"]>, hosts: TranscriptHost[]): Set<string> {
  return new Set(hosts.flatMap((host) =>
    host.primaryPath && hasViewerWorkerLaunchPrompt(snapshot, host.primaryPath) ? [host.primaryPath] : []));
}

function manualPaths(snapshot: ReturnType<AgentRegistry["snapshot"]>, hosts: TranscriptHost[], files: FileEntry[]): Set<string> {
  const filesByPath = new Map(files.map((entry) => [entry.path, entry]));
  const protectedPaths = new Set<string>();
  const placementsByProject = new Map<string, ReadonlySet<string>>();
  for (const host of hosts) {
    const pathname = host.primaryPath;
    if (!pathname) continue;
    const project = filesByPath.get(pathname)?.project || profileForPath(snapshot, pathname)?.project;
    if (!project) continue;
    try {
      let placements = placementsByProject.get(project);
      if (!placements) {
        placements = new Set(boardFor(project).explicitManual ?? []);
        placementsByProject.set(project, placements);
      }
      if (placements.has(pathname)) protectedPaths.add(pathname);
    } catch {
      protectedPaths.add(pathname);
    }
  }
  return protectedPaths;
}

async function refreshLifecycle(registry: AgentRegistry): Promise<FileEntry[]> {
  const files = await listFiles();
  await reconcileMigrationInventory(registry, files);
  return files;
}

function evidenceFor(
  host: TranscriptHost,
  processIdentity: (pid: number) => string | null = (pid) => procBackend.processIdentity(pid),
): TmuxHostEvidence {
  return {
    kind: "tmux",
    endpoint: tmuxEndpoint(),
    server: { pid: host.tmuxServerPid, startIdentity: processIdentity(host.tmuxServerPid) },
    paneId: host.paneId,
    panePid: { pid: host.panePid, startIdentity: processIdentity(host.panePid) },
    windowName: host.windowName ?? "",
    agent: { pid: host.agentPid, startIdentity: host.agentIdentity },
    argv: host.agentArgv,
  };
}

function appendJournal(record: ReaperJournalRecord): void {
  const filename = JOURNAL_FILE();
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  try {
    if (fs.statSync(filename).size > ROTATE_BYTES) fs.renameSync(filename, `${filename}.1`);
  } catch { /* first write */ }
  fs.appendFileSync(filename, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
}

async function makeInput(
  registry: AgentRegistry,
  hosts: TranscriptHost[],
  files: FileEntry[],
  state: ReaperState,
  now: number,
  overrides: ReaperActuationOverrides = {},
): Promise<ReaperInput> {
  const processIdentity = overrides.processIdentity ?? ((pid: number) => procBackend.processIdentity(pid));
  const snapshot = registry.readOnlySnapshot();
  const missingTranscriptPaths = new Set(hosts.flatMap((host) =>
    host.primaryPath && !fs.existsSync(host.primaryPath) ? [host.primaryPath] : []));
  const authorship = await authorshipEvidence(
    snapshot,
    hosts,
    files,
    missingTranscriptPaths,
    state.userAuthoredPaths,
    state.scannedAt,
  );
  let stateChanged = false;
  for (const pathname of authorship.userAuthoredPaths) {
    if (state.userAuthoredPaths[pathname]) continue;
    state.userAuthoredPaths[pathname] = true;
    stateChanged = true;
  }
  for (const [pathname, observedMtime] of authorship.verifiedCleanAt) {
    if (state.scannedAt[pathname] === observedMtime) continue;
    state.scannedAt[pathname] = observedMtime;
    stateChanged = true;
  }
  if (stateChanged) atomicWrite(STATE_FILE(), state);
  const protectedAuthorship = new Set([
    ...authorship.userAuthoredPaths,
    ...hosts.flatMap((host) => host.primaryPath && state.userAuthoredPaths[host.primaryPath] ? [host.primaryPath] : []),
  ]);
  return {
    now,
    registry: snapshot,
    hosts,
    tmuxEvidenceByHost: new Map(hosts.map((host) => [hostKey(host), evidenceFor(host, processIdentity)])),
    viewerOwnedPaths: viewerOwnedPaths(snapshot, hosts),
    authorshipUnverifiedPaths: authorship.unverifiedPaths,
    files,
    manualPaths: manualPaths(snapshot, hosts, files),
    userAuthoredPaths: protectedAuthorship,
    missingTranscriptPaths,
    firstObservedAt: state.firstObservedAt,
    enabled: process.env.LLV_REAPER_ENABLED === "1",
  };
}

function sameTmuxEvidence(left: TmuxHostEvidence, right: TmuxHostEvidence): boolean {
  return left.kind === right.kind
    && left.endpoint === right.endpoint
    && left.server.pid === right.server.pid
    && left.server.startIdentity === right.server.startIdentity
    && left.paneId === right.paneId
    && left.panePid.pid === right.panePid.pid
    && left.panePid.startIdentity === right.panePid.startIdentity
    && left.windowName === right.windowName
    && left.agent.pid === right.agent.pid
    && left.agent.startIdentity === right.agent.startIdentity
    && left.argv.length === right.argv.length
    && left.argv.every((argument, index) => argument === right.argv[index]);
}

function completeTmuxEvidence(evidence: TmuxHostEvidence): boolean {
  return evidence.server.startIdentity !== null
    && evidence.panePid.startIdentity !== null
    && evidence.agent.startIdentity !== null;
}

function hostMatchesCandidate(
  host: TranscriptHost,
  candidate: ReaperAgentReport,
  processIdentity: (pid: number) => string | null,
): boolean {
  return candidate.targetKind === "tmux"
    && candidate.tmuxEvidence !== null
    && sameTmuxEvidence(evidenceFor(host, processIdentity), candidate.tmuxEvidence)
    && host.primaryPath === candidate.path;
}

function reportMatchesCandidate(current: ReaperAgentReport, expected: ReaperAgentReport): boolean {
  return current.targetKind === "tmux"
    && current.paneId === expected.paneId
    && current.panePid === expected.panePid
    && current.agentPid === expected.agentPid
    && current.processIdentity === expected.processIdentity
    && current.path === expected.path
    && current.tmuxEvidence !== null
    && expected.tmuxEvidence !== null
    && sameTmuxEvidence(current.tmuxEvidence, expected.tmuxEvidence);
}

function deliveryRevision(snapshot: RegistryFile, conversationId: string | null): string {
  if (!conversationId) return "";
  const deliveries = Object.values(snapshot.heldDeliveries)
    .filter((delivery) => delivery.conversationId === conversationId)
    .sort((left, right) => left.id.localeCompare(right.id));
  return JSON.stringify(deliveries);
}

async function actuateCandidate(
  registry: AgentRegistry,
  files: FileEntry[],
  state: ReaperState,
  agent: ReaperAgentReport,
  overrides: ReaperActuationOverrides = {},
): Promise<boolean> {
  const paneId = agent.paneId;
  const expectedEvidence = agent.tmuxEvidence;
  if (paneId === null || !expectedEvidence || !completeTmuxEvidence(expectedEvidence)) return false;
  const observeHosts = overrides.readHosts ?? readTranscriptHosts;
  const killHost = overrides.kill ?? killTmuxHostIfMatches;
  const currentTime = overrides.now ?? Date.now;
  const processIdentity = overrides.processIdentity ?? ((pid: number) => procBackend.processIdentity(pid));
  const initialHost = (await observeHosts(true)).hosts.find((host) => hostMatchesCandidate(host, agent, processIdentity));
  if (!initialHost?.primaryPath) return false;
  const entry = Object.values(registry.readOnlySnapshot().entries).find((candidate) => candidate.artifactPath === agent.path);
  if (!entry) return false;
  const owner = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
  return registry.withOperationLock(entry.key, owner, async () => {
    const claimOwner = `reaper:${crypto.randomUUID()}`;
    try {
      (await registry.deliveryWriteOrBusy({ label: "registry.claim" }, registry.claim.bind(registry, entry.key, claimOwner)));
      const freshSnapshot: TranscriptHostSnapshot = await observeHosts(true);
      const freshHost = freshSnapshot.hosts.find((host) => hostMatchesCandidate(host, agent, processIdentity));
      if (!freshHost) return false;
      const lifecycleFiles = await (overrides.refreshLifecycle ?? refreshLifecycle)(registry);
      const currentInput = await makeInput(registry, freshSnapshot.hosts, lifecycleFiles, state, currentTime(), overrides);
      const current = evaluateReaper(currentInput);
      const candidate = current.agents.find((item) => reportMatchesCandidate(item, agent));
      if (!candidate?.eligible) return false;
      if (deliveryRevision(registry.readOnlySnapshot(), candidate.conversationId)
        !== deliveryRevision(currentInput.registry, candidate.conversationId)) return false;
      const killed = await killHost(expectedEvidence);
      const registeredHost = registry.readOnlySnapshot().entries[`${entry.key.engine}:${entry.key.sessionId}`]?.host;
      if (killed && registeredHost && sameTmuxEvidence(registeredHost, expectedEvidence)) {
        await registry.deliveryWriteOrBusy({ label: "registry.markUnhosted" }, () => {
          const current = registry.readOnlySnapshot().entries[`${entry.key.engine}:${entry.key.sessionId}`]?.host;
          if (current && sameTmuxEvidence(current, expectedEvidence)) registry.markUnhosted(entry.key);
        });
      }
      return killed;
    } finally {
      (await registry.deliveryWriteOrBusy({ label: "registry.releaseClaim" }, registry.releaseClaim.bind(registry, entry.key, claimOwner)));
    }
  });
}

export interface ReaperActuationOverrides {
  readHosts?: (fresh?: boolean) => Promise<TranscriptHostSnapshot>;
  kill?: typeof killTmuxHostIfMatches;
  processIdentity?: (pid: number) => string | null;
  refreshLifecycle?: typeof refreshLifecycle;
  now?: () => number;
  runtimeClient?: typeof runtimeHostClient;
  terminalizeStaleSpawns?: typeof terminalizeStaleStructuredSpawns;
}

/** Generalizes the issue #652 terminal convergence path. It retains the
    settled-migration predicate for uncertain attempts and also stops an intent
    whose progress bound expired or whose requested delivery lost its source
    owner. Every affected reservation becomes a durable failed record with an
    actionable cancellation reason. */
function migrationSourceHasLiveOwner(
  snapshot: RegistryFile,
  conversation: RegistryConversation,
  probe: LivenessProbe,
  observedSourcePaths: ReadonlySet<string>,
): boolean {
  const migration = conversation.migration;
  if (!migration) return false;
  const source = conversation.generations.find((generation) => generation.id === migration.sourceGenerationId);
  if (!source) return false;
  const sourceOwnerKey = `${conversation.engine}:${source.path}`;
  if (observedSourcePaths.has(sourceOwnerKey)) return true;
  if (identityAlive(source.host?.tmuxHost?.agent, probe)) return true;
  if (Object.values(snapshot.entries).some((entry) =>
    entry.key.engine === conversation.engine
    && entry.artifactPath === source.path
    && entryIsLive(entry, probe))) return true;
  return registryRowsMatching(snapshot, "receipts", "conversationId", conversation.id).some((receipt) =>
    receipt.engine === conversation.engine
    && receipt.conversationId === conversation.id
    && receiptIsLive(snapshot, receipt, probe));
}

function unsettledDeliveryIdsForIntent(
  snapshot: RegistryFile,
  intentId: string,
): string[] {
  const conversationIds = new Set(Object.values(snapshot.conversations)
    .filter((conversation) => conversation.migration?.intentId === intentId)
    .map((conversation) => conversation.id));
  return Object.values(snapshot.heldDeliveries)
    .filter((delivery) =>
      conversationIds.has(delivery.conversationId)
      && ["held", "assigned", "delivery-uncertain"].includes(delivery.state))
    .map((delivery) => delivery.id);
}

/**
 * The hygiene the inventory sidecar runs over accepted sends. Every write
 * waits for the registry lock off the loop (docs/design/
 * delivery-progress-and-drain.md, C4): the sidecar drains held sends too, so
 * a wait here would hold its own lanes. A write the lock refused leaves its
 * row for the next cycle; a refused ending skips its conversation's rollback,
 * so the pair stays together.
 */
export async function terminalizeStaleUndeliverableHeldDeliveries(
  registry: AgentRegistry,
  now: number = Date.now(),
  liveness: AccountLivenessOptions = {},
  observedHosts: readonly TranscriptHost[] = [],
): Promise<string[]> {
  const snapshot = registry.readOnlySnapshot();
  const offLoop = async <T>(label: string, id: string | null, write: () => T): Promise<{ value: T } | null> => {
    const operationId = id ? snapshot.heldDeliveries[id]?.command.operationId ?? null : null;
    const written = await registry.deliveryWrite({ label, operationId }, write);
    return written.acquired ? { value: written.value } : null;
  };
  const probe = livenessProbe({ ...liveness, now: () => now });
  const observedSourcePaths = new Set(observedHosts.flatMap((host) =>
    (host.primaryPath ? [host.primaryPath, ...host.claimedPaths] : host.claimedPaths)
      .map((pathname) => `${host.engine}:${pathname}`)));
  const terminalized = new Set<string>();
  for (const id of staleUndeliverableHeldDeliveryIds(snapshot, { ...liveness, now: () => now })) {
    const expected = snapshot.heldDeliveries[id]!;
    const settled = await offLoop("delivery.hygiene", id, () => registry.terminalizeStaleUndeliverableHeldDelivery(
      expected, { ...liveness, now: () => now },
    ));
    if (settled?.value?.state === "failed") terminalized.add(id);
  }
  for (const intent of Object.values(snapshot.migrationIntents)) {
    const owned = Object.values(snapshot.conversations)
      .filter((conversation) => conversation.migration?.intentId === intent.id);
    const ids = unsettledDeliveryIdsForIntent(snapshot, intent.id);
    /* A rolled-back migration owns only deliveries whose latest admission was
       inside its drain window (#972). A resend can reuse an older reservation,
       so `createdAt` alone does not prove ownership. */
    const rolledBackConversationIds = new Set<RegistryConversation["id"]>();
    for (const conversation of owned) {
      if (conversation.migration?.phase !== "rolled-back") continue;
      rolledBackConversationIds.add(conversation.id);
    }
    let activeIds: string[] = [];
    for (const id of ids) {
      const delivery = snapshot.heldDeliveries[id];
      if (!delivery || !rolledBackConversationIds.has(delivery.conversationId)) {
        activeIds.push(id);
        continue;
      }
      const settled = await offLoop("delivery.hygiene", id, () => registry.terminalizeRolledBackMigrationDelivery(
        id,
        intent.id,
        ROLLED_BACK_MIGRATION_DELIVERY_REASON,
      ));
      if (!settled?.value) {
        activeIds.push(id);
        continue;
      }
      terminalized.add(id);
    }
    /* Once its intent is settled and its owned deliveries are terminal, the
       rolled-back block is spent residue: clearing it here disarms every later
       hygiene pass that would otherwise keep matching this conversation. A
       still-draining intent keeps the block so the drain's own bookkeeping
       (progress accounting, per-conversation opt-out) stays intact; the
       atomic ownership fence above already protects new messages meanwhile. */
    if (intent.state !== "draining") {
      for (const conversationId of rolledBackConversationIds) {
        await offLoop("migration.rollback", null, () => registry.clearRolledBackConversationMigration(conversationId, intent.id));
      }
      continue;
    }
    const deliveryConversationIds = new Set(activeIds.map((id) =>
      snapshot.heldDeliveries[id]?.conversationId).filter((id): id is RegistryConversation["id"] => Boolean(id)));
    const noProgress = migrationIntentIsStale(snapshot, intent, now);
    if (!noProgress) {
      for (const conversation of owned) {
        if (conversation.migration?.phase !== "requested"
          || !deliveryConversationIds.has(conversation.id)
          || migrationSourceHasLiveOwner(snapshot, conversation, probe, observedSourcePaths)) continue;
        const reason = `delivery cancelled because source conversation ${conversation.id} has no live owner; send again to authorize a fresh delivery`;
        let refused = false;
        for (const id of activeIds) {
          if (snapshot.heldDeliveries[id]?.conversationId !== conversation.id) continue;
          const settled = await offLoop("delivery.hygiene", id, () => registry.terminalizeHeldDelivery(id, reason));
          if (!settled) { refused = true; continue; }
          if (settled.value.state === "failed") terminalized.add(id);
        }
        if (refused) continue;
        const revision = conversation.migration.revision;
        await offLoop("migration.rollback", null, () => registry.rollbackConversationMigration(conversation.id, revision));
        activeIds = activeIds.filter((id) => snapshot.heldDeliveries[id]?.conversationId !== conversation.id);
      }
    }
    if (!noProgress) continue;
    const reason =
      `delivery cancelled because its owning account migration made no progress for ${MIGRATION_INTENT_PROGRESS_TIMEOUT_MS}ms; send again to authorize a fresh delivery`;
    if (!await offLoop("migration.stop", null, () => registry.setMigrationIntentState(intent.id, "stopped", intent.revision, reason))) continue;
    const settledSnapshot = registry.readOnlySnapshot();
    for (const id of activeIds) {
      if (settledSnapshot.heldDeliveries[id]?.state === "failed") terminalized.add(id);
    }
  }
  return [...terminalized];
}

export async function runReaperCycle(options: {
  registry?: AgentRegistry;
  hosts: TranscriptHost[];
  files: FileEntry[];
  now?: number;
  actuation?: ReaperActuationOverrides;
}): Promise<ReaperReport> {
  const registry = options.registry ?? agentRegistry();
  const now = options.now ?? Date.now();
  /* Stale undeliverable held-delivery convergence (#652): a delivery-uncertain
     attempt whose owning migration has settled and whose conversation has no
     live host/receipt can never resolve, yet it keeps counting as an owed turn
     and blocks account removal forever. The reaper cycle terminalizes exactly
     what `conversationIsLive` has already stopped counting as live, so the
     registry stops carrying it as owed. Registry hygiene, never a process kill,
     so it runs regardless of `LLV_REAPER_ENABLED`; failure never blocks the
     reaper. */
  try {
    await terminalizeStaleUndeliverableHeldDeliveries(registry, now, {}, options.hosts);
  } catch (error) {
    console.error("[reaper] stale undeliverable held-delivery convergence failed", error);
  }
  /* Durable launch/delivery convergence (#653/#922): reconcile either ordering
     of a terminal launch and its never-attempted initial delivery, including
     historical migration cancellations and promote-race assignments. Ambiguous
     attempted deliveries remain untouched. Pure registry mutation, independent
     of the runtime client, byte-stable when there is nothing to do. */
  try {
    /* Off the loop; refused, the next cycle converges it (C4). */
    if (registry.failedSpawnDeliveryCandidates()) {
      await registry.deliveryWrite({ label: "delivery.hygiene" }, () => registry.terminalizeFailedSpawnDeliveriesNow());
    }
  } catch (error) {
    console.error("[reaper] failed-spawn held-delivery convergence failed", error);
  }
  /* Completed structured conversations can retain a live Viewer writer claim
     after their recorded engine child exits without cleanup. Revalidate only
     those recorded PIDs and available start identities, then clear dead rows
     without signalling any process so ordinary recovery can claim them again. */
  try {
    await reconcileDeadStructuredRegistryHostsOffLoop(registry);
  } catch (error) {
    console.error("[reaper] dead structured-host ownership convergence failed", error);
  }
  /* Stale launch convergence (#334/#926): the reaper cycle is the while-running
     seam that turns dead-evidence pending receipts terminal and actuates due
     queued pins. Tmux recovery remains available during an intentional
     structured-runtime rollback, while structured receipts wait for their
     required client. The pass is bounded and idempotent; its failure never
     blocks the reaper. */
  try {
    const inventorySidecar = process.env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER === "1";
    const hasSpawnWork = !inventorySidecar || registry.openSpawnReceipts().length > 0
      || Object.values(registry.readOnlySnapshot().entries).some(entry => entry.status === "starting");
    if (hasSpawnWork) {
      const runtimeClientForSpawns = (options.actuation?.runtimeClient ?? runtimeHostClient)();
      await (options.actuation?.terminalizeStaleSpawns ?? terminalizeStaleStructuredSpawns)(registry, runtimeClientForSpawns, {
        // The sidecar never activates the serving release, including after a
        // restart. Its pending launches still converge without owner backfill.
        repairFailures: !inventorySidecar,
      });
    }
  } catch (error) {
    console.error("[reaper] stale structured spawn convergence failed", error);
  }
  try {
    await registry.deliveryWrite({ label: "registry.archive" }, () => registry.archiveInactiveRows());
  } catch (error) {
    console.error("[reaper] registry archive convergence failed",error);
  }
  const state = updateObservationState(options.hosts, now);
  const report = evaluateReaper(await makeInput(registry, options.hosts, options.files, state, now, options.actuation));
  const completed = await runEvaluatedReaper(report, {
    actuate: (agent) => actuateCandidate(registry, options.files, state, agent, options.actuation),
    journal: appendJournal,
  });
  writeJsonDurably(REPORT_FILE(), completed);
  return completed;
}

export function readReaperReport(): ReaperReport | null {
  const parsed = readJsonCache(REPORT_FILE()) as ReaperReport | undefined;
  return parsed && typeof parsed === "object" && Array.isArray(parsed.agents) ? parsed : null;
}

export async function buildReaperReportOnDemand(): Promise<ReaperReport> {
  const [files, hosts] = await Promise.all([listFiles(), readTranscriptHosts(true)]);
  return runReaperCycle({ hosts: hosts.hosts, files });
}
