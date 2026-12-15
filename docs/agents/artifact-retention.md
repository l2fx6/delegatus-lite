# Evidence and scratch retention

Delegatus checks state `evidence/agents/<agent>` directories, other direct
`evidence/<folder>` directories, and direct `scratch/<folder>` directories
on the existing hourly temp-sweep timer (first run five minutes after startup).
The `evidence/agents` container itself is never a deletion candidate.
A candidate expires only when its newest file or symlink activity is **strictly
older than three days**. Activity is the later of modification time (`mtime`)
and metadata change time (`ctime`), read with `lstat`. One recent file anywhere
in the folder keeps the whole folder. Fresh copies and extracted archives stay
fresh even when they preserve an old modification time. Trees containing no
files use the newest directory modification/change time. Directory metadata
updates alone do not refresh a nonempty folder. Reports and task evidence
follow the same age rule as other files.

Set `LLV_ARTIFACT_RETENTION_DAYS` to a positive number to change the retention;
invalid values fall back to three days. The existing `LLV_TEMP_SWEEP=off` or
`LLV_TEMP_SWEEP_MAX_AGE_HOURS=0` switches stop the timer. The existing dry-run
mode reports candidates without removing files or worktree registrations.

## Keep a folder

Create a regular file named **`.delegatus-keep` at the top of the folder the
rule deletes**, for example `scratch/<stage>/.delegatus-keep` or
`evidence/agents/<agent>/.delegatus-keep`. It protects the **entire folder**,
including every checkout, patch and evidence subdirectory inside it, regardless
of age. A short explanation in the file helps the next person decide when to
remove it; the sweeper does not parse the content. Each skip is logged as
`keep-marker`. A linked or malformed marker is also kept without following it.

**Removing the marker re-enables cleanup.** Its files must still pass the age
and Git checks; removing the marker grants no separate exception to those checks.
Markers in arbitrary descendants do not protect their parent deletion unit:
place the marker at the top of the agent or scratch folder.

## Git and filesystem checks

A folder containing any Git checkout is kept if it has uncommitted or untracked
files, or if its HEAD cannot be proven contained in a current branch on its
`origin` remote. The remote check has a deadline; unavailable remotes, missing
objects and incomplete metadata keep the folder and log the reason. A clean
checkout with unpushed commits is kept. For a full clone, a published HEAD is
not enough: the clone must have no stash, and Git must prove every stored
object reachable from current `origin` branch or tag tips. Unpublished local branches,
reflog-only commits and loose recovery objects therefore keep the clone.
Missing remote objects, corrupt data or an incomplete proof also keep it.
This proof uses Git's read-only `fsck` with explicit origin roots; it creates
no separate preservation registry. A clone backing another worktree outside
its own deletion unit is also kept.

Registered worktrees inside a candidate are removed through their owning repo's
`git worktree remove --force`, which removes that registration along with the
checkout. No worktree outside the state deletion unit is removed or pruned.
Ordinary clones are removed only after the same preservation checks.

The scanner uses `lstat`, rejects linked root/ancestor directories and never
walks symlink targets. Deleting a tree removes its symlink entries, leaving their
targets alone. Age, marker, directory identity and Git checks are repeated after
asynchronous observations before deletion. There is no task-status or live-agent
exception: the age, marker and Git rules decide retention.

## Bounds and evidence

Each tick inspects at most 32 folders, with a persisted cursor so repeated
refusals and process restarts do not starve the rest. Candidate discovery streams
directory entries and retains at most 64 names by default (two sets of 32).
The ceiling is 256 names when the folder budget is raised to 128. A tree scan
visits at most 300,000 entries; the run has a five-minute inspection deadline and Git calls
have a ten-second ceiling within it. An incomplete inspection keeps the folder
and logs the reason. An asynchronous process-shared admission prevents overlapping
sweeps. The timer waits for one sweep to finish before scheduling the next.

`artifact-retention-report.json` records the last pass's deleted/skipped folders
and reasons. The cursor and report live at the state root, outside the deletion
candidates. Console logs identify deletions and their allocated bytes. The report
also records the net change in available filesystem bytes, which includes
concurrent writes and may differ from the allocated-byte estimate because of
hard links or shared filesystem blocks. No performance improvement is claimed.

## Existing producers and consumers

- `src/lib/runtime/structuredSpawn.ts` creates scratch roots and chooses agent or
  pipeline evidence directories. Agent tools write files beneath those roots.
  Resume launches and pipeline launches share these conventions and the default
  retention; they do not get separate protection.
- `src/lib/artifact/localFile.ts` and the artifact/report routes read those
  directories. A report's presence does not exempt its containing folder.
- `src/lib/runtime/attemptTempProduction.ts` passes `excludeStateScratch` to the
  old settlement sweep. It still retires agent config roots, but no longer
  adopts, preserves copies from, or removes state scratch. Already deleted
  scratch rows are forgotten on subsequent ledger ticks.
- `src/lib/tempSweep.ts` no longer includes state scratch among its OS-temp roots.
  Its hourly timer invokes artifact retention and the OS-temp sweep independently.
  Failure of either step logs its original error and still allows the other
  step to run. After both have run, any failures are propagated together to
  the timer's error handler.
- Disk-pressure requests advance that same timer and therefore use the same age,
  marker and Git checks. No shorter retention or force-delete fallback exists.
- State ownership and the startup mutation barrier apply before the new rule
  writes a cursor/report or removes a candidate. Tests name isolated state roots
  and never claim `LLV_STATE_OWNER`.
