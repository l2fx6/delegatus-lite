> Operator requirement, 2026-11-18. Source: pinned Reports task, describing the `/reports` screenshot with `implementation.md` open:
>
> "Reports screen is uncomfortable, just raw list, without any tabs or etc. I want have at least this tabs: Researches, Tasks. Also i see reports dublicates, there is few variants for each report and few versions of it. i want you keep 1 report instance for 1 task/research."
>
> "I Cant' really see which report am i reading at this moment, so highlight element in scroll which is opened rn"

# Reports tabs — build brief

Decision: build Researches, Tasks and Other tabs over one server-produced entry per logical report. Keep project groups and the existing artifact preview. Group files and checkout copies in the view; change no report on disk. Other makes uncertain classification visible without inventing a task/research association. No operator decision or ADR is needed for this reversible view change.

## Grounding and earlier answers

Inspected at base `5ed126cd`, 2026-11-18: `src/components/reports/ReportsPage.tsx`, `src/app/api/reports/route.ts`, `src/lib/reports/listReports.ts`, `src/app/reports/page.tsx`, their tests, `ArtifactPreviewHost.tsx`, `previewBus.ts`, the artifact admission code, scanner project identity, locale dictionaries and the existing reports capture case. Read the installed Next guides for route handlers and server/client components; keep the present client page/server listing boundary.

The earlier interrupted attempt supplied observations, not a completed design. Project-scoped and unscoped transcript/memory searches found the #72 review and no settled tab/classification design. The #72 review on 2026-11-14 established that capped directory enumeration can omit recent files; its truncation warning was fixed in `4adf664c`. Current code still takes the first `perProject` files before sorting. It also skips later roots when the project is full. The new work must fix that distinct selection defect.

Current listing already collapses **identical relative file paths within a project**, taking the newest mtime. It does not group several paths into a report. An `index.html` suppresses its siblings entirely. Thus “69 entries” does not mean 69 checkout copies: the observed sand-fall folders contain 69 distinct eligible relative file paths, including companion documents. Do not replace working project identity with a new pipeline-name heuristic.

Read-only folder inspection on 2026-11-18 covered `$HOME/Projects/{sand-fall,prototyping,play-market-tracker}/reports` and the existing sibling `<project>-pipeline-*` checkouts: shallow file inventories and bounded title/heading reads, with targeted reads of the named examples. Worktree copies of bomb-plinko's `implementation.md` had equal content but different mtimes; prototyping's game-ideas `index.html` had different content between main and a worktree. Consequently neither equal mtimes nor equal content is a suitable identity requirement. The sampled reports had no front matter. Last inventory recheck: 16:45 UTC; sand-fall had 428 eligible files across checkouts / 69 distinct relative paths, prototyping 33 / 9, play-market-tracker 4 / 4. These observations inform fixtures; never copy live report bodies or machine paths into fixtures/evidence.

No open PRs were listed before design work. Recheck open PRs and changes since this base before implementation, especially the shared preview host.

## Report identity, copies and main file

Do the work in `listReports.ts`, before response caps and before the UI filters a tab:

1. Enumerate only the roots already returned by `realAllowedRoots().projects`. Keep the canonical project key from `projectInfoFromCwd` (the helper behind `projectForCwd`). Carry an internal `isMainCheckout` flag when the resolved root equals that helper's `repo` and is not a worktree. Unknown provenance defaults to false; a root with no repository still works. Never add a parent checkout to admitted roots just to obtain a preferred copy.
2. Form one group for each immediate `reports/<folder>/`, including every eligible immediate HTML/HTM/Markdown child even when `index.html` exists. A top-level file uses its basename without its extension. A folder and top-level files with the **exact same stem** join: `reports/2026-W47/{index.html,...}`, `reports/2026-W47.md` and `reports/2026-W47.html` are one report. Keep path spelling/case significant except task keys below. No deeper crawl.
3. A basename that is entirely a task key (2–10 ASCII letters, a hyphen, then a positive decimal integer without leading zeroes) uses its uppercase key as group identity. This makes `sbn-230/`, `SBN-230.md` and `sbn-230.html` one task. Match the whole basename, never task references inside titles or body text; `plan.md` mentions other tasks. A key embedded in a longer descriptive name is not proof of identity in this build.
4. Scope identity to the canonical project: use a structured pair of project and logical relative group key, with a namespace distinguishing task keys from ordinary stems. No title matching, content similarity or suffix stripping. Separate weeks, dates and `hit-ideas-wave2`/`wave3` remain separate researches. Files such as `report-before-2026-11-17.html` inside one report folder are companion versions, not additional entries.
5. Within a group, deduplicate each exact project-relative file path across roots. Prefer a readable main-checkout file even when a worktree file is newer; otherwise keep the newest readable mtime. Break ties by normalized root path in code-point order. A losing copy creates neither another entry nor a version menu. Union distinct companion paths from the roots, so a file available only in a worktree remains reachable. This is file-level preference: the entry can contain main-checkout files plus unique worktree companions. Checkouts are alternatives, not separate bundles that discard one another's files.
6. Choose the primary among the retained files in this order: `index.html`/`index.htm`, `report.html`/`report.htm`, `report.md`, `results.md`, `summary.md`, remaining HTML/HTM files, `implementation.md`, `index.md`, `README.md`, remaining Markdown. Compare these conventional names case-insensitively; within a rank take newest mtime, then relative path in code-point order. Prefer the current named report over a historical HTML backup. Title comes from the primary's bounded title/heading read; retain the existing filename/folder fallback and title length cap. The main button always opens this primary. Expansion opens any companion directly.

Content hashes are deliberately unnecessary: copies of an evolving report must collapse even when bytes differ, and hashing would read full files. Mtime chooses a source only after identity is established. Main preference intentionally can show an older published report than a worktree draft; this follows acceptance criterion 2. No automatic fallback in the browser if a file vanishes after listing: retain the artifact preview's missing/changed/reload behavior.

Extend the existing `ReportEntry` in place with a stable `id`, `category: research | task | other` and `files` (retained safe file descriptors: `path`, project-relative `file`, `kind`, file `modifiedMs`). Keep top-level `path`, `file`, `kind`, `title` for the primary. Set entry `modifiedMs` to the maximum mtime of **retained** files; a discarded worktree duplicate must not move a main report to the top. `files` includes the primary once; companions need filename labels, not additional body reads. Project/tab counts count entries, not files or checkouts.

Contract audit: the sole production producer is `listReports()`/`listReportsIn()`. `/api/reports` forwards the entries after `filterWorkspaceRows`, adding catalog names and `no-store`; keep that filtering and the same-origin guard. Consumers are `ReportsPage.readReports`, its optional `initial` data and DOM fixtures, the route/listing fixtures, and `seedReports`/response overrides/assertions in the capture case. Update them together; there is no persisted report schema to migrate. The unrelated types also called `ReportEntry` are not this contract.

## Classification

Classify the group once, from its logical basename and retained member **filenames**. Apply the following precedence, identically for every project:

| Order | Evidence | Category |
| --- | --- | --- |
| 1 | Entire basename is the task-key convention above | Tasks |
| 2 | Entire basename is `YYYY-W01` through `YYYY-W53`, or has a hyphen/underscore-delimited `research`, `researches`, `analysis`, `digest` or `ideas` token, case-insensitively | Researches |
| 3 | Has an immediate file named `plan.md`, `design.md`, `implementation.md` or `results.md`, case-insensitively; a standalone file with one of those names also qualifies | Tasks |
| 4 | No earlier match | Other |

The research rule precedes supporting task documents: an analysis or idea collection does not become a task because it includes a plan or verification notes. A date alone, generic `report.html`, file extension, producing agent and project name imply no category. Do not query board tasks, transcripts or an external classifier to interpret report content.

Optional front matter is **not parsed in this build**. It would provide explicit overrides but introduces a producer convention and conflicting-copy precedence for a case not needed by the pinned examples. Existing files need no edits; uncertain cases remain in Other. Document the naming rules in this brief and cover them as behavior fixtures. No new YAML dependency, report manifest or authoring UI.

| Real folder shape (fixture content must be invented) | Expected category and entry | Default / reachable companions |
| --- | --- | --- |
| play-market-tracker: `2026-W47/index.html` + `2026-W47.md`, similarly W46 | Researches; one per week | index HTML / Markdown summary |
| prototyping: `2026-11-14-game-ideas/index.html` across main/worktrees | Researches; one entry, main copy wins | index HTML |
| prototyping: `2026-11-15-hit-ideas/{index.html,standalone.html}` | Researches; one entry, newest copies when absent from main | index HTML / standalone HTML |
| sand-fall: `sbn-230/{report.html,plan.md}` | Tasks; one SBN-230 entry | report HTML / plan |
| sand-fall: `bomb-plinko-2026-11-16/{report.html,report.md,design.md,implementation.md,...}` across checkouts | Tasks; one entry | report HTML / other immediate eligible files |
| sand-fall: `plinko-drainage-recovery-2026-11-17/{drainage-recovery-design.md,implementation.md,results.md}` | Tasks; one entry | results / implementation and design |
| sand-fall: `overnight-analysis-2026-11-17/index.html` | Researches; one entry | index HTML |
| Unmarked `notes.md` or a folder containing only `report.html` | Other; still listed | available primary |

## Newest-first caps and filesystem fences

Remove the `room`/early-add cutoff from candidate discovery. Enumerate the bounded candidates from **all admitted roots**, resolve copies, group, classify and sort; then take the newest 100 logical entries per project and newest 400 overall. Use descending entry `modifiedMs`, then project and stable entry id for deterministic ties. In each tab order projects by their newest remaining entry, then project key; order that project's entries newest first. Caps apply to the combined set before tab filtering, not separately to each category. A later root can supply a newer unique report or a preferred main copy even after 100 groups were encountered.

Retain `perDirectory: 400`, its raw-entry read bound (`READ_FACTOR: 10`), two-level depth, hidden/node_modules exclusion, `lstat` rejection of a linked `reports/`, non-following directory enumeration and descriptor-based `O_NOFOLLOW | O_NONBLOCK` regular-file checks. Apply those checks to companions as well as primaries. Recheck a child directory with `lstat` before opening it; never treat a linked member as a fallback primary. Preserve artifact lexical/realpath admission and workspace authorization; grouping grants no additional access.

Stat candidates asynchronously through safe descriptors; retain compact metadata during grouping, not file bodies. Read at most `titleBytes: 32 KiB` for each selected primary, using the existing bounded reader. Keep companion lists bounded too: at most 400 retained files per logical report, primary included, chosen by primary rank then newest/path when several paths/stems join. Set `truncated` if that bound excludes files. The server must never expand to full-file hashing, recursive scanning, an unbounded `Promise.all`, a background index or a new cache.

Set `truncated` for an actual directory, file, project or total cap exclusion. A root containing only already-collapsed duplicates does not by itself imply truncation. Newest selection is guaranteed among candidates admitted by the directory bounds; no bounded directory scan can promise that a file outside the scan is older. Keep the visible truncation notice for that limit. Test the 100-report defect with fewer than 400 directory entries, so that enumeration limits cannot mask the ordering assertion.

## Tabs, expansion and the open entry

Use local state for the active category, initially Researches; always render Researches, Tasks and Other, including zero counts. Use native buttons with tablist/tab/tabpanel semantics, `aria-selected`, roving focus and arrow/Home/End keyboard navigation. No URL parameter or persistence. Filter categories before project grouping. Retain the page title, Back link, project headings, title/date/primary format and project-relative path. Update the subtitle/empty hint to describe grouped reports. A tab with no entries says which category is empty; distinguish this from the global no-reports hint and from a failed read with Retry.

One entry is one list item with sibling controls: primary-open button and a Files disclosure when companions exist. The disclosure uses `aria-expanded`/`aria-controls`, includes total file count and reveals filename/format buttons with the primary identified as Main. It does not open the preview. Never nest buttons. There is no checkout/version picker. Long titles/paths wrap; controls stay at least 44 px on phone. Expanded state is keyed by entry id; opening another file preserves the expansion.

`previewBus` announces requests only; it cannot report close. Keep `ArtifactPreviewHost` as the state owner and add optional `onOpenPathChange(path | null)`, reporting the normalized `open.target.path` after bus opens, initial `#a=` handling, fragment changes, and closes/unmount. It describes the active request even during loading/failure; reload leaves the same selection. Existing callers omit the prop. Do not create a second active-path store or infer selection only from a clicked row.

ReportsPage matches that path against retained `files[].path`. The containing entry gets a selected background, an inset accent edge, `aria-current="true"` on its primary button and a visible localized Reading label. In an expansion, mark the actual open file with selected styling and `aria-current`; siblings remain unmarked. All other entries are unselected. An open targeting a listed file reveals its category; a fragment-opened companion also expands its entry. An unrelated path selects nothing. Close, Escape or fragment close clears Reading/aria-current immediately. The background tabs are inert while the modal preview is open and become interactive again after selection clears.

On each active path change, after a necessary tab/expansion change, and when the sheet width changes, wait for layout and scroll the selected primary into the Reports scroller with `block: nearest`, `inline: nearest`, non-animated behavior. A width change can wrap tabs or earlier rows and move a previously visible selection. Do this once per change, not on every render, reload or poll; do not fight subsequent manual scrolling or move focus out of the preview.

The desktop sheet is a fixed right portal, so vertical scrolling alone is insufficient. Add an optional `onSheetBoundsChange` to the host/sheet, observing its actual rectangle only when supplied. ReportsPage reserves the space to the sheet's left and reflows its content there, including after resizing; keep the selected title/accent/Reading text fully visible. Clear the reservation on close. Do not change the shared width preference or use the agent-window hosted inset store for this page. Keep one Reports scroller and no new sticky header.

On phone use the existing full-screen artifact drawer, not a second report viewer or new navigation drawer. Scroll/select the underlying row as the drawer opens; selection remains attached while the drawer covers the list and clears on close. The current filename is visible in the drawer header; simultaneous list/preview visibility is a desktop behavior. The phone evidence must record the underlying row's selected state while the drawer is open, rather than falsely claiming its covered pixels are visible. Make only the Reports content subtree inert while its modal preview is open (the preview is body-portaled), retaining the host's focus trap, Escape handling and return focus. Remove inertness before restoring focus to the opener on close. Keyboard/taps must not activate tabs or file buttons behind the drawer/sheet.

New copy belongs in both `fork.en.ts` and `fork.uk.ts`: tabs (Researches / Дослідження, Tasks / Завдання, Other / Інше), category-specific empty messages, Files count, Main / Основний, Reading / Читаєте, and the revised subtitle/hint. Reuse existing loading/error/retry/kind/preview-close strings. Use the existing light/dark canvas, card, accent, border and text tokens; selected text needs sufficient contrast in both themes, independent of color alone.

## Files to change and verification

| File | Build scope |
| --- | --- |
| `src/lib/reports/listReports.ts` | Contract, root provenance, grouping, classification, companion retention, source/main ranking and cap order |
| `src/lib/reports/listReports.test.ts` | Synthetic real-shaped folders and the grouping/safety/cap assertions below |
| `src/app/api/reports/route.ts`, `route.test.ts` beside it | Grouped response typing/comments and integration coverage; retain authorization/no-store |
| `src/components/reports/ReportsPage.tsx`, `ReportsPage.dom.test.tsx` | Tabs, disclosure, selected path, scroll/layout coordination and localized states |
| `src/components/preview/ArtifactPreviewHost.tsx`, `ArtifactPreviewHost.dom.test.tsx` | Optional path/rectangle notifications only; preserve default callers and preview behavior |
| `src/lib/i18n/fork.en.ts`, `fork.uk.ts`, `fork.test.ts` | New copy and focused translated interpolation/parity checks |
| `scripts/capture-board-geometry.ts` | Extend existing `BOARD_CAPTURE_CASE=reports`; replace five-raw-row expectations with grouped fixtures and the matrix below |
| `evidence/reports-tab/reports.json` | Regenerated complete coverage record from final implementation; frames under the stage evidence directory |

`src/app/reports/page.tsx` remains the same metadata/client-page wrapper; no functional edit is necessary. This document is the classification contract, so keep it accurate if a rule changes during the build.

Add behavior tests, not tests that search this brief or instructions for phrases:

- Listing: each example-table row; HTML/Markdown twins; index with reachable siblings; canonical primary versus a newer historical backup; task-key case folding; cross-project separation; distinct weeks/waves; date-only/generic report goes to Other; analysis with plan remains Researches. Assert primary, category, stable id, files and entry counts.
- Copies: older main wins over newer worktree, changed bytes still collapse, identical bytes with differing mtimes collapse, no main chooses newest, deterministic ties, missing/unreadable source chooses next safe candidate, and unique worktree companions survive. Reversing root order must leave output identical.
- Caps: 105 dated logical reports with oldest names first retain the newest 100; include many companion files so grouping happens before the report cap. Later roots must replace an earlier source and introduce a newest unique report after the project first reaches 100. Check total-cap ordering, duplicate-only roots, directory and companion truncation separately.
- Safety: retain linked reports/folder/file, hidden/node_modules, depth, nonregular and bounded-title cases. Put hostile links in both primary and companion positions, including a linked index with a safe alternative. Route tests assert only known admitted projects/files, the grouped envelope, same-origin refusal, workspace row filtering and no-store. Preserve artifact authorization tests; change no artifact serving policy.
- DOM: three tabs/counts and keyboard selection, named/global empty states, one/many project ordering, disclosure without preview, primary and companion opens, exactly one selected report, actual selected companion, close/Escape/fragment close clears, initial fragment/category reveal and unknown path, one scroll per active change, no extra scroll for reload, failure/retry, and background inertness/focus return. Verify normalized-path notifications and optional-prop compatibility in host tests. Geometry belongs in the real browser, not mocked DOM rectangles.

Extend the existing reports driver with these rendered states at **390×844, 900×900 and 1440×900**, each in en/uk and light/dark:

| State | Defining visible content and assertions |
| --- | --- |
| Empty | Tabs, named empty category; also global no-reports and failed-read/Retry variants |
| One project | One project heading and grouped entries, in each category with data |
| Many projects | Multiple project headings, newest-first entries and counts; include Other and truncation |
| Grouped entry expanded | One entry title, Files disclosure and Main plus companion labels; no duplicate report row |
| Highlighted entry | HTML primary and Markdown companion opens; desktop row plus Reading/aria-current, off-screen/fragment selection, switch and close-clear; exercise sheet resizing |
| Phone drawer | Existing full-screen HTML/Markdown preview with filename/close visible, underlying selection/scroll readings, trapped focus, inert background and cleared selection/returned focus on dismissal |

For the last row, desktop/intermediate runs exercise the corresponding preview sheet; for the highlight row, phone runs assert the selected underlying entry and visible drawer header as described above. Capture expanded lists scrolled until each changed label is whole. Measure text ranges against scroller edges and the preview's left edge; reject covered/cut titles, controls outside the viewport, foreign-text overlap, horizontal overflow, insufficient contrast or targets. Seed invented report bodies and deterministic times through real admitted fixture roots, including main/worktree copies. Record selected id/path, primary/companion counts, rectangles, aria states, focus and page errors. Keep existing Reports menu navigation coverage. No new driver file.

Builder checks run explicit touched files only: `bun run test src/lib/reports/listReports.test.ts`, the reports route test, ReportsPage DOM test, preview host DOM test and `src/lib/i18n/fork.test.ts`, each through `bash scripts/gate-slot.sh`, with fresh isolated HOME, XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR. Run the reports capture case through that wrapper in an isolated scratch export, with `BOARD_CAPTURE_CASE=reports` and durable `REPORTS_RENDER_DIR` under `$LLV_EVIDENCE_DIR`. Do not run it against the operator's server. Use an available isolated build or have the controller name the needed build in that stage's prompt; this brief does not authorize an extra build, full suite or tsc. Clear capture-selection filters for the complete final campaign, inspect its frames and regenerate its record after the last UI change. For long recorded checks use a fresh log and the required single `wait_for_check` handoff. The merge stage alone runs the full check via `scripts/merge-pr.ts`.

## Deferred — not currently justified

Do not touch `src/runtime-host/`, artifact routes/frame serving/sandbox, scanner project grouping, board task storage, report producers or their on-disk folders, deployments, authentication, Bun/package pins or other open work. No deletions, renames or rewrites of reports; no version browser, fuzzy cross-folder matching, board lookup, producing-agent classifier, front-matter schema, pagination, search, live filesystem watcher, persistent category preferences, new cache/index/service, global preview-bus redesign or separate mobile viewer. An arbitrary renamed report without a task key remains a separate report; explicit cross-folder identity can be considered only when a concrete requirement needs it.

## Acceptance and design-stage validation

The two quoted requests are met by the three categorized tabs, one report entry with reachable files and main-preferred checkout deduplication, and host-derived Reading selection with scroll/desktop space reservation. The cap fix, Other fallback, safety fences, locale/theme/width matrix and existing evidence driver map directly to the pinned acceptance criteria. No report authoring or runtime work is required.

The design stage wrote this brief only. Source behavior and real folder shapes were inspected read-only; that stage claimed no product tests, build or rendered implementation. Its document publication gate with committed fingerprints and `--require-known-values --paths docs/design/reports-tabs.md` passed through `gate-slot.sh` with isolated HOME/config/temp/state; whitespace was checked separately. Its handover recheck found no open PRs and HEAD/origin-main still at the inspected base. Implementation validation is recorded below.

## Implementation verification

The implementation groups checkout copies and companion files before applying report caps, classifies the pinned folder shapes, and derives the Reading state from the preview host. The five explicit touched test files pass: 22 listing, 4 route, 8 page DOM, 23 preview host DOM and 5 locale tests (62 total). Each ran through the gate wrapper with fresh isolated HOME, XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR. The route checks exercise server-derived main provenance, workspace filtering and actual artifact admission of the retained files. Filesystem cases include later read failure, a replaced child directory, hostile primary/companion links and a FIFO.

A single-process probe used one main checkout plus 30 copies. With 69 files per checkout it retained 23 logical reports in 1.89 seconds, reading 23 title heads, at 77 MiB sampled peak RSS. With 315 files per checkout it retained the newest 100 of 105 reports in 8.55 seconds, reading 100 title heads, at 85 MiB sampled peak RSS. These are individual observations, not a performance improvement claim. Raw counts and source digests are in `evidence/reports-tab/implementation-checks.json`.

Browser preflight succeeded after unpacking missing shared libraries in scratch. Following a development-server OOM, rendered verification used an authorized isolated production build. Its final sampled aggregate peak RSS was 4.26 GiB. Scratch compiler settings used one CPU, webpack parallelism 1, cache disabled, memory optimizations and the build worker, a 6144 MiB heap, skipped type analysis and disabled upgrade prompts. Product build configuration is unchanged; full type analysis remains at the merge gate. No state-owner environment variable was set.

The existing reports driver validated its invented folders through the real listing validators and API before capture. After individual English/dark desktop checks, its final production campaign rendered **264 frames: 22 states × 390/900/1440 px × en/uk × light/dark**, with zero failures. Inspected all frames through 22 contact sheets and checked phone disclosure, phone Markdown and intermediate-width selection frames at full size. The canonical `evidence/reports-tab/reports.json` replaces the older record and includes 96 preview-selection readings. Measured text contrast is at least 4.52:1; measured phone targets are at least 44 px. The complete campaign's sampled aggregate peak RSS was 1.43 GiB.

Rendered iteration fixed low-contrast selected metadata and strengthened the existing resize state to open an offscreen report. At 900 px the strengthened case failed before the scroll correction: resizing wrapped tabs and clipped the selected path. The same case passes after the correction, and the complete campaign includes it in all twelve locale/theme/width combinations. Source hashes, focused test counts, build settings, measurements and the resize comparison are recorded in `evidence/reports-tab/implementation-checks.json`. Subsequent changes to these records and this document do not change the rendered product source.
