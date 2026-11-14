# Automatic memory for merge and screenshot work

## Acceptance step 1: measured baseline

The pinned 2026-11-13/14 requirement permits more RAM for work blocking
harness development. This investigation starts from `d16084b1`, which already
carries explicit stage memory overrides through replacement launches.

Read-only observations at 2026-11-14 12:15 UTC, inside the stage namespace:

| Observation | Value |
| --- | ---: |
| Linux `MemTotal` (`/proc/meminfo`) | 20,974,882,816 bytes = 19.534 GiB |
| Linux `MemAvailable` at this sample | 15.173 GiB |
| Default reserve | 4 GiB |
| Shared agent budget | 16,679,915,520 bytes = 15.534 GiB |
| Actual `delegatus-agents.slice/memory.max` | 16,679,915,520 bytes |
| This stage's scope `memory.max` | 4,294,967,296 bytes = 4 GiB |
| Gate service's default requested ceiling | 14 GiB |

The four installation cap/reserve environment variables (both prefixes) were
unset. The operator's physical-machine figure is 32 GB; the planner correctly
uses the RAM Linux exposes rather than that larger figure.

The existing automatic calculation is `agentMemoryCeiling` in
`src/lib/runtime/agentMemory.ts:31`. With total T, reserve R is
`max(4 GiB, ceil(0.15*T/GiB)*GiB)`, and shared budget B is
`max(1 GiB, T-R)`. For N live agents, the ordinary ceiling is
`max(lo, min(max(B/2, lo), floor(2*B/N/(0.5 GiB))*(0.5 GiB)))`,
where `lo=min(4 GiB, B)`. On this Linux budget it reaches the 4 GiB floor at
N=7 and above. The scopes remain under the same shared slice; ceilings are
limits, not independent reservations. The existing aggregate watchdog budget
also remains unchanged on platforms using that mechanism.

## Chosen default and scope

Use 8 GiB for merger and visual-critic roles and Builders with
`domain=frontend` or `mode=prototype|merge-resolve`. Selection uses the existing
role and its mode/domain parameters; it never interprets task prose. General
and docs Builders and ordinary Reviewers, Verifiers, seats and other roles
keep their existing formula.

The final operator decision on 2026-11-14 removes the workload picker entirely.
There is no workload role parameter, stage-settings control, caption, help text
or translation. The board and stage editor retain main's layout. Picker-only
browser assertions and evidence changes are removed. Heavy work outside these
role defaults can still use the existing explicit memory settings.

The pinned incident evidence is a merger type check killed with exit 137 at
4 GiB and successful after an explicit 8 GiB stage cap; screenshot Builders
killed at both 4 and 5 GiB; and a Reviewer killed while running gate tests.
Thus 8 GiB is the demonstrated successful merger cap and a conservative
starting ceiling above both failed screenshot caps. It is not a measured
claim that every screenshot campaign fits. The earlier gate-service experiment
also recorded a 7.5 GiB type-check peak, including page cache
(`docs/design/agent-signal-sandbox.md#gate-service-entry-2026-10-21`).

Eight GiB leaves 7.534 GiB inside the observed agent budget and the separate
4 GiB reserve outside it. Concurrent agent ceilings can sum above B, as before;
the unchanged parent `MemoryMax=B` caps their combined actual use. Every
workload default is clamped to B, including small machines and custom reserves.
Explicit installation, project, role/variant and stage choices all still win,
including choices below 8 GiB. The receipt records automatic source, requested
bytes, effective bytes and any budget clamping. Previews and OOM recovery use
the same selector as process launches; retries require the new cap's headroom.

## Why the gate inherits the agent cap

The gate prefers its own user service. `scripts/gate-slot.sh:95` documents the
fallback, and its `run` function probes `systemctl --user show-environment`.
When that fails inside a verified signal domain it selects `owned-runner.ts
--namespace`, which runs a bounded leaf under the agent's scope. A requested
14 GiB child limit cannot raise a 4 GiB ancestor limit. Both wrappers announce
this fallback; it is expected behavior, not a missing cap propagation fix.

The read-only probe found both runtime-directory bus sockets present.
`systemctl --user show-environment` answered exit 1, `Failed to connect to bus:
No data available`. Connecting with an AF_UNIX socket and sending D-Bus
`AUTH EXTERNAL` succeeded on both the user bus and systemd's private socket.
`getsockopt(SOL_SOCKET, SO_PEERCRED)` reported peer PID 0 on both, with the
expected local UID/GID. The bus and manager are outside the agent's PID
namespace, so their peer PID is not visible to its caller. This points to
namespace peer-credential discovery, rather than missing sockets or a stopped
manager, as the cause of the systemd client failure. The same nested-systemd
failure is recorded in `docs/design/agent-signal-sandbox.md:90`.

Restoring manager access would require a separately designed cross-namespace
service admission path. It is not a small environment correction, and this
change retains the deliberately supported bounded fallback rather than altering
signal isolation. No runtime-host, gate wrapper, systemd scope or process is
changed by the investigation or its tests.

Decision continuation (2026-11-14): retain the documented bounded fallback
with the 8 GiB workload defaults. Cross-namespace service admission is deferred
to separate work; the evidence for that boundary is the successful socket
authentication with `SO_PEERCRED` peer PID 0 across the PID namespace. This
change does not attempt to restore independent gate-service admission.

## Paths and verification

The default enters `agentMemoryScopes` in
`src/lib/runtime/agentMemorySettings.ts`, below explicit settings in
`agentMemoryCeiling`. Its producers and consumers are:

- Existing role definitions and mode/domain parameters select the automatic
  default for pipeline stages and direct role spawns.
- `pipelineStageRuntimeProfile` copies role params to `agentMemoryRoleParams`;
  stage launch and replacement paths already carry that profile after #64.
- Direct spawn profiles copy resolved role params. Resume successors preserve
  omitted role parameters in `mergeResumeLaunchProfile`; migrations retain
  profiles.
- `structuredHostCell` resolves the profile on each fresh process launch;
  setup execution uses the same scopes. Headless role launches continue to
  select by their role; their existing API supplies no mode/domain parameters.
- Pipeline previews and OOM headroom call the same scope resolver. Existing
  receipt normalization accepts automatic requested bytes without a schema
  change. Reconnecting a live process retains its existing scope.

Focused tests cover role/mode/domain selection, unchanged ordinary roles,
installation/project/role/stage precedence, invalid caps, small
budgets, resume/restart persistence and retry headroom. Systemd operations use
fakes; no test acts on the machine's scopes or unrelated processes.

Final-round verification uses a scratch export through the installed
`scripts/gate-slot.sh --record`, one `wait_for_check` per command and fresh
HOME, XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR. Each log path was resolved
absolutely before waiting. The tested source bytes match the final worktree.

```sh
bun run test src/lib/runtime/agentMemory.test.ts src/lib/runtime/agentMemorySettings.test.ts src/lib/roles/registry.test.ts
```

Result: **98 pass, 0 fail**, 618 assertions.

The existing browser driver ran with `LLV_KANBAN_BROWSER_TEST=1` and
`CHROME_BIN` pointing to scratch-installed headless Chromium:

```sh
bun run test src/components/kanban/kanbanBoard.browser.test.tsx -t '^start a pipeline from a conversation every state at 1000'
bun run test src/components/kanban/kanbanBoard.browser.test.tsx -t '^start a pipeline from a conversation every state at '
```

Selected 1000×700 result: **1 pass, 0 fail**, 310 assertions. Final complete
case result: **4 pass, 0 fail**, 1,232 assertions, covering 390×844, 915×900,
1000×700 and 1440×900 in English and Ukrainian, light and dark. Each combination
records 21 states and no page errors. Configuration frames were inspected;
screenshots remain under `$LLV_EVIDENCE_DIR/start-pipeline-from-conversation`.
The role definitions, translations, board/stage-editor sources, browser driver
and four committed evidence records match main. The initial browser launch
failed on missing shared libraries; supplying them only in scratch allowed
both subsequent browser checks to pass.

Negative control, only in scratch: disabling the automatic role cap and running
`bun run test src/lib/runtime/agentMemorySettings.test.ts -t 'only resource-heavy roles|a frontend builder survives'`
produced the expected **2 failures**, demonstrating that role selection and
frontend resume/restart/retry assertions detect the missing mechanism. The
scratch source was restored and compared byte for byte with the tested source.

The gate logs again announced the supported systemd fallback, now under an
8 GiB ancestor cap. No full suite, type check or application build was run.
