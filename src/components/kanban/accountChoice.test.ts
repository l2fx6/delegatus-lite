import { describe, expect, test } from "bun:test";

import type { ConversationMigration } from "@/lib/types";

import { RUNTIME_HOST_UNAVAILABLE_CODE as SERVER_RUNTIME_HOST_UNAVAILABLE_CODE } from "@/lib/runtime/structuredControls";

import {
  RUNTIME_HOST_UNAVAILABLE_CODE,
  accountStanding,
  cancelSubject,
  withLocalPick,
  ConversationCancels,
  ConversationSwitches,
  heldCancel,
  postSwitchCancel,
  switchCancelTarget,
  parseProjectPolicy,
  postConversationSwitch,
  switchView,
  type SwitchRequest,
} from "./accountChoice";

/* Account choice on the kanban board (#1695 K6): what the board may say
   about a conversation's switch. Invented records; the routes answer from stubs. */

test("the project's accounts: a bound engine allows its accounts, an unbound one every account, an unread record decides nothing", () => {
  const policy = parseProjectPolicy({ engines: { claude: { restricted: true, allowed: [{ accountId: "default" }, { accountId: "account-c" }] }, codex: { restricted: false, allowed: [] } } });
  expect(accountStanding(policy, "claude", "account-c")).toBe("inside");
  expect(accountStanding(policy, "claude", "account-g")).toBe("outside");
  expect(accountStanding(policy, "codex", "anything")).toBe("inside");
  expect(accountStanding(parseProjectPolicy({ error: "unreadable" }), "claude", "account-g")).toBe("unknown");
  expect(accountStanding({ state: "loading" }, "claude", "account-g")).toBe("unknown");
});

test("a switch request's answer: accepted with its operation and any outside-pool record, refused with the server's words, or unknown", async () => {
  const answer = (status: number, body: unknown) => async () => new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const body = { path: "/fixture/verify-2.jsonl", conversationId: "conversation_verify-2", accountId: "account-g", model: "opus", effort: "high" };
  const sent: unknown[] = [];
  const accepted = await postConversationSwitch(body, async (input, init) => {
    sent.push([input, JSON.parse(String(init.body))]);
    return answer(202, { ok: true, operationId: "op-1", receipt: { operationId: "op-1", status: "queued" }, accountOverride: { outsidePool: true, recorded: true } })();
  });
  expect(sent).toEqual([["/api/conversation-host", { action: "reconfigure", ...body }]]);
  expect(accepted).toEqual({ kind: "accepted", operationId: "op-1", status: "queued", outsidePool: true, recorded: true });
  /* Known refusals are the ones the route gives before dispatch: a 4xx, or the 503 that says no runtime host client exists. */
  expect(await postConversationSwitch(body, answer(400, { error: "account is not available for claude" }))).toEqual({ kind: "refused", error: "account is not available for claude" });
  expect(await postConversationSwitch(body, answer(409, { error: "structured host does not support the reconfigure control" }))).toEqual({ kind: "refused", error: "structured host does not support the reconfigure control" });
  expect(await postConversationSwitch(body, answer(503, { error: "structured runtime host is unavailable", code: "runtime-host-unavailable" }))).toEqual({ kind: "refused", error: "structured runtime host is unavailable" });
  /* A 503 or any other server error that can follow dispatch is unknown, error text or not. */
  expect(await postConversationSwitch(body, answer(503, { error: "socket closed" }))).toEqual({ kind: "unknown" });
  expect(await postConversationSwitch(body, answer(500, { error: "internal" }))).toEqual({ kind: "unknown" });
  expect(await postConversationSwitch(body, async () => { throw new TypeError("Failed to fetch"); })).toEqual({ kind: "unknown" });
  expect(await postConversationSwitch(body, answer(502, undefined))).toEqual({ kind: "unknown" });
  expect(await postConversationSwitch(body, answer(200, { structured: true }))).toEqual({ kind: "unknown" });
  expect(RUNTIME_HOST_UNAVAILABLE_CODE).toBe(SERVER_RUNTIME_HOST_UNAVAILABLE_CODE);
});

const request = (over: Partial<SwitchRequest> = {}): SwitchRequest => ({ target: "account-g", phase: "accepted", operationId: "op-1", answeredStatus: "queued", ...over });
const migration = (phase: string, over: Partial<ConversationMigration> = {}): ConversationMigration => ({ intentId: "intent-1", trigger: "manual", phase, targetAccountId: "account-g", failure: null, revision: 3, ...over });

test("a switch this page asked for waits for the turn by its receipt, says switching once applying, and is done only when the conversation runs on the target", () => {
  expect(switchView({ current: "default", migration: null, request: request({ phase: "sending", operationId: null, answeredStatus: null }), receipt: null }).view).toEqual({ kind: "sending", target: "account-g" });
  expect(switchView({ current: "default", migration: null, request: request(), receipt: null })).toEqual({ view: { kind: "waiting", target: "account-g", source: "page" }, settle: null });
  expect(switchView({ current: "default", migration: null, request: request(), receipt: { status: "applying" } }).view).toEqual({ kind: "switching", target: "account-g", source: "page" });
  /* Applied is not yet the account the conversation runs on: no success is claimed. */
  expect(switchView({ current: "default", migration: null, request: request(), receipt: { status: "applied" } })).toEqual({ view: { kind: "switching", target: "account-g", source: "page" }, settle: null });
  expect(switchView({ current: "account-g", migration: null, request: request(), receipt: { status: "applied" } })).toEqual({ view: { kind: "none" }, settle: { kind: "switched", target: "account-g" } });
  expect(switchView({ current: "default", migration: null, request: request(), receipt: { status: "failed", reason: "account requires authentication" } })).toEqual({ view: { kind: "none" }, settle: { kind: "failed", target: "account-g", reason: "account requires authentication" } });
  expect(switchView({ current: "default", migration: null, request: request(), receipt: { status: "uncertain" } }).view).toEqual({ kind: "unknown", target: "account-g" });
  expect(switchView({ current: "default", migration: null, request: request({ phase: "unknown" }), receipt: null })).toEqual({ view: { kind: "unknown", target: "account-g" }, settle: null });
});

test("the migration record speaks for every page: waiting for the turn, switching, or failed with its reason", () => {
  expect(switchView({ current: "default", migration: migration("waiting-turn"), request: null, receipt: null }).view).toEqual({ kind: "waiting", target: "account-g", source: "record" });
  for (const phase of ["requested", "preparing", "successor-starting", "verifying"]) {
    expect(switchView({ current: "default", migration: migration(phase), request: null, receipt: null }).view).toEqual({ kind: "switching", target: "account-g", source: "record" });
  }
  expect(switchView({ current: "default", migration: migration("failed-recoverable", { failure: "successor did not start" }), request: request(), receipt: null })).toEqual({
    view: { kind: "failed", target: "account-g", reason: "successor did not start" },
    settle: { kind: "failed", target: "account-g", reason: "successor did not start" },
  });
  /* A hold on the account the conversation already runs on is a finished switch's leftover. */
  expect(switchView({ current: "account-g", migration: migration("waiting-turn"), request: null, receipt: null }).view).toEqual({ kind: "none" });
  expect(switchView({ current: "default", migration: migration("rolled-back"), request: null, receipt: null }).view).toEqual({ kind: "none" });
});

test("a structured switch queued behind a turn is reported for every page by the runtime session's pending reconfigure, ahead of this page's own request", () => {
  const queued = (over: Partial<{ operationId: string; accountId: string | null; status: string | null }> = {}) => ({ operationId: "op-1", accountId: "account-g", model: "opus", effort: "high", status: "queued", ...over });
  expect(switchView({ current: "default", migration: null, request: null, receipt: null, pending: queued() })).toEqual({ view: { kind: "waiting", target: "account-g", source: "runtime" }, settle: null });
  expect(switchView({ current: "default", migration: null, request: null, receipt: null, pending: queued({ status: "applying" }) }).view).toEqual({ kind: "switching", target: "account-g", source: "runtime" });
  /* A reconfigure that keeps the account, or names the one it runs on, is a pending settings change: an account choice would replace it. */
  expect(switchView({ current: "default", migration: null, request: null, receipt: null, pending: queued({ accountId: null }) })).toEqual({ view: { kind: "settings", target: null, model: "opus", effort: "high", source: "runtime" }, settle: null });
  expect(switchView({ current: "account-g", migration: null, request: null, receipt: null, pending: queued() }).view).toEqual({ kind: "settings", target: null, model: "opus", effort: "high", source: "runtime" });
  /* Its clearing is no success: without this page's request, and with the account unchanged, nothing settles. */
  expect(switchView({ current: "default", migration: null, request: null, receipt: { status: "applied" }, pending: null })).toEqual({ view: { kind: "none" }, settle: null });
  /* This page's own request is no longer the only witness, with or without a receipt of its own on this page. */
  expect(switchView({ current: "default", migration: null, request: request({ answeredStatus: null }), receipt: null, pending: queued() }).view).toEqual({ kind: "waiting", target: "account-g", source: "runtime" });
  expect(switchView({ current: "default", migration: null, request: request(), receipt: { status: "queued" }, pending: queued() }).view).toEqual({ kind: "waiting", target: "account-g", source: "runtime" });
  expect(switchView({ current: "default", migration: null, request: request({ phase: "unknown", operationId: null }), receipt: null, pending: queued() })).toEqual({ view: { kind: "waiting", target: "account-g", source: "runtime" }, settle: null });
  /* Another client's newer switch superseded this page's: the page's request settles failed, the newer one shows. */
  expect(switchView({ current: "default", migration: null, request: request({ target: "account-c" }), receipt: { status: "failed", reason: "superseded" }, pending: queued({ operationId: "op-2" }) })).toEqual({
    view: { kind: "waiting", target: "account-g", source: "runtime" },
    settle: { kind: "failed", target: "account-c", reason: "superseded" },
  });
  /* Once the migration record exists, it speaks. */
  expect(switchView({ current: "default", migration: migration("preparing"), request: null, receipt: null, pending: queued() }).view).toEqual({ kind: "switching", target: "account-g", source: "record" });
});

test("one request per conversation at a time", () => {
  const switches = new ConversationSwitches();
  expect(switches.begin("conversation_verify-2", "account-g")).toBe(true);
  expect(switches.begin("conversation_verify-2", "account-c")).toBe(false);
  switches.accept("conversation_verify-2", "op-1", "queued");
  expect(switches.get("conversation_verify-2")).toEqual(request());
  switches.lost("conversation_verify-2");
  expect(switches.get("conversation_verify-2")?.phase).toBe("unknown");
  switches.drop("conversation_verify-2");
  expect(switches.get("conversation_verify-2")).toBeNull();
});

test("a pending switch can be cancelled by the record's revision while it waits for its turn, else by its queued operation; never once applying or started", () => {
  const queued = (over: Partial<{ operationId: string; accountId: string | null; status: string | null }> = {}) => ({ operationId: "op-queued", accountId: "account-g", model: "opus", effort: "high", status: "queued", ...over });
  const base = { current: "default", migration: null, request: null, receipt: null, pending: null };
  expect(switchCancelTarget({ ...base, migration: migration("waiting-turn") })).toEqual({ action: "cancel", expectedRevision: 3 });
  expect(switchCancelTarget({ ...base, migration: migration("requested") })).toEqual({ action: "cancel", expectedRevision: 3 });
  for (const phase of ["preparing", "successor-starting", "verifying", "failed-recoverable"]) {
    expect(switchCancelTarget({ ...base, migration: migration(phase), pending: queued() })).toBeNull();
  }
  expect(switchCancelTarget({ ...base, pending: queued() })).toEqual({ action: "withdraw", operationId: "op-queued" });
  expect(switchCancelTarget({ ...base, pending: queued({ status: "applying" }) })).toBeNull();
  /* A pending settings change is no switch to cancel here. */
  expect(switchCancelTarget({ ...base, pending: queued({ accountId: null }) })).toBeNull();
  expect(switchCancelTarget({ ...base, request: request(), receipt: { status: "queued" } })).toEqual({ action: "withdraw", operationId: "op-1" });
  expect(switchCancelTarget({ ...base, request: request({ answeredStatus: null }), receipt: null })).toEqual({ action: "withdraw", operationId: "op-1" });
  expect(switchCancelTarget({ ...base, request: request(), receipt: { status: "applying" } })).toBeNull();
  expect(switchCancelTarget({ ...base, request: request({ phase: "unknown", operationId: null }) })).toBeNull();
  expect(switchCancelTarget({ ...base, request: request({ phase: "sending", operationId: null }) })).toBeNull();
});

test("a cancel's answer: done on 200, refused on a 4xx or the pre-write 503, unknown on anything else", async () => {
  const answer = (status: number, body: unknown) => async () => new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const sent: unknown[] = [];
  expect(await postSwitchCancel("conversation_a", { action: "cancel", expectedRevision: 2 }, async (input, init) => {
    sent.push([input, JSON.parse(String(init.body))]);
    return answer(200, { id: "conversation_a" })();
  })).toEqual({ kind: "cancelled" });
  expect(sent).toEqual([["/api/conversations/conversation_a/migration", { action: "cancel", expectedRevision: 2 }]]);
  expect(await postSwitchCancel("conversation_a", { action: "withdraw", operationId: "op-1" }, answer(409, { error: "claimed", code: "SWITCH_CLAIMED" }))).toEqual({ kind: "refused", code: "SWITCH_CLAIMED", error: "claimed", retryable: false });
  expect(await postSwitchCancel("conversation_a", { action: "withdraw", operationId: "op-1" }, answer(503, { error: "nothing was withdrawn", code: "RUNTIME_UNREADABLE" }))).toEqual({ kind: "refused", code: "RUNTIME_UNREADABLE", error: "nothing was withdrawn", retryable: true });
  expect(await postSwitchCancel("conversation_a", { action: "withdraw", operationId: "op-1" }, answer(503, { error: "socket closed" }))).toEqual({ kind: "unknown" });
  expect(await postSwitchCancel("conversation_a", { action: "withdraw", operationId: "op-1" }, answer(500, { error: "internal" }))).toEqual({ kind: "unknown" });
  expect(await postSwitchCancel("conversation_a", { action: "cancel", expectedRevision: 2 }, async () => { throw new TypeError("Failed to fetch"); })).toEqual({ kind: "unknown" });
  const cancels = new ConversationCancels();
  const waiting = { intentId: "intent-1", phase: "waiting-turn", targetAccountId: "account-g", revision: 2 } as ConversationMigration;
  const subject = cancelSubject({ action: "cancel", expectedRevision: 2 }, waiting)!;
  expect(cancels.begin("conversation_a", "account-g", subject)).toBe(true);
  expect(cancels.begin("conversation_a", "account-g", subject)).toBe(false);
  cancels.lost("conversation_a");
  expect(cancels.get("conversation_a")).toEqual({ target: "account-g", subject, phase: "unknown" });
  /* The unanswered cancel holds its own switch, and no other: the same revision under another intent is another switch. */
  expect(heldCancel(cancels.get("conversation_a"), subject)).toMatchObject({ phase: "unknown" });
  const later = cancelSubject({ action: "cancel", expectedRevision: 2 }, { ...waiting, intentId: "intent-2" });
  expect(heldCancel(cancels.get("conversation_a"), later)).toBeNull();
  expect(heldCancel(cancels.get("conversation_a"), null)).toBeNull();
  expect(cancels.begin("conversation_a", "account-g", later!)).toBe(true);
  expect(cancels.begin("conversation_a", "account-g", subject)).toBe(false);
  expect(cancelSubject({ action: "withdraw", operationId: "op-1" }, null)).toBe("operation:op-1");
});

describe("withLocalPick (#1846)", () => {
  const waitingRecord = { kind: "waiting", target: "c", source: "record" } as const;
  test("a pick shows as waiting for the next message before any answer, and the running account reads as no switch", () => {
    expect(withLocalPick({ kind: "none" }, "a", "b")).toEqual({ kind: "waiting", target: "b", source: "pick" });
    expect(withLocalPick({ kind: "sending", target: "b" }, "a", "b")).toEqual({ kind: "waiting", target: "b", source: "pick" });
    expect(withLocalPick({ kind: "waiting", target: "b", source: "runtime" }, "a", "a")).toEqual({ kind: "none" });
    expect(withLocalPick({ kind: "waiting", target: "b", source: "runtime" }, "a", "c")).toEqual({ kind: "waiting", target: "c", source: "pick" });
  });
  test("what a message already engaged, and a view that already names the pick, stay as they are", () => {
    expect(withLocalPick(waitingRecord, "a", "b")).toBe(waitingRecord);
    const switching = { kind: "switching", target: "c", source: "runtime" } as const;
    expect(withLocalPick(switching, "a", "a")).toBe(switching);
    const unknown = { kind: "unknown", target: "b" } as const;
    expect(withLocalPick(unknown, "a", "b")).toBe(unknown);
    expect(withLocalPick(unknown, "a", null)).toBe(unknown);
  });
});
