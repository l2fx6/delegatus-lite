# Board columns: Inbox, In Progress, Ready To Merge, Done

Desktop board only. The phone keeps its current columns (§3.6).

## 0. Originating requirement

The operator, 2026-11-08 ~01:00 Kyiv, in chat (verbatim):

> змінити логіку стовпців в дошці. Я хочу мати такі стовпці: Inbox, In
> Progress, Ready To Merge, Done. Inbox і In progress існують як і зараз.
> Ready To Merge це задачі які зроблені і готові до мерджу, але ще не
> змерджені в основну гілку проекту. Done це вже змерджені задачі і перевірені
> мною. Логіка стовпця Waiting яка зараз є, я не дуже розумію. Але я бачу це
> так: задачі які були в розробці і щось почали чекати, мають залишатись в In
> Progress, але якось показувати що вони чекають чогось, наприклад робити
> бекграунд тікета жовтим кольором. коли наводишся на цей тікет, хочу щоб
> показувався HInt, з поясненням чому ця задача в очікуванні і що саме вона
> чекає, коротко без довгих важких текстів. В Ready To Merge стовпці я хочу
> мати подібну логіку. По кліку на задачу, якщо задача має якийсь візуальний
> результат, наприклад зміна анімації в грі, або зміна зовнішнього вигляду
> чогось в грі, або задача яка створює новий UI, показуватиметься
> панель-екран в якому можна переглянути ці зміни, і натиснути кнопку мердж.
> Якщо задача має під собою зміну існуючого якогось візуалу, до чудово буде
> мати Compare до та після в цьому екрані. Якщо це якісь анімації або щось що
> на картинці не побачиш, то там треба показувати відео.

About 15 minutes later the operator asked for it to be built and merged overnight.

The operator answered the design questions in a form on 2026-11-07, ~23:20 UTC
(round `pr_ac837551`):

1. A merged task moves to Done automatically when its PR merges. There is no
   separate "checked" click.
2. In Ready To Merge, a task with no visual result shows a short summary of
   what changed, the checks that passed, the PR link and the Merge button.
3. Decision forms and parked lanes stay on their task card in In Progress
   (yellow, with a short hover hint), and the Decisions list in the header
   keeps listing them. No separate strip is added.

Phone UI is out of scope (operator, 2026-11-07).

The pinned acceptance criteria (1–6) are checked one by one in §12.

## 1. The current column model and where it lives

| Piece | Where | What it does today |
|---|---|---|
| Stored status | `src/lib/tasks/types.ts:24` `TaskStatus = "inbox" \| "assigned" \| "blocked" \| "done"` | One stored value per task. Agents write it (`update_task`) and so does the operator, by drag, menu or keyboard. |
| Hold (waiting reason) | `TaskHold` in `types.ts:1-12`, `src/lib/tasks/hold.ts` | Kinds: `operator, task, pr, issue, worker, resource, limit, postponed, external, unstated`, plus a note of at most 200 characters, a `ref` and an `until`. Writing a hold sets `blocked`. Clearing it or writing another status drops the hold (`src/lib/tasks/commands.ts:692-705`). |
| Derived status on read | `src/lib/attention/finishedWork.ts:52-70` (`deriveTaskStatus`), applied server-side in `src/app/api/files/response.ts:962-966` and again in `kanbanModel.ts:714` | An `assigned` task whose lanes have all finished goes back to **Inbox**, unless a lane still owes a merge (`lane.merge` not `merged`/`cancelled`), a live conversation asked something newer, or a status or assignment write came after the lane ended. **A merged lane today returns its task to Inbox.** |
| Columns | `src/components/kanban/kanbanModel.ts:51` `KANBAN_STATUSES = ["inbox","assigned","blocked","done"]`; partition at `:1046-1059` | One column per stored status. `blocked` is the **Waiting** column. |
| Labels | `src/lib/i18n/en.ts:5116-5123`, `uk.ts:5026-5033` | `Inbox / In progress / Waiting / Done`; `Вхідні / У роботі / Очікують / Готові`. |
| Motion (what is happening) | `src/lib/tasks/motion.ts` `taskMotion` | `needs-you / working / waiting / stopped / not-started / done`, with the hold or `paused` as its reason. |
| Card owner and state line | `src/components/kanban/cardState.ts` (`laneState`, `cardState`, `cardStateText`, `laneStopWhy`) | Who holds the card now (`you / seat / waiting / working / done`) and one sentence for it: the form title, the conversation need, the lane stop, a retry time, or a merge waiting on checks. |
| Motion sentence | `src/components/kanban/TaskMotionLine.tsx` | `kanban.hold.<kind>` with its note or ref, `kanban.motion.paused`, and so on. |
| Rendering, drag, keys, menus | `src/components/kanban/KanbanBoard.tsx`: columns `:3000`, column view `:3555`, keyboard `shift` `:1098-1102`, status menu `statusItems` `:1512-1520`, hold save `:2988-2992`, the "no reason" counter on Waiting only `:3623` | Every column key is a `TaskStatus`. |
| Layout keyed by column | `kanbanLayout.ts:51` (`--c-<status>` tracks), `kanbanWideStore.ts:18` (`SHELVES = ["inbox","blocked","done"]`), `kanbanFocus.ts` | — |
| Card | `src/components/kanban/KanbanCard.tsx:594-603` (`<article data-color data-attention>`), `kanbanBoard.css:522-523` (amber left edge while the card needs the operator) | — |
| Phone | `src/components/mobile/phoneKanbanModel.ts`, `MobileKanban.tsx`, `usePhoneBoard.ts`, `MobileTaskScreen.tsx` | These read the same `model.columns`. |
| Decisions list | `src/components/decisions/DecisionColumn.tsx` (beside the seat), the header's attention island | Lists open decision forms. This design leaves it unchanged. |
| Merge runner | `src/lib/forge/autoMerge.ts` (#2187, `docs/design/merge-policy-and-task-finishing.md` §4) | Merges a completed, review-passed lane through `gh pr merge --match-head-commit` once its required checks have settled green. It runs **only while the project's "merge when the review passes" setting is on** (`mergeAdmission` `:1193-1195`; it cancels at `:1008` and `:1384`). `retry-merge` (`engine.ts:16999`, `:18192-18205`) refuses while the setting is off. |
| Task finishing | `autoMerge.ts` `sweepTaskFinishes` (`:1740`), #2187 §5 | Writes `done` durably, but only for tasks a lane marks with `finishesTaskIds`. |

## 2. Prior decisions this builds on, and what changes

Transcript and memory search (project-scoped first, then unscoped, several
phrasings) found no earlier design for these four columns. The only hits were
this task's own lane and lane 5238a127, which notes that "a later lane will
replace the board columns". The relevant decisions are in the repository:

- **#2419 / `docs/design/task-states-and-reasons.md` §1:** "the column stays
  a stored status; what is happening on a card is derived". It rejected fully
  derived columns because cards would move without anyone acting. **The
  operator's request overrides this for two columns.** Ready To Merge is
  derived from lane and PR state, and Done also includes merged work. The
  objection still holds in a narrower form, so this design keeps its intent.
  A card moves only on a lane event: the lane completes, or its PR merges or
  closes. Nothing that changes on every agent turn moves it. The operator's
  own status write after that event decides the column (§3.2, rule e); an
  agent's does not (operator decision, 2026-11-12).
  The other two columns, Inbox and In Progress, still follow the stored status.
- **#2187 merge policy, §4.7 D1-A:** with the setting off, nothing merges on its
  own and "the seat ... merges when the operator asks". The Merge button is the
  operator asking (§7).
- **#2187 §5:** durable task finishing stays with `finishesTaskIds`. This
  design adds no durable write. "Merged → Done" is derived on read (§5.2),
  the same way finished work is already derived back to Inbox today.
- **`docs/design/done-section.md` §4.2:** the frame lookup for a finished lane
  (prototype rounds → task album: visual critic, then evidence roots). The
  review screen reuses those sources and their rules (§6.2).
- **`docs/design/calm-task-cards-build.md` §5:** `cardState` is the single
  owner of "who has this card and why". The waiting signal reads it and does
  not define waiting a second time (§4).
- **Fork layout** (this repository's convention): fork-specific modules go
  under `src/fork/<feature>/`, fork strings go in `src/lib/i18n/fork.{en,uk}.ts`
  under `fork.`, and changes to core files stay as small hooks.

## 3. The four columns: exact mapping rules

### 3.1 Column keys

`BoardColumnKey = "inbox" | "assigned" | "ready" | "done"`, in that order,
in a new module `src/fork/board/boardColumns.ts`. Three keys reuse their
status strings, so the `--c-inbox/assigned/done` tracks, the collapse sets and
the dwell keys keep their names. The `blocked` slot becomes `ready`.

| Key | en | uk | Header hint (en / uk) |
|---|---|---|---|
| `inbox` | Inbox | Вхідні | Not started yet / Ще не розпочато |
| `assigned` | In Progress | У роботі | Running, or waiting for something (yellow) / Робота йде або чекає на щось (жовті) |
| `ready` | Ready To Merge | Готові до мерджу | Done, PR open, not merged yet / Зроблено, PR відкритий, ще не змерджено |
| `done` | Done | Завершено | Merged, or marked done / Змерджено або позначено завершеним |

uk Done is «Завершено», not «Готові», so that it does not read as a near-copy
of «Готові до мерджу» next to it. The en casing is the operator's own words.

### 3.2 Which column a card goes in

`boardColumnOf(card, facts)` is a pure function. `D` is the card's derived
status (`card.status`, i.e. `statusOverrides` first, else
`finished.taskStatus(task)`, which includes the merged rule in §5.2). The
first rule that matches decides:

1. An optimistic write is in flight (`statusOverrides` has the task): the
   column follows the written status. `done` → Done, `assigned`/`blocked` →
   In Progress, `inbox` → Inbox. A write never targets Ready.
2. `D = done` → **Done**.
3. `ready(card)` (below) → **Ready To Merge**.
4. `D ∈ {assigned, blocked}` → **In Progress**.
5. `D = inbox` → **Inbox**.

Cards with no task follow today's placement: unlinked bands go in Inbox and
launched drafts in In Progress (`KanbanBoard.tsx:3584-3585`).

`ready(card)` holds when all of these hold:

- a. The card has a task with no `hold`, and `D ∈ {inbox, assigned}`. A task
  with a declared wait stays in In Progress, drawn yellow.
- b. Nothing is running on it. No lane of the card is `provisioning`,
  `running`, `needs_decision`, `needs_review` or `paused`, and
  `card.working = 0`. A refresh successor (`merge.state = refreshing`) is a
  running lane, so its card stays in In Progress while it works.
- c. The operator owes it nothing except the merge itself: no waiting
  decision form (`prototypeWaitsOnOperator`) and no conversation need. A lane
  need is allowed only if it is the subject lane's merge stop (key
  `pipeline:<id>:merge`).
- d. A **subject lane** `L` exists. It is the newest lane by `closedAt` among
  the card's lanes that are `completed` with no `hiddenAt`, and it meets one of:
  - `L.merge.state ∈ {queued, checking, waiting-checks, updating, merging, blocked}`.
    The merge is owned or stopped. A blocked record with `prNumber: null`
    (no PR yet) counts too: it is "a completed lane awaiting merge".
  - `L.merge` is absent or `cancelled`, and the lane's one resolved PR
    (`FilesWorkLinks.pipelines[L.id]`, kind `pr`) is `open` or `draft`.
- e. The operator has not written a status after the subject lane finished:
  the task's `operatorStatusAt` (the instant of the operator's latest status
  write, kept when an agent writes later; a row stored before it falls back to
  an operator `statusBy`) is not later than `L.closedAt` (the lane's last
  attempt end when it has no `closedAt`). Code: `readySubject` returns null
  when that instant is later. If the operator moved the task after the lane
  finished, the stored status decides its column until a newer lane finishes,
  whatever an agent writes afterwards. A status write by an agent (an
  orchestrator seat, a stage agent, any MCP caller) records
  `actor.kind = agent` and is not counted by this rule: an agent's `inbox` or
  `assigned` write leaves the card in Ready (operator decision, 2026-11-12).
  An agent's `done` still places the card in Done (rule 2), and an agent's
  `blocked` fails rule a, so the card goes to In Progress (rule 4).

When the card has several lanes that qualify, the newest one is the review
subject (§6). The screen names the others in one line.

### 3.3 Where the code goes

- `kanbanModel.ts` gains `KanbanCard.column: BoardColumnKey` and a second
  partition `KanbanModel.board: Record<BoardColumnKey, KanbanColumn>`.
  `KanbanColumn.status` widens to `key: BoardColumnKey | TaskStatus`. The
  existing `columns` partition stays as it is for the phone. Every card is in
  exactly one column of each partition, so the completeness contract holds
  for both.
- New model input: `pullRequestState?: (pipelineId: string) =>
  PullRequestState | null`. `KanbanBoard` reads it from the work-links
  context it already has (`KanbanBoard.tsx:370`). The PR states of a card's
  lanes go into that card's cache `dependencies`. Otherwise a PR that merged
  or closed would leave a stale card in Ready.
- Cost per tick: O(lanes per card), inside the cached card build. No
  store-wide reads.

### 3.4 Drag, keyboard and menus

| Action | Result |
|---|---|
| Drop into Inbox / In Progress / Done | Writes `inbox` / `assigned` / `done`, exactly as today. The server rule clears a hold on a write other than `blocked`. Undo works as before. |
| Drop into Ready To Merge | Refused. The column is derived: no drop highlight, a `not-allowed` cursor, and the column's empty strip reads "Cards arrive here when their PR is ready" / "Картки з'являються тут, коли їхній PR готовий". |
| Ready card dropped on In Progress or Inbox | Writes that status. Rule e then keeps it there. |
| Ready card dropped on Done | Writes `done`. This is "explicitly marked done". |
| Keyboard previous/next column (`shift`) | Steps through `[inbox, assigned, done]`. From Ready, previous goes to In Progress and next goes to Done. |
| Card status menu (`statusItems`) | Radio items Inbox / In Progress / Done, checked by `card.column`. A Ready card has none checked and shows a muted "Ready To Merge" line. **Waiting is removed from the menu.** The hold item "Set waiting reason" stays, and it is how a card is made to wait. Choosing In Progress on a waiting card that is already there writes nothing. A hold is cleared through the hold editor's "Clear reason". |
| Hold editor save (`:2988-2992`) | Unchanged. It writes `blocked`, and the card now stays in In Progress, drawn yellow. |
| Column header counters | The "no reason" counter moves from Waiting to In Progress. The Stopped divider and "Hide idle" stay on In Progress. Ready shows only its count. |
| Wide column | `SHELVES = ["inbox", "ready", "done"]`. A stored pin of `blocked` now reads as no pin (`parsePinned` already rejects unknown values), so nothing needs migrating. |
| Click on a Ready card | Opens the review screen (§6). Enter on a focused Ready card does the same. The fold toggle and every button on the card keep their own actions. |

### 3.5 The Overview

The cross-project Overview (#1820) uses the same board component, so it gets
the same four columns.

### 3.6 The phone

The phone keeps reading `model.columns` and its four status columns. It does
pick up the derived Done for merged tasks (§5.2), because `/api/files` applies
that status for every client. A merged task leaving the phone's Inbox for its
Done is the operator's stated intent. Nothing on the phone is redrawn and no
phone evidence is owed.

## 4. The waiting signal

### 4.1 When a card is yellow

A card in **In Progress** or **Ready To Merge** is yellow exactly when
`waitHint(card)` returns a line, so yellow always has words with it. The rule
below follows the existing `cardState`:

| Source | Yellow when |
|---|---|
| `cardState` owner `you` | A decision form waits, a conversation needs an answer, or a lane stopped on the operator (parked lane, used-up review budget, a question, a failed publish, a stopped merge). |
| `cardState` owner `seat` | The orchestrator is answering a lane or an agent. |
| `cardState` owner `waiting` | A lane is paused, a provider wait has its retry time, a stop was cleared, or a merge is waiting for checks. |
| A task `hold` of any kind (status `blocked`) | `operator, task, pr, issue, worker, resource, limit, postponed, external`, and a bare `unstated`. |
| Ready only: PR is a draft | The subject lane's PR is `draft`. |

A card is **not** yellow when something is working on it (`motion.key =
working`, including "hold still set": the work resumed). It is also not yellow
when it stopped with no reason and has no hold. That card waits on nothing
it can name, and the existing Stopped divider already gathers it. Inbox and
Done cards are never yellow.

### 4.2 The hint text: one short line that says what ends the wait

`src/fork/board/waitHint.ts`. The card's own state line says what state the
card is in; the hint adds what ends the wait and never repeats that line. The
first source in this order that applies wins, and the line is clipped at a
clause end:

| Order | What it waits for | Text (`fork.board.hint.*`) | Example (en) |
|---|---|---|---|
| 1 | The operator or the seat owes an answer: a form, a conversation need, a parked or stopped lane | `you` / `seat` (or the plain form) with the form title, the need or the stop's reason | Continues after your answer · Board columns layout |
| 2 | A retry time, or a merge waiting for checks | `retry`, `checks` | Merges by itself when the checks pass |
| 3 | A stop someone cleared | `cleared` | Someone cleared the stop; it waits for the next start |
| 4 | The task hold | `hold.<kind>` (with the PR or issue number when the hold names one), then ` · note` | Continues when PR #31 is merged · rebase lands first |
| 5 | Blocked with no hold | `hold.unstated` | Nothing says what ends the wait |
| 6 | Paused | `paused` | Continues when you resume it |
| 7 | Draft PR (Ready) | `draft` | Mark the PR ready on GitHub to merge it |

A Ready To Merge card does not print its PR number in its state line: the
footer badge names the PR once. A waiting Ready card never reads "Ready to
merge"; a draft reads "Draft PR".

### 4.3 How it looks and how to reach it

- `<article data-waiting="1">` with `background: var(--color-warning-soft)`
  (light and dark tokens already exist), in `src/fork/board/board.css`. The
  amber left edge for needs-you (`data-attention="needs"`) stays. The edge
  says "you owe an answer"; the yellow background says "it waits".
- Muted text on the yellow surface has to reach 4.5:1 in both themes. If the
  measured contrast is lower, `.card[data-waiting] { --color-muted:
  var(--color-secondary) }`. Evidence measures it (§9.2).
- The hint is the existing `TooltipBubble` (`src/components/TooltipBubble.tsx:45`).
  It is portalled, kept inside the window, and on the side that fits. It opens
  after the pointer rests 300 ms on the card and on keyboard focus of the card.
  The card gets `aria-describedby` pointing at the bubble. The bubble never
  covers the card's own text: it opens above or below the card, touching it,
  never inside it, in a free gap when the cards leave one. Where they stand too
  close for a free gap it crosses the least of a neighbour's text, two lines at most.
- `KanbanCard.tsx` takes only the attribute, the `aria-describedby` and the
  bubble mount, outside `.head`. Lane 5238a127 adds the task key inside
  `.head`, so the two changes do not touch the same lines.

## 5. How Ready To Merge and Done are derived from lane and PR state

### 5.1 The merge record and PR state, by column

| Subject lane state | PR (work link) | Column | Yellow / hint |
|---|---|---|---|
| running / provisioning / needs_* / paused | any | In Progress | per §4 |
| completed, no merge record | open | Ready | no |
| completed, no merge record | draft | Ready | yes, "The PR is a draft" |
| completed, no merge record, no PR, nothing to merge (prototype or read-only lane) | — | Inbox (today's derived return) or the stored status | — |
| completed, `merge.state` queued / checking / waiting-checks | open | Ready | yes, "Waiting for PR #N checks" |
| completed, updating | open | Ready | yes, "Updating from main" (`pipelineBlock.merge.updating`) |
| completed, refreshing (successor lane running) | open | In Progress (the successor is running) | working |
| completed, merging | open | Ready | no (it is working) |
| completed, blocked | open / null | Ready | yes, `cardState.why.merge` with the reason |
| completed, cancelled | open | Ready | no |
| completed, merged, or PR `merged` | merged | **Done** (§5.2) | — |
| completed | closed without merge | the stored or derived status (Inbox via today's rule) | — |

### 5.2 Done for merged work, derived on read

`deriveTaskStatus` (`finishedWork.ts:52-70`) ends with `return "inbox"`.
That changes to:

```
return attached.some(laneMerged) ? "done" : "inbox";
laneMerged(lane) = lane.merge?.state === "merged" || ports.prMerged?.(lane) === true
```

All of the earlier guards still run first: every attached lane finished, none
owes a merge, no live conversation asked anything newer, and no status or
assignment write came after the lane ended. So "Done for merged" applies only
when nothing else claims the task. `prMerged` is an optional port. The
server's `/api/files` (`response.ts:962`) passes it from the work links it
already resolves, so a PR merged outside the runner (the seat's own
`gh pr merge`, a batch landing) is seen without a merge record.
`kanbanModel` passes the same predicate from the board's work-links context.

- **doneAt**: when the derived status is `done` and the task has no `doneAt`,
  `response.ts` stamps it with the merge time. That is `merge.mergedAt`, else
  the newest attached lane's `closedAt`. The board's Done retention
  (`DONE_TASK_BOARD_RETENTION_MS`) then counts from the merge. Without this,
  `kanbanModel.ts:729` would stamp "now" on every tick and the card would
  never expire.
- **No durable write.** `finishedWorkCleanup.ts` is the one startup pass that
  writes a derived status. It must apply only `inbox` results and skip `done`,
  so that durable completion keeps its own authority (#2187 §5).
- **Sliced tasks.** Suppose slice 1 merges and slice 2's lane does not exist
  yet. The task reads Done until that lane starts. A running lane makes the
  derivation return the stored status, so the card goes back to In Progress
  on its own. Nothing is written, so nothing needs undoing. An orchestrator
  that writes a status after the lane's end does not move the card; only the operator's write wins.
- `attentionQueue.ts` uses only `conversationFinishState`, which reads raw task
  status. It is unaffected.

## 6. The review screen

### 6.1 Layout

`src/fork/board/MergeReview.tsx` is a dialog built the same way as
`TaskAlbum.tsx`: portalled, `role="dialog" aria-modal="true"`, with focus
trapped and returned to the card on close, Escape to close
(`useOverlayEscape`), and an inert background. It is
`w-[min(1240px,calc(100vw-48px))] h-[min(88vh,960px)]`.

1. **Head**: the task title (and the key from lane 5238a127 when present), a
   PR chip `#24 · open` that links to the PR, and Close.
2. **What changed**: the summary headline and text.
3. **Media**, when any exists. In this order: **Before / After** pairs side by
   side, captioned «До» / «Після»; **Video**, played in native `<video
   controls preload="metadata">`; **Screens**, frames with no before, captioned
   "New" / "Нове" when the lane has no compare. A press on a frame opens the
   existing `Lightbox` with `{ src, before }`, which already swaps before and
   after (`Lightbox.tsx:37-39`). The section shows at most 6 pairs, 4 videos
   and 12 screens; past that, a "N more in the album" link opens `TaskAlbum`.
4. **Checks**: one row per review stage with its verdict and one-line
   summary. Below that, the PR checks: collapsed to "All 5 checks passed" when
   all are green (it names the check when there is one), otherwise one row per
   check that is not green. Repository paths are not shown: an operator reads
   the verdicts, not file names.
5. **Footer**: the merge state and the Merge button (§7).

### 6.2 Where each part comes from (read-only, existing APIs)

| Part | Source, first hit wins |
|---|---|
| Summary | `task.summary` (headline + text, written by the lane's final `stage_report` `taskSummary`) → the `stageReports` summary of the lane's last passed writable stage → the PR title from the forge cache. |
| Before / After | Prototype rounds on the task that the subject lane published (`round.source.pipelineId === L.id`, newest first): frames that carry `original` ("paired originals"). Read through `GET /api/tasks/[id]/prototypes`, the existing read API; `src/lib/prototypeReview/` is not changed (fence e6195331). |
| Video | Those same rounds' `videos` (served by `/api/tasks/[id]/prototypes/[reviewId]/video/[mediaId]`), then album videos from evidence roots that a stage of `L` named (§6.4). |
| Screens | Round frames without `original`, then task-album images (`GET /api/tasks/[id]/album`) whose `source.stage.pipelineId === L.id`. Images from the lane's `visual-critic` stage come first, then images from evidence roots (the `LLV_EVIDENCE_ROOTS` files served by `/api/artifact?path=…`) named by any stage of `L`. This is the rule `done/world.ts:158-164` already uses. Pictures an agent only read (references, pasted screenshots) are excluded. |
| Review verdicts | The subject lane from `GET /api/pipelines/[id]`. For each stage the merge bar counts as a review (read-only run stage with a fail edge, or a legacy review loop), its latest attempt is shown as "Passed", "Accepted by you" (`skip-stage` / `accept-head`) or "Last fix passed" (budget spent). The line under it is that attempt's `stageReports` summary. A lane with no review stage shows "No review ran" / "Рев'ю не проводилося". |
| PR checks | `GET /api/pipelines/[id]/merge-readiness` (§7.3): name and verdict per check, the PR head and the reviewed head. |
| PR link and state | `FilesWorkLinks.pipelines[L.id]` (already on the board). |

`evidence/**/*.json` is **not** a media source. These are free-form
measurement records. Of the 676 committed today, 65 mention a media file name
at all, and those name files under scratch directories that no longer exist
(`python3` scan of `evidence/**/*.json` at 6a05449e9). The rendered frames
reach the screen through the album's evidence-root rule instead.

### 6.3 Screen states

`src/fork/board/mergeReviewModel.ts` (pure, unit-tested) maps the loaded facts
to one media state and one merge state.

| Media state | Defining element (visible text) | When |
|---|---|---|
| `loading` | "Loading changes…" placeholder in the media slot. The summary and the PR link already show. | Rounds, album or lane detail not answered yet. The album can say `indexing`; then the slot reads "Still collecting frames…" and reads once more after 5 s, at most 3 times. |
| `compare` | the «До» / «Після» captions | ≥1 paired original |
| `video` | the "Video" heading and a player | ≥1 video and no pair |
| `screens` | the "Screens" heading | frames only |
| mixed | each section's heading in the order of §6.1 | any combination |
| `summary-only` | the "What changed" heading, followed directly by "Checks" | no media. This is the layout from answer 2. |

| Merge state | Footer (visible text) | Button |
|---|---|---|
| `ready` | "PR #24 · all checks passed" | **Merge** / **Змерджити**, enabled |
| `checks-pending` | "Checks still running · Merge waits for them" | **Merge**, enabled (the runner waits up to 90 min) |
| `checks-red` | "Check «privacy-publication» failed" (`pipelineBlock.mergeReason.check`) | disabled |
| `head-mismatch` | "The PR head changed after the review" (`mergeReason.headChanged`) with both short SHAs | disabled |
| `draft` | "The PR is a draft" (`mergeReason.draft`) | disabled |
| `no-review` | "No review passed on this lane" | disabled |
| `readiness-unknown` | "Checks could not be read: {reason}" | enabled; the runner still enforces every gate |
| `queued` / `waiting` | "Waiting for PR #24 checks · 12 min" (`cardState.waiting.checks` plus age) | none |
| `updating` / `merging` | "Updating from main" / "Merging…" (`pipelineBlock.merge.*`) | none |
| `blocked` | the reason (`cardState.why.merge`) | **Try the merge again** (`kanban.pipelineAct.label.retry-merge`) |
| `refused` | the server's refusal (§7.2), in warning ink, under the button | the button returns to its previous state |
| `merged` | "Merged" / "Змерджено" | none. The card moves to Done on the next board read. |

Two neighbouring states never share their words, and every state names
itself in text, not only in colour.

### 6.4 Album videos (slice S3)

The album indexes only rasters today (`taskAlbum/extract.ts:46`, `RASTER_EXT`).
S3 lets it also admit `.mp4` / `.webm` **named paths under evidence roots**
(never inline content), as `AlbumItem.kind = "video"`. An absent `kind`
means image, so stored pages and existing readers keep working. They are
served by the existing `/api/artifact?path=…`, which already allows
`mp4/webm` (`artifact/evidenceFormats.ts:11`) and byte ranges
(`app/api/artifact/route.ts:182-198`). No new route is needed. The readers to
update are `TaskAlbum.tsx` (draw a player, not `<img>`) and `done/world.ts`
`album()`, which keeps taking images only.

Who makes the media: a lane that changes motion records a short clip with its
capture driver into `$LLV_EVIDENCE_DIR` and names the path in its report. That
is the same contract that already brings evidence frames into the album, so it
works the same for Delegatus lanes and for Unity game lanes (Game view
captures). A "before" exists only where a lane published paired originals.
Pairing album files by name is deferred (§11).

## 7. The Merge button path and its refusals

### 7.1 The path: the existing runner, asked by the operator

The button sends `PATCH /api/pipelines/{L.id}` with `{ action: "retry-merge",
operatorRequest: true, clientRequestId }`. It is the existing action. With no
merge record it already "creates one under the same admission checks as the
sweep" (#2187 §4.6). The operator's press supplies the project setting's
consent for this one lane and leaves every other gate in place:

- `src/app/api/pipelines/[id]/route.ts`: for `retry-merge` with
  `operatorRequest`, require `requireOperatorAuthority(req)` and pass
  `admission.actor` to `patchPipeline`. Today `retry-merge` gets no actor
  (`:121-124`).
- `engine.ts` `retry-merge` branch (`:16999`): reject `operatorRequest` that
  is not a boolean (400). Honour it only when `actor?.kind === "operator"`.
  If an agent sends it, the answer is 403 "only the operator can merge outside
  the merge setting". It reaches `retryMerge(…, { operator: true })`.
- `retryMerge` (`:18192`): with `operator`, skip the
  `mergeOnReviewEnabled` refusal (`:18205`) and stamp
  `merge.requestedBy = "operator"`.
- `autoMerge.ts` `mergeAdmission` (`:1184`): take `{ operator?: true }`, which
  skips the two setting checks (`:1193-1195`) and records `requestedBy:
  "operator"`. `policyChangedAt` becomes `setting.changedAt ?? now`.
- `autoMerge.ts`: the setting-off cancellations at `:1008` and `:1384`, and
  the reopen check near `:1390`, leave `requestedBy === "operator"` records
  alone. The operator's press is that lane's policy.
- `types.ts`: `PipelineMerge.requestedBy?: "operator"` and
  `PatchPipelineRequest.operatorRequest?: boolean`. The `store.ts:965`
  validator accepts the optional field. The MCP `pipeline_action` schema
  (`mcp/server.ts:4388`) does **not** gain `operatorRequest`, so agents
  never see it.

Everything else is the runner's existing behaviour, unchanged:

- it merges the reviewed head only (`reviewedHead`/`chain`, `--match-head-commit`);
- it waits for required checks to settle green, within 90 minutes;
- it updates a PR that is behind by itself, or starts the refresh lane on a conflict;
- it runs one merge per repository, in FIFO order;
- it uses squash, merge or rebase, whichever the repository allows;
- it records `by: "auto-merge"` (the card reads "Delegatus merged it").

If the project setting is **on**, the runner has usually queued the lane
already. The screen then shows the live state and no Merge button. If the
merge was **blocked**, the same request requeues it ("Try the merge again"),
with or without the setting. The seat wake already leaves runner-owned live
merges out of `unmerged-pr` (#2187 §4.6), so a seat will not merge the same
PR at the same moment. If it does anyway, `--match-head-commit` and the
"merged elsewhere" read settle it.

### 7.2 Refusals and how the screen says them

Synchronous (409 from admission). The screen shows a translated sentence and
the server text when it does not recognise the reason:

| Server reason | Screen (en) |
|---|---|
| only a completed pipeline can queue its merge | The lane is not finished |
| lane is hidden | The lane is hidden; unhide it to merge |
| lane already has a merge record | (the screen refreshes and shows that record's state) |
| lane has no passed commit / has not met the review merge bar | No review passed on this lane |
| no pull request is required | This lane has nothing to merge |
| comparison lane does not own publication | This lane compares; it does not publish |
| lane has no resolved repository | No repository is known for this lane |
| the merge is {state}; only a stopped merge can be tried again | (the screen refreshes and shows the live state) |
| only the operator can merge outside the merge setting | (agents only; the screen never sends it as an agent) |

Asynchronous: the runner blocks with one plain sentence (`MERGE_REASONS`).
The existing `mergeReasonText` translates it: conflict, a named red check,
no checks on this head, a 90-minute timeout, draft, closed, head changed,
main keeps moving, GitHub unreachable, branch protection, GitHub refused.
The card turns yellow in Ready with that reason as its hint. The existing
lane-merge need raises it in Needs you.

### 7.3 Merge readiness: the read behind "checks passed"

The forge cache carries no check rollup (`forge/workLinks.ts:76-93`). The
merge record carries only the names of checks seen. So the screen reads
readiness once per open:

- `GET /api/pipelines/[id]/merge-readiness` (new route) →
  `src/lib/forge/mergeReadiness.ts`. It runs `gh pr view <n> --repo <r> --json
  state,isDraft,headRefOid,mergeStateStatus,statusCheckRollup` through the
  runner's `GithubRunner` (30 s timeout). It parses with the exported
  `parsePullRequestView` and `rollupLatestChecksByName`, and answers `{ pr:
  { number, url, state, isDraft, head }, reviewedHead, headInChain, checks:
  [{ name, verdict }], mergeStateStatus, readAt }` or `{ error }`.
- `headInChain` = the PR head is in `{ lastPassedCommit, ...merge.chain }`.
  This is only an early signal. The runner's head fence stays the authority.
- Bounds: refused cross-origin and for agent capability callers (the
  `pipelineControlAdmission` pattern); one read in flight per lane, coalesced;
  answers cached 30 s per lane and head. There is no polling. While a merge
  is live, the board's normal `/api/files` poll carries `merge.state`.
- The operator opens it by hand, so it is not a hot path. It holds no lock and
  runs no synchronous wait on a shared resource.

## 8. Files to change

Three slices, built in order. Each slice can be reviewed on its own.

| Slice | File | Change |
|---|---|---|
| S1 | `src/fork/board/boardColumns.ts` (+ `.test.ts`) | `BoardColumnKey`, `BOARD_COLUMNS`, `boardColumnOf`, `readySubject`, labels |
| S1 | `src/fork/board/waitHint.ts` (+ `.test.ts`), `WaitHint.tsx`, `board.css` | the §4 rule, the bubble, yellow card, Ready column, no-drop |
| S1 | `src/components/kanban/TaskMotionLine.tsx` | pull out the pure `motionLabel`; the component calls it |
| S1 | `src/components/kanban/kanbanModel.ts` | `card.column`, `model.board`, `pullRequestState` input, cache dependencies |
| S1 | `src/components/kanban/KanbanBoard.tsx` | render `BOARD_COLUMNS` from `model.board`; labels and hints; `shift`; `statusItems` without Waiting; Ready not a drop target; the no-reason counter on In Progress; a click on a Ready card opens the screen (S2 mounts it) |
| S1 | `src/components/kanban/KanbanCard.tsx` | `data-waiting`, `aria-describedby`, the bubble mount (outside `.head`) |
| S1 | `kanbanLayout.ts`, `kanbanWideStore.ts`, `kanbanFocus.ts`, `useColumnDwell.ts`, `columnLayoutAnimation.ts` | column key `TaskStatus` → `BoardColumnKey` (`blocked` → `ready`) wherever they key a column |
| S1 | `src/lib/attention/finishedWork.ts` | the merged → `done` rule and the `prMerged` port |
| S1 | `src/lib/attention/finishedWorkCleanup.ts` | apply only `inbox` |
| S1 | `src/app/api/files/response.ts` | pass `prMerged`; stamp `doneAt` on derived Done |
| S1 | `src/lib/i18n/fork.en.ts`, `fork.uk.ts` | `fork.board.*` (columns, hints, empty Ready strip, draft hint, screen copy) |
| S2 | `src/fork/board/MergeReview.tsx`, `mergeReviewModel.ts` (+ `.test.ts`), `useMergeReview.ts` | the screen, its states, its reads |
| S2 | `src/app/api/pipelines/[id]/merge-readiness/route.ts`, `src/lib/forge/mergeReadiness.ts` (+ tests) | §7.3 |
| S2 | `src/app/api/pipelines/[id]/route.ts`, `src/lib/pipelines/engine.ts`, `src/lib/forge/autoMerge.ts`, `src/lib/pipelines/types.ts`, `src/lib/pipelines/store.ts` | §7.1 operator request |
| S3 | `src/lib/taskAlbum/extract.ts`, `album.ts`, `src/components/taskAlbum/TaskAlbum.tsx`, `src/lib/done/world.ts` | album videos (§6.4) |
| all | `src/components/kanban/issue1695Evidence.fixture.tsx`, `kanbanBoard.browser.test.tsx` | one `describe("board columns: ready to merge")` (§9.2) |

The `src/lib/pipelines/*` and `src/lib/forge/*` edits are shared contracts.
The new field is optional, every existing writer leaves it absent, and the
runner reads it only to skip a cancellation, so no existing producer or
consumer changes behaviour.

**Fences.** Nothing touches `src/lib/tasks/` (lane 5238a127), `scripts/`
(9e2bc0b8), `src/lib/monitor/` (6a096f38; its `GithubRunner` is imported
unchanged, as `autoMerge.ts` already does), `src/lib/telegram/`,
`src/lib/externalRelay/` or `src/lib/prototypeReview/` (e6195331; read only
through `GET /api/tasks/[id]/prototypes` and its video route). Lane 5238a127's
branch carries only its design doc at the time of writing. Its card change is
`.head`, which this design does not edit. Lane e6195331's diff touches
`prototypeReview/{decision,telegramPost,types}.ts`, which none of the reads
here depend on. No open PR on this repository's origin touches these files
(`gh pr list --state open` was empty when checked). The later "start dialog
on Inbox → In Progress" lane is not built here. The drop into In Progress
keeps today's single write, which is the spot that lane will hook.

## 9. Test and evidence plan

### 9.1 Behaviour tests, run by path (isolated HOME, XDG_CONFIG_HOME, TMPDIR, LLV_STATE_DIR)

- `src/fork/board/boardColumns.test.ts`, the mapping table:
  - an override wins;
  - done → Done;
  - working on assigned → In Progress;
  - a hold on assigned/inbox → In Progress, even with a completed lane and an open PR;
  - a completed lane with an open PR and no record → Ready, from `D = inbox` and from `D = assigned`;
  - a draft PR → Ready;
  - each live merge state and `blocked` → Ready;
  - `refreshing` with its successor running → In Progress;
  - `cancelled` with an open PR → Ready;
  - a closed PR → the derived status;
  - a pending form → In Progress;
  - a lane-merge need → Ready;
  - an operator status write after `closedAt` → the stored status;
  - several lanes → the newest is the subject;
  - an unlinked band and a launched draft keep their place;
  - every card lands in exactly one column, in both partitions.
- `src/fork/board/waitHint.test.ts`:
  - each row of §4.2 gives its line, in en and uk;
  - the precedence order holds;
  - no hint (so not yellow) for working, hold-still-set, stopped with no reason, Inbox and Done;
  - lines past 96 characters are clipped.
- `src/lib/attention/finishedWork.test.ts`:
  - merged → `done`;
  - `prMerged` port → `done`;
  - merged, but a newer status write → stored status;
  - one lane merged and another open → stored status;
  - cancelled with no PR merged → `inbox`.
- `src/lib/attention/finishedWorkCleanup` test (an existing file, or a case
  added next to it): a derived `done` is not written.
- `src/fork/board/mergeReviewModel.test.ts`: every media and merge state in
  §6.3 from fixed facts, including mixed media and the refusal reasons in §7.2.
- `src/lib/forge/autoMergeStore.test.ts` (where today's `retry-merge` cases live):
  - the operator request with the setting off creates a record with `requestedBy`;
  - the runner does not cancel that record;
  - an agent actor with `operatorRequest` gets 403;
  - a non-boolean value gets 400;
  - without the flag, the setting-off refusal stays;
  - a blocked record is requeued by the operator request.
- `src/lib/forge/mergeReadiness.test.ts`:
  - green, pending, red, draft;
  - the head in and outside the chain;
  - a gh failure → `{ error }`;
  - coalescing and the 30 s cache.
- `src/components/kanban/KanbanBoard.dom.test.tsx` and
  `KanbanCardDrag.dom.test.tsx`:
  - four columns with the §3.1 labels, and no Waiting;
  - a drop on Ready is refused;
  - Ready → Done writes `done`;
  - a Ready card's click opens the dialog;
  - the menu has no Waiting.
  Existing cases that assert the Waiting column (counted with
  `grep -c '"blocked"\|Waiting'`: `KanbanBoard.dom.test.tsx` 32,
  `KanbanCardDrag` 23, `kanbanModel.test.ts` 29, `useColumnDwell` 13,
  `KanbanEditing` 9, `columnLayoutAnimation` 3, `KanbanUndo` 1) are moved to
  the new columns. Their behaviour is kept, not deleted.
- `src/fork/board/MergeReview.dom.test.tsx`:
  - focus trap, Escape, inert background;
  - Merge sends `retry-merge` + `operatorRequest`;
  - a 409 shows its sentence;
  - a disabled Merge in `checks-red` / `head-mismatch`.
- S3: the `taskAlbum` tests admit a named `.mp4` under an evidence root and
  refuse it outside one; `done/world` ignores videos.
- Typecheck: `NODE_OPTIONS=--max-old-space-size=8192 bunx tsc --noEmit`
  through `gate-slot.sh`. No full suite and no build (pinned checks).

### 9.2 Rendered evidence, with the existing kanban driver only

One `describe("board columns: ready to merge")` in
`src/components/kanban/kanbanBoard.browser.test.tsx`, over fixture tasks added
to `issue1695Evidence.fixture.tsx` with real-length titles and non-default
values:

- a working In Progress card;
- yellow cards for a form, a parked lane, a `pr` hold, a `limit` hold and a bare `blocked`;
- Ready cards: summary-only, compare plus video, waiting for checks, merge blocked, draft;
- a merged card in Done.

Widths **1000, 1200, 1440**: the two named widths and one between them, which
covers the `scroll` and `narrow`/`wide` layout modes. Each width in **en and
uk**, **light and dark**. Desktop only.

Assertions, measured from text ranges:

- exactly four column headings with the §3.1 words;
- each yellow card's computed background is the warning-soft token;
- muted and body text on yellow have contrast ≥ 4.5:1 in both themes;
- the hover hint bubble shows one line, sits inside the window, touches
  its card and covers none of the card's own words and at most two lines of a
  neighbour's (checked against the cards above and below);
- the same bubble appears on keyboard focus;
- for each review-screen state: its defining text is visible on the first
  screen, Merge is whole and inside the dialog, Tab stays inside the dialog,
  and a click on the backdrop reaches nothing behind it;
- compare captions «До» / «Після» are whole;
- the video element has a non-zero duration.

The record is `evidence/board-columns/desktop.json` with the revision, the
command and the readings. It is run in isolated state (private HOME, TMPDIR,
LLV_STATE_DIR, control URL on a closed port). The frames are kept under
`$LLV_EVIDENCE_DIR`, and the record is regenerated after the last change that
could alter it.

## 10. Options considered

- **Merge with the setting off: an operator-requested runner merge
  (chosen)**, compared with (a) disabling Merge and pointing to the setting,
  and (b) a direct `gh pr merge` from a new route.
  - (a) contradicts "натиснути кнопку мердж".
  - (b) duplicates the runner's head fence, check settling, base updates and
    queue, and skips them in exactly the cases where they matter.
  - The chosen path adds one optional field and three guarded branches.
- **Done for merged work derived on read (chosen)**, compared with a durable
  write that extends the finish sweep to every merged lane.
  - The durable write would change #2187's "nothing infers finishing". It
    would also close sliced tasks after their first slice, for good, on every
    machine.
  - The derivation recovers on its own when the next lane starts, and it
    follows the existing "finished work returns to Inbox" pattern.
- **A new stored status `ready`**: rejected. It would need a migration and
  agents to keep it current, which is the stale-status failure #2419 measured
  (65 stale Waiting cards). It would also be wrong whenever a PR merged
  outside Delegatus.
- **A separate `model.board` partition, compared with re-keying `columns`**:
  the phone shares `columns`, and the phone is out of scope. A second
  partition leaves it untouched for one extra filter per render.
- **Native `title` for the hint**: rejected. It has a fixed delay, no
  keyboard focus, and cannot keep a long line inside the window. The
  existing `TooltipBubble` does all three.

## 11. Deferred — not currently justified

- **Pairing album images by file name** (`*.before.png` / `*.after.png`) to get
  a Compare from build lanes without a prototype round. No producer names
  files that way today, so the code would have nothing to read. Compare comes
  from paired originals, which is what the specification names.
- **Role-prompt guidance** telling builders and visual critics to capture a
  "before" frame from the base and a clip for motion. This is worth doing once
  the screen is in use. Prompt changes are a separate, cross-project decision.
- **Showing the chosen design variant** ("design target") next to the result
  on the screen.
- **Phone columns and phone review screen** (out of scope, operator 2026-11-07).
- **Telegram `/board` grouping by the new columns.** Lane 5238a127's design
  groups by stored status. Changing that is a Telegram change behind fence
  e6195331.
- **A durable `done` write on merge**, or a "checked by me" click (operator
  answer 1).
- **Polling PR checks while the screen is open.** One read per open plus the
  board's own merge-state poll is enough.
- **Choosing the merge method on the screen.** The runner picks what the
  repository allows.

## 12. Check against the requirement

| Acceptance | Where it holds |
|---|---|
| 1. Exactly four columns Inbox, In Progress, Ready To Merge, Done (en/uk); no Waiting | §3.1, §3.3; tests §9.1 (board DOM), evidence §9.2 headings |
| 2. In Progress = running work; waiting cards yellow with a one-line hover hint from the hold note / parked reason / pending form title | §4.1 (every listed kind plus `blocked`), §4.2 (sources in that order), §4.3 |
| 3. Ready = finished lane, passed review, open PR, or a completed lane awaiting merge; Done = merged (automatic) or marked done | §3.2 d, §5.1 (a no-review lane shows in Ready and its Merge is refused, §6.3), §5.2, §3.4 (Ready → Done) |
| 4. A click opens the review screen: summary, checks and verdict, PR link, Merge through the existing path that respects merge flow and head and refuses clearly; before/after from paired originals, video for videos, otherwise summary-only | §6.1–6.4, §7.1–7.3 |
| 5. Existing data keeps working without migration; the Decisions list still lists forms | No stored value changes. The new merge field is optional. A stored `blocked` pin reads as none (§3.4). The derived Done is not written (§5.2). Decisions list unchanged (§1) |
| 6. Tests for mapping and screen states; kanban-driver evidence at 1000/1440, en/uk, light/dark | §9.1, §9.2 (plus 1200 between) |

Against the operator's own words: "Inbox і In progress існують як і зараз" —
both keep their stored-status meaning. "чекати … жовтим … HInt … коротко" —
§4. "Ready To Merge … подібну логіку" — yellow and the hint apply there too
(§4.1, §5.1). "панель-екран … кнопку мердж … Compare … відео" — §6, §7.
"Done … змерджені" — §5.2, automatic per answer 1.

## 13. Notes and risks

- A task with a hold that was never started (for example, postponed straight
  from Inbox) now sits in In Progress, drawn yellow, instead of in a Waiting
  column. That follows the specification: a waiting task is in In Progress.
- The derived Done appears on every client that reads `/api/files`, the phone
  included. `list_tasks` still shows the stored status until someone writes
  `done`, as it does today for derived Inbox.
- `operatorRequest` merges are attributed on GitHub to the account `gh` is
  signed in as, as with every runner merge (#2187 §4.5).
