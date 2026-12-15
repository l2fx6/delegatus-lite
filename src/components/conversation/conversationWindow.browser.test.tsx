import { describe, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LaunchOptions } from "playwright-core";

import { translate, type Locale } from "@/lib/i18n";
import { browserCase, caseChromium as chromium, openFixture, serveEvidenceFixture } from "@/components/kanban/issue1695BrowserHarness";

/*
 * The one rendered-evidence driver for the conversation window. Every case
 * here runs the production conversation components over rendered fixtures,
 * against the production stylesheet in Chromium, and is gated by its
 * environment variable, so a plain `bun test` loads this file and skips every
 * case:
 *
 *   LLV_CONVERSATION_BROWSER_TEST=1 CHROME_BIN=<chromium> \
 *     bun test src/components/conversation/conversationWindow.browser.test.tsx
 *
 * Screenshots go to `$LLV_EVIDENCE_DIR/<case>` (`.artifacts/<case>` without
 * it); bundles and other scratch to the system temporary directory. Run it in
 * isolated state: a private HOME, TMPDIR, XDG_CONFIG_HOME and LLV_STATE_DIR.
 *
 * Restored under its name from before the lite fork's removal (707b7474b);
 * the cases that lived here drew surfaces the fork no longer has. Add a
 * conversation-window issue's rendered evidence as a `describe` block here
 * rather than as a new file (#1761).
 */

/* A case's timeout fails that case alone (see `browserCase` in the harness). */
const browserTest = browserCase(process.env.LLV_CONVERSATION_BROWSER_TEST === "1");
const LAUNCH: LaunchOptions = {
  headless: true,
  args: [
    "--no-sandbox",
    /* A synthetic microphone: Chromium's fake capture device plays a generated
       tone, and the permission prompt answers itself. No real input device is
       opened. */
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
  ],
  ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
};
const FIXTURE = "src/components/conversation/conversationWindowEvidence.fixture.tsx";

function evidenceDir(name: string): string {
  const dir = path.join(process.env.LLV_EVIDENCE_DIR ?? path.resolve(".artifacts"), name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/* The draft the fixture seeds (conversationWindowEvidence.fixture.tsx), the
   word the caret is put after, and what the stubbed transcription answers. */
const VOICE: Record<Locale, { draft: string; caretBefore: string; spoken: string; inserted: string }> = {
  en: { draft: "Please review the release notes.", caretBefore: " the release", spoken: "carefully", inserted: "Please review carefully the release notes." },
  uk: { draft: "Перегляньте нотатки до релізу.", caretBefore: " нотатки", spoken: "уважно", inserted: "Перегляньте уважно нотатки до релізу." },
};

/* What the composer posted to /api/transcribe, read off the multipart body. */
interface TranscribePost { polish: string | null; filename: string | null; riff: string; wave: string; channels: number; sampleRate: number; bitsPerSample: number; bytes: number }

async function readTake(request: Request): Promise<TranscribePost> {
  const form = await request.formData();
  const file = form.get("file");
  const bytes = file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  const polish = form.get("polish");
  return {
    polish: typeof polish === "string" ? polish : null,
    filename: file instanceof File ? file.name : null,
    riff: ascii(0, 4), wave: ascii(8, 12),
    channels: bytes.length >= 44 ? view.getUint16(22, true) : 0,
    sampleRate: bytes.length >= 44 ? view.getUint32(24, true) : 0,
    bitsPerSample: bytes.length >= 44 ? view.getUint16(34, true) : 0,
    bytes: bytes.length,
  };
}

describe("voice dictation in the composer (fork, docs/fork/dictation.md)", () => {
  browserTest("idle, recording with its timer, the tidy toggle, transcribing, insertion at the caret and cancel, in en and uk, light and dark, desktop and phone", async () => {
    const out = evidenceDir("voice-dictation");
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "voice-dictation-"));
    let spoken = "";
    let warms = 0;
    const posts: TranscribePost[] = [];
    /* Each take's answer waits for the driver, so the transcribing state stays on screen to be framed. */
    let release: (() => void) | null = null;
    const served = await serveEvidenceFixture(work, FIXTURE, {
      "/api/transcribe": async (request: Request) => {
        if (new URL(request.url).searchParams.get("warm") === "1") {
          warms++;
          return Response.json({ text: "" });
        }
        posts.push(await readTake(request));
        await new Promise<void>((resolve) => { release = resolve; });
        release = null;
        return Response.json({ text: spoken });
      },
    });
    const browser = await chromium.launch(LAUNCH);
    const frames: { file: string; lang: Locale; theme: string; view: string; state: string }[] = [];
    try {
      for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const view of [
        { name: "desktop", width: 1000, height: 520, touch: false },
        { name: "phone", width: 390, height: 844, touch: true },
      ]) {
        const voice = VOICE[lang];
        spoken = voice.spoken;
        warms = 0;
        posts.length = 0;
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=voice-dictation&lang=${lang}`, { width: view.width, height: view.height }, theme, lang, "no-preference", view.touch);
        const shot = async (state: string) => {
          await page.mouse.move(1, 1);
          const file = `${lang}-${theme}-${view.name}-${String(frames.filter((frame) => frame.lang === lang && frame.theme === theme && frame.view === view.name).length + 1)}-${state}.png`;
          await page.screenshot({ path: path.join(out, file), fullPage: true });
          frames.push({ file, lang, theme, view: view.name, state });
        };
        /* The tidy toggle's colour against a probe of the role class, with the pointer off the button. */
        const toggleColour = async () => {
          await page.mouse.move(1, 1);
          return page.evaluate(() => getComputedStyle(document.querySelector("[data-fork-dictation-polish]")!).color);
        };
        const roleColour = (role: string) => page.evaluate((name) => {
          const probe = document.body.appendChild(document.createElement("span"));
          probe.className = name;
          const colour = getComputedStyle(probe).color;
          probe.remove();
          return colour;
        }, role);
        try {
          const field = page.locator("textarea").first();
          const mic = page.locator("[data-fork-dictation]").first();
          await page.waitForFunction((draft) => document.querySelector<HTMLTextAreaElement>("textarea")?.value === draft, voice.draft);

          // Idle: one microphone beside Send, named for what it does.
          expect(await page.locator("[data-fork-dictation]").count()).toBe(1);
          expect(await mic.getAttribute("data-fork-dictation")).toBe("idle");
          expect(await mic.getAttribute("aria-label")).toBe(translate(lang, "mic.dictate"));
          await shot("idle");

          // The caret sits inside the draft, where the spoken word should land.
          const caret = voice.draft.indexOf(voice.caretBefore);
          await field.evaluate((element, at) => { const area = element as HTMLTextAreaElement; area.focus(); area.setSelectionRange(at, at); }, caret);

          // Recording: cancel, the tidy toggle (on by default) and the stop button with its timer.
          await mic.click();
          const recording = page.locator("[data-fork-dictation=recording]");
          await recording.waitFor();
          await page.waitForFunction(() => /\b0:02\b/.test(document.querySelector("[data-fork-dictation=recording]")?.textContent ?? ""));
          const toggle = recording.locator("[data-fork-dictation-polish]");
          expect(await toggle.getAttribute("aria-pressed")).toBe("true");
          expect(await toggle.getAttribute("aria-label")).toBe(translate(lang, "fork.dictation.polish.toggle"));
          expect(await recording.getByRole("button", { name: translate(lang, "mic.cancel") }).count()).toBe(1);
          expect(await recording.getByRole("button", { name: translate(lang, "mic.stopRecognize") }).count()).toBe(1);
          expect(warms).toBe(1);
          expect(await toggleColour()).toEqual(await roleColour("text-accent"));
          await shot("recording-timer");

          // The toggle turns the Haiku pass off for this take: the post carries no polish flag.
          await toggle.click();
          await page.waitForFunction(() => document.querySelector("[data-fork-dictation-polish]")?.getAttribute("aria-pressed") === "false");
          expect(await toggle.getAttribute("data-fork-dictation-polish")).toBe("off");
          expect(await toggleColour()).toEqual(await roleColour("text-muted"));
          await shot("toggle-off");

          // Transcribing: the take is posted and the button is busy until the answer comes.
          await recording.getByRole("button", { name: translate(lang, "mic.stopRecognize") }).click();
          const busy = page.locator("[data-fork-dictation=transcribing]");
          await busy.waitFor();
          await page.waitForFunction(() => document.querySelector("[data-fork-dictation=transcribing]")?.getAttribute("aria-busy") === "true");
          expect(await busy.getAttribute("aria-label")).toBe(translate(lang, "mic.recognizing"));
          expect(await busy.isDisabled()).toBe(true);
          for (let i = 0; i < 100 && posts.length === 0; i++) await Bun.sleep(50);
          expect(posts.length).toBe(1);
          await shot("busy");

          // The answer lands at the caret, set off by spaces, and the caret follows it.
          (release as (() => void) | null)?.();
          await page.locator("[data-fork-dictation=idle]").waitFor();
          await page.waitForFunction((text) => document.querySelector<HTMLTextAreaElement>("textarea")?.value === text, voice.inserted);
          await page.waitForFunction((at) => document.querySelector<HTMLTextAreaElement>("textarea")?.selectionStart === at, caret + 1 + voice.spoken.length);
          await shot("inserted");

          const [take] = posts;
          expect(take).toMatchObject({ polish: null, filename: "dictation.wav", riff: "RIFF", wave: "WAVE", channels: 1, sampleRate: 16_000, bitsPerSample: 16 });
          // At least the two seconds the timer showed, as 16-bit 16 kHz mono after the 44-byte header.
          expect(take!.bytes).toBeGreaterThanOrEqual(44 + 2 * 16_000 * 2);

          // Cancel: a second take dropped with its button posts nothing and leaves the text alone.
          await mic.click();
          await recording.waitFor();
          await page.waitForFunction(() => /\b0:01\b/.test(document.querySelector("[data-fork-dictation=recording]")?.textContent ?? ""));
          await recording.getByRole("button", { name: translate(lang, "mic.cancel") }).click();
          await page.locator("[data-fork-dictation=idle]").waitFor();
          // Esc drops a take the same way, wherever the focus is.
          await mic.click();
          await recording.waitFor();
          await page.keyboard.press("Escape");
          await page.locator("[data-fork-dictation=idle]").waitFor();
          await Bun.sleep(300);
          expect(posts.length).toBe(1);
          expect(await field.inputValue()).toBe(voice.inserted);
          await shot("cancelled");

          expect(pageErrors).toEqual([]);
        } finally {
          (release as (() => void) | null)?.();
          await context.close();
        }
      }
      fs.writeFileSync(path.join(out, "frames.json"), `${JSON.stringify({ case: "voice-dictation", fixture: FIXTURE, frames }, null, 2)}\n`);
      expect(frames.length).toBe(2 * 2 * 2 * 6);
    } finally {
      await browser.close();
      served.stop();
      fs.rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);
});
