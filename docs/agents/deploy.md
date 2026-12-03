# Host deploy command and team authentication

`scripts/rebuild.sh [full-commit-sha]` uses `scripts/rebuild-http.ts` for both
admission and status polling. The client reads the existing host control key to
authenticate as `controller`, plus the Viewer access key when required. It
creates no key, sends no member cookie or agent identity, validates and pins a
resolved loopback address, and refuses redirects. Keep secrets inside that
process and out of arguments and output. Tests run the real command against an
isolated port-0 server; never use a live installation for a regression test.

A Deployer working on a Delegatus checkout install reads `docs/deploy-checkout.md`
and runs the committed `scripts/deploy-checkout.py` procedure with its private
plan: preflight first, then its detached start after approval; it writes no
replacement switch script. After the restart it reads
`deploy-verdicts/latest-<install-id>.json` and the named run's `verdict.json`.
A restart submission error or an exited old PID is an observation to reconcile;
the final serving identities and protected work are judged from the
procedure's verdict.
