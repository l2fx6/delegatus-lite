# Candidate performance gate

`verify-candidate` also runs the candidate performance gate
(`src/runtime-host/candidatePerformanceRun.ts`, bounds and reasons in
`docs/design/candidate-performance-gate.md`) in another throwaway container,
from the `candidate-gate` image (the candidate plus Chromium, never served):
a synthetic registry of 53,299 rows of retained history, two Viewer
releases as their own processes, live workers handed from one to the other
through the real demotion and startup adoption, two concurrent writers, eight
board scopes, and then eight Chromium views of the candidate's own production
build while two writers run. Duration thresholds are diagnostic warnings.
A missing measurement, a
missing report or a successor that fails refuses the candidate and the serving
release keeps serving. Run it locally with `bun scripts/verify-viewer-runtime.ts
--performance` after `bun run build`, with `CHROME_BIN` set; an empty registry
proves nothing about a release that has to read history.
