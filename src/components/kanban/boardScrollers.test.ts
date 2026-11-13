import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postcss from "postcss";

/* The board has one scroller, its page (docs/design/board-single-scroll-brief.md):
   the columns have none of their own, in either axis. It is promoted to
   compositor scrolling in kanbanBoard.css. Without it Chromium scrolls it on the
   main thread at a device pixel ratio under 1.5, and on a populated board every
   scroll frame waited for a repaint of the page. The stylesheet is read here, so
   dropping the promotion fails. The browser half, that the scroll really is
   compositor-driven, is the kanban browser driver's case. */
const root = postcss.parse(readFileSync(join(import.meta.dir, "kanbanBoard.css"), "utf8"));

const BOARD_SCROLLERS = [".kb .kb-page"];
/* What used to scroll on its own and now only lays out. */
const NOT_SCROLLERS = [".kb .col-body", ".kb .board.scroll", ".kb .board.reading", ".kb .board.tabs", ".kb .board:not(.scroll):not(.tabs)", ".kb .column.strip:not(.open, :focus-within, .drop-open)"];

function declarationsFor(selector: string): Map<string, string> {
  const found = new Map<string, string>();
  root.walkRules((rule) => {
    if (rule.parent?.type === "atrule") return;
    if (!rule.selectors.includes(selector)) return;
    rule.walkDecls((declaration) => { found.set(declaration.prop, declaration.value); });
  });
  return found;
}

test("every board scroller scrolls on the compositor", () => {
  for (const selector of BOARD_SCROLLERS) {
    const declared = declarationsFor(selector);
    expect({ selector, scrolls: /auto|scroll/.test(declared.get("overflow-y") ?? declared.get("overflow") ?? "") }).toEqual({ selector, scrolls: true });
    /* Both axes: the heads stick to the page only while nothing between them and it scrolls. */
    expect({ selector, sideways: /auto|scroll/.test(declared.get("overflow-x") ?? declared.get("overflow") ?? "") }).toEqual({ selector, sideways: true });
    expect({ selector, willChange: declared.get("will-change") ?? null }).toEqual({ selector, willChange: "scroll-position" });
  }
});

test("no column, and no row of columns, is a scroll container of its own", () => {
  for (const selector of NOT_SCROLLERS) {
    const declared = declarationsFor(selector);
    for (const prop of ["overflow", "overflow-x", "overflow-y"]) {
      expect({ selector, prop, value: /auto|scroll|hidden/.test(declared.get(prop) ?? "") }).toEqual({ selector, prop, value: false });
    }
    expect({ selector, willChange: declared.get("will-change") ?? null }).toEqual({ selector, willChange: null });
  }
  /* A column's list grows to its cards: no size containment, and nothing capping its height. */
  const body = declarationsFor(".kb .col-body");
  expect(body.get("contain")).toBe("layout style");
  expect(body.get("min-height")).toBeUndefined();
  expect(body.get("overscroll-behavior-y")).toBeUndefined();
  expect(body.get("flex")).toBe("1 0 auto");
  /* A column row that is wider than the page moves the page, so the board is as wide as its columns and no containment may cut it. */
  expect(declarationsFor(".kb .scroll-wrap:has(> .board:is(.scroll, .reading))").get("min-width")).toBe("min-content");
  expect(declarationsFor(".kb .scroll-wrap").get("min-width")).toBeUndefined();
  expect(declarationsFor(".kb .board:not(.scroll):not(.tabs)").get("contain")).toBe("layout paint style");
  /* The snap that carried the board's own scroller is the page's. */
  expect(declarationsFor(".kb[data-mode=\"scroll\"] .kb-page").get("scroll-snap-type")).toBe("x mandatory");
  expect(declarationsFor(".kb .board.scroll").get("scroll-snap-type")).toBeUndefined();
});

/* The head sticks to the page, so it paints its column's fill (the cards that scroll under it do not show through) and sits
   under the strip that returns the page to the seat. */
test("a column's head sticks to the page, under the return strip, on its column's fill", () => {
  const head = declarationsFor(".kb .col-head");
  expect(head.get("position")).toBe("sticky");
  expect(head.get("top")).toBe("0");
  expect(head.get("background")).toBe("var(--surface-well)");
  expect(declarationsFor(".kb .kb-page:has(> .seat-return) .col-head").get("top")).toBe("32px");
  expect(declarationsFor(".kb .column.wide > .col-head").get("background")).toBe("var(--surface-canvas)");
  /* The seat and the jump strip hold their place while the page scrolls sideways. */
  expect(declarationsFor(".kb .seat").get("position")).toBe("sticky");
  expect(declarationsFor(".kb .seat").get("left")).toMatch(/100%/);
  expect(declarationsFor(".kb .seat.side").get("position")).toBe("relative");
  expect(declarationsFor(".kb .tabs-nav.jump").get("position")).toBe("sticky");
  expect(declarationsFor(".kb .tabs-nav.jump").get("left")).toBe("0");
  expect(declarationsFor(".kb .kb-page > .seat-return").get("left")).toBe("0");
});

/* The board frame was `height: max(440px, 100cqh)` against a size container,
   and its style was re-resolved on every scroll frame of the page, which laid
   the whole board out again: about 11 ms per frame on a busy board, and the
   reason a conversation scrolled inside a card dropped frames. Nothing the
   page scrolls may be sized in container-query height units. */
test("the board frame is not sized against a size container", () => {
  const frame = declarationsFor(".kb .board-frame");
  /* A minimum, not a height: the frame grows with the longest column, and the page scrolls it. */
  expect(frame.get("min-height")).toBe("max(440px, 100%)");
  expect(frame.get("height")).toBeUndefined();
  expect(declarationsFor(".kb .kb-page").get("container-type")).toBe("inline-size");
  const css = readFileSync(join(import.meta.dir, "kanbanBoard.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  expect(css).not.toMatch(/\d(cqh|cqb)\b/);
  expect(css).not.toMatch(/container-type:\s*size\b/);
});

/* A card is a flex item of its column, and a card whose contents the browser
   skips has no content to keep it from shrinking, so it collapsed to its
   padding above the window and the cards under the pointer jumped by its
   height. The page is the one scroller now and the browser anchors it to the
   first column in view, so every other column gives up anchoring while a
   pointer is on the board and the column under it keeps it. Nothing but a width
   change or the agent window may take the page's own anchoring away. The browser
   half is the kanban driver's "holds still" case. */
test("a column's cards never shrink, the column under the pointer anchors the page, and the page gives up anchoring only for a width change and the agent window", () => {
  expect(declarationsFor(".kb .card").get("content-visibility")).toBe("auto");
  expect(declarationsFor(".kb .col-body > .card").get("flex-shrink")).toBe("0");
  const unanchored: string[] = [];
  root.walkDecls("overflow-anchor", (declaration) => {
    if (declaration.value !== "none") return;
    const rule = declaration.parent as postcss.Rule;
    unanchored.push(...rule.selectors.filter((selector) => selector.includes(".col-body") || selector.includes(".kb-page") || selector.includes(".column") || selector.includes(".board")));
  });
  expect(unanchored.sort()).toEqual([".kb .board:hover > .column:not(:hover)", ".kb[data-agent-window-open] .kb-page", ".kb[data-column-layout-active] .kb-page"]);
});

/* The seat's conversation is a panel of its own: a scroll that reaches its end
   does not carry the page on, which holds the seat and the whole board and so
   always has somewhere to go. Only the vertical axis is contained: the shorthand
   also stops the sideways wheel and trackpad that move the board, and the
   browser's back and forward swipe. A column is not a panel any more: the page
   scrolls it (docs/design/board-single-scroll-brief.md, which replaces the column
   half of docs/design/independent-panel-scroll.md). The browser half is the
   kanban driver's "independent panel scroll" case. */
test("the seat's conversation keeps its vertical scroll to itself, and a column holds none", () => {
  const SEAT_CONVERSATION = ".kb .seat [data-orchestrator-conversation] [data-log-feed-scroller]";
  expect({ overscroll: declarationsFor(SEAT_CONVERSATION).get("overscroll-behavior-y") ?? null }).toEqual({ overscroll: "contain" });
  expect(declarationsFor(".kb .col-body").get("overscroll-behavior-y") ?? null).toBeNull();
  const sideways: string[] = [];
  root.walkDecls(/^overscroll-behavior(-x|-inline)?$/, (declaration) => {
    const rule = declaration.parent as postcss.Rule;
    if (rule.selectors.some((selector) => selector.includes(".col-body") || selector.includes("data-log-feed-scroller"))) sideways.push(`${rule.selector} { ${declaration.prop} }`);
  });
  expect(sideways).toEqual([]);
});

/* The lock traps the way back up once the page has scrolled to the tasks, so
   the page keeps one strip pinned to its top, outside both panels, for the
   wheel to land on. It takes no layout, it sits above the seat and the column
   heads, and the board gives up its 32 px so the strip covers no row at the
   page's end. The browser half is the same driver case. */
test("the strip that returns the page to the seat is pinned to the page and costs the board 32 px", () => {
  const strip = declarationsFor(".kb .kb-page > .seat-return");
  expect(strip.get("position")).toBe("sticky");
  expect(strip.get("top")).toBe("0");
  expect(strip.get("height")).toBe("0");
  expect(Number(strip.get("z-index"))).toBeGreaterThan(Number(declarationsFor(".kb .seat-grip").get("z-index")));
  expect(declarationsFor(".kb .kb-page > .seat-return > button").get("height")).toBe("32px");
  /* Tab onto the strip leaves the page where it is: the button cancels the scroll padding that would make the browser scroll to reveal it. */
  expect(declarationsFor(".kb .kb-page:has(> .seat-return)").get("scroll-padding-top")).toBe("32px");
  expect(declarationsFor(".kb .kb-page > .seat-return > button").get("scroll-margin-top")).toBe("-32px");
  expect(declarationsFor(".kb .kb-page:has(> .seat-return) > .board-frame").get("min-height")).toBe("max(440px, 100% - 32px)");
  expect(declarationsFor(".kb .kb-page:has(> .seat-return) > .board-frame").get("min-height")).not.toBe(declarationsFor(".kb .board-frame").get("min-height"));
});
