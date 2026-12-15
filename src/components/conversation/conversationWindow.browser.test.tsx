import { describe, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LaunchOptions, Locator } from "playwright-core";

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

describe("voice dictation in the production composer", () => {
  browserTest("voice states, insertion intentions and actual touch feedback across locales, themes and widths", async () => {
    const out = evidenceDir("voice-dictation");
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "voice-dictation-"));
    let response: { text?: string; polished?: boolean; unavailable?: string } = {};
    let status = 200;
    const posts: TranscribePost[] = [];
    let release = null as (() => void) | null;
    const served = await serveEvidenceFixture(work, FIXTURE, {
      "/api/transcribe": async (request: Request) => {
        if (new URL(request.url).searchParams.get("warm") === "1") return Response.json({ text: "" });
        posts.push(await readTake(request));
        await new Promise<void>((resolve) => { release = resolve; });
        release = null;
        return Response.json(response, { status });
      },
    });
    const browser = await chromium.launch(LAUNCH);
    const frames: { file: string; lang: Locale; theme: string; view: { width: number; height: number; touch: boolean }; state: string }[] = [];
    const metrics: object[] = [];
    try {
      for (const lang of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) for (const view of [
        { width: 1440, height: 900, touch: false },
        { width: 1000, height: 700, touch: false },
        { width: 700, height: 800, touch: false },
        { width: 390, height: 844, touch: true },
      ]) {
        const voice = VOICE[lang];
        response = { text: voice.spoken };
        status = 200;
        posts.length = 0;
        const { context, page, pageErrors } = await openFixture(browser, `${served.base}?case=voice-dictation&holdMic=1&lang=${lang}`, view, theme, lang, "reduce", view.touch, 1, new Date("2026-12-15T12:00:00Z"));
        const act = (control: Locator) => view.touch ? control.tap() : control.click();
        let sequence = 0;
        const shot = async (state: string) => {
          // Keep the real post-tap pointer state, including any sticky :hover.
          const file = `${lang}-${theme}-w${view.width}-${++sequence}-${state}.png`;
          if (state === "connecting") await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          const measured = await page.evaluate(() => {
            const box = (el: Element) => {
              const b = el.getBoundingClientRect();
              return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom };
            };
            const textBoxes = (el: Element) => {
              const range = document.createRange(); range.selectNodeContents(el);
              return Array.from(range.getClientRects()).map(r => ({ x: r.x, y: r.y, right: r.right, bottom: r.bottom }));
            };
            const contrast = (fg: string, bg: string) => {
              const lum = (color: string) => {
                const rgb = color.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(c => { c /= 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
                return rgb[0]! * .2126 + rgb[1]! * .7152 + rgb[2]! * .0722;
              };
              const a = lum(fg), b = lum(bg); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
            };
            const effectiveBackground = (el: Element): string => {
              const color = getComputedStyle(el).backgroundColor;
              return color === "rgba(0, 0, 0, 0)" && el.parentElement ? effectiveBackground(el.parentElement) : color;
            };
            // Contrast is measured after the control's opacity composites over
            // its surface: a hover fade can fail while raw CSS colours pass.
            const visibleContrast = (el: Element) => {
              const style = getComputedStyle(el);
              const behind = el.parentElement ? effectiveBackground(el.parentElement) : "rgb(255, 255, 255)";
              const opacity = Number(style.opacity);
              const blend = (color: string) => {
                const rgb = color.match(/[\d.]+/g)!.slice(0, 3).map(Number);
                const base = behind.match(/[\d.]+/g)!.slice(0, 3).map(Number);
                return `rgb(${rgb.map((c, i) => c * opacity + base[i]! * (1 - opacity)).join(",")})`;
              };
              return contrast(blend(style.color), blend(effectiveBackground(el)));
            };
            const controls = Array.from(document.querySelectorAll("[data-evidence-case] button")).map(el => ({ label: el.getAttribute("aria-label"), ...box(el) }));
            const tips = Array.from(document.querySelectorAll('[role="tooltip"]')).map(el => ({ ...box(el), text: el.textContent, ranges: textBoxes(el) }));
            const stop = document.querySelector("[data-fork-dictation-stop]");
            const busy = document.querySelector('[data-fork-dictation="transcribing"], [data-fork-dictation="starting"]');
            const toggle = document.querySelector("[data-fork-dictation-polish]");
            const notice = document.querySelector('[data-testid="composer-status"]');
            return {
              width: innerWidth, height: innerHeight, docWidth: document.documentElement.scrollWidth, controls, tips,
              timerContrast: stop ? visibleContrast(stop) : null,
              noticeContrast: notice ? visibleContrast(notice) : null,
              spinnerContrast: busy ? visibleContrast(busy) : null,
              toggle: toggle ? { color: getComputedStyle(toggle).color, background: getComputedStyle(toggle).backgroundColor, pressed: toggle.getAttribute("aria-pressed") } : null,
              notice: notice ? { text: notice.textContent, ...box(notice), ranges: textBoxes(notice) } : null,
            };
          });
          expect(measured.docWidth).toBeLessThanOrEqual(view.width);
          for (const c of measured.controls) {
            expect(c.x).toBeGreaterThanOrEqual(0); expect(c.right).toBeLessThanOrEqual(view.width);
            expect(c.y).toBeGreaterThanOrEqual(0); expect(c.bottom).toBeLessThanOrEqual(view.height);
          }
          for (let i = 0; i < measured.controls.length; i++) for (let j = i + 1; j < measured.controls.length; j++) {
            const a = measured.controls[i]!, b = measured.controls[j]!;
            const overlap = Math.max(0, Math.min(a.right, b.right) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y));
            expect(overlap).toBe(0);
          }
          for (const tip of measured.tips) {
            expect(tip.w).toBeLessThanOrEqual(320);
            for (const r of [tip, ...tip.ranges]) { expect(r.x).toBeGreaterThanOrEqual(0); expect(r.right).toBeLessThanOrEqual(view.width); expect(r.y).toBeGreaterThanOrEqual(0); expect(r.bottom).toBeLessThanOrEqual(view.height); }
          }
          if (measured.notice) for (const r of measured.notice.ranges) {
            expect(r.x).toBeGreaterThanOrEqual(0); expect(r.right).toBeLessThanOrEqual(view.width);
            expect(r.y).toBeGreaterThanOrEqual(measured.notice.y); expect(r.bottom).toBeLessThanOrEqual(Math.min(view.height, measured.notice.bottom) + 1);
          }
          if (measured.timerContrast !== null) expect(measured.timerContrast).toBeGreaterThanOrEqual(4.5);
          if (measured.spinnerContrast !== null) expect(measured.spinnerContrast).toBeGreaterThanOrEqual(3);
          if (view.touch) for (const c of measured.controls) expect(c.h).toBeGreaterThanOrEqual(44);
          await page.screenshot({ path: path.join(out, file), fullPage: true });
          if (state === "connecting") {
            expect(measured.notice?.text).toBe(translate(lang, "mic.connecting"));
            expect(measured.noticeContrast).toBeGreaterThanOrEqual(4.5);
          }
          frames.push({ file, lang, theme, view, state }); metrics.push({ file, ...measured });
        };
        const field = page.locator("textarea").first();
        const idle = page.locator('[data-fork-dictation="idle"]');
        const recording = page.locator('[data-fork-dictation="recording"]');
        const toggle = page.locator("[data-fork-dictation-polish]");
        const notice = page.getByTestId("composer-status");
        const roleColour = (role: string) => page.evaluate((name) => {
          const probe = document.body.appendChild(document.createElement("span")); probe.className = name;
          const color = getComputedStyle(probe).color; probe.remove(); return color;
        }, role);
        const fresh = async () => {
          await page.reload(); await field.waitFor();
          await page.waitForFunction(draft => document.querySelector<HTMLTextAreaElement>("textarea")?.value === draft, voice.draft);
        };
        let capturedConnecting = false;
        const start = async () => {
          await page.evaluate(() => { (window as unknown as Window & { evidenceAudioSamples: number }).evidenceAudioSamples = 0; });
          await act(idle);
          const connecting = page.locator('[data-fork-dictation="starting"]');
          await connecting.waitFor();
          expect(await connecting.isDisabled()).toBe(true);
          expect(await connecting.getAttribute("aria-busy")).toBe("true");
          expect(await connecting.getAttribute("aria-label")).toBe(translate(lang, "mic.connecting"));
          if (!capturedConnecting) { await shot("connecting"); capturedConnecting = true; }
          await page.evaluate(() => {
            const control = window as Window & { releaseEvidenceMicrophone?: (failure?: "denied" | "noMic") => void };
            if (!control.releaseEvidenceMicrophone) throw new Error("synthetic microphone is not held");
            control.releaseEvidenceMicrophone();
          });
          await recording.waitFor();
          // The fixture freezes performance.now; a delayed timer cannot skip
          // this explicitly stepped value. Audio readiness is independent.
          await page.evaluate(() => (window as unknown as Window & { advanceRecordingClock: () => void }).advanceRecordingClock());
          await page.waitForFunction(() => /0:02/.test(document.querySelector('[data-fork-dictation="recording"]')?.textContent ?? ""));
        };
        const stop = async () => {
          // Real synthetic audio is gathered; no operator device or real transcription.
          await page.waitForFunction(samples => (window as unknown as Window & { evidenceAudioSamples: number }).evidenceAudioSamples >= samples, posts.length === 0 ? 96_000 : 24_576);
          await act(page.locator("[data-fork-dictation-stop]"));
          await page.locator('[data-fork-dictation="transcribing"]').waitFor();
          await page.waitForFunction(() => document.querySelector('[data-fork-dictation="transcribing"]')?.getAttribute("aria-busy") === "true");
          for (let i = 0; i < 100 && !release; i++) await Bun.sleep(25);
          expect(release).not.toBeNull();
        };
        const answer = async () => { release!(); await idle.waitFor(); };
        try {
          await fresh();
          await shot("idle");
          if (!view.touch) { await idle.hover(); await page.getByRole("tooltip").waitFor(); await shot("idle-hint"); }
          // The untouched production textarea reports 0, but nobody chose it.
          expect(await field.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(0);
          await start();
          await shot("recording-timer");
          if (!view.touch) { await toggle.hover(); await page.getByRole("tooltip").waitFor(); await shot("polish-on-hint"); }
          if (view.touch) expect(await notice.textContent()).toBe(translate(lang, "fork.dictation.polish.statusOn"));
          await act(toggle);
          expect(await toggle.getAttribute("aria-pressed")).toBe("false");
          if (view.touch) expect(await toggle.evaluate(el => getComputedStyle(el).color)).toBe(await roleColour("text-muted"));
          expect(await notice.textContent()).toBe(translate(lang, "fork.dictation.polish.statusOff"));
          await shot("polish-off-after-activation");
          if (!view.touch) { await page.mouse.move(1, 1); await toggle.hover(); await page.getByRole("tooltip").waitFor(); await shot("polish-off-hint"); }
          await stop();
          expect(await page.locator('[data-fork-dictation="transcribing"]').innerText()).toBe(translate(lang, "mic.recognizing"));
          await shot("transcribing");
          await answer();
          expect(await field.inputValue()).toBe(`${voice.draft} ${voice.spoken}`);
          await shot("untouched-appends");
          expect(posts[0]).toMatchObject({ polish: null, filename: "dictation.wav", riff: "RIFF", wave: "WAVE", channels: 1, sampleRate: 16_000, bitsPerSample: 16 });
          expect(posts[0]!.bytes).toBeGreaterThanOrEqual(44 + 2 * 16_000 * 2);

          // Explicit caret at zero, middle caret and selected text use actual keyboard input.
          for (const intention of ["zero", "middle", "selection"] as const) {
            await fresh(); await act(field); await page.keyboard.press("Home");
            await field.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(0, 0));
            let expected: string;
            if (intention === "zero") expected = `${voice.spoken} ${voice.draft}`;
            else {
              const caret = voice.draft.indexOf(voice.caretBefore);
              for (let i = 0; i < caret; i++) await page.keyboard.press("ArrowRight");
              if (intention === "selection") {
                for (let i = caret; i < voice.draft.length; i++) await page.keyboard.press("Shift+ArrowRight");
                expected = `${voice.draft.slice(0, caret)} ${voice.spoken}`;
              } else expected = voice.inserted;
            }
            await start(); await stop(); await answer();
            expect(await field.inputValue()).toBe(expected);
            await shot(`explicit-${intention}`);
          }
          await fresh(); await start(); await act(toggle); // Restore polish to on, saved off above.
          response = { text: voice.spoken, polished: false };
          await stop(); await answer();
          expect(await field.inputValue()).toBe(`${voice.draft} ${voice.spoken}`);
          expect(await notice.textContent()).toBe(translate(lang, "fork.dictation.unpolished"));
          expect(posts.at(-1)!.polish).toBe("1"); await shot("unpolished");
          for (const error of ["binary", "model", "failed"] as const) {
            response = { unavailable: error }; status = 503;
            await fresh(); await start(); await stop(); await answer();
            expect(await field.inputValue()).toBe(voice.draft);
            expect(await notice.textContent()).toBe(translate(lang, `fork.dictation.error.${error}`)); await shot(`error-${error}`);
          }
          for (const error of ["denied", "noMic"] as const) {
            await fresh();
            await act(idle);
            await page.locator('[data-fork-dictation="starting"]').waitFor();
            await page.evaluate(failure => {
              const control = window as Window & { releaseEvidenceMicrophone?: (failure?: "denied" | "noMic") => void };
              if (!control.releaseEvidenceMicrophone) throw new Error("synthetic microphone is not held");
              control.releaseEvidenceMicrophone(failure);
            }, error);
            await idle.waitFor(); await notice.waitFor();
            expect(await notice.textContent()).toBe(translate(lang, `fork.dictation.error.${error}`)); await shot(`error-${error}`);
          }
          await fresh(); const count = posts.length;
          await start();
          await page.waitForFunction(() => (window as unknown as Window & { evidenceAudioSamples: number }).evidenceAudioSamples >= 24_576);
          await act(recording.getByRole("button", { name: translate(lang, "mic.cancel") })); await idle.waitFor();
          await start();
          await page.waitForFunction(() => (window as unknown as Window & { evidenceAudioSamples: number }).evidenceAudioSamples >= 24_576);
          await page.keyboard.press("Escape"); await idle.waitFor();
          expect(posts.length).toBe(count); expect(await field.inputValue()).toBe(voice.draft); await shot("cancelled");
          // A denied persistence API must not undo the choice for this tab
          // or leak a polish request on the following take.
          await page.evaluate(() => {
            Object.defineProperty(Storage.prototype, "getItem", { value() { throw new Error("synthetic storage denial"); } });
            Object.defineProperty(Storage.prototype, "setItem", { value() { throw new Error("synthetic storage denial"); } });
          });
          response = { text: voice.spoken }; status = 200;
          await start(); await act(toggle);
          expect(await toggle.getAttribute("aria-pressed")).toBe("false");
          await stop(); await answer();
          expect(posts.at(-1)!.polish).toBeNull();
          await start(); expect(await toggle.getAttribute("aria-pressed")).toBe("false");
          await stop(); await answer(); expect(posts.at(-1)!.polish).toBeNull();
          await start(); await act(toggle); expect(await toggle.getAttribute("aria-pressed")).toBe("true");
          await stop(); await answer(); expect(posts.at(-1)!.polish).toBe("1");
          expect(pageErrors).toEqual([]);
        } finally { release?.(); await context.close(); }
      }
      const connectingFrames = frames.filter(frame => frame.state === "connecting");
      expect(connectingFrames).toHaveLength(16);
      expect(new Set(connectingFrames.map(frame => `${frame.lang}/${frame.theme}/${frame.view.width}`)).size).toBe(16);
      expect(frames).toHaveLength(292); // The existing 276 states plus one connecting frame per combination.
      fs.writeFileSync(path.join(out, "frames.json"), JSON.stringify({ case: "voice-dictation", fixture: FIXTURE, frames }, null, 2));
      fs.writeFileSync(path.join(out, "metrics.json"), JSON.stringify(metrics, null, 2));
    } finally { release?.(); await browser.close(); served.stop(); fs.rmSync(work, { recursive: true, force: true }); }
  }, 360_000);
});
