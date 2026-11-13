# Board scrolls as one page, not per column: UI brief

Status: brief, 2026-11-13. Desktop board only (`KanbanBoard`, from 640 px of window). Base: `b8370e245`.

## Requirement

The operator, on the task "Board scrolls as one page, not per column", 2026-11-13, verbatim:

> Now each column in board has separate scroll and also all this orange marked container has his own
> scroll. I want you remove columns' scrolls and use only orange container scroll

The orange container is the board page: everything below the top bar and right of the sidebar
(`.kb-page`). It holds the orchestrator seat, the column tabs and the columns.

Acceptance (pinned specification): at 1440, 1280 and 1000 px there is exactly one vertical
scrollbar for the board area. A long column makes the page taller and does not scroll inside
itself. Jumping to a card far down a long column scrolls the page to it. Dragging near the bottom
edge auto-scrolls the page. Sideways scrolling of the column row stays. Column heads stay
usable. The phone stays as it is.

**Earlier answer this replaces in part.** `docs/design/independent-panel-scroll.md` (operator,
2026-10-14) made the seat's conversation and each column two locked panels, with the page
scrolling from its own bar and the heads. This request removes the column panel. The seat's
conversation keeps its own contained scroll: it is a chat transcript, not a column, and the
operator asked only for the columns' scrolls to go. Its "way back" strip (`.seat-return`) stays and
matters more now, because the page now scrolls further.

## What scrolls today, and why

| Element | Rule (`src/components/kanban/kanbanBoard.css`) | Scrolls | Why it is there |
| --- | --- | --- | --- |
| `.kb-page` | `:989` `overflow-y: auto; overflow-x: hidden; container-type: inline-size` | vertical | holds the seat plus a full page of board (`.board-frame` `height: max(440px, 100%)`, `:997`; `max(440px, 100% - 32px)` under the strip, `:1236`) |
| `.col-body`, one per column | `:368` `contain: size layout style; flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior-y: contain; padding: 4px 12px 84px` | vertical | each column was its own panel. Size containment kept a column's content out of the board's layout. 84 px clears a two-line receipt at the column's end |
| `.board.scroll` (768–1185 px of board width) | `:248` `overflow-x: auto; scroll-snap-type: x mandatory` | horizontal | fixed-width columns (280/480 px) wider than the board |
| `.board.reading` (grid modes with a reader or an agent column) | `:1413` `overflow-x: auto` | horizontal | reading and `--agent-min` tracks overflow the grid |
| `.board.tabs` (640–767 px) | `:252` `overflow: hidden` | clips; it is a scroll container | one column at a time |
| `.column.strip` (empty column folded to 48 px) | `:1441` `overflow: hidden` | clips; it is a scroll container | clips the vertical name while it opens |
| grid `.board` | `:276` `contain: strict` | no | keeps width animation reflow inside the board |
| the seat's `[data-log-feed-scroller]` | `:1142` | vertical, contained | the conversation panel. **Stays** |

Compositor promotion: `:1005` `will-change: scroll-position` on `.kb-page, .col-body, .board.scroll,
.board.reading`.

Behaviours that use these scrollers:

- **Sticky heads.** `.col-head` is `position: sticky; top: 0` (`:335`). It is outside
  `.col-body`, so it never actually sticks. It is always visible because the body scrolls under
  it.
- **Virtualisation.** None in JS. Cards use `content-visibility: auto; contain-intrinsic-size: auto
  132px` (`:408`). `.col-body > .card { flex-shrink: 0 }` (`:375`) stops a skipped card from
  collapsing in an overflowing column.
- **Scroll anchoring.** Columns anchor themselves. The page anchors to nothing:
  `.board:not(.tabs)` (`:279`) and `.seat` (`:1112`) are `overflow-anchor: none`. A column gives up
  anchoring during a width change (`:284`) and under the agent window (`:289`).
- **Scroll into view.** `revealCard` → `scrollIntoView({ block: "nearest" })`
  (`KanbanBoard.tsx:2187`) for `task::` focus (search, links, `:2476`), attention handoffs
  (`:2745`) and wires (`:2514`). `focusCard` (`:2506`, smooth) and the focus restore (`:1499`) do
  the same. The handoff counts as arrived when `cardOnScreen` holds (`kanbanFocus.ts:141`, which
  clips by `.col-body` and `.kb-page`). The jump strip uses `column.scrollIntoView({ inline:
  "start" })` (`:3352`).
- **Drag.** `cardDrag.ts` captures the pointer and drops by column rectangle. It re-measures on any
  scroll (`:165`). **It has no edge auto-scroll today.** Auto-scroll is new.
- **Column-body geometry readers**, each treating the `.col-body` box as the visible region:
  - presence (`KanbanBoard.tsx:2536–2560`)
  - flights (`fly`, `:3785`)
  - the width animation's reading hold and visibility (`columnLayoutAnimation.ts:118, 271,
    356–384`)
  - the seat's wires (`orchestratorWires.ts:615–633`)
- **Not the board.** `.kb .lane` (`:1753`, named in the pinned specification) is the Stages sheet's
  pane row (`StagesSheet.tsx:316`), not the column row. It stays untouched.

## Decision: one scroller in both axes, `.kb-page`

The page scrolls vertically **and** sideways. Nothing between a column head and the page is a
scroll container, so heads can stick to the page. The seat, the jump strip and the return strip are
held still sideways with `position: sticky; left`.

**Why not keep the board's own sideways scroller.** A probe settles it: Chrome for Testing 151
headless, a copy of the page's box tree (header, 248 px rail, page, seat, jump strip, four columns
of which one holds 30 cards), scrolled programmatically, under `$TMPDIR`:

| Variant | Vertical scrollers | Horizontal scroller | Assigned head after page `scrollTop` 1200 | Seat and jump strip after `scrollLeft` 300 |
| --- | --- | --- | --- | --- |
| board keeps `overflow-x: auto` | page | board | −848 px (scrolled away) | still |
| page `overflow: auto`, `.scroll-wrap { min-width: min-content }`, seat and strip sticky-left | page | page | 0 (stuck) | still (seat 324 px at 1440, 264 px at 1280/1000) |
| grid board with `contain: layout` overflowing | page | none: overflow became ink overflow | 0 | n/a |
| grid `minmax` tracks, long card text, min-content chain, board `contain: layout paint style` | page | page only when tracks exceed the page (1192 px → 1284 px wide, at 1680 px none) | 0 | still |

If the board keeps its own sideways scroller, it is the sticky heads' scroll container, so they
cannot stick to the page. That scroller's scrollbar would also sit at the foot of the tallest
column, off screen. On the page, the sideways bar sits at the window's bottom edge. A JS
sticky-head emulation (a transform written on every scroll frame) was rejected: the board has
already paid for per-frame scroll work (#1546).

**Anchoring probe, same setup.** A card three above the first visible card in Assigned was made
180 px taller. Results:

- Default: Assigned's visible cards move 180 px. The browser picks the first column in view
  (DOM order) as the anchor, so one page scroller holds only one column.
- With `.board:hover > .column:not(:hover) { overflow-anchor: none }` and the pointer over
  Assigned: they move 0 px.
- Same rule, pointer over the seat: 180 px.

So the column under the pointer is the anchor column.

## Exact changes

CSS, `src/components/kanban/kanbanBoard.css`:

1. `.kb-page` (`:989`): `overflow-x: hidden` → `auto`. Keep `overflow-y: auto`,
   `container-type: inline-size` and `will-change`.
2. `.board-frame` (`:997`) and its strip variant (`:1236`): `height:` → `min-height:` (same
   values), so the frame grows with the columns.
3. `.scroll-wrap` (`:233`): add `min-width: min-content`. Its jump strip's sticky box and the
   board then span the full column row. Do **not** use `max-content`: unwrapped card text would
   widen the page.
4. `.board.scroll` (`:248`): drop `overflow-x`, `scroll-snap-type` and `scroll-padding-inline`.
   Move snapping to `.kb[data-mode="scroll"] .kb-page { scroll-snap-type: x mandatory;
   scroll-padding-inline: var(--kb-edge) }`. Columns keep `scroll-snap-align: start`.
5. `.board.reading` (`:1413`): drop `overflow-x: auto`.
6. Grid board (`:276`): `contain: strict` → `contain: layout paint style`. Size containment would
   pin the board's height and width; layout containment alone is safe only because rule 3 keeps
   the board as wide as its tracks.
7. `.board.tabs` (`:252`) and `.column.strip:not(…)` (`:1441`): `overflow: hidden` → `overflow:
   clip`. Same clipping, no scroll container, so the active tab's head and a strip's name stick.
8. `.col-body` (`:368`): becomes `contain: layout style; flex: 1 0 auto; overflow-x: clip;
   padding: 4px 12px 84px; display: flex; flex-direction: column; gap: 12px`. That removes
   `contain: size`, `min-height: 0`, `overflow-y`, `scrollbar-width` and `overscroll-behavior-y`.
   Keep `.col-body > .card { flex-shrink: 0 }`. Columns keep stretching to the row height, so a
   short column's well and drop rectangle reach the board's foot.
9. `.col-head` (`:335`): keep `position: sticky; top: 0`. Add `top: 32px` under
   `.kb-page:has(> .seat-return)`. Heads stick only once the seat is above the page, which is
   when the strip shows. Paint the column's fill under the head: `--surface-well` on shelves,
   `--surface-canvas` on Assigned and `.wide`. Cards must not show through the head. The dot
   grid may stop at the head.
10. Cards revealed under a stuck head: `.col-body > .card { scroll-margin-top: <head height> }`.
    Write it in the column rule beside `flex-shrink`, not in the card section.
11. Seat and strip held sideways:
    - `.seat` (`:1101`): `position: relative` → `position: sticky; left: calc((100cqw -
      min(100cqw - 2 * var(--kb-edge), 1040px)) / 2)`, its own centred offset. This is `cqw`,
      not the forbidden `cqh`.
    - `.tabs-nav.jump` and `.tabs-nav` (tabs mode): `position: sticky; left: 0; width: 100cqw`.
    - `.kb-page > .seat-return` (`:1221`): add `left: 0`.
12. Anchoring:
    - Delete `.board:not(.tabs) { overflow-anchor: none }` (`:279`).
    - Retarget `:284` and `:289` from `.col-body` to `.kb-page`: `.kb[data-column-layout-active]
      .kb-page` and `.kb[data-agent-window-open] .kb-page` take `overflow-anchor: none`.
    - Add `.kb .board:hover > .column:not(:hover) { overflow-anchor: none }`.
13. `will-change` (`:1005`): only `.kb .kb-page` remains a board scroller.

TS:

- `cardDrag.ts` `apply()`: **edge auto-scroll.**
  - Zone: within 48 px of the page's visible top (`.kb-page` rect top) or bottom
    (`min(rect.bottom, innerHeight)`).
  - Speed: `scrollBy` grows with depth into the zone, up to 18 px per frame.
  - While the pointer stays in the zone, `apply()` reschedules itself. The existing scroll
    listener marks the rectangles stale.
  - Vertical only. Stops on release, Escape and cancel. No React render, so the move-path rules in
    the file header still hold.
- `KanbanBoard.tsx`:
  - Presence (`:2544–2550`): intersect each column with the `.kb-page` rect, below the stuck head,
    not the `.col-body` box.
  - `fly` (`:3785`): clamp to the same page window.
  - The jump strip (`:3352`) must change only `scrollLeft`: page `scrollTop` stays within 1 px.
- `kanbanFocus.ts` `onScreen` (`:141`): the head's bottom becomes the top clip, so a card under a
  stuck head has not "arrived".
- `columnLayoutAnimation.ts`:
  - `scrollContainers` (`:118`) drops `.col-body`.
  - `readingOf`/`holdReading` (`:356–375`) hold the first visible card of the column whose width
    changed against `.kb-page.scrollTop`. On a breakpoint change, hold the leftmost column in
    view.
  - `capture` (`:380`) and `viewports` (`:271`) use the page window.
- `orchestratorWires.ts` `locate` (`:615`): the visible top is `max(body top, stuck head
  bottom)`. `body.scrollTop` (`:850`) is now always 0. Keep or drop it, but the wire case must
  stay green.
- **Reveal hold, only if measured.** After `revealCard` scrolls to a far card, cards above it that
  were never drawn render at their real height. If the driver reading shows the target drifting
  more than 1 px within 1 s with the pointer off the board, add a two-frame hold in the reveal
  layout effect (`:2181`) that corrects `.kb-page.scrollTop` by the drift. Otherwise add nothing.

## Behaviours that must keep working, and how each is shown

All readings come from the kanban driver (`src/components/kanban/kanbanBoard.browser.test.tsx`)
with scrollbars drawn (`ignoreDefaultArgs: ["--hide-scrollbars"]`).

| Behaviour | Acceptance reading |
| --- | --- |
| One vertical scrollbar | Exactly one element under `.kb` that is not the seat's feed has `overflow-y` auto/scroll with `scrollHeight > clientHeight`: `.kb-page`. No `.col-body` can scroll (`scrollTop` stays 0 after a wheel) |
| Long column grows the page | `drag-board`: the long column's `.col-body.scrollHeight == clientHeight`, and `.kb-page.scrollHeight` grows by its content |
| Sideways row (scroll mode; grid with a reader or agent) | A sideways wheel over a column moves `.kb-page.scrollLeft` and snaps to a column start in scroll mode. Seat, jump strip and return strip `left` stay within 1 px. The sideways bar is inside the window |
| Sticky heads | Page scrolled into the long column: every displayed head's top equals the page top (or +32 px with the strip) within 1 px. No card text range intersects a head's box |
| Jump to a far card (`task::` focus, attention handoff, Return, wire) | The last card of the long column is fully visible below its head after 1 s. `cardOnScreen` is true only then |
| Drag auto-scroll | Hold a card, rest the pointer 20 px above the page's bottom: `scrollTop` rises every frame and the drop lands in the column under the pointer. At the top edge it falls. The drag frame meter case stays within its budget |
| 84 px foot | At the page's end, the long column's last card bottom is ≥ 72 px above the page bottom, so a two-line receipt covers nothing |
| Wide / expanded column | Widen and narrow a shelf with the page mid-column. The first card in view in that column moves ≤ 1 px. "column dwell smooth" and "a column widens itself" stay green |
| Stopped divider and Hide idle | Both visible mid-scroll and never under a head. After Hide idle, the focused element is on screen below the head |
| Anchoring | "the board holds still under a scroll", rewritten for the page: with the pointer in the column, a card above the window rewritten longer and an arriving task move the cards in view ≤ 1 px. With the hover rule removed, the case must jump |
| Seat's conversation | Still contained at both ends; the strip still returns the page |
| Compositor | "the board scrolls on the compositor at a device pixel ratio of 1" holds for `.kb-page` |

Driver cases that read or set `.col-body.scrollTop` and must move to the page:

- `:4019`/`:4028`, `:4391`, `:12282`, `:15626–15965`, `:16104–16257`, `:16576`, `:16679–16814`
- `:24143–24159`, `:30269–30564`, `:32227–32259`
- "independent panel scroll" (`:36907`): retire the column half, keep the seat half and the strip.
  New readings go in `evidence/panel-scroll/`. Old JSON stays as the record.

Add the new case as one `describe` beside it, not at the file's end, where PR #53 edits. Stylesheet
guards in `boardScrollers.test.ts` follow the new rules: the page is the one board scroller, the
frame's `min-height`, no `contain: size`/`overflow-y` on `.col-body`, and the strip's `min-height`.

## States to capture

Widths, all at height 900, rail open unless named:

| Width | Board mode |
| --- | --- |
| 1440 | narrow grid |
| 1440, rail hidden | wide grid |
| 1360 | between the named pair |
| 1280 | scroll |
| 1140 | between the named pair |
| 1000 | tabs |

Scene `?scenario=drag-board` (the long column, whose stopped cards draw the Stopped divider; if it
draws none, mark cards idle through the fixture's `window.evidence`).

| # | State | Defining element |
| --- | --- | --- |
| 1 | Page at top, seat open | page scrollbar only, heads row visible |
| 2 | Page mid long column | stuck heads under the return strip |
| 3 | Page at end | long column's last card above the 84 px foot |
| 4 | After a jump to the long column's last card | that card below its head |
| 5 | Mid-drag at the bottom edge, two frames 500 ms apart | `scrollTop` grown |
| 6 | Stopped divider and Hide idle mid-scroll | both visible |
| 7 | Widened shelf mid-scroll (grid widths) | first card in view held |
| 8 | Scrolled sideways (1360/1280/1140; 1440 with an agent column) | seat and jump strip in place |
| 9 | Seat folded; seat at the side | page scrolls the board alone |

Coverage:

- All nine states at the three named widths in en/light.
- States 1, 2 and 8 at every width above in en/uk × light/dark.
- Frames from text ranges, scrolled until each changed or stuck string is whole.

## Checks

- Only touched test files, by path, through `scripts/gate-slot.sh`, with HOME, XDG_CONFIG_HOME,
  TMPDIR and `LLV_STATE_DIR` isolated: `boardScrollers.test.ts`, `KanbanCardDrag.dom.test.tsx`
  (if `cardDrag.ts` changes), and the driver by `-t` names under `LLV_KANBAN_BROWSER_TEST=1`.
- No full suite, no `tsc`, no `bun run build` beyond what the driver needs.

## Do not touch

- The phone: no file under `src/components/mobile/`, and no rule outside `.kb`.
- Card internals: `KanbanCard.tsx` and the card section of `kanbanBoard.css` (`:400–760`). PR #53
  (task-code copy) edits `:509` there.
- Scrollers inside a card (Details editor, history list, in-card readers) stay. They now chain to
  the page.
- The seat's conversation lock; `.kb .lane` and the Stages sheet; the agent window; the Overview's
  bar; the timeline. Verify the page does not scroll sideways with the timeline shown.

## Deferred — not currently justified

- **Horizontal drag auto-scroll** at the page's left and right edges. The jump strip and the
  sideways wheel already reach every column.
- **Sticky tab strip / jump strip at the page top.** The column heads already name the columns
  while stuck.
- **A per-column anchor chosen by focus or the last reveal** (JS). The hover rule covers reading
  with a mouse. Revisit if a keyboard reader reports jumps.
- **Containing sideways chaining over the seat.** A sideways swipe over the chat now moves the
  columns once the page can scroll sideways; the browser's back swipe still works at `scrollLeft`
  0.

## Validation against the requirement

- **"remove columns' scrolls":** `.col-body` loses `overflow-y`, size containment and its
  scrollbar. The reading is a `scrollTop` that stays 0.
- **"use only orange container scroll":** `.kb-page` is the board area's one vertical scroller at
  1440/1280/1000. Sideways scrolling also moves onto it, so heads can stick and the sideways bar
  stays on screen.
- **Unchanged:** everything else the operator relies on (jumps, drag, heads, wide column, Stopped,
  Hide idle, the 84 px foot, the seat's own lock) keeps a named reading above. The phone is
  untouched.
