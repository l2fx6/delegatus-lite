import { chromium, type Browser } from "playwright-core";
import fs from "node:fs";

/** Implementation of the existing board driver's telegram-report case.
 * It only reads the selected board; no synthetic project or server is made. */
export async function captureTelegramBoard(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const origin = new URL(env.BOARD_REPORT_ORIGIN ?? "");
  if (origin.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)
    || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Board capture requires a loopback Viewer origin");
  }
  const project = env.BOARD_REPORT_PROJECT;
  const output = env.BOARD_REPORT_OUTPUT;
  if (!project || !output?.endsWith(".png")) throw new Error("Board capture requires a project and PNG output");
  const headers = JSON.parse(env.BOARD_REPORT_HEADERS ?? "{}") as Record<string, string>;
  let browser: Browser | undefined;
  const interrupted = () => { void browser?.close().finally(() => process.exit(1)); };
  process.once("SIGTERM", interrupted);
  try {
    browser = await chromium.launch({
      headless: true,
      timeout: 5_000,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      ...(env.CHROME_BIN ? { executablePath: env.CHROME_BIN }
        : fs.existsSync(chromium.executablePath()) ? {} : { channel: "chrome" }),
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", serviceWorkers: "block" });
    // Credentials stay on this origin, even if the board embeds remote media.
    await context.route("**/*", async route => {
      const request = route.request();
      if (new URL(request.url()).origin !== origin.origin || request.method() !== "GET") return route.abort();
      // continue({ headers }) carries overrides across redirects. Fetch only
      // this request and refuse redirects before the browser can follow them.
      const response = await route.fetch({ headers: { ...request.headers(), ...headers }, maxRedirects: 0, timeout: 8_000 });
      try {
        if (response.status() >= 300 && response.status() < 400) await route.abort();
        else await route.fulfill({ response });
      } finally { await response.dispose(); }
    });
    await context.addInitScript(locale => {
      localStorage.setItem("llv_lang", locale);
      localStorage.setItem("llvSound", "0");
      localStorage.setItem("llvSchemeMode", "select");
    }, env.BOARD_REPORT_LOCALE === "uk" ? "uk" : "en");
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const response = await page.goto(`${origin.origin}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 8_000 });
    if (!response?.ok()) throw new Error("Board navigation failed");
    await page.locator("[data-kanban-board]").waitFor({ state: "visible" });
    if (new URL(page.url()).hash !== `#p=${encodeURIComponent(project)}`) throw new Error("Board project changed during capture");
    await page.evaluate(() => document.fonts.ready);
    if (env.BOARD_REPORT_SAFE_TITLES) {
      const titles = JSON.parse(env.BOARD_REPORT_SAFE_TITLES) as string[];
      // A command needs board geometry and task labels, never sidebar names,
      // paths, avatars, arbitrary media, input values or transient toasts.
      await page.addStyleTag({ content: "*{background-image:none!important}img,video,canvas,iframe,input,textarea,select,[role=img]{visibility:hidden!important}*::before,*::after{content:none!important}" });
      await page.evaluate(titles => {
        // Disconnect React's live tree before masking; an in-flight refresh
        // must not restore private text between masking and the screenshot.
        document.body.replaceWith(document.body.cloneNode(true));
        const allowed = new Set(titles);
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent?.trim();
          if (text && !allowed.has(text)) node.textContent = "•••";
        }
        // SVGs may carry names or remote assets as well as ordinary icons.
        document.querySelectorAll("svg").forEach(node => node.remove());
      }, titles);
      await page.locator("[data-kanban-board]").screenshot({ path: output, type: "png", timeout: 5_000 });
    } else await page.screenshot({ path: output, type: "png", timeout: 5_000 });
  } finally {
    await browser?.close();
    process.removeListener("SIGTERM", interrupted);
  }
}

// The packaged entry invokes the same capture case as the existing driver.
if (import.meta.main) await captureTelegramBoard();
