import { describe, expect, test } from "bun:test";

import { boardMessage, boardSection, boardTitle, type BoardMessageTask } from "./boardMessage";

const row = (id: string, overrides: Partial<BoardMessageTask> = {}): BoardMessageTask =>
  ({ id, key: `DLG-${id}`, title: `Task ${id}`, status: "inbox", ...overrides });

/** What Telegram shows for an HTML message: tags dropped, entities decoded. */
const shown = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

describe("state mapping", () => {
  test("blocked and operator-waiting tasks wait; assigned is in progress; inbox stays; done is left out", () => {
    expect(boardSection({ status: "blocked" })).toBe("waiting");
    expect(boardSection({ status: "assigned", waiting: true })).toBe("waiting");
    expect(boardSection({ status: "inbox", waiting: true })).toBe("waiting");
    expect(boardSection({ status: "assigned" })).toBe("progress");
    expect(boardSection({ status: "inbox" })).toBe("inbox");
    expect(boardSection({ status: "done", waiting: true })).toBeNull();
  });
});

describe("the message", () => {
  const tasks = [
    row("3", { status: "assigned", progress: 80 }),
    row("1"),
    row("7", { status: "blocked", progress: 40 }),
    row("5", { status: "assigned" }),
    row("2", { status: "assigned", progress: 0, waiting: true }),
    row("4", { status: "assigned", progress: 0, priority: "high" }),
    row("9", { status: "done" }),
  ];

  test("groups by state with headers and counts, keys first, percent only on in-progress lines (en)", () => {
    expect(boardMessage(tasks, "Delegatus-own", "en", { html: true })).toBe([
      "<b>Delegatus-own</b> · open tasks: 6",
      "",
      "<b>Inbox · 1</b>",
      "<code>DLG-1</code> Task 1",
      "",
      "<b>In Progress · 3</b>",
      "<code>DLG-4</code> Task 4 (0%)",
      "<code>DLG-3</code> Task 3 (80%)",
      "<code>DLG-5</code> Task 5",
      "",
      "<b>Waiting · 2</b>",
      "<code>DLG-2</code> Task 2",
      "<code>DLG-7</code> Task 7",
    ].join("\n"));
  });

  test("uk headers, an empty section reads none, plain text carries the same layout", () => {
    expect(boardMessage([row("1", { status: "assigned", progress: 55 })], "Delegatus-own", "uk", { html: false })).toBe([
      "Delegatus-own · відкриті задачі: 1",
      "",
      "Вхідні · 0",
      "немає",
      "",
      "У роботі · 1",
      "DLG-1 Task 1 (55%)",
      "",
      "Очікують · 0",
      "немає",
    ].join("\n"));
    expect(boardMessage([row("1")], "Delegatus-own", "en", { html: false })).toContain("In Progress · 0\nnone");
  });

  test("no open task gives no message", () => {
    expect(boardMessage([row("9", { status: "done" })], "Delegatus-own", "en", { html: true })).toBeNull();
    expect(boardMessage([], "Delegatus-own", "uk", { html: false })).toBeNull();
  });

  test("a keyless task shows its title alone", () => {
    expect(boardMessage([{ id: "x", title: "Old task", status: "inbox" }], "P", "en", { html: true })).toContain("\nOld task");
  });

  test("titles stop at a literal \\n, clip to 80 characters, and markup is escaped", () => {
    const html = boardMessage([
      row("1", { title: "Lightweight orchestrator wakes\\nEnrich the wake" }),
      row("2", { title: "x".repeat(200) }),
      row("3", { title: "Use <b> & </b> tags" }),
    ], "A<B> & C", "en", { html: true })!;
    expect(html).toContain("<code>DLG-1</code> Lightweight orchestrator wakes\n");
    expect(html).toContain(`<code>DLG-2</code> ${"x".repeat(79)}…\n`);
    expect(html).toContain("<code>DLG-3</code> Use &lt;b&gt; &amp; &lt;/b&gt; tags");
    expect(html).toStartWith("<b>A&lt;B&gt; &amp; C</b>");
    expect(boardTitle("\\nonly after")).toBe("");
    expect(boardTitle("First\nsecond")).toBe("First");
    expect(boardTitle("First\u2028second")).toBe("First");
    expect(boardTitle("x".repeat(80))).toBe("x".repeat(80));
  });

  test("60 tasks fit under 3800 shown characters, each cut section ending with +N more", () => {
    const many = Array.from({ length: 60 }, (_, n) => row(String(n + 1), {
      title: `A long task title number ${n + 1} `.padEnd(120, "z"),
      status: n % 3 === 0 ? "inbox" : n % 3 === 1 ? "assigned" : "blocked", progress: 50,
    }));
    for (const locale of ["en", "uk"] as const) {
      const html = boardMessage(many, "Delegatus-own", locale, { html: true })!;
      expect(shown(html).length).toBeLessThanOrEqual(3800);
      const cuts = [...html.matchAll(/^\+(\d+) (more|ще)$/gm)].map(match => Number(match[1]));
      expect(cuts).toHaveLength(3);
      const lines = html.split("\n").filter(line => line.startsWith("<code>DLG-")).length;
      expect(lines + cuts.reduce((sum, n) => sum + n, 0)).toBe(60);
      // The cap fell no further than it had to: one more line per section would not fit.
      expect(lines / 3).toBeLessThan(15);
      expect(html).toContain(locale === "en" ? "open tasks: 60" : "відкриті задачі: 60");
    }
  });

  test("a narrower connector lowers the cap until the plain text fits", () => {
    const many = Array.from({ length: 60 }, (_, n) => row(String(n + 1), { title: "y".repeat(100) }));
    const text = boardMessage(many, "Delegatus-own", "en", { html: false, limit: 1000 })!;
    expect(text.length).toBeLessThanOrEqual(1000);
    const lines = text.split("\n").filter(line => line.startsWith("DLG-")).length;
    expect(text).toContain(`+${60 - lines} more`);
    expect(lines).toBeGreaterThan(0);
  });

  test("oversized project names and budgets smaller than the headers stay bounded", () => {
    for (const locale of ["en", "uk"] as const) for (const html of [false, true]) {
      const many = Array.from({ length: 60 }, (_, n) => row(String(n + 1)));
      const message = boardMessage(many, "<".repeat(5000), locale, { html })!;
      expect(shown(message).length).toBeLessThanOrEqual(3800);
      const tiny = boardMessage(many, "Delegatus-own", locale, { html, limit: 10 })!;
      expect(shown(tiny).length).toBeLessThanOrEqual(10);
      expect(boardMessage(many, "Delegatus-own", locale, { html, limit: 0 })).toBe("");
    }
  });
});
