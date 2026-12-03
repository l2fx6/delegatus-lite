Cause at the parent revision: `scripts/gate-wait.ts:15` caps a foreground wait
at nine minutes. The shared guidance in `src/lib/pipelines/testGuidance.ts:13`
sent longer Codex checks through recorded-check custody. That guidance reached
the merger through `src/lib/pipelines/prompts.ts:155`. When custody refused,
there was no native completion wait to keep the stage suspended. The audited
merger called `write_stdin` 59 times against one progress-observer session while
a 106-file comparator ran. PR #3507 had shipped the recorder, bounded waiter
and custody handoff; it had not added a native Codex wait tool.

## Run a long check

1. Start `bash scripts/gate-slot.sh --record "$TMPDIR/check.log" <command>`
   once, with the project's isolated environment. Use a fresh log path.
2. After `recording started`, call `wait_for_check` once with the absolute
   `log` path and a short `reason`. Keep the stage alive until it returns.
3. Read `terminal`, `code`, `state` and `tail`. A terminal exit of 124 is a
   command result. A nonterminal 124 is an unfinished check; retain its original
   run and evidence and report the gap. Never restart it from PID absence.

This applies to every native Codex host, including builders, reviewers and
mergers. Shared stage guidance tells Claude stages to await their engine's
background completion notification. A stage that must exit while a check runs
still needs the manifest-bound custody handoff and its accepted receipt.
The foreground wait makes no survival claim across that exit.

## Ordinary foreground checks

A foreground gate invocation without `--record` that yields a live native exec
session is still running. Retain that session and await completion; it has no
recorded-check waiter refusal. On recovery, read the exact invocation's retained
output and exit receipt first, then resume its native session if available.
If neither terminal evidence nor a recoverable session exists, preserve the
owner gap without launching a duplicate check. The unknown-result stop above
applies when a recorded-check waiter actually refused or returned nonterminal.

## macOS completion identity and retained-run recovery

The November 8 identity refusal originates in
`src/lib/runtime/gateWait.ts`, in `waitForGateCompletion`'s validation of
`owner.bootEpoch`. `src/lib/processIdentity.ts` caches a `kern.boottime`
estimate for each process. The retained launch proof and the check recorders
had the same boot-time seconds and different microseconds. The serving
process's cached estimate therefore differed from fresh recorders' estimates.
This is separate from the earlier `root=null` refusal in
`src/lib/runtime/gateCheckTool.ts`, where recovering the listener's launch
temporary-root proof failed before ticket validation.

The original task-key, types and Telegram recordings were inspected without
waiting on, rerunning or cancelling them. Their `completion.json.recorder`
fields matched `owner.json` (`pid`, `startIdentity`, `bootEpoch`), and each
`directoryIdentity` matched its original directory. Each completion deadline
was the recorder's four-hour uptime bound. None used `--manifest`, so none
had `descriptor.json`, `result.json` or separate supervisor cleanup receipts.
The retained source-stage tool records and original files are preserved in
the investigation stage's private evidence, with file hashes. Raw identities,
paths and transcripts are excluded from this document.

| Original recording | Evidence at the read-only reconciliation | Meaning |
| --- | --- | --- |
| Task-key focused tests | Queue receipt; no running or exit receipt | Unknown; no test result or cleanup proof |
| Types baseline, first recording | Queue receipt and persisted exit 143 after its source stage requested cancellation | Recorder terminal cancellation; no compiler verdict or independent descendant-cleanup proof |
| Types baseline, second recording | Queue receipt and persisted exit 143 after its source stage requested cancellation | Recorder terminal cancellation; no compiler verdict or independent descendant-cleanup proof |
| Telegram reactions test | Queue receipt; no running or exit receipt | Unknown; the source command also used the lane checkout instead of its prepared scratch export |

New foreground completion tickets add `clockBootEpoch`. On macOS,
`src/lib/runtime/gateCompletionIdentity.ts` obtains it from the kernel's
`kern.bootsessionuuid`, independent of wall-clock boot estimates. Other
platforms retain the existing boot/namespace identity. A missing kernel proof
refuses recording or observation. The reader still pins the original ticket,
directory, recorder PID and start identity, original deadline and stage root,
and revalidates after the asynchronous wait. Only after proving the same macOS
boot session does it compare a live recorder's PID/start token in the
observer's cached wall-clock domain. Existing process-ownership records and
manifest-based custody keep their existing protocol.

Legacy completion tickets have no independent boot-session proof. They retain
their previous boot validation; the fix cannot retroactively certify them or
repair a missing listener-root proof. An old serving waiter also cannot use
the new field. Updating repository source alone does not update that waiter.

Recovery belongs to the lane's owning controller:

1. Preserve the source stage's commit, dirty diff, original recording and
   retained receipts. Record unknown results separately from terminal exits.
2. Keep an unknown lane parked. Neither PID absence, a queue receipt, an expired
   observation deadline nor a wait-tool error proves a command result or cleanup.
   Do not poll, rerun or cancel its original check. Unresolved execution or
   cleanup needs the original owner's supported reconciliation.
3. Once ownership and cleanup are resolved, use the controller's recovery path
   that preserves the committed head and any draft. Do not issue `retry-stage`
   blindly: it resets to `lastPassedCommit` and cleans untracked work. A dirty
   draft requires preservation/adoption or an explicit operator decision.
4. After a separately approved installation supplies the corrected serving
   waiter and recorder, a fresh authorized stage can verify its preserved
   source in a scratch export, using isolated state and fresh recording paths.
   It must run every outstanding required check; the original unknown result
   never becomes a pass. The configured three review rounds are a failure budget,
   not three required approvals. This investigation performs no installation,
   restart or deploy.

## Mechanism

The recorder persists `completion.json` beside its owner and exit records.
It pins the recorder identity, directory identity and original monotonic
deadline. Manifest recordings retain their declared deadline; other recordings
receive a four-hour total bound. Execution admission, the execution allowance
and owned descendant cleanup stay in the gate. The completion wait allows the
existing bounded cleanup window after the deadline.

`gateCheckTool.ts` supplies a native dynamic tool on `thread/start` and handles
its `item/tool/call` callback. It reads only a recorded log beneath that native
stage's temporary root. The waiter subscribes before inspecting exit, uses one
timer and one filesystem watcher, and reads the bounded tail at settlement.
It takes no gate slot and consumes no custody capacity. Host release or turn
completion cancels the watcher; a changed owner or directory refuses the result.
The host rechecks thread, turn and writer ownership before returning a result.
Resumed native threads retain their original dynamic tool declaration.

## Verification

`scripts/gate-completion.native.test.ts` drives a credential-free local provider
through the installed Codex interpreter and real gate recorder. Each replay
uses one exec call and one native wait call, with zero `write_stdin` calls.
The model remains suspended while a held check receives 1,000 progress events,
then receives the persisted success or failure exit after cleanup.

`scripts/gate-wait.test.ts` covers a real queued recording and later result
reads. `gateCheckTool.test.ts` covers progress, expiry, cancellation, changed
proof, foreign paths and indirect paths. `codexAppServerHost.test.ts` covers
tool registration and callback routing without operator attention, including
duplicate pending requests and foreign-thread refusal.
