# Task keys (DLG-12) and a structured `/board`

> **Originating requirement: operator, 2026-11-08 ~00:35 Kyiv, chat, Ukrainian, verbatim as pinned on the task:**
>
> «Створи задачу на покращення аутпуту для команди /board. Зараз текст не відформатований, все на кучі, і тд. Я хочу щоб мені надсилався структуроване повідомлення і де задачі розділені на стани, inbox in progress Waiting. Для задач які в прогресі хочу щоб в дужках писало % задачі який вже виконаний(як на тікетах в дошці зараз). Також я вважаю що буде корисним якщо кожна задача матиме свій номер як задачі в Jira. так буде простіше орієнтуватись і мені і тобі, і я можу написати наприклад візьми в роботу TSK-67 і мені не треба пояснювати що саме я хочу тебе зробити.»
>
> Then, ~01:15 Kyiv: «Все, можеш починати розробку всіх цих фіч, за ніч маєш все це зробити і змерджити в основну гілку.»
>
> In English: the `/board` reply should be one structured message with tasks grouped by state (Inbox, In Progress, Waiting), each in-progress task followed by its percent in brackets, as the board cards show it. Every task should have its own number, like a Jira issue, so the operator can say "take TSK-67 into work" and both sides know which task is meant.

**Format decision.** The operator answered a decision form on 2026-11-07 at 23:19 UTC: "One prefix per project from its name (e.g. DLG-12 here), numbers in creation order". This document builds that format and no other.

**Waiting.** A later operator request (23:08 UTC) removes the board's Waiting column; tasks that wait will stay in In Progress and be marked. That changes the board, not this message: the pinned specification still requires a Waiting section in `/board`, and this lane does not touch the columns.

## 1. Where task records live and how they are written

- **Rows.** Each task is one JSON row in the `tasks` collection of `state.sqlite` (`state_rows`, key `t:<id>`). The same collection holds create receipts (`r:<clientRequestId>`) and one-time markers (`m:<name>`, value `{name, appliedAt}`) (`src/lib/tasks/store.ts:286-365`). Nothing in the schema is SQL; a row is the stored JSON of `BoardTask` (`src/lib/tasks/types.ts:186`), extension fields included.
- **Reads.** `coerceTask` spreads the raw row (`store.ts:224`), so a field it does not know survives the read. `loadTasksForList` caches the decoded rows per snapshot (`store.ts:677`).
- **Writes.** Every write that can add or replace rows goes through `writeTaskState` (`store.ts:756`). It runs `collection.patchSync`, which takes the collection lease and then `BEGIN IMMEDIATE` (`src/lib/state/sqliteStateStore.ts:2499-2533`), so the prepare step reads committed state and commits inside one transaction that is serialized across processes. Viewer, MCP servers and relay workers all write through it. Its four callers are `saveTasks`, `saveTasksFile`, `mutateLinkedTasks` (which `mutateTasks` wraps) and `mutateTasksFile`. All four build rows with `committedRows` (`store.ts:53`), which stamps revisions last.
- **Single-row patches.** `mutateTaskLocalField` (note, summary) and `mutateTaskPrototypeRound` take a raw row, edit it and put it back (`store.ts:941`, `975`). They never create rows and keep every stored field.
- **Other row producers.** The legacy-file import and rollback-mirror reconcile (`store.ts:424`, `528`), and linked-board arrivals (`src/lib/links/taskApply.ts:60`, run through `mutateLinkedTasks`).
- **Markers already carry structured values.** `m:curatorPlaceholderRetirement-v1` stores a JSON string in `appliedAt` on this machine, and `sqlite-mirror-revision` names a revision. Older releases carry markers through every write (`store.ts:97-104`).

## 2. Key format and the per-project prefix

- **Key:** `<PREFIX>-<n>`. PREFIX is 2–5 ASCII capital letters. `n` is a positive integer with no leading zeros. Example: `DLG-12`.
- **Input:** `/^\s*([A-Za-z]{2,5})-0*([1-9]\d{0,6})\s*$/`, normalized to uppercase with no leading zeros, so `dlg-012` reads as `DLG-12`. Task ids are UUIDs or `telegram-task:<hex>`, and neither matches this pattern.
- **Name a prefix comes from.** Read once, at the first allocation for the project. Order: `repositoryReportName(project)`, the GitHub repository name (`src/lib/projects/settings.ts:420`); else the alias display name; else `projectDisplayName(project)` when the key is readable. An opaque `repo-…`/`dir-…` key and `project_unresolved` give no name.
- **Base prefix.** Split the name into words on non-letters and at camelCase boundaries, keep ASCII letters only, and uppercase.
  - No words → `TSK`.
  - Three or more words → the first three initials. `rings-sand-puzzle` → `RSP`.
  - Otherwise → the first letter of word 1, then its next consonants (not AEIOU), up to 3 letters. If that is still short, add the initial of word 2, then the remaining letters of word 1. `Delegatus-own` → `DLG`; `tmp` → `TMP`; `home-admin` → `HMA`.
- **Uniqueness on the install.** A prefix is bound to one project for good. If the base is taken by another project's marker, take the first free of: base plus each further letter of the name, then base plus `A`…`Z`. This keeps keys unique across the install, so a key alone resolves to one task.
- **Binding.** The marker `m:taskKey:<canonical project>` stores the JSON string `{"prefix":"DLG","last":33}`. Old releases preserve it as an opaque marker.
- **Project alias merge.** When a project key merges into another, moved tasks keep their keys and the old marker keeps its prefix reserved. New tasks take the surviving project's prefix.

## 3. Assignment: existing tasks, new tasks, concurrent writers

One pure function, `assignTaskKeys(tasks, baseline, migrations, nameOf)` in the new `src/lib/tasks/taskKey.ts`, is called inside `committedRows` before `stampLinkedRows`/`stampTaskRevisions`. It returns the updated marker map, which the four callers pass on as `next.migrations`. Rules:

1. **An existing row keeps its key.** The key comes from the committed baseline, never from a draft the callback could have edited. A writer that drops or changes the key gets the prior key back. Keys never change.
2. **A new row** (id absent from the baseline) always gets a fresh key, ignoring any key it carries. This covers creates, peer arrivals, deleted-then-recreated ids and code that copies a task under a new id.
3. **Keyless existing rows** come from before this release, from a rollback release, or from the legacy import. They get keys project by project in `createdAt` order, ties broken by id, continuing the project's counter.
4. **Allocation order.** For projects without a marker, take them in order of their oldest task's `createdAt`, so prefix collisions resolve deterministically. Each allocation bumps `last`. Numbers are never reused, because `last` lives in the marker, not in the rows, and deleting a task does not lower it.
5. **Repair.** A stored key that fails the pattern, or that duplicates another row's key, is cleared on read (the copy with the later `createdAt` loses it). The next write then assigns a fresh key under rule 3.

**Concurrency.** Allocation runs inside the `patchSync` prepare step, under the lease and `BEGIN IMMEDIATE`, against committed rows and markers. Two processes creating at once are serialized, so the second sees the first's bumped `last`. No extra lock, table or SQL is needed.

**Backfill timing.** The first write after upgrade assigns keys to every keyless task. So that keys appear before any task changes, `ensureTaskKeys()` in `taskKey.ts` runs once per process beside `ensureEmptyTaskBoardVisibilityMigration` (`src/app/api/files/operatorProjection.ts:734`, same write-health guard). It is a `mutateTasksFile` that returns the state when any row lacks a key, and skips the write otherwise.

**Cost.** The function adds one property check per row on a pass that `committedRows` already makes over every row. No performance gain is claimed. A row with a newly assigned key gets a new revision once.

**Linked boards.** `key` is local and never crosses: `WireTask` lists its fields explicitly (`src/lib/links/taskWire.ts:19`), and `key` stays out of it. An arriving task gets a local key under rule 2. The same task may therefore carry different keys on two linked installs (see Deferred).

**Expected numbers on this machine** (read-only count of the `tasks` collection, 2026-11-08 ~01:20 Kyiv). The delegatus-own project holds 33 tasks, done included, so the backfill numbers them DLG-1…DLG-33 by creation. This task becomes DLG-32 or DLG-33, not DLG-12; "DLG-12" was the format example.

## 4. Persistence and migration

- **Type.** `BoardTask.key?: string`, documented as "Local; never crosses". An absent key is valid everywhere, so old rows load and render without one.
- **Read validation.** `coerceTask` keeps `key` only when it matches the pattern (repair rule 5).
- **SQL.** None. Rows are JSON in the existing collection, so the macOS SQLite 3.39 constraint is untouched.
- **Rollback safety.** An older release keeps `key` on rows it edits (raw spread) and carries `m:taskKey:*` markers. Tasks it creates get keys at the next write after returning (rule 3). Adding a new row kind such as `k:<project>` was rejected: an older `bodyFromRows` throws on an unknown row (`store.ts:351-365`), which would break the task store after a rollback.
- **Revision fingerprint.** It includes extension fields (`src/lib/tasks/revision.ts:15`), so an assigned key bumps the row's revision and clients pick it up.

## 5. Every place a key shows or is accepted

| Surface | Change |
|---|---|
| Board card (desktop) | In `KanbanCard.tsx`, the `.head` `h3` (around lines 656-670) gains `<span class="task-key" data-task-key>DLG-12</span>` before the title button or span, as a sibling outside the rename button. The card's `aria-label` starts with the key. The head is shared by the closed and the opened card, so one change covers both. Style in `kanbanBoard.css`: muted, tabular figures, `white-space:nowrap`, `flex:none`, with the title still ellipsizing. Contrast ≥ 4.5:1 in light and dark. Cards without a task show no key. Data: `card.task.key`, since the whole row already reaches the client. |
| Task's opened view (desktop) | The opened card above. There is no other desktop task view: `TaskSheet` is the phone sheet. |
| Telegram `/tasks` and `/board` | §6. |
| Telegram `/board` screenshot | The keys join the allow-list of text the capture keeps unmasked (`captureBoard.ts:62-70`). Otherwise the new key span would be masked as "•••". |
| MCP answers | `compactTask` (`src/lib/mcp/listAnswers.ts:21`) adds `key` after `id`, so `list_tasks` rows and the compact `task` in update acknowledgements carry it. `get_task` and `full:true` return the whole row, key included. |
| MCP inputs | A new `normalizeTaskKeyArgs(args, readTasks)` in `src/lib/mcp/shortIdArgs.ts` runs beside `normalizeShortIdArgs` at the dispatcher (`src/lib/mcp/server.ts:2847`, same try and the same refusal path). For any tool, it rewrites key-shaped values in the top-level `taskId` (get_task, update_task, spawn_agent, pipeline_action, read_prototype_review…), each element of `taskIds` (create_pipeline), `finishesTask` when it is a list, and list_tasks `ids` to the task id. It reads tasks only when some value matches the pattern. An unknown key refuses with `unknown_task_key`, `retryable:false`, naming only the key. |
| `list_tasks` query | In `listTasks` (`src/lib/mcp/bindings.ts:6403`), a query that is a whole key sets `scope.queryIds` to that task's id: the same seam PR references use (`bindings.ts:6409`, `boardSelection.ts:212`). No match returns an empty page. |

**Authorization.** A key resolves install-wide to an id. Each tool then applies the checks it already applies to that id, such as a designated seat reading only its own project, or `assertWorkspaceMcpCall`. Hostile input, such as another project's key, a lowercase key or a key with padding, therefore reaches exactly what the same id would reach. A refusal never echoes a title or a project.

Lookup is `taskIdForKey(tasks, key)` in `taskKey.ts`, a scan over the cached `loadTasksForList` snapshot (about 250 rows here).

## 6. The `/board` and `/tasks` message

**Today** (`src/fork/telegram/commands.ts:71-115`): plain text, "Open tasks: N", then one flat list of `• Active|Inbox|Blocked: title`. Titles come from `safeTitle`, which splits on real newlines only, so the stored literal two-character `\n` in "Lightweight orchestrator wakes\nEnrich…" stays in the title. The seat's task appears with its mandate as the title ("orchestrator · You are this project's orchestrator…"). `/board` prepends "Screenshot unavailable." when no photo was sent.

**New:** one renderer, `boardMessage(rows, projectName, locale, limit)` in the new `src/fork/telegram/boardMessage.ts`, used by both `/tasks` and `/board`.

**State mapping.** Done tasks are excluded. Each task appears once, and the first match wins:

1. **Waiting:** `status === "blocked"`; or `hold.kind === "operator"`; or a project pipeline whose `taskIds` include the task is in `needs_decision` or `needs_review` (the states `/status` already counts as waiting decisions).
2. **In Progress:** `status === "assigned"`.
3. **Inbox:** `status === "inbox"`.

**Line format.** Each line is `<code>KEY</code> Title`; the code tag gives tap-to-copy in Telegram. In-progress lines append ` (NN%)` when `progress` is set, `(0%)` included. A keyless task (before backfill) shows the title alone. Order within a section: high priority first, then key number ascending.

**Title.** `safeTitle` runs first and is unchanged: privacy detectors on the whole first line, control and bidi characters removed. The renderer then cuts at the first literal `\n`, clips to 80 characters with "…", and escapes `& < >`. The project name is escaped too.

**Seat task.** Excluded. `commandBoard` (`src/fork/telegram/commandHook.ts:79`) resolves the project's active seats with `activeOrchestratorSeats()` and drops each seat's task found by `seatTaskLookup(tasks, project)` (`src/lib/orchestrator/seats.ts:941`). This matches the board, which draws no card for a seat-only task. The header count counts only the tasks shown.

**Empty section.** The header is kept and the section reads "none" / "немає". When no open tasks remain at all, the reply is the existing "No open tasks." / "Відкритих задач немає.".

**Length.** The Bot API answer is one HTML message, limited to 3800 characters of visible text: `telegramHtmlText` length, under Telegram's 4096 after entity parsing. The service never splits HTML (`src/lib/telegram/bot/service.ts:232-238`). The relay answer is the same layout as plain text within `min(3800, answer.max_chars)`. The renderer starts with at most 15 lines per section and lowers that cap until the message fits. Each cut section ends with `+N more` / `+N ще`.

**Delivery.**

- **Bot path.** `reply` sends `format: "html"` and returns `sentBy.username` from the send answer (`src/lib/telegram/bot/contracts.ts:319`).
- **Relay path.** It keeps plain text, because `ExternalRelayAnswer` has no HTML format and that module is fenced to lane e6195331.
- **`/board` order.** The text reply goes first. Then the screenshot is attempted, as a photo replying to the command. A failed photo sends nothing more, and its result code is logged as `index.ts:62` does for reports. The "Screenshot unavailable." line goes away.

**Example: en** (as sent, HTML):

```html
<b>Delegatus-own</b> · open tasks: 11

<b>Inbox</b> · 1
<code>DLG-33</code> Structured /board output with Jira-style task numbers

<b>In Progress</b> · 3
<code>DLG-24</code> Improve Telegram group experience (80%)
<code>DLG-27</code> Telegram reply to a decision form is not recorded (65%)
<code>DLG-31</code> Seat tick cannot read one of its evidence sources

<b>Waiting</b> · 7
<code>DLG-12</code> Lightweight orchestrator wakes
<code>DLG-19</code> Recorded checks come back unknown and stop stages
<code>DLG-22</code> Faster type check in the pre-push gate (incremental)
<code>DLG-25</code> Native SwiftUI Mac app for the Delegatus fork
<code>DLG-28</code> Start dialog with work presets when a task moves to In…
<code>DLG-29</code> Board columns: Inbox, In Progress, Ready To Merge, Done
<code>DLG-30</code> Telegram: react with ✅ instead of replying when a com…
```

**Example: uk.** Titles stay as stored; board task text is written in English.

```html
<b>Delegatus-own</b> · відкриті задачі: 11

<b>Вхідні</b> · 1
<code>DLG-33</code> Structured /board output with Jira-style task numbers

<b>У роботі</b> · 3
<code>DLG-24</code> Improve Telegram group experience (80%)
<code>DLG-27</code> Telegram reply to a decision form is not recorded (65%)
<code>DLG-31</code> Seat tick cannot read one of its evidence sources

<b>Очікують</b> · 7
<code>DLG-12</code> Lightweight orchestrator wakes
…
+3 ще
```

**Strings** (in `boardMessage.ts`, en / uk):

| Key | en | uk |
|---|---|---|
| open | open tasks | відкриті задачі |
| inbox | Inbox | Вхідні |
| progress | In Progress | У роботі |
| waiting | Waiting | Очікують |
| none | none | немає |
| more | more | ще |

They live in a new object rather than the existing `words` lines: lane aaf44fc6 rewrites both `words` lines (`commands.ts:49-50`). After aaf44fc6 lands, the build rebases and changes only the `help` entry for `/board` to "tasks by state and board image" / "задачі за станами і знімок дошки".

## 7. Why the screenshot is unavailable

**Cause (observed).** `sendMediaReport` returns `skipped: bot_mismatch` before any capture (`src/fork/telegram/mediaReport.ts:77-79`), because `LLV_TELEGRAM_REPORT_BOT` is unset. `runtime.screenshot` then answers false (`commandHook.ts:145`), and `answerCommand` prepends the fallback line (`commands.ts:108-110`).

**Evidence:**

- The running Viewer process (`next start`, which runs the Bot API poller and the command hook, started 2026-11-07 23:44 Kyiv) has no `LLV_TELEGRAM_REPORT_BOT` in its environment. Only variable names were read. Five sampled MCP server processes lack it too.
- The `/board` at 00:33:10 got its reply at 00:33:12. Two seconds is too short for a headless browser to start and capture.
- `telegram/bot.sqlite` holds no `bridge-media:` send at all, against 56 `bridge-report:` sends. Board photos never reached the send step, for reports either.

**Second defect (in this module, fixed here).** Commands pass the receiving bot's username to the guard (`commandHook.ts:138`, `bot = store.bot()?.username` at `:170`). Replies and photos go out through the chat's posting bot, and on this install the two bots are different: the command replies were sent by the posting bot, and 42 of 43 bridge reports record the posting bot. So no single value of the variable could serve both reports and commands. The fix sends the text first and gives the guard `sentBy.username` from that reply, the same rule report media uses after its text receipt (`index.ts:39-58`). A missing `sentBy` skips the photo.

**Operator step (outside the repository, not done by any stage):** add `LLV_TELEGRAM_REPORT_BOT` naming the posting bot to the server's launch environment, and to the MCP runtime environment for report photos, then restart the server through its launchd job. Agents only prepare and verify such a switch.

**Not verified.** After the guard passes, capture falls back to the installed Google Chrome, because the fork's Playwright build is absent under the scratch HOME (`captureBoard.ts:22-26`); the packaged `dist/telegram/capture-board.mjs` exists in the running release. A real `/board` after the restart is the check: a `bridge-media:` send appears in `bot.sqlite`.

## 8. Files per change

**Keys: storage and assignment**

- `src/lib/tasks/types.ts`: `key?: string` on `BoardTask`.
- `src/lib/tasks/taskKey.ts` (new): pattern, `parseTaskKey`, `prefixFor(name, taken)`, `assignTaskKeys`, `taskIdForKey`, `ensureTaskKeys`, and the name resolver `taskKeyProjectName`.
- `src/lib/tasks/store.ts`: `coerceTask` validates `key`; `committedRows` calls `assignTaskKeys` and returns the markers; the four callers pass them on.
- `src/app/api/files/operatorProjection.ts`: call `ensureTaskKeys()` beside the existing one-time hook.

**Keys: display**

- `src/components/kanban/KanbanCard.tsx` (head only; lane 1b13e5ff edits lines 24 and ~551) and `src/components/kanban/kanbanBoard.css`.

**Keys: MCP**

- `src/lib/mcp/shortIdArgs.ts`: `normalizeTaskKeyArgs`.
- `src/lib/mcp/server.ts`: one call beside `normalizeShortIdArgs`.
- `src/lib/mcp/listAnswers.ts`: `key` in `compactTask`.
- `src/lib/mcp/bindings.ts`: key query → `queryIds`.

**`/board` and `/tasks`**

- `src/fork/telegram/boardMessage.ts` (new): mapping, renderer, strings.
- `src/fork/telegram/commands.ts`:
  - `CommandBoard` rows carry `key`, `progress`, `waiting` and `priority`.
  - `taskText` is replaced by `boardMessage`.
  - The read branch of `answerCommand` changes: text first, then the screenshot with `sentBy`.
  - The `/task` branch and the `words` lines stay as they are until aaf44fc6 lands.
- `src/fork/telegram/commandHook.ts`:
  - `commandBoard` excludes the seat task and computes `waiting` from pipelines.
  - `reply` sends HTML and returns `sentBy`.
  - `screenshot` takes that bot and adds the keys to the allow-list.
  - The relay `reply` stays plain.
- `src/fork/telegram/README.md`: drop "No task ids … are included"; describe the layout, the order and the variable.

**Tests and evidence:** §9.

**Untouched:** `src/lib/telegram/bot/`, `src/lib/externalRelay/`, `src/lib/prototypeReview/`, `src/lib/monitor/`, the board columns, and the pipeline draft row.

## 9. Test plan

All test files run by path through `scripts/gate-slot.sh` with HOME, XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR under `$TMPDIR`.

**`src/lib/tasks/taskKey.test.ts` (new, pure)**

- Prefixes: `Delegatus-own` → DLG, `rings-sand-puzzle` → RSP, `RingSandPuzzle` → RSP, `rings-sand-editor-tool` → RSE, a Cyrillic-only name → TSK, an opaque key → TSK.
- A collision takes the next letter; a second TSK takes `TSKA`.
- Parsing: `dlg-012` → `DLG-12`; `DLG-0` and `DLGXYZW1-2` refused; a UUID is never a key.

**`src/lib/tasks/taskKeys.test.ts` (new, through the store with `storeFixture.ts`)**

- Backfill numbers keyless tasks per project by `createdAt` and writes one marker per project.
- A create takes the next number; delete the top task, create again, and the number is not reused.
- A writer that drops or changes `key` gets the old key back.
- A copy under a new id gets a fresh key.
- An old row without `key` loads, and an invalid key is cleared.
- A write that omits `migrations` keeps the markers.
- `ensureTaskKeys` is a no-op on the second run.
- Two child processes (the `store.sqliteChild.ts` pattern) creating 20 tasks each give 40 distinct consecutive keys.
- A linked arrival gets a local key, and `encodeTask` output has no `key`.

**Existing store tests run by path**, because the commit funnel changes every write: `tasks.test.ts`, `taskCreate.test.ts`, `store.sqlite.test.ts`, `store.legacyFile.test.ts`, `store.listView.test.ts`, `revision.test.ts`. Whole-row `toEqual` expectations gain `key` where a write assigned one.

**`src/lib/mcp/taskKeyArgs.test.ts` (new, the integration-fixture pattern of `taskDetails.integration.test.ts`)**

- `get_task`, `update_task`, `spawn_agent` (`taskId`), `create_pipeline` (`taskIds`, `finishesTask` list) and list_tasks `ids` accept `DLG-12` and `dlg-12`, and act on the same task as its id.
- A list_tasks `query` of `DLG-12` returns exactly that task.
- An unknown key refuses with `unknown_task_key` and echoes no title.
- A seat passing another project's key gets that tool's existing refusal.
- Compact rows carry `key`.
- Also run `answerSizes.test.ts` and `compactAnswers.test.ts`; regenerate the committed size baselines only if they move.

**`src/fork/telegram/commands.test.ts`**

- Grouping: blocked → Waiting; an operator hold on an assigned task → Waiting; a pipeline in `needs_decision` → Waiting; assigned → In Progress; done excluded.
- `(80%)` and `(0%)` appear only on In Progress lines.
- A literal `\n` title shows its first part only; titles are clipped to 80 characters; `<`, `&` and `>` are escaped; a private title shows "Private task".
- Empty sections read "none" / "немає".
- 60 tasks fit under 3800 visible characters with `+N more` / `+N ще`; the relay plain text fits `max_chars`.
- en and uk headers.

**`src/fork/telegram/commandHook.test.ts`**

- The bot path sends one `format: "html"` reply before any photo.
- The photo is attempted with the reply's `sentBy` and skipped when it differs from `LLV_TELEGRAM_REPORT_BOT`.
- The seat task is absent from the board.
- The relay answer is plain text.
- The keys are in the screenshot allow-list.

**Typecheck:** `NODE_OPTIONS=--max-old-space-size=8192 bunx tsc --noEmit` through gate-slot, as the specification names.

**Rendered evidence.** Add one `describe("task keys on cards")` to `src/components/kanban/kanbanBoard.browser.test.tsx`, with keys added to the fixture tasks in `issue1695Evidence.fixture.tsx`.

- Desktop only: 1440 and 1024 wide, plus 1232 between them.
- en and uk, light and dark.
- States: a closed card, an opened card, a 200-character title (the key stays whole and the title ellipsizes), a pending placeholder title, and a card without a task (no key).
- Measure from text ranges that the key is whole, does not overlap the icon or the tools, and meets 4.5:1 contrast.
- Frames go under `$LLV_EVIDENCE_DIR`.

**After deploy (operator step, §7):** one `/board` in topic 2 shows the structured message, then a photo, and `bot.sqlite` holds a `bridge-media:` send.

## Deferred: not currently justified

- **The same key for a task on every linked install.** This needs a shared allocator across machines. The request concerns one operator and one board.
- **Choosing or renaming a project's prefix**, or a settings UI for it. The operator accepted the derived prefix.
- **The key in the `/task` "Created in Inbox" reply.** It is a one-line change in the area lane aaf44fc6 rewrites; it can follow after that lane lands.
- **Keys on phone surfaces, in board search, in selection chips and in agent prompts.** Phone UI is out of scope; the seat already sees keys in `list_tasks`.
- **Keys in transfer and export bundles, and collisions on import.**
- **Showing the literal `\n` titles split on the board card itself.** The specification names only Telegram.
- **The screenshot failure reason in the Telegram message**, and splitting `/board` into several messages instead of `+N more`.
- **Clickable keys and deep links.**
