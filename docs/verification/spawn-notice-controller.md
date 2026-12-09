# Child completion notices: current-base recovery

## Requirement and installation prerequisite

The renewed authorization on 2026-12-08 covers missing spawned-worker
completion notices and repeated child-ledger gaps, with local implementation
and synthetic checks only. It authorizes no publication, installation, agent
lifecycle changes, settings changes or live ledger/cursor edits.

The previously reviewed `10462166f846e1aae226f64295fbadbc3463cd76` was local
only. The current base is `3e9640ac207e5bd37d5a323affda2c9b788f67ce`.
It does not contain that patch: `scheduleSpawnNoticeSweep` has only its
definition, Viewer startup has no notice controller, and saved attempts have
no retry deadline. The earlier checkout has been removed; its branch is
preserved. This work uses a fresh branch from the current base.

Read-only installation observations on 2026-12-08:

| Surface | Observation and limit |
| --- | --- |
| Effective MCP registration | Selects this checkout's `bin/mcp-server.mjs`, with no registered environment overrides. Configuration values unrelated to transport were not printed. |
| Launcher selection | The deployment selector and this checkout's self-update release selector are absent. With those selectors absent, default launcher selection falls back to its package root. No selector was created or changed. |
| Existing Viewer build | The checkout's `.next/server/instrumentation.js` and its compiled server chunks have no restored notice controller. Instrumentation SHA-256: `c6fb85bec7fef465e9546c64af9cdec4353586f92e9a6bc6733b8fe55520424e`. No build was run. |
| MCP update status | Reports unsupported / launcher-upgrade, automatic updates disabled, and an update target. A target is not proof of the serving revision. |
| MCP deployment status | Returns no deployment records. Neither status tool exposes the exact currently serving web revision here. |

These observations establish a missing source/installation prerequisite;
they do not establish that a local commit repairs the running service.
Serving-process revision and real launcher receipt verification remain
required after separately approved installation work.

## Current incident evidence and its limits

Bounded MCP reads confirmed the source seat's current epoch is 11, designated
at 00:32:19.235 UTC. The reported child's assistant finals are present at
09:56:52.727 and 10:22:39.101 UTC. The parent has no intervening received
completion notice in the queried user-message window; its interval wake at
10:49:13.729 UTC instead reports a children ledger gap and omitted older
children. Targeted deliverability/activity reads confirm the newer child
still has a claimed, alive, active structured host. Nothing acted on it.

The scoped lifecycle query contains five delivery events and no terminal
event, with no remaining page. That is a query of the lifecycle journal,
not the runtime event journal or notice-obligation store. It cannot prove
that a runtime terminal event was never published. The older child's direct
final is readable despite stale running references. Such references are not
proof it is running, and omitted rows are not proof of missing lineage.

The existing ledger-gap and repeated-check-failure monitor cards were read
and left intact. The lineage/epoch path retains predecessor owners and
generation-specific sources; its ledger cursor preserves gaps. That explains
why an older uncertain source can remain visible after rotation. The MCP
responses available here do not expose the exact affected persisted cursor
or complete host-generation history, so this report does not label a
particular live cursor corrupt or claim its history has been repaired.

Earlier evidence was consulted first: the original builder's final and the
independent review's 2026-12-04 approval of `1046216` confirmed 52 focused
passes and synthetic delivery only. Memory search was reported unavailable;
task/conversation evidence and repository history were available. Unrelated
dispatch uncertainty, specialist access and work-link errors are not treated
as this incident's cause.

## Evidence-backed changes

The reviewed notice fix is reapplied to the current base. It starts one
Viewer-owned controller independently of the seat tick. Startup drains
durable obligations; bounded runtime event pages request passes; quiet
periods retry retained work. A saved `nextAttemptAt` prevents unrelated
completion bursts or process restarts from prematurely exhausting retry
budget. New obligations remain immediately eligible. Attempts preserve
recipient, key and text, and serving-release authority is checked before
writes and sends after asynchronous reads.

An additional deterministic regression exposed a reader defect in the
current base. `src/lib/monitor/seatTickChildLedger.ts` searched the entire
allocated buffer for a newline, including bytes beyond a short read. A
newline in unread memory could classify an unterminated tail as malformed
and persist a cursor beyond EOF. With a real 68-byte fixture and hostile
unread allocator bytes, the base reports `malformed-record` and offset 69;
the correct offset is 48, before the incomplete record.

The fix limits newline search to the bytes actually returned by `readSync`.
It changes neither record framing nor the cursor contract. Reloading that
cursor preserves the open turn; appending the remainder yields the terminal
outcome once. Genuine malformed, missing, replaced and skipped evidence keeps
its explicit gap. No performance gain is claimed.

The producer/consumer trace was checked before restoring the record field:

- Structured spawn admission copies the authenticated launcher and notice
  preference into the conversation. Opt-out and container exclusions remain.
- Runtime terminal consumers insert obligations once per child/turn. The
  controller reads active obligations, not broker-ledger history.
- Initial/retry attempt writers persist the retry deadline; the existing
  store reader preserves it. Legacy attempts fall back to their initial
  attempt time plus 30 seconds. Settlement and revocation clear attempts;
  revocation and lost-launch relevance checks still precede eligibility.
- Delivery reservations and receipts retain idempotency. Retired launcher
  seats resolve to the current seat; routine host retirement remains eligible.
- The broker ledger writer still supplies newline-framed records. The tick
  reader owns byte/sequence cursors; accounting consumes its outcomes under
  generation/turn identities. No accounting record or writer is changed.

`src/lib/spawnNotice/fixtures/ledgerIsolation.ts` uses the real ledger reader, runtime journal,
terminal consumer and notice store with a synthetic delivery sink. In four
fresh-process sequences, a malformed/skipped/replaced/torn ledger and a failed
child-session read leave that child pending while a healthy child notifies a
rotated launcher. A later process recovers the validated pending outcome.
Replaying old events and adding a new turn after rehosting produces no
duplicate notice. Unknown raw-ledger history remains unknown: these tests
require authoritative terminal events and do not fabricate them from prose
or a stale running row.

No runtime-host, deploy, Bun pin, SQL schema, seat-tick policy or source
selection changes are included. The separate execution-handoff and
named-agent test/documentation changes remain untouched.

## Focused verification

All tests use private HOME, XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR, with
owner tokens unset. Heavy commands run sequentially through the unchanged
`scripts/gate-slot.sh` tooling exported from `c67278c` into scratch, because
the fork's wrapper still references deleted helpers. Dependencies are reused;
no install, full suite, typecheck or build ran.

Two new regressions were run on an export of current base `3e9640ac2` with
identical isolation before judging them: startup fails because the notice
controller never starts; the unread-buffer case fails with the wrong cursor
and gap. Both pass on the final local implementation.

Exact focused command, after the gate wrapper:

```sh
bun test src/lib/monitor/seatTickChildLedger.test.ts src/lib/spawnNotice/controller.test.ts src/lib/spawnNotice/sweep.test.ts src/lib/viewerInstrumentation.test.ts
```

Result: **63 passed, 0 failed, 406 assertions**. Checks include queued
follow-ups, retirement/rotation, event-burst deadlines, actual process
restarts, durable retry bounds, unknown evidence and duplicate suppression.
The fixture harness accepts only parsed successful lock-wait telemetry;
unknown stderr and unsuccessful exits remain failures, so machine load does
not determine correctness.

ESLint covers the fourteen touched TypeScript files; whitespace and required
publication privacy checks cover the final change. Final revision, retained
logs and any publication-identity limitation are recorded in the task report.

## Commit blocker

The plain local commit attempt is refused before a commit is created:
`Module not found "scripts/prepare-stage-dependencies.ts"`.
The unchanged `.githooks/pre-commit` invokes that deleted file and then
`scripts/local-gate.ts`, which is also absent on the current base. Hooks and
configured identity were preserved; no bypass was used. The brief permits
recovering the missing tooling graph only in scratch, which is how checks
above ran. Repairing repository hook tooling needs separate scope before a
final commit can be produced. The task report identifies the base and staged
Git tree explicitly; a tree is not presented as a completed commit.

## Installation and existing-history limits

The changes are local and reviewable. No live notices were replayed, no live
cursor or ledger was reset, and no monitor card or wake setting was changed.
Already-persisted uncertainty is not silently erased by the reader fix.

After separate installation approval, identify the serving revision and
verify an eligible worker end through its durable obligation, send receipt
and actual launcher message. Recheck both monitor cards and the affected
generation-specific evidence; a remaining historical gap requires bounded
reconciliation against authoritative records, preserving anything that still
cannot be proved. Until then, this result does not claim live restoration.
