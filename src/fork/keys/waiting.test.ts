import { expect, test } from "bun:test";

import { advanceAttentionCycle } from "@/components/attention";
import type { MobileAttentionEntry } from "@/components/attention/attentionQueue";
import { attentionEntryProject } from "@/components/attention/attentionQueue";
import { OVERVIEW } from "@/components/projectModel";
import type { PrototypeReviewNotice } from "@/lib/prototypeReview/types";

import { advanceWaiting, oldestDecision, waitingOrder } from "./waiting";

const RAIL = ["A", "B", "C"];

function proto(id: string, project: string, createdAt: string, over: Partial<PrototypeReviewNotice> = {}): MobileAttentionEntry {
  const notice = { id: `prototype:${id}`, project, taskId: null, reviewId: id, title: id, createdAt, target: { kind: "seat-decision", project, reviewId: id }, ...over } as PrototypeReviewNotice;
  return { kind: "prototype", id: notice.id, notice };
}
function talk(id: string, project: string, since: number): MobileAttentionEntry {
  return { kind: "conversation", id, item: { id, project, since } } as unknown as MobileAttentionEntry;
}
const ids = (entries: readonly MobileAttentionEntry[]) => entries.map((entry) => entry.id);

const QUEUE = [
  proto("c1", "C", "2026-01-03T00:00:00Z"),
  proto("a2", "A", "2026-01-02T00:00:00Z"),
  proto("b1", "B", "2026-01-01T00:00:00Z"),
  proto("a1", "A", "2026-01-01T00:00:00Z"),
];

test("the current project leads, the rest follow in the rail's order, oldest first inside a project", () => {
  expect(ids(waitingOrder(QUEUE, "B", RAIL))).toEqual(["prototype:b1", "prototype:c1", "prototype:a1", "prototype:a2"]);
  expect(ids(waitingOrder(QUEUE, "A", RAIL))).toEqual(["prototype:a1", "prototype:a2", "prototype:b1", "prototype:c1"]);
});

test("the overview reads in the panel's order, the rail's", () => {
  expect(ids(waitingOrder(QUEUE, OVERVIEW, RAIL))).toEqual(["prototype:a1", "prototype:a2", "prototype:b1", "prototype:c1"]);
});

test("a project the rail does not list comes last and is not turned", () => {
  const queue = [...QUEUE, proto("z1", "Z", "2026-01-01T00:00:00Z")];
  expect(ids(waitingOrder(queue, OVERVIEW, RAIL)).at(-1)).toBe("prototype:z1");
  expect(ids(waitingOrder(queue, "Z", RAIL))).toEqual(ids(waitingOrder(queue, OVERVIEW, RAIL)));
});

test("a current project with nothing waiting starts at the next one after it", () => {
  const queue = QUEUE.filter((entry) => attentionEntryProject(entry) !== "B");
  expect(ids(waitingOrder(queue, "B", RAIL))).toEqual(["prototype:c1", "prototype:a1", "prototype:a2"]);
  expect(ids(waitingOrder(queue, "C", RAIL))).toEqual(["prototype:c1", "prototype:a1", "prototype:a2"]);
});

test("conversations and decisions of one project are one list by wait", () => {
  const queue = [proto("p", "A", "2026-01-05T00:00:00Z"), talk("t", "A", Date.parse("2026-01-04T00:00:00Z") / 1000)];
  expect(ids(waitingOrder(queue, "A", RAIL))).toEqual(["t", "prototype:p"]);
});

test("an empty queue gives nothing", () => {
  expect(waitingOrder([], "A", RAIL)).toEqual([]);
  expect(waitingOrder([], OVERVIEW, RAIL)).toEqual([]);
});

test("walking with a project switch visits every item once a cycle, forwards and backwards, from the middle project", () => {
  for (const dir of [1, -1] as const) {
    const pointer = { current: null as string | null };
    let project = "B";
    const seen: string[] = [];
    for (let step = 0; step < QUEUE.length; step++) {
      const next = advanceAttentionCycle(pointer, waitingOrder(QUEUE, project, RAIL), dir)!;
      seen.push(next.id);
      project = attentionEntryProject(next);
    }
    expect([...seen].sort()).toEqual(ids(QUEUE).sort());
    const after = advanceAttentionCycle(pointer, waitingOrder(QUEUE, project, RAIL), dir)!;
    expect(after.id).toBe(seen[0]!);
  }
});

test("after a walk crossed into B, a hand-made switch to C starts at C's first item, not back in B", () => {
  const queue = [
    proto("a1", "A", "2026-01-01T00:00:00Z"),
    proto("b1", "B", "2026-01-01T00:00:00Z"),
    proto("b2", "B", "2026-01-02T00:00:00Z"),
    proto("c1", "C", "2026-01-01T00:00:00Z"),
  ];
  const pointer = { current: null as string | null };
  expect(advanceWaiting(pointer, queue, "A", RAIL, 1)!.id).toBe("prototype:a1");
  expect(advanceWaiting(pointer, queue, "A", RAIL, 1)!.id).toBe("prototype:b1");
  expect(advanceWaiting(pointer, queue, "C", RAIL, 1)!.id).toBe("prototype:c1");
  const back = { current: "prototype:b1" as string | null };
  expect(advanceWaiting(back, queue, "C", RAIL, -1)!.id).toBe("prototype:b2");
});

test("a walk by N alone still continues across projects, and the overview never drops the pointer", () => {
  const pointer = { current: null as string | null };
  let project = "A";
  const seen: string[] = [];
  for (let step = 0; step < QUEUE.length; step++) {
    const next = advanceWaiting(pointer, QUEUE, project, RAIL, 1)!;
    seen.push(next.id);
    project = attentionEntryProject(next);
  }
  expect([...seen].sort()).toEqual(ids(QUEUE).sort());
  const overview = { current: "prototype:b1" as string | null };
  expect(advanceWaiting(overview, QUEUE, OVERVIEW, RAIL, 1)!.id).toBe("prototype:c1");
});

test("one item is served in both directions", () => {
  const one = [proto("only", "B", "2026-01-01T00:00:00Z")];
  for (const dir of [1, -1] as const) {
    const pointer = { current: null as string | null };
    expect(advanceAttentionCycle(pointer, waitingOrder(one, "A", RAIL), dir)!.id).toBe("prototype:only");
    expect(advanceAttentionCycle(pointer, waitingOrder(one, "B", RAIL), dir)!.id).toBe("prototype:only");
  }
});

test("the oldest decision of a project is its own, the oldest anywhere on the overview", () => {
  const queue = [
    proto("a-new", "A", "2026-02-01T00:00:00Z"),
    proto("a-old", "A", "2026-01-10T00:00:00Z"),
    proto("b-oldest", "B", "2026-01-01T00:00:00Z"),
  ];
  expect(oldestDecision(queue, "A")?.reviewId).toBe("a-old");
  expect(oldestDecision(queue, "B")?.reviewId).toBe("b-oldest");
  expect(oldestDecision(queue, OVERVIEW)?.reviewId).toBe("b-oldest");
  expect(oldestDecision(queue, "C")).toBeNull();
});

test("an undelivered round, a conversation and a lane are not decisions to open", () => {
  const queue = [
    proto("failed", "A", "2025-01-01T00:00:00Z", { undelivered: true }),
    talk("t", "A", 1),
    { kind: "pipeline", id: "lane", row: { pipeline: { project: "A", id: "lane" } } } as unknown as MobileAttentionEntry,
  ];
  expect(oldestDecision(queue, "A")).toBeNull();
  expect(oldestDecision(queue, OVERVIEW)).toBeNull();
  expect(oldestDecision([], OVERVIEW)).toBeNull();
});

test("an equal age keeps the queue's order, and an unreadable date comes last", () => {
  const queue = [
    proto("bad", "A", "not a date"),
    proto("first", "A", "2026-01-01T00:00:00Z"),
    proto("second", "A", "2026-01-01T00:00:00Z"),
  ];
  expect(oldestDecision(queue, "A")?.reviewId).toBe("first");
  expect(oldestDecision([queue[0]!], "A")?.reviewId).toBe("bad");
});
