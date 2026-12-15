import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import tailwind from "@tailwindcss/postcss";
import { chromium, type Browser, type ConnectOptions } from "playwright-core";
import postcss from "postcss";
import { test } from "bun:test";
import { taskIconNodes } from "@/lib/tasks/taskIconNodes";

/* Restored from before the lite fork's removal (707b7474b) with only its
   surface-neutral part: the case deadline, the owned Chromium launch, the
   fixture server and the page opener. The per-issue captures that followed
   them drew surfaces the fork no longer has and are not restored. */

/* The rendered-evidence harness shared by the browser drivers: a fixture
   module bundled for the browser and served with the production stylesheet on
   an ephemeral loopback port. `entry` defaults to the kanban board's fixture,
   so every #1695 caller is unchanged; another surface's driver passes its own.
   It also answers `/api/task-icons` the way the Viewer does (#2102), so a
   fixture draws lucide's real icons. */

/* One case of a browser driver, run so that its timeout fails that case and
   nothing after it. Bun's own per-test timeout abandons the body and kills the
   processes it spawned, so a wait still pending on the killed browser rejected
   later as "Unhandled error between tests" and a merge gate read the whole
   file as broken (2026-10-07). Here the case owns a deadline of its own, ahead
   of Bun's: when it passes, every browser and fixture server the case opened
   is closed, which settles its pending waits as failures of this case, and
   only then does the case fail. A body still running after its deadline cannot
   open another browser into the next case.

   The deadline is the declared timeout scaled for a loaded machine (load 25-35
   on 24 cores runs a case several times slower than an idle one) with a floor
   that covers bundling the fixture and starting Chromium. A hang costs the
   longer wait; a passing case is not slowed. LLV_BROWSER_TIMEOUT_SCALE
   overrides the factor. */
const BROWSER_TIMEOUT_SCALE = Number(process.env.LLV_BROWSER_TIMEOUT_SCALE) > 0 ? Number(process.env.LLV_BROWSER_TIMEOUT_SCALE) : 2;
const BROWSER_TIMEOUT_FLOOR = 90_000;
/* How long a timed-out body gets to unwind its own `finally` blocks once its
   browsers are gone, and how long each close may take. */
const SETTLE_MS = 15_000;

type CaseScope = { closers: (() => unknown)[]; expired: boolean };
const caseScope = new AsyncLocalStorage<CaseScope>();

function adopt(close: () => unknown) {
  caseScope.getStore()?.closers.push(close);
}

function openable(): CaseScope | undefined {
  const scope = caseScope.getStore();
  if (scope?.expired) throw new Error("this browser case has timed out; it cannot open another browser");
  return scope;
}

async function owned<T>(open: () => Promise<T>, close: (value: T) => unknown): Promise<T> {
  const scope = openable();
  const value = await open();
  scope?.closers.push(() => close(value));
  if (scope?.expired) {
    await close(value);
    throw new Error("this browser case timed out while its browser was starting");
  }
  return value;
}

async function closeAll(scope: CaseScope) {
  const closers = scope.closers.splice(0).reverse();
  await Promise.all(closers.map(async (close) => {
    await Promise.race([Promise.resolve().then(close).catch(() => undefined), Bun.sleep(SETTLE_MS)]);
  }));
}

/* The drivers launch through this, so the case that opened a browser can close it. */
export const caseChromium = {
  launch: (...args: Parameters<typeof chromium.launch>) => owned(() => chromium.launch(...args), (browser) => browser.close()),
  launchServer: (...args: Parameters<typeof chromium.launchServer>) => owned(() => chromium.launchServer(...args), (server) => server.kill()),
  connect: (wsEndpoint: string, options?: ConnectOptions) => owned(() => chromium.connect(wsEndpoint, options), (browser) => browser.close()),
};

export function browserCaseDeadline(declared: number): number {
  return Math.max(Math.round(declared * BROWSER_TIMEOUT_SCALE), BROWSER_TIMEOUT_FLOOR);
}

/** `test` for a gated browser driver; a disabled gate skips every case. */
export function browserCase(enabled: boolean) {
  return (name: string, body: () => void | Promise<unknown>, declared = 5_000) => {
    if (!enabled) return test.skip(name, body);
    const deadline = browserCaseDeadline(declared);
    test(name, async () => {
      const scope: CaseScope = { closers: [], expired: false };
      const run = caseScope.run(scope, () => Promise.resolve().then(body));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expiry = new Promise<"expired">((resolve) => { timer = setTimeout(() => resolve("expired"), deadline); });
      try {
        if (await Promise.race([run.then(() => "done" as const), expiry]) === "expired") {
          scope.expired = true;
          // The wait the case was stuck on rejects once its browser closes; its call log names it.
          const stuck = run.then(() => null, (error: unknown) => error);
          await closeAll(scope);
          const reason = await Promise.race([stuck, Bun.sleep(SETTLE_MS).then(() => null)]);
          const where = reason instanceof Error ? `\n${reason.message}` : "";
          throw new Error(`browser case timed out after ${deadline} ms; its browsers and fixture servers were closed before the next case${where}`);
        }
      } finally {
        clearTimeout(timer);
        await closeAll(scope);
      }
    }, deadline + 3 * SETTLE_MS);
  };
}

export async function serveEvidenceFixture(
  outDir: string,
  entryFixture = "src/components/kanban/issue1695Evidence.fixture.tsx",
  responses: Record<string, unknown> = {},
  options: { derivationTiming?: boolean; serialComposerPrerequisites?: boolean } = {},
): Promise<{ base: string; stop: () => void }> {
  /* Bundled in a separate process: inside the `bun test` process,
     `Bun.build` resolves the `@/` alias for some module graphs and not for
     others, and the fixture's graph is one of the others. The builder stubs
     server actions the way Next does for the client bundle (#2009). */
  const bundle = path.join(outDir, "bundle");
  const build = Bun.spawnSync([
    process.execPath, path.resolve("src/components/kanban/buildEvidenceFixture.ts"), path.resolve(entryFixture), bundle,
    ...(options.serialComposerPrerequisites ? ["--serial-composer-prerequisites"] : []),
  ], { stdout: "pipe", stderr: "pipe", env: { ...process.env, LLV_DERIVATION_TIMING: options.derivationTiming ? "1" : "0" } });
  if (build.exitCode !== 0) throw new Error(`fixture bundle failed: ${build.stderr.toString()}${build.stdout.toString()}`);
  const entry = path.join(bundle, `${path.basename(entryFixture).replace(/\.tsx?$/, "")}.js`);
  const css = await postcss([tailwind()]).process(fs.readFileSync("src/app/globals.css", "utf8"), { from: path.resolve("src/app/globals.css") });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Browser Stop aborts an in-flight HTTP response. Bun's fixture adapter
    // needs the same aborted-request boundary the Next adapter supplies.
    error(error) {
      if (error.name === "AbortError") return new Response(null, { status: 499 });
      console.error(error);
      return new Response("fixture request failed", { status: 500 });
    },
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (Object.hasOwn(responses, pathname)) {
        const response = responses[pathname];
        return typeof response === "function" ? response(request) : Response.json(response);
      }
      if (pathname === "/api/task-icons") return Response.json({ icons: await taskIconNodes((searchParams.get("names") ?? "").split(",")) });
      if (pathname === "/brand/delegatus-mark.svg") return new Response(Bun.file("public/brand/delegatus-mark.svg"), { headers: { "content-type": "image/svg+xml" } });
      if (pathname === "/app.js") return new Response(Bun.file(entry), { headers: { "content-type": "text/javascript" } });
      if (pathname === "/style.css") return new Response(css.css, { headers: { "content-type": "text/css" } });
      return new Response(
        '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head>'
        + '<body><div id="root" style="height:100dvh;display:flex;flex-direction:column"></div><script type="module" src="/app.js"></script></body></html>',
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  adopt(() => server.stop(true));
  return { base: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) };
}

export async function openFixture(
  browser: Browser,
  url: string,
  viewport: { width: number; height: number },
  scheme: "light" | "dark",
  /* The Viewer reads its language from `llv_lang` in localStorage, so a case
     that gates both languages seeds it before the first render (#1743). */
  lang?: "en" | "uk",
  /* A surface whose resting state is drawn by an animation has a second
     rendering under `prefers-reduced-motion`, and a case that gates the one
     the motion leaves behind has to ask for it (#1798). */
  motion: "no-preference" | "reduce" = "no-preference",
  /* A phone has a coarse pointer, and several controls in this product are
     sized off `(pointer: coarse)` rather than off width (#1439). A 390px
     context with a mouse is therefore NOT a phone, and a case that measures
     phone geometry has to say so (send-latency slice 3). */
  touch = false,
  /* A drawing a few pixels across (the model glyphs) is read at the density
     an operator's screen draws it; everything else is measured at 1. */
  deviceScaleFactor = 1,
  now?: Date,
) {
  const context = await browser.newContext({
    viewport, deviceScaleFactor, colorScheme: scheme, reducedMotion: motion,
    ...(now ? { timezoneId: "UTC" } : {}),
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
  });
  if (lang) await context.addInitScript(`try { localStorage.setItem("llv_lang", ${JSON.stringify(lang)}); } catch {}`);
  const page = await context.newPage();
  if (now) await page.clock.setFixedTime(now);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(url);
  return { context, page, pageErrors };
}

