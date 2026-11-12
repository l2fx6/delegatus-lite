# ADR 0003 — An agent's id is a project-like key

- Status: accepted
- Date: 2026-11-12
- Design: `docs/design/agents-entity.md` §3.3 (option K1), lane 1a of §10

## Context

An Agent is a stored, user-created specialist with its own chats, allowed
accounts, memory and cost. Every one of those already exists for projects and
is keyed by the project key a conversation carries: the catalog and the
sidebar group by it, needs-you counts and search scope by it, account
bindings fence by it, role memory scopes by it and cost is attributed by it.
Project keys are derived from where a conversation runs (`repo-<hash>`,
`dir-<hash>`), may move (succession, forge renames) and are joined by aliases.

An agent's own runs need a key too. Giving them none leaves them unresolved;
pooling all agents under one key makes bindings, memory and counts per "all
agents". The key gets persisted widely (conversation ownership, bindings,
memory scopes, receipts), so the choice is hard to reverse.

## Decision

**An agent's id, `agent-<32 hex>`, is carried wherever a project key goes.**
It is minted at random when the agent is created and never derived from a
path or a name, so renaming moves nothing.

Rules that travel with it:

1. **It is not a project id.** `isCanonicalProjectId` stays `repo-`/`dir-`
   only; `isAgentProjectKey` names the agent shape and `isDurableProjectKey`
   covers both for callers that only ask "is this key final?".
2. **It never moves.** `canonicalProject` resolves it to itself; no alias is
   recorded with an agent key on either side, and an alias read from disk that
   names one is ignored, so no project resolves into an agent and no agent
   into a project. It has no succession and no forge rename.
3. **It groups by path.** The agent home `<state>/agents/agent-<id>/home` is
   recognized by a pure path recognizer in `projectInfoFromCwd`, so an
   agent's chats group under its key live or after the home is deleted
   (AGENTS.md, worktree grouping). The chat's explicit project ownership is the
   same key.
4. **It is never a project name.** Project-name resolution does not index an
   agent's name, so an agent named like a project cannot take or split that
   name; the exact key still resolves to itself. The files catalog keeps an
   agent's group apart, like a directory group, and never folds it into a
   repository by display name. Seats are refused for it.
5. **Only the agent's launcher uses it.** A spawn naming an agent key as its
   project, or starting in an agent home, is refused unless the in-process
   agent seam made it.

## Consequences

- Allowed accounts, the needs-you count, search scope, memory scope
  (`project:agent-<id>`) and cost need no new code path; each consumer only
  has to tell an agent key from a project key where the shape matters.
- A UI that lists projects must route `agent-` keys to the Agents section
  (lane 1b); until then an agent's chats show as a row of their own named
  after the agent, never inside a project.
- Deleting an agent keeps a tombstone record, so its runs keep grouping under
  its key, labelled "Deleted agent".
- Reverting means re-keying every record that carries an `agent-` key; the
  key shape is distinct, so they can be found by pattern.

## Consumer audit

Listed before the key changed, at the base of lane 1a (`888aac6ff` plus the
design commit). Every consumer of `canonicalProject`, of
`isCanonicalProjectId`, and every place that reads a key's shape
(`repo-`/`dir-` patterns), with its decision.

**`isCanonicalProjectId` (7 call sites).**

| Consumer | Decision |
| --- | --- |
| `scanner/describe.ts` `aliasedProjectInfo` | Changed: an agent key returns the agent's info instead of "unresolved". |
| `lifecycle/liveness.ts` project selection (resolve, spent budget) | Changed to `isDurableProjectKey`: an agent key is a resolved identity, not an unresolved row. The name-directory feed (catalog rows, requested key, hosts) stays project-only, so agent names never become project names. |
| `projects/nameResolution.ts` `canonicalOnly` filters | Unchanged, and `add` now skips agent keys in every mode (only the exact key identifies itself, outside `canonicalOnly`). |
| `projects/succession.ts` | Unchanged: not a path-minted key, so no succession. |
| `orchestrator/seatProjectIdentity.ts`, `api/orchestrator/seat/route.ts` | Unchanged: seat admission reads `canonicalOnly` identities, so an agent key is refused as unknown; agents have no seats. |
| `api/files/response.ts` directory-group pick | Changed: an agent group keeps its own key like a directory group. |

**Shape readers.**

| Consumer | Decision |
| --- | --- |
| `projects/aliases.ts` (`resolveAlias`, the snapshot, `mergeRegistrations`) | Changed: agent keys resolve to themselves; aliases naming one are dropped on read and never written. Covers `projectAliasSnapshot` readers outside the module (`files/response.ts`, `clientAliases.ts`, `transfer/projectKeys.ts`, `reviewHistory/reader.ts`, `runtime-host/journalRetention.ts`), which walk that snapshot. |
| `api/files/response.ts` `resolveCatalogAlias` and grouping key | Changed: never folds an agent into a repository by display name or binding. |
| `displayNames.ts` `isOpaqueProjectKey` | Changed: an agent key is opaque, never a title. |
| `scanner/describe.ts` `projectRootForCwd`, `projectFromSlug`, scratchpad and transcript slugs | Changed: the agent home has no project root; its encoded slug names the agent. |
| `scanner/projectDirectories.ts` | Unchanged: an agent home has no project root, so it is never offered as a launch directory. |
| `forgeRename.ts`, `worktreeBackfill.ts`, `scanner/projectCatalog.ts` migrations, `aliases.ts` remote ledger | Unchanged: repository/directory keys only. |
| `mcp/bindings.ts` indexed board, `mcp/server.ts` backfill schema, `mcp/shortIdArgs.ts`, `nameResolution.ts` short ids | Unchanged: repository/directory keys only; agents have no board, worktrees or short ids. |
| `transfer/sections.ts`, `transfer/projectKeys.ts`, `transfer/exporter.ts` | Unchanged: agent files are excluded from transfer (agents-entity.md §4.8); the key is portable as written. |
| `components/BootShell.tsx` boot title, `onboarding/ProjectStep.tsx` | Unchanged here: UI, lane 1b. |
| `agent/spawnCommand.ts` explicit project and cwd | Changed: only the agent seam may use an agent key or start in an agent home. |

**`canonicalProject` (the other ~90 files).** Each resolves a key it already
holds and compares or stores the result: account bindings
(`accounts/projectBindings.ts`, `account-project-bindings` route — this is how
allowed accounts on the agent key work), conversation project resolution
(`session/projectResolution.ts`, `accounts/conversationProject.ts`, `asks`),
project settings, crowns, presentation, setup recipes and cloud environments,
memory and curation (`memory/*`, scopes become `project:agent-<id>`), tasks,
pipelines, flows, workflows, prototype review, seats and seat ticks, attention
routing, activity and token reports, worker limits, presence, links, Telegram
report destinations, voice companion, team workspace scope and the MCP
workspace fence, search scope, the transfer importer and retirement status.
Decision for all: unchanged. With `canonicalProject(agent-<id>) === agent-<id>`
an agent key behaves as an exact key that matches only itself; none of them
read its shape. Team members cannot act on an agent key (it is in no
workspace), which matches "agents belong to the installation" (§6.4).
