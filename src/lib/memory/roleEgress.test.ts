import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* A stored lesson stays on this machine: the linked board's wire, the bridge
   and issue reports, and the publication privacy gate all withhold or refuse
   its text, while the lesson's own record is untouched. The state directory
   and the scratch repository are private to this file. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-role-memory-egress-"));
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
afterAll(async () => {
  await (await import("@/lib/links/taskPageWorker")).shutdownTaskPageWorker();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { leaveLessons, lessonPublicationEnv, projectView, recordLessonRequest, revertRule, storedLessonTexts, withoutStoredLessons, WITHHELD_LESSON: WITHHELD_LESSON_TEXT } = await import("./roleStore");
const { outboundTask } = await import("@/lib/links/taskFeed");
const { renderReport, renderPlain } = await import("@/lib/bridge/reportRender");
const { scrubIssueReport } = await import("@/lib/issueReports/scrub");
const { EMPTY_DENY_LIST } = await import("@/lib/bridge/publicSafe");
type BoardTask = import("@/lib/tasks/types").BoardTask;

const PROJECT = "egress-trial";
const RULE = "When a change adds a branch for empty or missing input, write the test for that branch in the same commit.";
const WHY = "Review failed on an untested empty-input path in the parser.";
/* What an agent might write: the rule quoted with its own case, spacing and punctuation. */
const QUOTED = `Done. Applied ${RULE.toUpperCase().replace(", ", " -- ")}`;

recordLessonRequest({ pipelineId: "p-egress", stageId: "fix", attempt: 1, project: PROJECT, roleId: "builder", conversationId: "conversation_egress", at: "2026-10-07T12:00:00.000Z" });
const [left] = leaveLessons({ request: { pipelineId: "p-egress", stageId: "fix", attempt: 1 },
  source: { project: PROJECT, pipelineId: "p-egress", stageId: "fix", attempt: 1, roleId: "builder", fixRound: true, conversationId: "conversation_egress" },
  lessons: [{ scope: "role", rule: RULE, why: WHY }], none: null }).left;

test("outgoing text withholds a quoted lesson and its why; the lesson's record keeps them", () => {
  expect(storedLessonTexts()).toEqual([RULE, WHY]);
  const out = withoutStoredLessons(`${QUOTED}\nWhy: ${WHY.toLowerCase()}`);
  expect(out).toBe("Done. Applied [learned rule].\nWhy: [learned rule].");
  expect(withoutStoredLessons("Nothing learned here.")).toBe("Nothing learned here.");
  expect(projectView(PROJECT).scopes.find((scope) => scope.roleId === "builder")!.active).toEqual([expect.objectContaining({ id: left!.id, rule: RULE, why: WHY })]);
});

test("a task leaves for a linked board without the lesson its text or details quote", () => {
  const task = { id: "task-1", project: PROJECT, text: QUOTED, details: `Notes: ${RULE}`, status: "inbox" } as unknown as BoardTask;
  const outbound = outboundTask(task);
  expect(outbound.text).toBe("Done. Applied [learned rule].");
  expect(outbound.details).toBe("Notes: [learned rule].");
  expect(task.text).toBe(QUOTED);
  const plain = { ...task, text: "Fix the parser", details: undefined } as unknown as BoardTask;
  expect(outboundTask(plain)).toBe(plain);
});

test("bridge and issue reports drop a quoted lesson as private text", () => {
  const deny = { ...EMPTY_DENY_LIST, lessons: storedLessonTexts() };
  const { cut, warnings, dropped } = renderReport({ class: "status", name: "Delegatus", at: new Date("2026-10-07T12:00:00Z"), locale: "en", timeZone: "Europe/Kyiv",
    summary: QUOTED, sections: { inProgress: ["the parser fix", `follow ${RULE}`] }, deny });
  const plain = renderPlain(cut);
  expect(plain).not.toContain("WRITE THE TEST");
  expect(plain.toLowerCase()).not.toContain("write the test for that branch");
  expect(plain).toContain("the parser fix");
  expect(dropped.lesson).toBe(2);
  expect(warnings.join(" ")).toContain("a learned rule");
  expect(scrubIssueReport({ title: "Parser bug", body: `Repro: ${QUOTED}` }, deny).map((finding) => finding.class)).toContain("lesson");
});

// The publication gate script is not part of the lite build; the known-values
// file it read is still what an agent's own tooling receives.
test("a stored lesson is published to the private known-values file", () => {
  const env = lessonPublicationEnv();
  const file = env.LLV_PRIVACY_KNOWN_VALUES_FILE!;
  expect(file.startsWith(path.join(process.env.LLV_STATE_DIR!, "role-memory") + path.sep)).toBe(true);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(file, "utf8")).toBe(`${RULE}\n${WHY}\n`);
});

const { parseLessons } = await import("./roleStage");
test("rewritten and reverted text is withheld at every existing egress and in publication known values", () => {
  const before = "Before replaying a durable write, prove the operation still owns its acknowledgement.";
  const after = "Before replaying durable writes, prove both operation and current owner match their acknowledgement.";
  const why = "A receipt from an earlier owner reached the replay path.";
  const source = { project: "version-egress", pipelineId: "version-egress", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_version_egress" };
  recordLessonRequest({ ...source, at: "2026-10-11T00:00:00.000Z" });
  const first = leaveLessons({ request: source, source, lessons: [{ scope: "role", rule: before, why }], none: null }).left[0]!;
  const next = { ...source, attempt: 2 };
  recordLessonRequest({ ...next, at: "2026-10-11T00:01:00.000Z" });
  const rewritten = leaveLessons({ request: next, source: next, lessons: [], none: null, rewrite: { id: first.id, rule: after, why } });
  revertRule(rewritten.left[0]!.version!);
  const deny = { ...EMPTY_DENY_LIST, lessons: storedLessonTexts() };
  for (const text of [before, after]) {
    expect(withoutStoredLessons(text)).not.toContain(text);
    expect(outboundTask({ id: "task-version", project: PROJECT, text, status: "inbox" } as unknown as BoardTask).text).not.toContain(text);
    expect(scrubIssueReport({ title: "Receipt replay", body: text }, deny).map(finding => finding.class)).toContain("lesson");
    const report = renderReport({ class: "status", name: "Delegatus", at: new Date(), locale: "en", timeZone: "Europe/Kyiv", summary: text, sections: {}, deny });
    expect(renderPlain(report.cut)).not.toContain(text);
    expect(fs.readFileSync(lessonPublicationEnv().LLV_PRIVACY_KNOWN_VALUES_FILE!, "utf8")).toContain(text);
  }
});
const { encodeTask } = await import("@/lib/links/taskWire");
const { prototypeReviewReplica } = await import("@/lib/prototypeReview/model");
const { AgentFeed, agentPart, dropAgents } = await import("@/lib/links/agentFeed");
const { sharedLinkState } = await import("@/lib/links/runtimeState");
const { withAgentConfigSandbox } = await import("@/lib/runtime/agentConfigSandbox");
type FileEntry = import("@/lib/types").FileEntry;
type PrototypeReviewRound = import("@/lib/prototypeReview/types").PrototypeReviewRound;
type AgentRow = import("@/lib/links/agentFeed").AgentRow;

/* Invented ids in the wire's own shapes, assembled at run time. */
const uuid = (digit: string) => [digit.repeat(8), digit.repeat(4), `4${digit.repeat(3)}`, `8${digit.repeat(3)}`, digit.repeat(12)].join("-");
const WIRE_PROJECT = `repo-${"e".repeat(32)}`;
const SELF = { id: uuid("a"), prefix: "aaaaaaaa" };
let attempts = 1;
function store(lessons: { scope: "role" | "project" | "machine"; rule: string; why: string }[]) {
  return lessons.flatMap(lesson => {
    attempts += 1;
    const request = { pipelineId: "p-egress", stageId: "fix", attempt: attempts };
    recordLessonRequest({ ...request, project: PROJECT, roleId: "builder", conversationId: `conversation_egress_${attempts}`, at: "2026-10-07T12:00:00.000Z" });
    return leaveLessons({ request, source: { ...request, project: PROJECT, roleId: "builder", fixRound: true, conversationId: `conversation_egress_${attempts}` }, lessons: [lesson], none: null }).left;
  });
}

test("every text of a task the linked board receives withholds a stored lesson: prototype titles, variants and decisions, original and replica", () => {
  const at = "2026-10-07T12:00:00.000Z";
  const round: PrototypeReviewRound = {
    id: `pr_${"b".repeat(32)}`, taskId: uuid("b"), project: WIRE_PROJECT, title: `Variants for: ${RULE}`, createdAt: at,
    source: { conversationId: null }, publicationKey: "private-key", inputDigest: "private-digest",
    variants: [{ number: 1, name: "Compact", description: `Shows ${RULE.toLowerCase()}`, frames: [{ caption: `Caption: ${WHY}`, image: { id: "c".repeat(64), mime: "image/png", bytes: 8 } }], videos: [] }],
    decision: { chosen: [1], comment: `Agreed. ${RULE}`, at, delivery: { state: "sent", clientMessageId: "m-1", conversationId: null, text: RULE } },
  };
  const original = { id: uuid("b"), project: WIRE_PROJECT, text: "Prototype the rules window", status: "inbox", placement: "unplaced", assignments: [],
    createdAt: at, updatedAt: at, prototypeReviews: [round] } as unknown as BoardTask;
  const replica = { id: uuid("c"), project: WIRE_PROJECT, text: "From a peer", status: "inbox", placement: "unplaced", assignments: [],
    createdAt: at, updatedAt: at, prototypeReviewReplica: { ...prototypeReviewReplica(original)!, rounds: prototypeReviewReplica(original)!.rounds.map((entry) => ({ ...entry, taskId: uuid("c") })) } } as unknown as BoardTask;
  const quotes = (value: unknown) => /write the test for that branch|untested empty-input path/i.test(JSON.stringify(value));
  for (const task of [original, replica]) {
    expect(quotes(encodeTask(task, SELF).row)).toBe(true);
    const { row } = encodeTask(outboundTask(task), SELF);
    expect("withheld" in row).toBe(false);
    expect(quotes(row)).toBe(false);
    expect(JSON.stringify(row)).toContain(WITHHELD_LESSON_TEXT);
  }
  /* The local records keep every text. */
  expect(original.prototypeReviews![0]!.title).toBe(`Variants for: ${RULE}`);
});

test("an agent's title on the linked board withholds a lesson its task's first line quotes, before the line is cut", async () => {
  const at = Date.parse("2026-10-14T00:00:00Z");
  const task = { id: uuid("d"), project: WIRE_PROJECT, text: `Follow this before every push: ${RULE} That holds in every lane of the project.\nDetails`, chosen: true, status: "assigned",
    placement: "unplaced", assignments: [{ conversationId: "conversation_feed" }], createdAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString() } as unknown as BoardTask;
  const file = { conversationId: "conversation_feed", project: WIRE_PROJECT, path: "/sandbox/feed.jsonl", title: "", engine: "claude", model: "claude-opus-5",
    proc: "running", activity: "live", mtime: Math.floor(at / 1000), lastAgentWorkAt: at, pendingQuestion: null, waitingInput: null } as unknown as FileEntry;
  const id = "role-memory";
  const feed = new AgentFeed(id, () => [file], () => [task] as never, () => []);
  sharedLinkState("agentFeed.feeds", () => new Map<string, InstanceType<typeof AgentFeed>>()).set(id, feed);
  try {
    const page = await agentPart(id, null, new Set([WIRE_PROJECT]));
    const row = (page.rows as AgentRow[]).find((entry) => entry.task === task.id)!;
    expect(row.t).toStartWith("Follow this before every push: [learned rule]");
    expect(JSON.stringify(page).toLowerCase()).not.toContain("write the test");
  } finally { dropAgents(id); }
});

test("short reasons and symbol-heavy rules are refused at leave_lesson; one stored before that is still withheld on every path", () => {
  const SHORT_RULE = "Guard each concurrent write to the shared store with the lock.";
  const SYMBOLS = "Use `a<b` && `c>d` || `e==f` -> `g!=h`;";
  const why = "Two writers raced on the shared store and one write was lost.";
  expect(() => parseLessons({ lesson: { scope: "role", rule: SHORT_RULE, why: "Writes raced." } }, "builder")).toThrow(/letters or digits/);
  expect(() => parseLessons({ lesson: { scope: "role", rule: SYMBOLS, why } }, "builder")).toThrow(/letters or digits/);
  expect(parseLessons({ lesson: { scope: "role", rule: SHORT_RULE, why } }, "builder").lessons).toHaveLength(1);

  /* Records kept from before the minimum. */
  store([{ scope: "role", rule: SHORT_RULE, why: "Writes raced." }, { scope: "project", rule: SYMBOLS, why }]);
  expect(storedLessonTexts()).toEqual(expect.arrayContaining(["Writes raced.", SYMBOLS]));
  expect(withoutStoredLessons("Why: Writes raced.")).toBe(`Why: ${WITHHELD_LESSON_TEXT}.`);
  expect(withoutStoredLessons(`Applied ${SYMBOLS}`)).toBe(`Applied ${WITHHELD_LESSON_TEXT}`);
  const task = { id: "task-2", project: PROJECT, text: "Fix the store", details: `Why: writes  raced.\nRule: ${SYMBOLS}`, status: "inbox" } as unknown as BoardTask;
  expect(outboundTask(task).details).toBe(`Why: ${WITHHELD_LESSON_TEXT}.\nRule: ${WITHHELD_LESSON_TEXT}`);
  const deny = { ...EMPTY_DENY_LIST, lessons: storedLessonTexts() };
  const { dropped } = renderReport({ class: "status", name: "Delegatus", at: new Date("2026-10-07T12:00:00Z"), locale: "en", timeZone: "Europe/Kyiv",
    summary: "Store fixed.", sections: { inProgress: ["Why: Writes raced.", `Rule ${SYMBOLS}`, "the parser fix"] }, deny });
  expect(dropped.lesson).toBe(2);

  expect(lessonPublicationEnv().LLV_PRIVACY_KNOWN_VALUES_FILE).toBeTruthy();
}, 60_000);

test("an agent's launch environment names the private known-values file", () => {
  /* The environment a structured host hands the agent at launch. */
  const launched = withAgentConfigSandbox({} as NodeJS.ProcessEnv, process.env);
  expect(launched.LLV_PRIVACY_KNOWN_VALUES_FILE).toBe(path.join(process.env.LLV_STATE_DIR!, "role-memory", "known-values.txt"));
});
