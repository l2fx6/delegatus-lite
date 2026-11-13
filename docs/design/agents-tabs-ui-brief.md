# UI brief: the agent page's Knowledge and Memory tabs

The builder works from this brief, from `docs/design/agents-entity.md` §4.1, §4.3, §4.4, §4.6, §6.5 and §9.2–§9.5, and from
the merged code on main at `b0aa2b60f`. Where this brief and the design
disagree, the brief wins. It records what the merged backends actually do.

**Requirement (operator, 2026-11-12, verbatim):** "need to add new ones for user:
Agents. User can access this agents directly in UI, and it should be
similar list as for projects. ... Also agents should have different
paramethers, i can feed him with some data". The phrase "I can feed him with
some data" is what these two tabs serve. The Knowledge tab is where the
operator feeds the agent and checks what it holds. The Memory tab shows what
the agent learned from its runs.

## 1. Where things are today

| Piece | File | State on main |
| --- | --- | --- |
| Agent page, tabs shell | `src/components/agents/AgentPage.tsx` | `AGENT_TABS` holds five tabs. Knowledge and Memory render `<AgentEmptyTab kind=…/>` (line ~250). Only Settings and Activity get `overflow-y-auto` on the panel (line ~231). Tab labels carry no counts. |
| Empty state | `src/components/agents/AgentEmptyTab.tsx` | Title and body only, with no Add action (1b critic note 7). |
| Rail section | `src/components/agents/AgentsRailSection.tsx` | `<SectionLabel count={active.length}>` at line 162 shows "Agents 0" beside "Agents could not be loaded." (line 184) (1b critic note 6). Rows have no drop target. |
| Section label | `src/components/railParts.tsx:73` | `count: number` is always drawn. |
| Row and page menu | `src/components/agents/AgentMenu.tsx` | A popover menu anchored to a trigger that stays inside the viewport. Reuse it for the ⋯ on source and version rows. |
| Phone sheet | `src/components/mobile/MobileSheet.tsx` (`MobileSheet`, `MobileSheetRow`) | Use it for the same actions on the phone, the way `AgentPage` builds its `menu` sheet. |
| Agents client | `src/components/agents/agentsClient.ts` | Holds the list store and `fetchAgent`, with no timers. Never poll from these tabs either. |
| Size formatter | `src/components/AccountRemovalSummary.tsx:14` `formatArchiveBytes(bytes, t, locale)` | Localized decimal units (`accounts.size.*`, "2.4 MB" / "2,4 МБ"). Use it for every measured size. |
| Project names | `src/lib/displayNames.ts:33` `projectDisplayName(key)` | Use it for `{project}` in the who-labels. |
| Learned rules UI | `src/components/roleMemory/LearnedRules.tsx` | A board-wide window keyed to project and role scopes. Its row has no Edit. Do **not** change it (see §7). Reuse only its strings `roleMemory.left.*`, `roleMemory.versions`, `roleMemory.restore`, `roleMemory.undo` and `roleMemory.why`. |
| Knowledge API | `src/app/api/agents/[id]/knowledge/**`, handlers in `src/lib/agents/knowledgeHttp.ts`, types in `src/lib/agents/knowledgeStore.ts`, limits in `src/lib/agents/knowledgeLimits.ts` | Merged in PR #40. |
| Memory API | `src/app/api/agents/[id]/memory/route.ts`, `src/lib/agents/memoryHttp.ts`, `AgentMemoryView` in `src/lib/agents/memory.ts:199`, `RuleView` in `src/lib/memory/roleTypes.ts:249` | Merged in PR #43. |

### Files to add or change

- **New** `src/components/agents/AgentKnowledgeTab.tsx`: the shelf list, Add, drop zone, rows, versions, trash, meters and feeding switch. Split one helper file out if it passes about 500 lines, for example `knowledgeRows.tsx`.
- **New** `src/components/agents/AgentMemoryTab.tsx`: the agent's rules list, edit, remove with undo, earlier texts, left rules and the paused state.
- **New** `src/components/agents/knowledgeClient.ts`: typed `fetch` wrappers for the routes in §3, plus `whoLabel(t, provenance)` and `refusalText(t, answer)`. Import the response types from `knowledgeStore.ts` and `memory.ts` with type-only imports.
- **Change** `AgentPage.tsx`: render the two new tabs, give their panels `overflow-y-auto`, add the tab counts (§2.1), pass `agent` and `onAgentChanged={setAgent}`.
- **Change** `AgentsRailSection.tsx`: the drop target on active rows (§2.4) and no count while the list is unavailable (note 6).
- **Change** `railParts.tsx`: `SectionLabel` accepts `count: number | null` and draws no count span for `null`. This is additive, so the project sections pass numbers as before.
- **Delete** `AgentEmptyTab.tsx` once neither tab uses it. Keep its four strings, because the empty states use them.
- **Change** `src/lib/i18n/en.ts` and `uk.ts`: the keys in §4.
- **Tests (new, by component):** `AgentKnowledgeTab.dom.test.tsx`, `AgentMemoryTab.dom.test.tsx`, and new cases in `AgentsRailSection.dom.test.tsx` and `AgentPage.dom.test.tsx`. Tests check behaviour (requests sent, rows shown, conflicts handled), never the wording of strings.
- **Evidence:** extend `scripts/capture-board-geometry.ts` (agents case), `src/components/mobile/issue1671Evidence.browser.test.tsx` ("agents on the phone"), `src/components/agents/agentsEvidence.fixture.ts` (answer `/knowledge*` and `/memory`), and the committed `evidence/agents-ui/desktop.json` and `phone.json`.

**No backend change is needed.** Every action in the acceptance criteria has a
route. If the builder finds otherwise, they change the smallest handler and
say why in the PR.

## 2. Behaviour

### 2.1 Page-level

- On page open, `AgentPage` reads `GET …/knowledge` and `GET …/memory` once each, in parallel. It then reads each again only after a write in that tab, a 409, or Retry. There is no timer or polling.
- Tab labels: "Knowledge 3" (live sources) and "Memory 6" (active rules), with the count in a separate `tabular-nums` span. Draw no count before the first read, on a failed read, or at zero.
- At 390 px the strip keeps its existing behaviour: it scrolls sideways, keeps the active tab whole, and cuts no label at the edge. The counts must not break this in uk ("Знання 3", "Пам'ять 6").
- An archived agent keeps both tabs fully usable. The API accepts the operator's writes to an archived agent, and the page already shows the archived banner.
- A deleted agent (`404 agent_not_found` from either read) goes through the page's existing `gone` path (`load()` reads 404 → `NotFound`).

### 2.2 Knowledge tab, top to bottom

1. **Shared notice** (`agent.knowledge.sharedNotice`), muted, always shown. On the phone it wraps.
2. **Header row:** "{n} added by others since you looked" when `addedByOthersSinceSeen > 0`. Then the **Added by** filter (anyone / you / orchestrators / projects / the agent) and **Add ▾** (File, Text). Link, Folder and Save to knowledge are lane 3: do not show them, not even disabled.
   - Seen: after the first successful read on each visit to the tab, send `PATCH …/knowledge {seen:true}` once. Keep showing the count read at open until the tab is left, so the operator gets to see it.
3. **Pending rows**, one per upload in flight, at the top of the list: "Reading {filename}…" with a spinner. A refused upload turns its row into an error row with the mapped text (§3.3) and a Dismiss button. A credential refusal also offers **Add anyway**.
4. **Source rows**, in the API's order:
   - Line 1: kind icon, title, **In context** ● or ○, and `as of {effectiveDate}` of the current version.
   - Line 2: `PDF · 2.3 MB · v2 · added by you · 12 Nov`, then **New version** and ⋯.
   - Marks: "locked" when `locked` (`agent.knowledge.lock` as the tooltip and aria text) and "kept out of project work" when `projectWork === false`.
   - The added-by part names the **current** version's `provenance` through `whoLabel` (§4). When `conversationId` is set, add a link "run ›" to `#c=<conversationId>`.
   - At 390 px line 2 wraps under the title (design §9.3). It is never cut.
   - Line 2 also states extraction (an acceptance item): the kind ("PDF · 14 pages" from `extraction.method`/`pages`), "text cut at 1 MB" when `text.truncated`, and "check the text: {classes}" when `scan` is non-empty.
5. **Expanding a row** (click the title) lists the versions newest first. Each version shows: `v{n} · as of … · {size} · added by {who} · {date} · run ›`, its extraction facts, a **current** mark, and actions:
   - **Make current** on a non-current version: `PATCH source {expectedRevision, current: n}`.
   - **Open text**: `GET …/versions/{n}` in a new tab.
   - **Download original** for file sources: `?as=original`.
   - **Remove version**: `DELETE source {expectedRevision, version: n}`.
   - **Remove everything added by {who}**, shown when the version's adder is not `user`. It sends a selector built from that provenance with null fields dropped: `{kind, project?, conversationId?}`.
     - Before sending, the menu item turns into an inline confirm: "Remove {count} versions added by {who}?" with **Remove** and **Cancel**. `count` is counted on the client from the shelf with the same selector.
6. **Source ⋯** (desktop `AgentMenu`, phone `MobileSheet`):
   - Rename (title and summary, inline): `PATCH {title, summary}`.
   - Pin in context / Unpin: `PATCH {pinned}`.
   - `agent.knowledge.lock`, as a checkbox item: `PATCH {locked}`.
   - `agent.knowledge.notForWork`, as a checkbox item: `PATCH {projectWork: !checked}`.
   - Remove source: `DELETE {expectedRevision}`.
7. **After any remove:** an undo row takes the removed row's place: "Moved to the trash. Undo". Undo calls `POST …/trash/{removal.id}`. The row stays until the next write or until the tab is left.
8. **Trash fold** "Trash · {n}", collapsed. It lists each entry of `trash`: what it took (source titles, version numbers), why (`reason`: source / version / adder / retention), "restorable until {date}" from `expiresAt`, and **Restore**.
9. **Foot:**
   - "In context: {used} of 16 000 characters": `budget.used` / `budget.limit`, numbers formatted per locale.
   - "Stored: {original} of 500 MiB · text {text} of 50 MB · {sources} of 200 sources": `usage` against `limits`.
   - The **feeding** switch: two radio choices, `agent.feeding.anyone` / `agent.feeding.onlyMe`. It sends `PATCH …/knowledge {expectedRevision: agent.revision, feeding}`, and the answer's `agent` goes to `onAgentChanged`.
   - Below the budget line, list each pinned source that `budget.leftOut` names, with its reason. Only "other-adder" and "over-budget" are worded (§4); "unreadable" uses the generic error.
10. **Drop zone:** the whole tab panel accepts dropped files on desktop. While a file is dragged over it, show an outlined overlay "Drop to add to {name}'s knowledge". Each dropped file becomes its own `POST`, sent one at a time.
11. **Add → Text:** an inline form with Title (≤120, required), Text (required), Summary (≤200, optional), As of (YYYY, YYYY-MM or YYYY-MM-DD, optional), and Add / Cancel. **New version** on a text source opens the same form with only Text and As of. On a file source, **New version** opens the file picker.

**Empty shelf** (no sources and no pending rows): the notice, then the empty
title and body (existing keys), then a primary **Add** button that opens the
same menu, and the drop-zone hint. This fixes 1b note 7.

**Filter with no matches:** "Nothing here was added by {who}." and a "Show
everything" link.

### 2.3 Memory tab

Data: `GET …/memory` → `{ memory: AgentMemoryView }`.

- **Paused:** `enabled === false`. Show one notice: `pausedBy === "memorySource"` gives "Learned rules are off on this installation, so this agent's memory is paused." `"agentMemory"` gives "This agent's memory is switched off." Below the notice, the rules list stays readable, with no actions. There is no switch here, because Settings has no memory field. The 1a API sets it, so the notice names the state and nothing more.
- **Empty:** `active.length === 0 && left.length === 0`. Use the existing `agent.memory.emptyTitle/emptyBody`.
- **Heading:** "{name}'s memory · {n} rules". When `chars ≥ 0.8 × bound`, add "{chars} of {bound} characters" in the warning tone. Label it as the agent's, never as a project's (design §6.5).
- **Active rule row** (in API order): the rule, then the label `roleMemory.why` ("Why:") and the why text, then **Edit** and **Remove**.
  - Edit swaps the row for two text areas (Rule, Why) with **Save** and **Cancel**. It sends `POST {action:"edit", ruleId, expectedRevision: memory.revision, rule, why}`.
  - Remove sends `{action:"remove"}`, and an undo row (`roleMemory.undo`) sends `{action:"restore"}`.
  - "Earlier text · {n}" (reuse `roleMemory.versions`) expands to the versions. Each has **Return** (reuse `roleMemory.restore`), which sends `{action:"revert", ruleId: <version id>}`.
- **Left fold** "Left the list · {n}": each left rule with its reason (reuse `roleMemory.left.{reason}`, merged → `roleMemory.left.merged`) and **Return**, which sends `{action:"restore"}`.
- After every successful POST, replace the view with the answer's `memory`. Do not re-read.

### 2.4 Drop onto the rail row (desktop)

On `AgentsRailSection`, each **active** agent row accepts dropped files
(`onDragOver` with `Files` in `dataTransfer.types` → `preventDefault`, and an
outlined row). Archived rows and the phone do not accept drops. On drop, each
file goes to `POST /api/agents/<id>/knowledge` as multipart, one at a time.
The row shows one line under it in the slot `rowError` already uses
(`role="status"` for success, `role="alert"` for a refusal):

- On success, "Added {n} to {name}'s knowledge", with a link "Open" that selects the agent.
- On refusal, the mapped refusal text.

The line clears on the next interaction with that row.

## 3. API calls and error states

### 3.1 Calls (all same-origin; writes carry JSON or multipart with `origin` set by the browser)

| Action | Request | Answer used |
| --- | --- | --- |
| Read shelf | `GET /api/agents/<id>/knowledge` | `{ agentRevision, agentState, feeding, shelfRevision, seenAt, addedByOthersSinceSeen, budget, usage, limits, sources[], trash[] }` |
| Add file | `POST …/knowledge`, multipart: `file`, optional `title`, `effectiveDate`, `clientRequestId`, `allowCredential` | 201 `outcome:"added"`. 200 `"unchanged"` / `"replayed"` |
| Add text | `POST …/knowledge`, JSON `{title, text, summary?, effectiveDate?, clientRequestId}` | same |
| New version | `POST …/knowledge/<sourceId>/versions`: multipart `file` + `expectedRevision` (file source) or JSON `{text, effectiveDate?, expectedRevision, clientRequestId}` (text source) | same. `"unchanged"` means the bytes equal the current version |
| Make current, pin, lock, not-for-work, rename | `PATCH …/knowledge/<sourceId>` `{expectedRevision, current? \| pinned? \| locked? \| projectWork? \| title?, summary?}` | `{ shelfRevision, source, budget }` |
| Remove source or version | `DELETE …/knowledge/<sourceId>` `{expectedRevision, version?}` | `{ shelfRevision, removal }` |
| Remove by adder | `POST …/knowledge/remove-by-adder` `{expectedShelfRevision, adder}` | `{ shelfRevision, removal }` (`removal: null` = nothing matched) |
| Restore | `POST …/knowledge/trash/<removalId>` | `{ shelfRevision, restored }` |
| Feeding | `PATCH …/knowledge` `{expectedRevision: agentRevision, feeding: "anyone" \| "only-me"}` | `{ feeding, agent }` |
| Seen | `PATCH …/knowledge` `{seen: true}` | `{ seenAt }` |
| Version text or original | `GET …/knowledge/<sourceId>/versions/<n>[?as=original]` | opened as a link |
| Read memory | `GET /api/agents/<id>/memory` | `{ memory }` |
| Change memory | `POST …/memory` `{action, ruleId, expectedRevision, rule?, why?}` | `{ rule, memory }` |

`expectedRevision` for a source is that source's `revision`. Shelf-wide
actions use `shelfRevision`. Each addition gets one `clientRequestId`
(`crypto.randomUUID()`), which is reused on Add anyway and on a retry after a
network error. A replay answers `"replayed"` and never adds twice. After any
successful knowledge write, re-read the shelf once. The answers carry only
the changed source, while the meters and trash cover the whole shelf.

**Before sending a file:** check its extension against `limits.fileTypes` and
its size against `limits.fileBytes`. A file that fails either check gets an
error row with no request.

### 3.2 Conflicts

- **Knowledge 409 `agent_knowledge_revision_conflict`** (source or shelf moved, e.g. a tool added a version): re-read the shelf. Show "This changed while you were looking. The list is up to date. Try again." on the row that was acted on, or on the header for shelf-wide actions. An open text form keeps its text, and a chosen file stays chosen, so a second press retries with the fresh revision.
- **Feeding 409 `agent_revision_conflict`:** the body carries `current`. Pass it to `onAgentChanged`, re-read the shelf, and show the same sentence beside the switch.
- **Memory 409 `agent_memory_revision_conflict`:** the body carries `memory`. Replace the view with it without a second request. An open edit keeps the operator's Rule and Why in its boxes and shows "Memory changed meanwhile (a run may have learned a rule). Your text is still here." with **Save again**, which sends with the new revision. When the edited rule no longer exists in `active`, the notice says "This rule left the list meanwhile." and Save is disabled. For remove, restore and revert, show the notice at the top of the list after the refresh. The operator presses again.

### 3.3 Refusals (map by `code`, detail from the body)

| Code (status) | Shown as |
| --- | --- |
| `agent_knowledge_too_large` (413), or the client pre-check | "{filename} is {size}; a file can be at most 25 MiB." A text addition gets "This text is {size}; a text can be at most 1 MB." |
| `agent_knowledge_unsupported_type` (415), or the client pre-check | "{filename}: the shelf reads PDF, Markdown and plain text (.pdf .md .txt .csv .tsv .json)." |
| `agent_knowledge_extraction_failed` (422), by `reason` | `no_text`: "No text could be read from {filename}. A scanned PDF needs OCR first." `encrypted`: "{filename} is password-protected." `timeout`: "Reading {filename} took longer than 30 seconds." Every other reason: "The text of {filename} could not be read." |
| `agent_knowledge_credential` (422) | "{filename} looks like it holds a credential." with **Add anyway** (resend with `allowCredential=true` and the same `clientRequestId`) and **Dismiss**. |
| `agent_knowledge_full` (409), by `limit` | `sources`: "The shelf holds its limit of 200 sources. Remove one first." `originalBytes`: "Stored files would pass 500 MiB. Remove versions first." `textBytes`: "Stored text would pass 50 MB. Remove versions first." |
| `agent_knowledge_budget` (409) | Shown beside the pin toggle: "Pinned text would pass the 16 000-character context budget. Unpin another source, or keep this one on demand." |
| `agent_knowledge_not_found` (404) | Re-read, then: "This source or version is gone." |
| `agent_feed_quota` (429), `agent_feed_closed` (403), `agent_knowledge_locked` (403) | Tool-side refusals: an operator write never receives them (`spendQuota` and `admitAddition` skip `kind:"user"`), so they get no own wording. They fall to the generic line. |
| `agent_memory_invalid` (400) on edit | The server's `error` through `agent.error.invalid` ("The server refused this value: {detail}"), under the edit boxes, which keep the text. |
| `agent_memory_refused` (409), `agent_memory_not_found` (404) | Re-read memory, then: "This rule cannot be changed now: {detail}" or "This rule is gone." |
| `agent_forbidden` (403), anonymous or team refusal | "Only the owner of this Delegatus can change an agent's knowledge and memory." Hide the write controls after the first 403 on a read. |
| Network error or 5xx on a read | In the tab body: "Knowledge could not be loaded." / "Memory could not be loaded." with **Retry** (`agent.retry`). |
| Network error on a write | `agent.error.network` beside the control. Retry keeps the same `clientRequestId`. |
| Anything else | `agent.error.invalid` with the body's `error`. |

## 4. Words, en and uk

**From design §9.4, exactly** (the keys are not in the dictionaries yet;
`agent.tab.knowledge` and `agent.tab.memory` already exist and stay as they
are):

| Key | en | uk |
| --- | --- | --- |
| `agent.knowledge.add` | Add | Додати |
| `agent.knowledge.newVersion` | New version | Нова версія |
| `agent.knowledge.asOf` | as of {date} | станом на {date} |
| `agent.knowledge.inContext` | In context | У контексті |
| `agent.knowledge.sharedNotice` | Everything here can be quoted to any project in scope, and anyone you allow may add to it. Runs send it to the engine's provider. | Усе тут може бути процитовано в будь-якому проєкті з доступом, і додавати сюди може кожен, кому ви дозволили. Запуски надсилають це провайдеру рушія. |
| `agent.knowledge.addedBy` | added by {who} | додано: {who} |
| `agent.who.you` | you | ви |
| `agent.who.orchestrator` | {project} orchestrator | оркестратор {project} |
| `agent.who.project` | an ask from {project} | запит із {project} |
| `agent.who.agent` | the agent itself | сам агент |
| `agent.knowledge.filterAddedBy` | Added by | Хто додав |
| `agent.knowledge.newByOthers` | {count} added by others since you looked | Нового від інших відтоді, як ви дивилися: {count} |
| `agent.knowledge.makeCurrent` | Make current | Зробити поточною |
| `agent.knowledge.removeBy` | Remove everything added by {who} | Вилучити все, що додано від: {who} |
| `agent.knowledge.lock` | Only I update this source | Оновлюю це джерело лише я |
| `agent.knowledge.notForWork` | Keep out of project work | Не передавати в роботу з проєктами |
| `agent.feeding.anyone` | Anyone may add knowledge | Додавати знання може будь-хто |
| `agent.feeding.onlyMe` | Only I add knowledge | Знання додаю лише я |

`agent.knowledge.stale` stays out. The store has no "stale after N days"
field, so nothing could set it.

**Added by this brief.** §9.4 does not cover these strings. Plural keys use
the dictionary's `{ one, other }` form in en and `{ one, few, many, other }`
in uk, as the existing plural keys do.

| Key | en | uk |
| --- | --- | --- |
| `agent.knowledge.addFile` | File | Файл |
| `agent.knowledge.addText` | Text | Текст |
| `agent.knowledge.dropHint` | Drop files here, or use Add. PDF, Markdown and plain text, up to 25 MiB each. | Перетягніть файли сюди або натисніть «Додати». PDF, Markdown і звичайний текст, до 25 МіБ кожен. |
| `agent.knowledge.dropOverlay` | Drop to add to {name}'s knowledge | Відпустіть, щоб додати до знань {name} |
| `agent.knowledge.reading` | Reading {filename}… | Читаю {filename}… |
| `agent.knowledge.filter.anyone` | anyone | будь-хто |
| `agent.knowledge.filter.you` | you | ви |
| `agent.knowledge.filter.orchestrators` | orchestrators | оркестратори |
| `agent.knowledge.filter.projects` | projects | проєкти |
| `agent.knowledge.filter.agent` | the agent | агент |
| `agent.knowledge.filterEmpty` | Nothing here was added by {who}. | Тут немає нічого, що додано від: {who}. |
| `agent.knowledge.showAll` | Show everything | Показати все |
| `agent.knowledge.run` | run | запуск |
| `agent.knowledge.current` | current | поточна |
| `agent.knowledge.pages` | `{ one: "{count} page", other: "{count} pages" }` | `{ one: "{count} сторінка", few: "{count} сторінки", many: "{count} сторінок", other: "{count} сторінки" }` |
| `agent.knowledge.truncated` | text cut at 1 MB | текст обрізано на 1 МБ |
| `agent.knowledge.scan` | check the text: {classes} | перевірте текст: {classes} |
| `agent.knowledge.locked` | locked | заблоковано |
| `agent.knowledge.keptOut` | kept out of project work | не для роботи з проєктами |
| `agent.knowledge.pin` | Pin in context | Закріпити в контексті |
| `agent.knowledge.unpin` | Unpin | Відкріпити |
| `agent.knowledge.rename` | Rename | Перейменувати |
| `agent.knowledge.title` | Title | Назва |
| `agent.knowledge.text` | Text | Текст |
| `agent.knowledge.summary` | Summary | Короткий опис |
| `agent.knowledge.asOfField` | As of (YYYY, YYYY-MM or YYYY-MM-DD) | Станом на (РРРР, РРРР-ММ або РРРР-ММ-ДД) |
| `agent.knowledge.save` | Add | Додати |
| `agent.knowledge.cancel` | Cancel | Скасувати |
| `agent.knowledge.openText` | Open text | Відкрити текст |
| `agent.knowledge.download` | Download original | Завантажити оригінал |
| `agent.knowledge.removeSource` | Remove source | Вилучити джерело |
| `agent.knowledge.removeVersion` | Remove version | Вилучити версію |
| `agent.knowledge.removeByConfirm` | `{ one: "Remove {count} version added by {who}?", other: "Remove {count} versions added by {who}?" }` | `{ one: "Вилучити {count} версію, додану від: {who}?", few: "Вилучити {count} версії, додані від: {who}?", many: "Вилучити {count} версій, доданих від: {who}?", other: "Вилучити {count} версії, додані від: {who}?" }` |
| `agent.knowledge.remove` | Remove | Вилучити |
| `agent.knowledge.removed` | Moved to the trash. | Переміщено в кошик. |
| `agent.knowledge.trash` | Trash · {count} | Кошик · {count} |
| `agent.knowledge.trashUntil` | restorable until {date} | можна відновити до {date} |
| `agent.knowledge.trashReason.source` | source removed | джерело вилучено |
| `agent.knowledge.trashReason.version` | version removed | версію вилучено |
| `agent.knowledge.trashReason.adder` | everything added by {who} | усе, що додано від: {who} |
| `agent.knowledge.trashReason.retention` | older than the 24 kept versions | старіша за 24 збережені версії |
| `agent.knowledge.restore` | Restore | Відновити |
| `agent.knowledge.budget` | In context: {used} of {limit} characters | У контексті: {used} з {limit} символів |
| `agent.knowledge.stored` | Stored: {original} of 500 MiB · text {text} of 50 MB · {sources} of 200 sources | Збережено: {original} з 500 МіБ · текст {text} з 50 МБ · джерел {sources} з 200 |
| `agent.knowledge.leftOut.otherAdder` | {title} is pinned, but its current version was not added by you, so runs read it from the file | {title} закріплено, але поточну версію додали не ви, тож запуски читають її з файлу |
| `agent.knowledge.leftOut.overBudget` | {title} is pinned, but does not fit the budget | {title} закріплено, але воно не вміщається в бюджет |
| `agent.knowledge.unchanged` | No change: {title} matches its current version. | Без змін: {title} збігається з поточною версією. |
| `agent.knowledge.added` | `{ one: "Added {count} to {name}'s knowledge", other: "Added {count} to {name}'s knowledge" }` | `{ one: "Додано {count} до знань {name}", few: "Додано {count} до знань {name}", many: "Додано {count} до знань {name}", other: "Додано {count} до знань {name}" }` |
| `agent.knowledge.open` | Open | Відкрити |
| `agent.knowledge.dismiss` | Dismiss | Закрити |
| `agent.knowledge.addAnyway` | Add anyway | Усе одно додати |
| `agent.knowledge.loadFailed` | Knowledge could not be loaded. | Не вдалося завантажити знання. |
| `agent.knowledge.changed` | This changed while you were looking. The list is up to date. Try again. | Це змінилося, поки ви дивилися. Список оновлено. Спробуйте ще раз. |
| `agent.knowledge.gone` | This source or version is gone. | Цього джерела чи версії вже немає. |
| `agent.knowledge.ownerOnly` | Only the owner of this Delegatus can change an agent's knowledge and memory. | Змінювати знання й пам'ять агента може лише власник цього Delegatus. |
| `agent.knowledge.error.tooLarge` | {filename} is {size}; a file can be at most 25 MiB. | {filename} має {size}; файл може мати щонайбільше 25 МіБ. |
| `agent.knowledge.error.textTooLarge` | This text is {size}; a text can be at most 1 MB. | Цей текст має {size}; текст може мати щонайбільше 1 МБ. |
| `agent.knowledge.error.type` | {filename}: the shelf reads PDF, Markdown and plain text (.pdf .md .txt .csv .tsv .json). | {filename}: полиця читає PDF, Markdown і звичайний текст (.pdf .md .txt .csv .tsv .json). |
| `agent.knowledge.error.noText` | No text could be read from {filename}. A scanned PDF needs OCR first. | З {filename} не вдалося прочитати текст. Сканований PDF спершу потребує розпізнавання (OCR). |
| `agent.knowledge.error.encrypted` | {filename} is password-protected. | {filename} захищено паролем. |
| `agent.knowledge.error.timeout` | Reading {filename} took longer than 30 seconds. | Читання {filename} тривало довше за 30 секунд. |
| `agent.knowledge.error.extraction` | The text of {filename} could not be read. | Не вдалося прочитати текст {filename}. |
| `agent.knowledge.error.credential` | {filename} looks like it holds a credential. | Схоже, {filename} містить облікові дані. |
| `agent.knowledge.error.fullSources` | The shelf holds its limit of 200 sources. Remove one first. | На полиці вже 200 джерел — це межа. Спершу вилучіть одне. |
| `agent.knowledge.error.fullOriginals` | Stored files would pass 500 MiB. Remove versions first. | Збережені файли перевищать 500 МіБ. Спершу вилучіть версії. |
| `agent.knowledge.error.fullText` | Stored text would pass 50 MB. Remove versions first. | Збережений текст перевищить 50 МБ. Спершу вилучіть версії. |
| `agent.knowledge.error.budget` | Pinned text would pass the 16 000-character context budget. Unpin another source, or keep this one on demand. | Закріплений текст перевищить бюджет контексту в 16 000 символів. Відкріпіть інше джерело або залиште це на вимогу. |
| `agent.memory.title` | {name}'s memory | Пам'ять {name} |
| `agent.memory.count` | `{ one: "{count} rule", other: "{count} rules" }` | `{ one: "{count} правило", few: "{count} правила", many: "{count} правил", other: "{count} правила" }` |
| `agent.memory.size` | {chars} of {bound} characters | {chars} з {bound} символів |
| `agent.memory.edit` | Edit | Редагувати |
| `agent.memory.remove` | Remove | Вилучити |
| `agent.memory.rule` | Rule | Правило |
| `agent.memory.why` | Why | Чому |
| `agent.memory.save` | Save | Зберегти |
| `agent.memory.saveAgain` | Save again | Зберегти ще раз |
| `agent.memory.cancel` | Cancel | Скасувати |
| `agent.memory.removed` | Removed from memory. | Вилучено з пам'яті. |
| `agent.memory.left` | Left the list · {count} | Вибули зі списку · {count} |
| `agent.memory.pausedInstall` | Learned rules are off on this installation, so this agent's memory is paused. | Вивчені правила вимкнено на цій інсталяції, тож пам'ять агента призупинено. |
| `agent.memory.pausedAgent` | This agent's memory is switched off. | Пам'ять цього агента вимкнено. |
| `agent.memory.loadFailed` | Memory could not be loaded. | Не вдалося завантажити пам'ять. |
| `agent.memory.conflict` | Memory changed meanwhile (a run may have learned a rule). Your text is still here. | Пам'ять тим часом змінилася (можливо, запуск вивчив правило). Ваш текст на місці. |
| `agent.memory.conflictList` | Memory changed meanwhile. The list is up to date. Try again. | Пам'ять тим часом змінилася. Список оновлено. Спробуйте ще раз. |
| `agent.memory.ruleGone` | This rule left the list meanwhile. | Це правило тим часом вибуло зі списку. |
| `agent.memory.refused` | This rule cannot be changed now: {detail} | Це правило зараз не можна змінити: {detail} |
| `agent.memory.gone` | This rule is gone. | Цього правила вже немає. |

`whoLabel(t, p)` works like this. `user` gives `agent.who.you`. `agent`
gives `agent.who.agent`. `orchestrator` and `project` give their keys with
`{project}` set to `projectDisplayName(p.project)`. When `p.project` is null,
use the kind's filter word.

## 5. States the evidence must show

Show every row in en and uk, light and dark, with real-length data. That
includes the 40-character agent name already in the fixtures, a 120-character
source title, and a Ukrainian project name for `{project}`.

**Desktop:** the agents case of `scripts/capture-board-geometry.ts` at its
existing 1440, 1280 and 768 px. **Phone:** "agents on the phone" in
`issue1671Evidence.browser.test.tsx` at 390 × 844.

| # | Tab | State, and the element that defines it | Desktop | 390 |
| --- | --- | --- | --- | --- |
| K1 | Knowledge | Loading, then **load failed** with Retry | ✓ | ✓ |
| K2 | Knowledge | **Empty shelf** with the primary **Add** and the drop hint (note 7) | ✓ | ✓ |
| K3 | Knowledge | **Full list**: four sources whose current versions were added by **you, an orchestrator, a project ask and the agent itself**, each with "added by …" and "run ›". A PDF with pages, a truncated text, a scan warning, a pinned source **In context ●**, a locked mark, a kept-out mark. The tab label count, budget and stored meters | ✓ | ✓ (added-by wraps, nothing cut) |
| K4 | Knowledge | "{n} added by others since you looked" and the **filter** set to "the agent", then the filter with no matches | ✓ | ✓ |
| K5 | Knowledge | **Add menu** open (File, Text). The **Text form** filled in | ✓ | ✓ |
| K6 | Knowledge | **Pending row** "Reading …", then its outcome: added, and **unchanged** on a new version | ✓ | ✓ |
| K7 | Knowledge | **Refusals**: too large (client), unsupported type, extraction failed (no_text, a textless PDF from `knowledge.fixture.ts`), **credential** with Add anyway, shelf full (sources) | ✓ | ✓ (credential and too large) |
| K8 | Knowledge | **Versions expanded**: three versions, **Make current** pressed, current mark moved | ✓ | ✓ |
| K9 | Knowledge | **Source ⋯** open (desktop menu and phone sheet). **Budget refusal** on Pin | ✓ | ✓ |
| K10 | Knowledge | **Removed → undo row**. **Remove everything added by** confirm with its count. **Trash fold** with a restorable entry and Restore | ✓ | ✓ |
| K11 | Knowledge | **409 conflict** on Make current after a version was added in between: notice on the row, list refreshed | ✓ | ✓ |
| K12 | Knowledge | **Feeding** switched to "Only I add knowledge" | ✓ | ✓ |
| K13 | Knowledge | **Drop overlay** over the tab | ✓ | — |
| K14 | Knowledge | Archived agent: banner plus a usable shelf | ✓ | — |
| R1 | Rail | **Drop target** on an active row, then its "Added 1 to … knowledge · Open" line, then a refusal line | ✓ | — |
| R2 | Rail | **Unavailable**: "Agents could not be loaded." with **no** count beside "Agents" (note 6) | ✓ | — |
| M1 | Memory | Loading, then **load failed** with Retry | ✓ | ✓ |
| M2 | Memory | **Empty** | ✓ | ✓ |
| M3 | Memory | **List**: four rules, one with "Earlier text · 2" expanded, size near the bound shown | ✓ | ✓ |
| M4 | Memory | **Edit** open, then **edit refused** (`agent_memory_invalid`) with the text kept | ✓ | ✓ |
| M5 | Memory | **409 conflict** during an edit: the notice, the refreshed list, the operator's text still in the boxes, **Save again** | ✓ | ✓ |
| M6 | Memory | **Removed → undo row**. **Left fold** open with Return | ✓ | ✓ |
| M7 | Memory | **Paused** by the installation, read-only list | ✓ | ✓ |
| T1 | Page | Tab strip with counts "Knowledge 3 · Memory 4", uk at 390 px, active tab whole, no label cut at the edge | ✓ | ✓ |

### Seeding

**Desktop** runs a real server in isolated state. Seed operator additions
through the real routes. For the other three adder kinds, call
`addKnowledgeSource` / `addKnowledgeVersion` in the driver process under
`waitForStateLock`, with an adder `{kind, project, conversationId}`. The
`conversationId` must be one the driver writes, so "run ›" opens a real
conversation. Seed rules the way `src/app/api/agents/[id]/memory/route.test.ts`
does (`chooseSource` + `leaveLessonForAgent`). Force the 409 by writing
between the page's read and the press.

**Phone** answers through `agentsEvidence.fixture.ts`. Extend its route match
(line 127) to `/knowledge…` and `/memory`, keep revision checks, and build
answers shaped by the store types.

Record the readings in `evidence/agents-ui/desktop.json` and
`evidence/agents-ui/phone.json`. Every state's defining text must be read
back whole, scrolled into view, at each width.

## 6. Checks

- Run only the touched test files, by path, one at a time through `scripts/gate-slot.sh`, with `HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and `LLV_STATE_DIR` pointing into the stage's `$TMPDIR`. That covers the new `AgentKnowledgeTab.dom.test.tsx` and `AgentMemoryTab.dom.test.tsx` and the extended `AgentPage.dom.test.tsx`, `AgentsRailSection.dom.test.tsx` and `ProjectRail.dom.test.tsx`, plus any project-section test that reads `SectionLabel`.
- Run no full suite, no `tsc`, and no build, except the build the desktop driver needs, which runs from a `git archive` export under `$TMPDIR` in isolated state with no `LLV_STATE_OWNER`.
- Behaviour the tests must cover:
  - Each write sends the revision it read.
  - A knowledge 409 re-reads and keeps a typed text.
  - A memory 409 swaps in the answer's `memory` with no second GET and keeps the edit text.
  - Add anyway resends with `allowCredential` and the same `clientRequestId`.
  - Remove-by-adder sends the selector built from the provenance.
  - The client pre-check sends no request for a file that is too large or of the wrong type.
  - The rail drop posts only for active rows.
  - `SectionLabel` with `null` draws no count.
  - The tabs never set a timer.

## 7. What not to touch

- **Lane 1d's files** (PR #45): `src/lib/mcp/agentTools.ts`, `src/lib/orchestrator/prompt.ts`, `src/lib/runtime/startup.ts`, `src/lib/runtime/structuredSpawn.ts`. PR #45 also changes `src/lib/mcp/server.ts`, `src/lib/mcp/bindings.ts` and `src/lib/team/workspaceRoutes.ts`. Leave those too: the routes in §3 are already registered there.
- `src/runtime-host/`, deploys, the Bun pin.
- **Backend**: `knowledgeStore.ts`, `knowledgeHttp.ts`, `knowledgeIntake.ts`, `memory.ts`, `memoryHttp.ts`, `roleStore.ts`. Use them as they are (§1).
- `src/components/roleMemory/LearnedRules.tsx` and its window. Its rows are shared by the board's learned-rules window, and adding Edit there would change that surface.
- **Lane 3 scope**: Link and Folder sources, Refresh, "Save to knowledge" in Chat, stale-after. **Out of these two tabs' scope**: knowledge events on the Activity tab, and the run records (`GET …/knowledge/runs`).
- The Settings tab, the Chat tab, the header, and the rest of 1b's page, except the panel overflow class and the tab counts.
- **Drivers**: no new driver file and no file named after an issue. Add cases only to the two drivers named in §5.
- **Live state**: never run anything against the operator's live state directory.

## 8. Deferred: not currently justified

- **A memory switch on Settings:** the API sets `definition.memory`, but nothing in the requirement asks the operator to turn an agent's memory off. The paused notice covers the state.
- **Permanent delete from the knowledge trash:** no route exists, and trash purges itself after 30 days. "Remove" in the acceptance criteria is met by removing to the trash, with Restore.
- **Drag-and-drop on the phone:** there is no file drag on touch devices. The phone adds files through the picker.
- **Upload progress bars:** `fetch` reports no upload progress. Files are at most 25 MiB on a local server, so the "Reading …" row is enough.
