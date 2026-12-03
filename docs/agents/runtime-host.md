# Two processes run under Bun here, and only one of them was ever checked

The Viewer and the **runtime host** (`src/runtime-host/`) both run under the
Bun pinned in the `Dockerfile`. The runtime host owns the stable listener and
performs the release succession, so when it crash-loops, that is an outage no
Viewer health check can see. Moving the pin to 1.4.0 was verified thoroughly
and only on the Viewer; the host had never been started under the new runtime
when it was promoted, and it died on its first failing socket write (#1254).

**A change to a Bun pin is not verified until the runtime host has run under
it.** Before such a change is proposed for promotion, run:

```
bun scripts/verify-runtime-host.ts --runtime <the bun binary being pinned>
```

It starts two runtime-host generations under that interpreter, drives one
singleton-fence succession, and holds both endpoints the succession handed
over while peers come and go — in a private state directory on an ephemeral
port, never the stable one. Half the callers walk away mid-answer without
reading a byte of a snapshot-sized reply, which is the write that took
production down: run against the host as it was, the rehearsal kills it
within a second under 1.4.0 and passes under 1.3.3, exactly as the incident
did. The same rehearsal runs inside a container built from the candidate image
during `verify-candidate`, so a candidate whose host cannot boot, cannot take
the fence, or cannot hold what it took is refused before promotion rather than
after.

**Both halves run on every PR and by CI dispatch** under the pin read
from the Dockerfile, with the stable `runtime-gate` context joining both runtime
and native Codex verdicts. Locally they run when `Dockerfile`,
`src/runtime-host/**` or `bin/**` changes. After this workflow lands, the seat
adds `runtime-gate` to main branch protection; older PRs need a new push or reopen.
`scripts/verify-viewer-runtime.ts` loads every compiled
server runtime, then serves the build and requires `GET /` to answer 200.
`scripts/verify-runtime-host.ts` drives two runtime-host generations through
succession and holds both endpoints. Held verdict tests cover their red paths;
the dispatch job also runs the induced end-to-end failure controls. A moved
pin must exercise both processes locally before publication. The image's
in-container rehearsal under `bun-container` remains in `verify-candidate`
before promotion. Docker images still build and publish on main and v* tags;
PRs build only when image install, build or runtime inputs change.

The candidate performance gate that `verify-candidate` also runs is described in docs/agents/candidate-gate.md.

Three consequences worth keeping:

- **A failing socket write is a connection event, never a process event.**
  Every long-lived listener in the runtime host attaches its `error` handler
  to a connection before the first byte can be written to it. Bun 1.3.3 dropped
  failed writes silently, which is why the missing handlers survived so long;
  1.4.0 reports them, and an unhandled `error` on a connection kills the
  process that owns 8898. Tests must not paper over this: a test harness that
  attaches its own listener to each accepted connection hides exactly the
  defect the production server has.
- **Verification has to name the process it exercised.** "Loaded every built
  server module and requested real routes" is a statement about the Viewer. Say
  which process, or the gap comes back.
- **Inside the image, the interpreter is `bun-container`.** `bun` there is an
  nsenter shim onto the operator's own bun, for the agent CLIs; in a container
  without the host PID namespace it cannot run at all, and it is never the
  interpreter being promoted. Anything that starts a first-party process inside
  the image names `bun-container`, and the rehearsal passes that name down to
  the generations it starts.

The runtime host is this repository's critical runtime: changes to it, to
deploys and to the Bun pin are high risk and take three review rounds.
