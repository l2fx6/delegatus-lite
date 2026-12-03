# Two ways to do real damage here (both happened, 2026-07-24)

## Never run this repo's suites against the operator's live state

`bun test src/lib/agent/ src/app/api/runtime/` and anything else that sweeps
whole runtime/registry directories exercises host lifecycle code against the
**shared** registry under `$XDG_CONFIG_HOME/agent-log-viewer/state`. Running it
on the operator's machine killed the structured host that owned the session the
operator was talking to. Their composer started answering `structured host
ownership is unavailable` and they had to recover the conversation by pasting an
attach command into a terminal.

Stages run, by path, only the test files their change touches. They run no
`bunx tsc --noEmit`, no full test suite and no `bun run build` unless the stage
brief explicitly names that check. The pre-push at publication is the one full
check; the nightly workflow runs the full test suite on main. Any check the
brief names still needs an isolated state directory. The same applies to any
command that enumerates and acts on runtime processes — `pgrep -f <pattern>`
matches your own command line too.

The shipped role prompts tell a stage agent to isolate "any state-directory
variable the project's instruction files name". Here that is `LLV_STATE_DIR`:
besides HOME, XDG_CONFIG_HOME and TMPDIR, isolate `LLV_STATE_DIR` for every
test run.
