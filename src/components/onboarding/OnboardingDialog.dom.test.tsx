import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

/*
 * #1876: the setup guide closes on Escape whatever holds focus. The capture
 * found a guide that ignored Escape once focus had left its panel, because the
 * key was only heard on the panel itself; it is now heard on the window for as
 * long as the dialog is open, Tab stays inside the panel, and focus returns to
 * whatever held it before the guide opened.
 */

const dom = new Window({ url: "http://localhost/" });
const matchMediaStub = (query: string) => ({
  matches: false,
  media: String(query),
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent() { return false; },
});
(dom as unknown as { matchMedia: typeof matchMediaStub }).matchMedia = matchMediaStub;
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  MouseEvent: dom.MouseEvent,
  sessionStorage: dom.sessionStorage,
  CustomEvent: dom.CustomEvent,
  localStorage: dom.localStorage,
  matchMedia: matchMediaStub,
  fetch: (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null });
    if (url.includes("/api/telegram/bot")) return json({ bot: botStatus });
    if (url.includes("/api/projects/settings")) {
      if (init?.method === "PUT") {
        const written = (JSON.parse(String(init.body)) as { reportTelegram: { chat: string; name: string } | null }).reportTelegram;
        return json({ ok: true, reportTelegram: written ?? { chat: null }, reportDestination: written ? { ...written, source: "chosen" } : null, reportNameSuggestion: nameSuggestion, postableChats: 1 });
      }
      return json({ ok: true, reportNameSuggestion: nameSuggestion, ...reportSettings });
    }
    /* The route answers every kept write with the marker it wrote. */
    if (url.includes("/api/onboarding")) {
      if (init?.method !== "PUT") return onboardingRead();
      if (onboardingRefusal) return json({ error: onboardingRefusal }, 500);
      return json({ marker: { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, steps: {}, lastHealth: null, walk: null } });
    }
    if (url.includes("/api/external-relay")) return json(relayBody);
    if (url.includes("/api/roles")) return json(rolesBody);
    if (url.includes("/api/transcribe/backend")) return json({ backend: "local", lockedByEnv: false, options: [] });
    if (url.includes("/api/access")) return json({ tailnetUrl: null, phone: { state: "missing", dnsName: null, viewerPort: 8898, servingPort: null, persisted: false }, phoneError: null });
    if (url.includes("/api/orchestrator/seat")) return Promise.resolve(new Response("{}", { status: 404 }));
    if (url.includes("/api/accounts/copilot")) return json({ cli: { present: false, reason: null }, active: "", accounts: [] });
    if (url.endsWith("/api/accounts") || url.includes("/api/accounts?")) return json(accountsBody);
    return json({ claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } });
  },
});

/* What `GET /api/onboarding` answers; the host's marker cases set it. */
let onboardingRead: () => Promise<Response> = () => json({ marker: null });

/* What `/api/external-relay` answers; the relay step's cases set it. */
let relayBody: unknown = { relays: [], pending: [], status: [] };

/* What `/api/roles` answers; the agent mapping's case sets it. */
let rolesBody: unknown = { schemaVersion: 2, roles: [] };

/* Every request the guide made, and what the bot panel's status read answers:
   the Telegram step's cases set it (docs/design/orchestrator-reports.md §5.6). */
const requests: { url: string; method: string; body: Record<string, unknown> | null }[] = [];
let nameSuggestion: string | null = "Widgets";
/* What the settings route answers about the destination: never chosen, and
   no chat the bot may post in, unless a case says otherwise. */
let reportSettings: Record<string, unknown> = { reportTelegram: null, reportDestination: null, postableChats: 0 };
let botStatus: unknown = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };

/* What `/api/accounts` answers; the orchestrator step's cases set it. */
const signedIn = (id: string, label: string) => ({ id, label, kind: "legacy", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, auth: { state: "authenticated" } });
let accountsBody: unknown = { claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } };

const { OnboardingDialog } = await import("./OnboardingDialog");
/* The engine stores read `/api/accounts` once per process; each case that
   answers it differently starts them afresh. */
const { resetEngineAccountsStoresForTests } = await import("@/hooks/useEngineAccounts");
/* When set, the onboarding route refuses every write with this error. */
let onboardingRefusal: string | null = null;
function answerAccounts(body: unknown): void {
  accountsBody = body;
  resetEngineAccountsStoresForTests();
}

afterAll(() => { void dom.happyDOM.close(); });

test("shipped xhigh rows keep cost hints without a downgrade nudge, while custom heavier rows can reset", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { ROLE_VARIANT_DEFAULTS } = await import("@/lib/roles/paramConfig");
  const roles = mergeRoleDefinitions({}).map((role) => ({
    ...role, promptPreview: role.promptScaffold,
    shipped: { config: role.config, variants: ROLE_VARIANT_DEFAULTS[role.id as keyof typeof ROLE_VARIANT_DEFAULTS] },
  }));
  rolesBody = { roles };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row='reviewer']")));
    flushSync(() => (host.querySelector("[data-mapping-group=rare] > button") as HTMLElement).click());
    expect(host.querySelectorAll("[data-mapping-nudge]")).toHaveLength(0);
    for (const id of ["reviewer", "architect", "prod-auditor"]) {
      const row = host.querySelector(`[data-mapping-row='${id}']`)!;
      expect(row.querySelectorAll("select")[1]!.value).toBe("xhigh");
      expect(row.querySelector("[data-cost-class]")?.getAttribute("data-cost-class")).toBe("very-heavy");
    }
    const effort = host.querySelectorAll("[data-mapping-row='reviewer'] select")[1] as HTMLSelectElement;
    flushSync(() => { effort.value = "max"; effort.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(host.querySelector("[data-mapping-nudge='reviewer']")).not.toBeNull();
    flushSync(() => (host.querySelector("[data-mapping-reset='reviewer']") as HTMLElement).click());
    expect(requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles")).at(-1)?.body).toEqual({ overrides: { reviewer: { config: null } } });
    expect(host.querySelector("[data-mapping-nudge='reviewer']")).toBeNull();
    expect((host.querySelectorAll("[data-mapping-row='reviewer'] select")[1] as HTMLSelectElement).value).toBe("xhigh");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { roles: [] };
  }
});

test("the visual critic sits in the design and critique group on Opus high, and a change to its row saves", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  rolesBody = { roles: mergeRoleDefinitions({}).map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: role.config } })) };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row='visual-critic']")));
    const row = host.querySelector("[data-mapping-row='visual-critic']")!;
    expect(row.closest("[data-mapping-group]")?.getAttribute("data-mapping-group")).toBe("design");
    expect(row.textContent).toContain("Visual critic");
    const [model, effort] = row.querySelectorAll("select") as unknown as HTMLSelectElement[];
    expect([model!.value, effort!.value]).toEqual(["opus", "high"]);
    flushSync(() => { effort!.value = "xhigh"; effort!.dispatchEvent(new Event("change", { bubbles: true })); });
    await until(() => requests.some((request) => request.method === "PUT" && JSON.stringify(request.body).includes("visual-critic")));
    expect(requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles")).at(-1)?.body)
      .toEqual({ overrides: { "visual-critic": { config: { engine: "claude", model: "opus", effort: "xhigh" } } } });
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { roles: [] };
  }
});

/* #3054: the memory cap belongs to no engine or model, so editing the row's
   runtime keeps the saved cap; only the row's reset clears it. */
test("a saved role memory cap survives model and engine edits and the bulk move, and reset clears it", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { AgentMappingTable } = await import("./AgentMappingTable");
  const cap = 6 * 2 ** 30;
  const roles = mergeRoleDefinitions({ builder: { config: { engine: "codex", model: "gpt-6.1-sol", effort: "high", agentMemoryMaxBytes: cap } } })
    .map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: mergeRoleDefinitions({}).find((row) => row.id === role.id)!.config } }));
  expect(roles.find((role) => role.id === "builder")!.config.agentMemoryMaxBytes).toBe(cap);
  rolesBody = { roles };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const lastRolesWrite = () => requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles")).at(-1)?.body as { overrides: Record<string, { config: unknown }> } | undefined;
  const writes = () => requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles")).length;
  try {
    const both = { claude: { connected: true, account: null }, codex: { connected: true, account: null } };
    flushSync(() => root.render(<AgentMappingTable statuses={both} layout="table" onConnect={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row='builder']")));
    /* Only the cap differs from the shipped row, and the row still reads as changed. */
    expect(host.querySelector("[data-mapping-reset='builder']")).not.toBeNull();

    const model = host.querySelectorAll("[data-mapping-row='builder'] select")[0] as HTMLSelectElement;
    const other = [...model.options].map((option) => option.value).find((value) => value !== "gpt-6.1-sol")!;
    flushSync(() => { model.value = other; model.dispatchEvent(new Event("change", { bubbles: true })); });
    await until(() => writes() === 1);
    expect(lastRolesWrite()!.overrides.builder!.config).toMatchObject({ engine: "codex", model: other, agentMemoryMaxBytes: cap });
    await until(() => (host.querySelectorAll("[data-mapping-row='builder'] select")[0] as HTMLSelectElement).value === "gpt-6.1-sol");

    flushSync(() => (host.querySelector("[data-mapping-row='builder'] [data-engine-segment='claude']") as HTMLButtonElement).click());
    await until(() => writes() === 2);
    expect(lastRolesWrite()!.overrides.builder!.config).toMatchObject({ engine: "claude", agentMemoryMaxBytes: cap });
    await until(() => Boolean(host.querySelector("[data-mapping-reset='builder']")));

    flushSync(() => (host.querySelector("[data-mapping-reset='builder']") as HTMLElement).click());
    await until(() => writes() === 3);
    expect(lastRolesWrite()).toEqual({ overrides: { builder: { config: null } } });
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }

  /* With Codex out, the banner's bulk move carries the cap onto Claude too. */
  requests.length = 0;
  const bulkHost = document.createElement("div");
  document.body.appendChild(bulkHost);
  const bulkRoot = createRoot(bulkHost);
  try {
    const claudeOnly = { claude: { connected: true, account: null }, codex: { connected: false, account: null } };
    flushSync(() => bulkRoot.render(<AgentMappingTable statuses={claudeOnly} layout="table" onConnect={() => {}} />));
    await until(() => Boolean(bulkHost.querySelector("[data-mapping-move]")));
    (bulkHost.querySelector("[data-mapping-move]") as HTMLButtonElement).click();
    await until(() => writes() === 1);
    expect(lastRolesWrite()!.overrides.builder!.config).toMatchObject({ engine: "claude", agentMemoryMaxBytes: cap });
  } finally {
    flushSync(() => bulkRoot.unmount());
    bulkHost.remove();
    rolesBody = { roles: [] };
  }
});

/* Visual judgement runs on Claude, never Codex: its row offers no Codex segment
   to click, and with Claude out the banner moves every other Claude row. */
test("the visual critic's row cannot move to Codex, alone or with the banner's bulk move", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { AgentMappingTable } = await import("./AgentMappingTable");
  const roles = mergeRoleDefinitions({}).map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: role.config } }));
  rolesBody = { roles };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const statuses = { claude: { connected: false, account: null }, codex: { connected: true, account: null } };
    flushSync(() => root.render(<AgentMappingTable statuses={statuses} layout="table" onConnect={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row='visual-critic']")));
    const codex = host.querySelector("[data-mapping-row='visual-critic'] [data-engine-segment='codex']") as HTMLButtonElement;
    expect(codex.disabled).toBe(true);
    expect(codex.getAttribute("title")).toBe("Visual critic runs on Claude only");
    expect((host.querySelector("[data-mapping-row='architect'] [data-engine-segment='codex']") as HTMLButtonElement).disabled).toBe(false);
    codex.click();
    expect(requests.some((request) => request.method === "PUT")).toBe(false);
    /* Each Claude row but the critic's counts and moves. */
    const claudeRows = roles.filter((role) => role.config.engine === "claude" && role.id !== "visual-critic").map((role) => role.id);
    expect(claudeRows).toContain("orchestrator");
    const move = host.querySelector("[data-mapping-move]") as HTMLButtonElement;
    move.click();
    await until(() => requests.some((request) => request.method === "PUT"));
    const overrides = (requests.find((request) => request.method === "PUT")!.body as { overrides: Record<string, unknown> }).overrides;
    expect(Object.keys(overrides)).not.toContain("visual-critic");
    for (const roleId of claudeRows) expect(Object.keys(overrides)).toContain(roleId);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { roles: [] };
  }
});

function key(target: EventTarget, name: string, shiftKey = false): void {
  target.dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, shiftKey }) as unknown as Event);
}

test("Escape closes the guide with focus outside its panel, and focus returns to the opener", () => {
  const opener = document.createElement("button");
  opener.textContent = "Setup guide";
  const outside = document.createElement("button");
  outside.textContent = "somewhere else";
  document.body.append(opener, outside);
  opener.focus();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const closes: string[] = [];
  flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={(outcome) => closes.push(outcome)} />));
  const panel = host.querySelector<HTMLElement>("[role=dialog]")!;
  expect(document.activeElement).toBe(panel);

  /* Tab from outside the panel lands back inside it. */
  outside.focus();
  key(outside, "Tab");
  expect(panel.contains(document.activeElement)).toBe(true);

  outside.focus();
  expect(panel.contains(document.activeElement)).toBe(false);
  key(outside, "Escape");
  expect(closes).toEqual(["dismissed"]);

  flushSync(() => root.unmount());
  expect(document.activeElement).toBe(opener);
  opener.remove();
  outside.remove();
  host.remove();
});

test("once the guide is gone, Escape no longer reaches it", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const closes: string[] = [];
  flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={(outcome) => closes.push(outcome)} />));
  flushSync(() => root.unmount());
  key(document.body, "Escape");
  expect(closes).toEqual([]);
  host.remove();
});

test("an engine whose command is missing reads Not installed even with a credential present", async () => {
  const { EnginesStep } = await import("./EnginesStep");
  type State = Parameters<typeof EnginesStep>[0]["claude"];
  const engineState = (engine: "claude" | "codex") => ({
    engine,
    status: "ready",
    active: "main",
    accounts: [{ id: "main", label: "Main", authPresent: true }],
  }) as unknown as State;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(
    <EnginesStep claude={engineState("claude")} codex={engineState("codex")} cli={{ claude: "found", codex: "missing" }} now={0} onRecheck={() => {}} />,
  ));
  expect(host.querySelector("[data-onboarding-engine=claude]")?.getAttribute("data-engine-state")).toBe("connected");
  const codex = host.querySelector("[data-onboarding-engine=codex]")!;
  expect(codex.getAttribute("data-engine-state")).toBe("missing");
  expect(codex.textContent).toContain("Not installed");
  expect(codex.textContent).not.toContain("Connected");
  expect(host.querySelector("[data-onboarding-engines-note]")?.textContent).toContain("With Claude only");
  flushSync(() => root.unmount());
  host.remove();
});

test("#2166: three numbered steps, then Agents, Phone and Check under Later, counted to three", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={null} onClose={() => {}} />));
  const steps = Array.from(host.querySelectorAll("[data-onboarding-step]")).map((element) => element.getAttribute("data-onboarding-step"));
  expect(steps).toEqual(["engines", "project", "orchestrator", "agents", "phone", "check"]);
  expect(Array.from(host.querySelectorAll("[data-step-mark=later]")).length).toBe(3);
  expect(host.textContent).toContain("Later, any time");
  expect(host.querySelector("[data-onboarding-step=engines]")?.getAttribute("aria-current")).toBe("step");
  expect(host.textContent).toContain("Step 1 of 3");
  /* Copilot sits beside Claude and Codex. */
  expect(host.querySelector("[data-onboarding-engine=copilot]")).not.toBeNull();
  flushSync(() => root.unmount());
  host.remove();
});

test("#2166: a six-step marker with Engines done lands on Project; the Tour is gone", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const marker = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { engines: "done", project: null, telegram: null, orchestrator: null, agents: "done", phone: null, voice: null, check: null, relay: null } } as const;
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={marker} onClose={() => {}} />));
  expect(host.querySelector("[data-onboarding-step=project]")?.getAttribute("aria-current")).toBe("step");
  expect(host.textContent).toContain("Step 2 of 3");
  expect(host.textContent).toContain("Pick the project it will work on");
  expect(host.querySelector("[data-onboarding-step=tour]")).toBeNull();
  flushSync(() => root.unmount());
  host.remove();
});

test("#2166: a Later step is outside Back and Continue and returns to the guide step it was opened from", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} onClose={() => {}} />));
  flushSync(() => (host.querySelector("[data-onboarding-step=check]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-step=check]")?.getAttribute("aria-current")).toBe("step");
  expect(host.querySelector("[data-onboarding-back]")).toBeNull();
  const primary = host.querySelector("[data-onboarding-primary]") as HTMLElement;
  expect(primary.textContent).toBe("Back to setup");
  flushSync(() => primary.click());
  expect(host.querySelector("[data-onboarding-step=project]")?.getAttribute("aria-current")).toBe("step");
  flushSync(() => root.unmount());
  host.remove();
});

test("#2166: the Project step offers repositories without preselecting the current project", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const projects = [
    { project: "repo-notes", name: "notes-app", cwd: "projects/notes-app", conversations: 12 },
    { project: "unresolved", name: "Unresolved project", cwd: null, conversations: 3 },
    { project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 1 },
  ];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={projects} currentProject="repo-todo" onClose={() => {}} onCreateProject={async () => ({ ok: false, code: "ERROR" })} />));
  const rows = Array.from(host.querySelectorAll("[data-onboarding-project]"));
  expect(rows.map((row) => row.getAttribute("data-onboarding-project"))).toEqual(["repo-notes", "repo-todo"]);
  expect(host.querySelector("[data-onboarding-project=repo-todo]")?.getAttribute("aria-checked")).toBe("false");
  expect(host.textContent).toContain("12 conversations");
  expect(host.textContent).toContain("1 conversation");
  expect(host.querySelector("[data-create-project-form]")).toBeNull();
  flushSync(() => (host.querySelector("[data-onboarding-project-other]") as HTMLElement).click());
  expect(host.querySelector("[data-create-project-form]")).not.toBeNull();
  flushSync(() => root.unmount());

  /* With no listed project the form is already open. */
  const empty = createRoot(host);
  flushSync(() => empty.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={[projects[1]!]} onClose={() => {}} onCreateProject={async () => ({ ok: false, code: "ERROR" })} />));
  expect(host.querySelector("[data-onboarding-project]")).toBeNull();
  expect(host.querySelector("[data-create-project-form]")).not.toBeNull();
  flushSync(() => empty.unmount());
  host.remove();
});

/* Typing here calls the handler outside a browser event, so the form's effects (which tell the
   guide what it holds) run on the next task, as they do between a person's keystroke and click. */
async function typeName(host: HTMLElement, value: string): Promise<void> {
  const input = host.querySelector("[data-create-project-form] input") as HTMLInputElement;
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
  flushSync(() => (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[propsKey]!.onChange({ target: { value } }));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const onProjectStep = (host: HTMLElement) => (host.textContent ?? "").includes("Step 2 of 3");

test("the Project step: Continue with a name typed creates the project and moves on", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const creations: Array<[string, string | null]> = [];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={[]} onClose={() => {}} onCreateProject={async (name, folder) => {
    creations.push([name, folder]);
    return { ok: true, project: "repo-pr-gram", root: "projects/pr-gram" };
  }} />));
  const primary = () => host.querySelector("[data-onboarding-primary]") as HTMLElement;
  const create = host.querySelector("[data-create-project-form] button[type=submit]") as HTMLElement;
  /* One filled control while the name is typed: Continue, and Create stays a border. */
  expect(primary().className).toContain("bg-brand");
  expect(create.className).not.toContain("bg-brand");
  await typeName(host, "PR GRAM");
  flushSync(() => primary().click());
  await until(() => !onProjectStep(host));
  expect(creations).toEqual([["PR GRAM", null]]);
  expect(onProjectStep(host)).toBe(false);
  flushSync(() => root.unmount());
  host.remove();
});

test("the Project step: a refused create keeps the guide on the step, and Continue with no name still skips ahead", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={[]} onClose={() => {}} onCreateProject={async () => ({ ok: false, code: "NO_FREE_FOLDER" })} />));
  await typeName(host, "PR GRAM");
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  await until(() => Boolean(host.querySelector("[data-create-project-form] [role=alert]")));
  expect(onProjectStep(host)).toBe(true);
  await typeName(host, "");
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  expect(onProjectStep(host)).toBe(false);
  flushSync(() => root.unmount());
  host.remove();
});

test("the Project step: a taken name makes «Open it» the filled control, and Continue opens that project", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={[]} onClose={() => {}} onCreateProject={async () => ({
    ok: false, code: "DUPLICATE_NAME", project: "repo-existing", displayName: "PR GRAM", root: "projects/pr-gram",
  })} />));
  await typeName(host, "PR GRAM");
  flushSync(() => (host.querySelector("[data-create-project-form]") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await until(() => Boolean(host.querySelector("[data-create-open-existing]")));
  const open = host.querySelector("[data-create-open-existing]") as HTMLElement;
  expect(open.className).toContain("bg-brand");
  expect(host.querySelector("[data-create-project-form] button[type=submit]")).toBeNull();
  expect((host.querySelector("[data-onboarding-primary]") as HTMLElement).className).not.toContain("bg-brand");
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  await until(() => !onProjectStep(host));
  expect(onProjectStep(host)).toBe(false);
  flushSync(() => root.unmount());
  host.remove();
});

test("#2166: Escape in the Project step's folder picker closes the picker, not the guide", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const closes: string[] = [];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={[]} onClose={(outcome) => closes.push(outcome)} onCreateProject={async () => ({ ok: false, code: "ERROR" })} />));
  /* The picker is the collapsed secondary path; the name alone is the default. */
  expect(host.querySelector("[data-directory-trigger]")).toBeNull();
  flushSync(() => (host.querySelector("[data-create-existing-toggle]") as HTMLElement).click());
  flushSync(() => (host.querySelector("[data-directory-trigger]") as HTMLElement).click());
  const combobox = host.querySelector("[role=combobox]") as HTMLElement;
  expect(combobox).not.toBeNull();
  flushSync(() => key(combobox, "Escape"));
  expect(closes).toEqual([]);
  expect(host.querySelector("[data-directory-picker=open]")).toBeNull();
  /* With the picker closed, Escape closes the guide as everywhere else. */
  flushSync(() => key(host.querySelector("[data-directory-trigger]")!, "Escape"));
  expect(closes).toEqual(["dismissed"]);
  flushSync(() => root.unmount());
  host.remove();
});

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !check(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("#2166: Create hands the project's draft a confirm on the chosen runtime and closes the guide as completed", async () => {
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "", cli: "found", accounts: [] }, copilot: { active: "", accounts: [] } });
  const { onOrchestratorDraftRequest, takePendingSeatConfirm } = await import("@/components/orchestrator/draftPrefill");
  const requests: unknown[] = [];
  const off = onOrchestratorDraftRequest((request) => requests.push(request));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const closes: unknown[] = [];
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} markerStatus="read" projects={projects} onClose={(outcome, steps) => closes.push({ outcome, steps })} />));
  chooseProject(host, "orchestrator");
  expect(host.textContent).toContain("Create its orchestrator");
  expect(host.textContent).toContain("The orchestrator takes your requests");
  expect(host.querySelector("[data-onboarding-primary]")?.textContent).toBe("Finish without it");
  await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")) && (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("Claude · Opus");
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("high effort");
  expect(host.querySelector("[data-onboarding-permissions]")?.textContent).toContain("without per-action confirmations by default");
  /* Codex is not connected, so no cheaper Codex choice is offered. */
  expect(host.querySelector("[data-onboarding-cheaper]")).toBeNull();

  flushSync(() => (host.querySelector("[data-onboarding-orchestrator-create]") as HTMLElement).click());
  off();
  expect(requests).toEqual([{ project: "repo-todo", launch: { engine: "claude", model: "opus", effort: "high", account: "default" }, confirm: true }]);
  expect(closes).toEqual([{ outcome: "completed", steps: { project: "done", orchestrator: "done" } }]);
  expect(takePendingSeatConfirm("repo-todo")).toMatchObject({ project: "repo-todo", launch: { account: "default" } });
  flushSync(() => root.unmount());
  host.remove();
});

test("#2166: step 3 says what is missing: a project, an engine, or a signed-in account", async () => {
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  const host = document.createElement("div");
  document.body.appendChild(host);

  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "", cli: "found", accounts: [] } });
  let root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} projects={[]} onClose={() => {}} />));
  await until(() => (host.textContent ?? "").includes("Pick a project first."));
  expect(host.querySelector("[data-onboarding-orchestrator-go=project]")).not.toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-create]")).toBeNull();
  flushSync(() => root.unmount());

  answerAccounts({ claude: { active: "", cli: "found", accounts: [] }, codex: { active: "", cli: "found", accounts: [] } });
  root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} projects={projects} onClose={() => {}} />));
  chooseProject(host, "orchestrator");
  await until(() => (host.textContent ?? "").includes("Connect Claude or Codex first."));
  expect(host.querySelector("[data-onboarding-orchestrator-go=engines]")).not.toBeNull();
  flushSync(() => root.unmount());

  /* Two Claude accounts: Main signed in, Work signed out and active. The
     step starts on the signed-in one; chosen by hand, Work turns the
     button into its sign-in. */
  const signedOut = { id: "work", label: "Work", kind: "managed", authPresent: false, loginPending: false, loginState: "idle", deviceAuth: null, auth: { state: "signed_out" } };
  answerAccounts({ claude: { active: "work", cli: "found", accounts: [signedOut] }, codex: { active: "", cli: "found", accounts: [signedIn("cx", "Codex main")] } });
  root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} projects={projects} onClose={() => {}} />));
  chooseProject(host, "orchestrator");
  await until(() => Boolean(host.querySelector("[data-onboarding-orchestrator-create], [data-onboarding-orchestrator-signin]")) && (host.textContent ?? "").includes("account"));
  /* Claude has no signed-in account, so the runtime falls back to Codex. */
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("Codex");
  flushSync(() => root.unmount());

  answerAccounts({ claude: { active: "work", cli: "found", accounts: [signedOut, { ...signedIn("default", "Main"), auth: { state: "signed_out" }, authPresent: true }] }, codex: { active: "", cli: "found", accounts: [] } });
  root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} projects={projects} onClose={() => {}} />));
  chooseProject(host, "orchestrator");
  await until(() => Boolean(host.querySelector("[data-onboarding-orchestrator-signin]")));
  expect(host.textContent).toContain("is signed out, so the orchestrator cannot start yet.");
  expect(host.querySelector("[data-onboarding-orchestrator-signin]")?.textContent).toContain("Sign in to Claude first");
  flushSync(() => (host.querySelector("[data-onboarding-orchestrator-signin]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-step=engines]")?.getAttribute("aria-current")).toBe("step");
  flushSync(() => root.unmount());
  host.remove();
  answerAccounts({ claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } });
});

/* Delegatus rename, slice 2: the guide names the product Delegatus in both
   languages, and the former name is gone from what it renders; #2166: the
   last step is the orchestrator's, in both languages. */
test("the guide's title names Delegatus and its last step creates the orchestrator, in en and in uk", async () => {
  const { setLocale } = await import("@/lib/i18n");
  const cases = [
    { locale: "en" as const, title: "Set up Delegatus", heading: "Create its orchestrator" },
    { locale: "uk" as const, title: "Налаштування Delegatus", heading: "Створіть його оркестратора" },
  ];
  try {
    for (const { locale, title, heading } of cases) {
      setLocale(locale);
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} onClose={() => {}} />));
      const panel = host.querySelector<HTMLElement>("[role=dialog]")!;
      expect(panel.getAttribute("aria-label")).toBe(title);
      expect(panel.querySelector("h2")?.textContent).toBe(heading);
      expect(host.textContent).not.toContain("Agent Log Viewer");
      flushSync(() => root.unmount());
      host.remove();
    }
  } finally {
    setLocale("en");
  }
});

/* docs/design/model-sizing-tiers.md §5 and §6: the mapping lists the
   small-change and docs rows, says which row an update reset and restores it
   in one click, and offers no Sonnet or Haiku where the server refuses them. */
test("the mapping shows the small-change and docs rows, a reset row with Restore, and no Sonnet on a denied row", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { ROLE_VARIANT_DEFAULTS } = await import("@/lib/roles/paramConfig");
  const from = { engine: "claude", model: "opus", effort: "xhigh" };
  const roles = mergeRoleDefinitions({}).map((role) => ({
    ...role,
    promptPreview: role.promptScaffold,
    shipped: { config: role.config, ...(role.id in ROLE_VARIANT_DEFAULTS ? { variants: ROLE_VARIANT_DEFAULTS[role.id as keyof typeof ROLE_VARIANT_DEFAULTS] } : {}) },
  }));
  rolesBody = { schemaVersion: 3, roles, resets: [{ id: "2026-09-builder-frontend-opus-xhigh", row: "builder:frontend", from, at: "2026-09-27T08:00:00.000Z" }] };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row]")));
    const rows = [...host.querySelectorAll("[data-mapping-row]")].map((row) => row.getAttribute("data-mapping-row"));
    expect(rows.slice(0, 10)).toEqual(["builder", "builder:trivial", "builder:frontend", "builder:docs", "builder:apply-fixes", "builder:frontend-fixes", "builder:docs-fixes", "reviewer", "reviewer:trivial", "verifier"]);
    /* docs/design/agent-prompt-contract.md §3 (a): the fix rows sit together. */
    expect(host.querySelector("[data-mapping-row='builder:frontend-fixes']")?.textContent).toContain("Builder, frontend fix rounds");
    expect(host.querySelector("[data-mapping-row='builder:docs-fixes']")?.textContent).toContain("Builder, docs fix rounds");
    expect(host.querySelector("[data-mapping-row='builder:trivial']")?.textContent).toContain("Builder, small changes");
    expect(host.querySelector("[data-mapping-row='builder:docs']")?.textContent).toContain("Builder, docs and text");
    expect(host.querySelector("[data-mapping-row='reviewer:trivial']")?.textContent).toContain("Reviewer, small changes");

    const retired = host.querySelector("[data-mapping-retired='builder:frontend']");
    expect(retired?.textContent).toContain("Set to the default when Delegatus updated (was Opus 5.5 · xhigh).");
    expect(host.querySelectorAll("[data-mapping-retired]")).toHaveLength(1);

    const modelsOf = (row: string) => [...host.querySelectorAll(`[data-mapping-row='${row}'] select`)][0]!.querySelectorAll("option");
    const ids = (row: string) => [...modelsOf(row)].map((option) => option.getAttribute("value"));
    expect(ids("architect")).not.toContain("sonnet");
    expect(ids("architect")).not.toContain("haiku");
    expect(ids("architect")).toContain("opus");
    expect(ids("builder:trivial")).toContain("sonnet");

    flushSync(() => (host.querySelector("[data-mapping-restore='builder:frontend']") as HTMLElement).click());
    await until(() => requests.some((request) => request.method === "PUT" && request.url.includes("/api/roles")));
    expect(requests.find((request) => request.method === "PUT")?.body).toEqual({ overrides: { builder: { variants: { frontend: from } } } });
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { schemaVersion: 2, roles: [] };
  }
});

test("the mapping keeps a role saved on a retired model, under its label, beside only the current choices", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { listedModels } = await import("@/lib/agent/models");
  const saved = { engine: "codex" as const, model: "gpt-5.6-terra", effort: "ultra" };
  const current = { engine: "codex" as const, model: "gpt-6.1-sol", effort: "high" };
  const roles = mergeRoleDefinitions({ reviewer: { config: saved }, architect: { config: current } }).map((role) => ({ ...role, promptPreview: role.promptScaffold }));
  rolesBody = { schemaVersion: 5, roles };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row]")));
    const selects = (row: string) => [...host.querySelectorAll<HTMLSelectElement>(`[data-mapping-row='${row}'] select`)];
    const [model, effort] = selects("reviewer");
    expect(model!.value).toBe("gpt-5.6-terra");
    expect(model!.selectedOptions[0]?.textContent).toBe("GPT-5.6-Terra");
    expect([...model!.options].map((option) => option.value)).toEqual(listedModels("codex", "gpt-5.6-terra").map((option) => option.id));
    expect(effort!.value).toBe("ultra");
    // A row on a current model offers the fresh choices alone.
    expect([...selects("architect")[0]!.options].map((option) => option.value)).toEqual(["gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"]);
    expect(requests.filter((request) => request.method === "PUT")).toEqual([]);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { schemaVersion: 2, roles: [] };
  }
});

test("the mapping effort edit carries a stored Codex tier for role and variant rows", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const config = { engine: "codex" as const, model: "gpt-6-astra", effort: "high", serviceTier: "ultrafast" };
  const roles = mergeRoleDefinitions({ reviewer: { config, variants: { trivial: config } } }).map((role) => ({ ...role, promptPreview: role.promptScaffold }));
  rolesBody = { schemaVersion: 5, roles };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row]")));
    for (const row of ["reviewer", "reviewer:trivial"]) {
      requests.length = 0;
      const effort = host.querySelectorAll(`[data-mapping-row='${row}'] select`)[1] as HTMLSelectElement;
      flushSync(() => {
        effort.value = "xhigh";
        effort.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await until(() => requests.some((request) => request.method === "PUT"));
      const edited = { ...config, effort: "xhigh" };
      expect(requests.find((request) => request.method === "PUT")?.body).toEqual({
        overrides: { reviewer: row === "reviewer" ? { config: edited } : { variants: { trivial: edited } } },
      });
      await until(() => !host.querySelector("[aria-busy='true']"));
    }
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { schemaVersion: 2, roles: [] };
  }
});

/* docs/design/agent-prompt-contract.md §2.10 I: a role whose prompt text this
   install replaced says so, and one action puts the shipped text back. */
test("the mapping marks a replaced prompt and restores the shipped one", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { ROLE_DEFAULTS } = await import("@/lib/roles/defaults");
  const roles = mergeRoleDefinitions({ architect: { promptScaffold: "An install's own architect text." } }).map((role) => ({
    ...role,
    promptPreview: role.promptScaffold,
    shipped: { config: role.config, promptScaffold: ROLE_DEFAULTS.find((shipped) => shipped.id === role.id)!.promptScaffold },
  }));
  rolesBody = { schemaVersion: 4, roles, resets: [] };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row]")));
    expect(host.querySelectorAll("[data-mapping-custom-prompt]")).toHaveLength(1);
    expect(host.querySelector("[data-mapping-custom-prompt='architect']")?.textContent).toContain("Custom prompt text");
    flushSync(() => (host.querySelector("[data-mapping-prompt-reset='architect']") as HTMLElement).click());
    await until(() => requests.some((request) => request.method === "PUT" && request.url.includes("/api/roles")));
    expect(requests.find((request) => request.method === "PUT")?.body).toEqual({ overrides: { architect: { promptScaffold: null } } });
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { schemaVersion: 2, roles: [] };
  }
});

function chooseProject(host: HTMLElement, target: "orchestrator"): void {
  flushSync(() => (host.querySelector("[data-onboarding-step=project]") as HTMLElement).click());
  flushSync(() => (host.querySelector("[data-onboarding-project]") as HTMLElement).click());
  flushSync(() => (host.querySelector(`[data-onboarding-step=${target}]`) as HTMLElement).click());
}

test("linked earlier state is disclosed and clean start instructions preserve it", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={null} legacyState onClose={() => {}} />));
  const notice = host.querySelector("[data-onboarding-legacy-state]")!;
  expect(notice.textContent).toContain("existing state");
  const action = notice.querySelector("button")!;
  expect(action.getAttribute("aria-expanded")).toBe("false");
  const before = requests.length;
  flushSync(() => action.click());
  expect(action.getAttribute("aria-expanded")).toBe("true");
  expect(action.textContent).toBe("Hide these steps");
  expect(notice.textContent).toContain("Stop Delegatus and its runtime service.");
  expect(notice.textContent).toContain("Back up");
  for (const source of ["agent-log-viewer", "~/.claude/viewer-state", "~/.claude/viewer-inbox", "live-log-viewer"]) expect(notice.textContent).toContain(source);
  expect(requests.length).toBe(before);
  /* A later step opens on its own heading: no notice and no opened steps. */
  flushSync(() => host.querySelector<HTMLButtonElement>("[data-onboarding-primary]")!.click());
  expect(host.querySelector("[data-onboarding-legacy-state]")).toBeNull();
  expect(host.textContent).not.toContain("Stop Delegatus and its runtime service.");
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={null} legacyState={false} onClose={() => {}} />));
  expect(host.querySelector("[data-onboarding-legacy-state]")).toBeNull();
  flushSync(() => root.unmount());
  host.remove();
});

test("project search filters names and folders, excludes non-git and temporary entries, and keeps an explicit selection", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const projects = [
    { project: "repo-alpha", name: "Alpha", cwd: "projects/alpha", conversations: 1 },
    { project: "repo-beta", name: "Beta", cwd: "projects/backend", conversations: 2 },
    { project: "dir-notes", name: "Notes", cwd: "projects/notes", conversations: 1 },
    { project: "repo-temp", name: "Scratch", cwd: "tmp/scratch", conversations: 1 },
    { project: "repo-temp-nested", name: "Nested", cwd: "projects/temp/nested", conversations: 1 },
    { project: "repo-missing", name: "Missing", cwd: null, conversations: 1 },
  ];
  const render = (entries = projects) => flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={entries} currentProject="repo-alpha" onClose={() => {}} />));
  render([]);
  render(); // A late catalog must not select anything either.
  const ids = () => Array.from(host.querySelectorAll("[data-onboarding-project]")).map((row) => row.getAttribute("data-onboarding-project"));
  expect(ids()).toEqual(["repo-alpha", "repo-beta"]);
  expect(host.querySelector('[role=radio][aria-checked=true]')).toBeNull();
  const search = host.querySelector<HTMLInputElement>("input[type=search]")!;
  const type = (value: string) => flushSync(() => {
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  type("  ALPHA  ");
  expect(ids()).toEqual(["repo-alpha"]);
  type("backend");
  expect(ids()).toEqual(["repo-beta"]);
  flushSync(() => (host.querySelector("[data-onboarding-project=repo-beta]") as HTMLElement).click());
  type("nothing matches");
  expect(ids()).toEqual([]);
  expect(host.textContent).toContain("No matching projects.");
  type("");
  expect(ids()).toEqual(["repo-alpha", "repo-beta"]);
  expect(host.querySelector("[data-onboarding-project=repo-beta]")?.getAttribute("aria-checked")).toBe("true");
  flushSync(() => root.unmount());
  host.remove();
});

test("a new install can choose the cheaper orchestrator without changing saved roles", async () => {
  rolesBody = { roles: [] };
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, copilot: { active: "", accounts: [] } });
  const { onOrchestratorDraftRequest, takePendingSeatConfirm } = await import("@/components/orchestrator/draftPrefill");
  const launches: unknown[] = [];
  const off = onOrchestratorDraftRequest((request) => launches.push(request));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const closes: unknown[] = [];
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} markerStatus="read" projects={projects} onClose={(outcome, steps) => closes.push({ outcome, steps })} />));
  chooseProject(host, "orchestrator");
  expect(host.textContent).toContain("Create its orchestrator");
  expect(host.textContent).toContain("The orchestrator takes your requests");
  expect(host.querySelector("[data-onboarding-primary]")?.textContent).toBe("Finish without it");
  await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")) && (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("Claude · Opus");
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("high effort");
  expect(host.querySelector("[data-onboarding-permissions]")?.textContent).toContain("without per-action confirmations by default");

  expect(host.querySelector("[data-onboarding-cheaper]")?.textContent).toBe("Use cheaper Codex · GPT-6.1-Sol");
  const writesBefore = requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles")).length;
  flushSync(() => (host.querySelector("[data-onboarding-cheaper]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-cheaper]")).toBeNull();
  expect(requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles"))).toHaveLength(writesBefore);
  flushSync(() => (host.querySelector("[data-onboarding-orchestrator-create]") as HTMLElement).click());
  off();
  expect(launches).toEqual([{ project: "repo-todo", launch: { engine: "codex", model: "gpt-6.1-sol", effort: "high", account: "default" }, confirm: true }]);
  expect(closes).toEqual([{ outcome: "completed", steps: { project: "done", orchestrator: "done" } }]);
  expect(takePendingSeatConfirm("repo-todo")).toMatchObject({ project: "repo-todo", launch: { account: "default" } });
  flushSync(() => root.unmount());
  host.remove();
});

const noSteps = { engines: null, project: null, telegram: null, orchestrator: null, agents: null, phone: null, voice: null, check: null, relay: null } as const;
const finishedMarkers = [
  ["an existing installation", { schemaVersion: 1, completedAt: null, dismissedAt: "2026-10-01T00:00:00.000Z", reason: "existing-install", lastHealth: null, walk: null, steps: noSteps }],
  ["a new install that completed the guide", { schemaVersion: 1, completedAt: "2026-10-01T00:00:00.000Z", dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { ...noSteps, engines: "done", project: "done", orchestrator: "done" } }],
  ["a new install that left the guide", { schemaVersion: 1, completedAt: null, dismissedAt: "2026-10-01T00:00:00.000Z", reason: null, lastHealth: null, walk: null, steps: { ...noSteps, engines: "done" } }],
] as const;

for (const [label, marker] of finishedMarkers) {
  test(`${label}: the reopened guide shows no cost estimate or cheaper choice`, async () => {
    rolesBody = { roles: [] };
    answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, copilot: { active: "", accounts: [] } });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
    flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={marker} markerStatus="read" projects={projects} onClose={() => {}} />));
    chooseProject(host, "orchestrator");
    await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")) && (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
    expect(host.querySelector("[data-onboarding-orchestrator-create]:not([disabled])")).not.toBeNull();
    /* The saved launch configuration is what it offers. */
    expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("Claude · Opus");
    expect(host.querySelector("[data-onboarding-permissions]")?.textContent).toContain("without per-action confirmations by default");
    expect({ cheaper: Boolean(host.querySelector("[data-onboarding-cheaper]")) }).toEqual({ cheaper: false });
    flushSync(() => root.unmount());
    host.remove();
  });
}

test("a first run still in progress keeps the cost estimate and the cheaper choice", async () => {
  rolesBody = { roles: [] };
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, copilot: { active: "", accounts: [] } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const marker = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { ...noSteps, engines: "done", project: "done" } } as const;
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={marker} markerStatus="read" projects={projects} onClose={() => {}} />));
  chooseProject(host, "orchestrator");
  await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")) && (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
  expect(host.querySelector("[data-onboarding-cheaper]")?.textContent).toBe("Use cheaper Codex · GPT-6.1-Sol");
  flushSync(() => root.unmount());
  host.remove();
});

/* The host reads the marker itself: only a successful read can make the guide
   a first run, so a read still pending or one that failed offers neither the
   cost estimate nor the cheaper choice, and Create keeps the saved launch. */
const onboardingGets = () => requests.filter((request) => request.method === "GET" && request.url.includes("/api/onboarding")).length;
const savedLaunch = { engine: "claude", model: "opus", effort: "high", account: "default" };
const helpShown = (host: HTMLElement) => ({ cheaper: Boolean(host.querySelector("[data-onboarding-cheaper]")) });

async function openHostOnOrchestrator(read: () => Promise<Response>, status: "pending" | "failed" | "read") {
  rolesBody = { roles: [] };
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, copilot: { active: "", accounts: [] } });
  onboardingRead = read;
  const { OnboardingHost } = await import("./OnboardingDialog");
  const { openOnboarding } = await import("./useOnboarding");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const before = onboardingGets();
  flushSync(() => root.render(<OnboardingHost projects={[{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }]} />));
  await until(() => onboardingGets() > before);
  expect(onboardingGets()).toBe(before + 1);
  flushSync(() => openOnboarding("guide", "orchestrator"));
  await until(() => Boolean(host.querySelector(`[data-onboarding-marker=${status}]`)));
  expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-marker")).toBe(status);
  chooseProject(host, "orchestrator");
  await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")) && (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
  expect(host.querySelector("[data-onboarding-orchestrator-create]:not([disabled])")).not.toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("Claude · Opus");
  const done = () => {
    flushSync(() => root.unmount());
    host.remove();
    onboardingRead = () => json({ marker: null });
  };
  return { host, done };
}

async function createLaunches(host: HTMLElement): Promise<unknown[]> {
  const { onOrchestratorDraftRequest, takePendingSeatConfirm } = await import("@/components/orchestrator/draftPrefill");
  const launches: unknown[] = [];
  const off = onOrchestratorDraftRequest((request) => launches.push(request));
  flushSync(() => (host.querySelector("[data-onboarding-orchestrator-create]") as HTMLElement).click());
  off();
  takePendingSeatConfirm("repo-todo");
  return launches;
}

const unreadMarkers = [
  ["a refused marker read", () => json({ error: "marker unreadable" }, 500)],
  ["an unreachable marker read", () => Promise.reject(new TypeError("fetch failed"))],
  ["a marker read answered without a marker", () => json({ legacyState: false })],
] as const;

for (const [label, read] of unreadMarkers) {
  test(`host: ${label} offers no newcomer help and keeps the saved launch`, async () => {
    const { host, done } = await openHostOnOrchestrator(read, "failed");
    expect(helpShown(host)).toEqual({ cheaper: false });
    expect(await createLaunches(host)).toEqual([{ project: "repo-todo", launch: savedLaunch, confirm: true }]);
    done();
  });
}

test("host: a marker read still pending offers no newcomer help until it answers a first run", async () => {
  let answer: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { answer = resolve; });
  const { host, done } = await openHostOnOrchestrator(() => held, "pending");
  expect(helpShown(host)).toEqual({ cheaper: false });
  answer(new Response(JSON.stringify({ marker: null }), { status: 200, headers: { "content-type": "application/json" } }));
  await until(() => Boolean(host.querySelector("[data-onboarding-marker=read]")) && Boolean(host.querySelector("[data-onboarding-cheaper]")));
  expect(helpShown(host)).toEqual({ cheaper: true });
  done();
});

test("host: a marker read still pending keeps the saved launch", async () => {
  const { host, done } = await openHostOnOrchestrator(() => new Promise<Response>(() => {}), "pending");
  expect(helpShown(host)).toEqual({ cheaper: false });
  expect(await createLaunches(host)).toEqual([{ project: "repo-todo", launch: savedLaunch, confirm: true }]);
  done();
});

const readMarkers = [
  ["no marker yet", null, true],
  ["a first run in progress", { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { ...noSteps, engines: "done" } }, true],
  ...finishedMarkers.map(([label, marker]) => [label, marker, false] as const),
] as const;

for (const [label, marker, newcomer] of readMarkers) {
  test(`host: a read marker, ${label}, ${newcomer ? "offers" : "offers no"} newcomer help`, async () => {
    const { host, done } = await openHostOnOrchestrator(() => json({ marker }), "read");
    expect(helpShown(host)).toEqual({ cheaper: newcomer });
    if (!newcomer) expect(await createLaunches(host)).toEqual([{ project: "repo-todo", launch: savedLaunch, confirm: true }]);
    done();
  });
}

test("temporary path segments are excluded across platforms without hiding repository names containing temp", async () => {
  const { isGuideRepository } = await import("./ProjectStep");
  const repository = { project: "repo-fixture", name: "Fixture", conversations: 0 };
  for (const cwd of ["tmp/repo", "projects/.tmp/repo", "projects/TEMP/repo", "projects\\Temp\\repo"]) {
    expect(isGuideRepository({ ...repository, cwd })).toBe(false);
  }
  expect(isGuideRepository({ ...repository, cwd: "projects/template" })).toBe(true);
  expect(isGuideRepository({ ...repository, project: "dir-fixture", cwd: "projects/plain" })).toBe(false);
});

test("the guide preserves an existing installation's orchestrator runtime", async () => {
  const { orchestratorRuntime } = await import("./OrchestratorStep");
  const config = { engine: "codex" as const, model: "gpt-6-astra", effort: "xhigh" };
  expect(orchestratorRuntime(config, { claude: true, codex: true })).toEqual(config);
  expect(config).toEqual({ engine: "codex", model: "gpt-6-astra", effort: "xhigh" });
});
