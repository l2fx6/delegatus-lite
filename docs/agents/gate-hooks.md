# Pushes are cheap; the gate runs before the merge

Run `git config core.hooksPath .githooks` once per clone. Worktrees inherit
that config and run the hooks from their own checkout. Pre-commit runs staged
whitespace, privacy with the committed fingerprints, and eslint. Pre-push scans
the pushed commits for privacy and nothing else: a branch push publishes
nothing a test could protect, and the fork runs no hosted CI.

The whole gate runs once, before the merge, as `bun scripts/local-gate.ts
pre-merge`: privacy, types, changed-file lint, touched tests, and scoped Linux,
pinned Bun runtime, native Codex and supply-chain gates. Merge through
`bun scripts/merge-pr.ts <number> [--repo owner/name] [--method squash|merge|rebase] [--dry-run]`:
it fetches the PR's head, runs the merge gate in that checkout (this one when it
already is the head and clean, otherwise a detached worktree beside it that
reuses this checkout's `node_modules` when `bun.lock` matches), and only then
merges with `--match-head-commit <head>`, so a push after the checks is refused
by the forge rather than merged unchecked. It exits with the gate's code on a
refusal; 75 means no verdict (budget or CPU queue) — retry on a quieter
machine. A pipeline publication under custody (`--publication-prepare` and its
transport) still runs the whole gate before it pushes; the fixed runtime and
platform test lists and Codex versions live in `scripts/gate-suites.json`.

`scripts/gate-suites.json` also names manual suites: test files the gate never
selects for a change to their module (it still runs one whose own file
changed). `engine-slow` and `engine-rest` hold 48 of the 64
`src/lib/pipelines/engine.*.test.ts` files, so an `engine.ts` change runs the
16 core ones in minutes instead of overrunning the 15-minute head budget;
`unused-features` holds tests of what this install does not use (team, cloud,
remote gate runner, Windows, landing, GitHub App, legacy workflows, voice
companion, telemetry). A test file in no list is selected as usual. Run them
with `bun scripts/manual-suite.ts <suite...>` (`--list` names them;
`engine-gate` is the 16 the gate runs): same isolation and base comparison as
touched tests, ten minutes a file, after the gate's CPU slot. Run `engine-slow`
before landing a large engine change. Native Codex checks need Linux (the
fixture is a musl binary) and are skipped elsewhere with a note.
Tests and builds use isolated state roots; heavy commands go through
`scripts/gate-slot.sh`.
Touched tests run the branch first, up to eight explicit head files at once, each
with fresh state, HOME and TMPDIR under the OS temp root. Only files failing on
the branch are sampled on the merge base with `origin/main`, filtered to the
failing assertions; runner errors require the full file. A green branch needs
no baseline checkout. Only complete baseline assertion samples with two matching
fresh observations are cached for 24 hours; diagnostics and confirmation rounds
always run fresh. Only new failures block;
output retains pre-existing failures, describe ancestry, test names and
between-tests errors. An incomplete baseline for a red branch blocks unless
both sides are broken the same way, which lists as pre-existing.
Samples report elapsed time. Budgets are five minutes per file and fifteen
minutes per baseline/head test run. Privacy and isolated checks run concurrently
and use the same publication budget as the pipeline's publisher: changes to
the pipeline engine source/test family, `git.ts` or `parkedPublication.test.ts`
get 25 minutes for the push, including one minute for the pack; other changes
retain 15 minutes. An explicit caller deadline remains authoritative. The
shared rule is `src/lib/pipelines/gateBudget.ts`. On macOS and the Linux
portable fallback the owned runner hands its deadline to the child guardian,
which allows that deadline plus 30 seconds, never less than fifteen minutes and
never more than the 30-minute publication budget plus one minute; a test file's
own guardian keeps fifteen minutes. Both must pass; a refusal or
timeout stops the peer and waits for owned process cleanup. Privacy retains its
refusal text and exit behaviour. The merge gate takes one admission for independent types/lint,
test, runtime and native lanes. Pre-commit lint on up to 40 files needs no
admission. Privacy, types and ESLint retain their own checks.
Types is the whole-project `tsc --noEmit`, run incrementally by
`scripts/gate-types.ts`: TypeScript's build record is kept in the
repository's shared gate cache (`<git common dir>/delegatus-gate/types/`),
keyed by the installed compiler's bytes and the complete tsconfig inheritance
graph, and every worktree
of the repository seeds from it, so a push re-checks only changed files and
the files they reach while unchanged files report their recorded errors. A
missing, expired or corrupt entry, or a seeded compiler failing without a
diagnostic, runs the full check. The run's record sits at the checkout root
as `.delegatus-gate-types-*.tsbuildinfo` (ignored, outside the receipt's
working inputs) and is removed afterwards. The compiler keeps an 8 GiB heap.
A head with no changed file against the merge base runs privacy with
`--check-commits` and nothing else; a prose-only head (`.md`, `.mdx`, `.txt`)
skips types; scoped Linux tests are compared against the merge base like touched
tests. A pipeline's publication runs this hook without the Viewer's own
settings (`pipelinePublicationHookEnv`): on 2026-10-04 the Viewer's `LLV_LANG`
reached a CLI test through the hook and parked five lanes that had changed
nothing. A publication stopped only by an execution deadline retries after 1,
5 and 15 minutes, then parks after those three retries with the cause on its
first line. CPU admission waits do not spend the check budget, including the
handoff into the admitted hook process. A named failing assertion, another
failed check or failed cleanup keeps the refusal decisive. A refused
publication of an unchanged head retries
after 1, 5 and 15 minutes, then parks with the cause on its first line. A push
interrupted by a signal or a stopped Viewer before it reached the remote is
counted the same way, whatever the stage changed. A refusal of a
head that changes files, or of commits privacy refused, gets one repair turn
from the producer that wrote them; its park keeps the cause on the first line.
`LLV_SKIP_HOOKS=1` is the escape hatch for a false positive; it skips the merge
gate too. The merge gate warns if the branch is behind `origin/main`. Missing
local media tools skip OCR of named media files, and no hosted check repeats
it: install `tesseract`, `ffmpeg` and `ffprobe`. See CONTRIBUTING.md for slot
settings.

## Heavy commands may run on the gate runner

When `~/.config/delegatus/gate-runner.json` exists under the account's passwd
home (`{"ssh": "<alias>"}`), a top-level `scripts/gate-slot.sh` call from a git
work tree or a review export with its `export.json` runs on that SSH host
instead of here (`docs/design/remote-gate-runner.md`, `scripts/gate-runner/`):
the hook's admitted checks, `bun test`, `bunx tsc`, `local-gate-tests.ts`,
`eslint-changes.ts` and the three browser test drivers. Privacy, fetch, push,
pre-commit, builds, the board geometry capture and everything else stay here. The client ships the exact
working tree as a git bundle after the tree's own privacy scan, and the runner
starts nothing unless it reproduces the same tree id. Its lines start with
`gate-runner:`. `running here: <reason>` means the command ran on this machine
as before; a run that started there and lost its end record exits 75 with
`gate-runner: no verdict: …`, which the publication retries, and gates then
stay here for 30 minutes. `LLV_GATE_RUNNER=off` keeps one command here, and a
campaign that measures this machine's gates must set it; `isolatedEnvironment`
sets it for every isolated check. Decisions are logged to
`~/.cache/delegatus-gate/runner-decisions.log` under the passwd home.
