<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->
# The product is Delegatus

This repository is Delegatus, called Agent Log Viewer before the rename
(`docs/design/rename-delegatus.md`). Text a person or an agent reads names it
Delegatus. In code, and in these notes, "the Viewer" still names the web server
process as distinct from the runtime host, and the MCP server keeps the key
`viewer`, so its tools stay `mcp__viewer__*`.

<!-- BEGIN:worktree-grouping -->
# Worktree → project grouping (canonical — do not re-break)

Agents run tasks inside **worktree checkouts**. Every session that runs from a
worktree MUST group in the sidebar under its **parent repo's** project — never
as its own lookalike project. One algorithm, enforced in
`src/lib/scanner/describe.ts` by `projectInfoFromCwd(cwd)`: pure path
recognizers first (#1–#4: Claude scratchpad, Claude worktrees, nested
`worktrees/`, Codex), then disk-dependent fallbacks (#5 the `.git` file, #6 the
persisted map).

**The invariant that keeps biting:** a worktree's grouping must survive the
checkout being **deleted**. Any mapping that finds the parent repo only by
reading on-disk git metadata (#5) silently fails afterward and the session
fragments into a phantom lookalike project (`-codex-worktrees-<hash>-<Repo>`,
`…-Projects-<Repo>-worktrees-<name>`, `…-<branch>`, …). Recognize each layout by
**path** (#1–#4) wherever the path reveals the repo; fall back to the persisted
resolution (#6) only for arbitrary sibling paths that cannot. Live and dead
checkouts of the same repo must resolve to the **same** project name.

When adding a new agent/worktree layout: prefer a pure path recognizer beside
#1–#4 and wire it into `projectInfoFromCwd`; only reach for the persisted map
when the path genuinely cannot name the repo. Add a "deleted worktree still
groups under its parent repo" case to `describe.test.ts`. Don't rely on the
checkout being present, and don't invent a second naming scheme.

See docs/agents/worktree-grouping.md for details (the full recognizer list and
how a folder's project key moves over time).
<!-- END:worktree-grouping -->

# Pushes are cheap; the gate runs before the merge

Run `git config core.hooksPath .githooks` once per clone. Worktrees inherit
that config and run the hooks from their own checkout. `pre-push` scans what a
push carries for privacy and nothing else. Types, lint and touched tests run
once, before the merge: merge a pull request with
`bun scripts/merge-pr.ts <number>`, which runs `local-gate.ts pre-merge` on the
PR's head and merges that exact head (`--match-head-commit`). Never merge with
plain `gh pr merge`: there is no hosted CI behind it. Tests and builds use
isolated state roots; heavy commands go through `scripts/gate-slot.sh`.

See docs/agents/gate-hooks.md for details (what each entry checks, budgets,
retries, the gate runner).

# Two ways to do real damage here (both happened, 2026-07-24)

## Never run this repo's suites against the operator's live state

`bun test src/lib/agent/ src/app/api/runtime/` and anything else that sweeps
whole runtime/registry directories exercises host lifecycle code against the
**shared** registry under `$XDG_CONFIG_HOME/agent-log-viewer/state`. Running it
on the operator's machine killed the structured host that owned the session the
operator was talking to.

Stages run, by path, only the test files their change touches. They run no
`bunx tsc --noEmit`, no full test suite and no `bun run build` unless the stage
brief explicitly names that check. The merge gate (`scripts/merge-pr.ts`) is
the one full check; there is no hosted CI and no nightly run. Any check the
brief names still needs an isolated state directory. The same applies to any
command that enumerates and acts on runtime processes — `pgrep -f <pattern>`
matches your own command line too.

The shipped role prompts tell a stage agent to isolate "any state-directory
variable the project's instruction files name". Here that is `LLV_STATE_DIR`:
besides HOME, XDG_CONFIG_HOME and TMPDIR, isolate `LLV_STATE_DIR` for every
test run.

`bun run build` in a lane once migrated the operator's live account files and
stopped every spawn on the machine for seventy minutes (#1905). A process
resolves the operator's state directory only if it declares `LLV_STATE_OWNER`.
A script that only needs *a* state directory sets `LLV_STATE_DIR` instead;
never claim an owner token to silence a refusal. See
docs/agents/state-ownership.md for the module internals and entry-point rules,
and docs/agents/live-state.md for the original incident text.

## This repository is public — publication surfaces carry no identities

Docs, issues, PR bodies, commit messages, fixtures, and test data are public the
moment they are pushed. Never put an account handle, email, account id, token,
or absolute home path into any of them, including evidence tables pasted from a
live investigation. Distinguish accounts as "account A / account B" with their
plan tier, and keep paths repo-relative or `$HOME`-relative.

One exemption, and only in a trailer: a `Co-Authored-By:` / `Signed-Off-By:`
whose address has the local part exactly `noreply` or `no-reply` names a tool
and identifies nobody, so agent attribution stays and the gate passes it
(`MACHINE_ATTRIBUTION_TRAILER`). It is the standing attribution trailer on
agent-written commits here — do not strip it, from your own commit or anyone
else's. The exemption is that narrow on purpose: a GitHub `users.noreply`
address reads as a no-reply address and is an account handle with a number in
front of it, and the same address written into prose is not attribution, so
both are still violations.

The identity git records on a commit is read by a separate rule. A squash merge
composes those identities into a `Co-authored-by:` trailer on the default
branch, and there an address on the `users.noreply` host of the forge passes:
the forge issues it so an account's own address is not what its commits carry.
That reading is the merge boundary only — it changes nothing about what you may
write into a message, a doc or a fixture, where the paragraph above still holds.

The local hooks scan with the committed
`scripts/privacy-known-value-fingerprints.json` and `--require-known-values`;
the fork runs no hosted CI, so nothing re-checks a push that skipped them, and
media OCR needs `tesseract`, `ffmpeg` and `ffprobe` installed locally.
Scrub before the push, and re-read every table and quote lifted out of logs.

# High-risk areas

The runtime host (`src/runtime-host/`) is this repository's critical runtime:
changes to it, to deploys and to the Bun pin are high risk and take three review
rounds. A Bun pin change is not verified until the runtime host has run under
it. See docs/agents/runtime-host.md and docs/agents/candidate-gate.md.
SQL must compile on macOS's SQLite 3.39: see docs/agents/sqlite-compat.md.
Deploy commands and team authentication: see docs/agents/deploy.md.

Tests must check behaviour; never check prompts, instructions, mandates, role scaffolds or tool descriptions for the presence or absence of phrases.

# Rendered evidence: call the driver that exists, do not write a new one

New UI work owes rendered evidence, but not a new one-shot driver. There is
exactly one driver of each kind, and an issue adds a case to it:
`scripts/capture-board-geometry.ts` (board geometry),
`scripts/capture-directory.ts` (run directories),
`src/components/kanban/kanbanBoard.browser.test.tsx` (kanban board) and
`src/components/mobile/issue1671Evidence.browser.test.tsx` (phone). Do not name
a new file after your issue number. Run drivers in isolated state; the product
ships in en and uk, light and dark. See docs/agents/rendered-evidence.md for
gates, the visual critic's drivers and the committed `evidence/**/*.json` record.
