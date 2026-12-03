/**
 * Capture a URL or local HTML file as PNG screenshot(s) or video for Telegram delivery.
 *
 * Usage:
 *   bun scripts/capture-telegram-photo.ts <url-or-path> [--name <base>] [--width 1280] [--height 800] [--full-page]
 *
 * Saves to ~/handoff/<name>.png (or ~/handoff/<name>-1.png, -2.png for multi-page).
 * The output path is printed to stdout for piping into telegram_bot_send_media.
 *
 * For before/after comparison:
 *   bun scripts/capture-telegram-photo.ts --compare <before-url> <after-url> [--name compare]
 *
 * This creates two images: ~/handoff/<name>-before.png and ~/handoff/<name>-after.png.
 *
 * For video recording (captures page load + interactions for --duration ms):
 *   bun scripts/capture-telegram-photo.ts --video <url> [--name evidence] [--duration 5000]
 *
 * Saves ~/handoff/<name>.webm. Playwright records the viewport for the given duration.
 */
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const HANDOFF = path.join(process.env.HOME ?? "/tmp", "handoff");

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    name: { type: "string", default: "evidence" },
    width: { type: "string", default: "1280" },
    height: { type: "string", default: "800" },
    "full-page": { type: "boolean", default: false },
    compare: { type: "boolean", default: false },
    video: { type: "boolean", default: false },
    wait: { type: "string", default: "1000" },
    duration: { type: "string", default: "5000" },
  },
  allowPositionals: true,
  strict: false,
});

const width = parseInt(values.width as string, 10);
const height = parseInt(values.height as string, 10);
const fullPage = values["full-page"] as boolean;
const waitMs = parseInt(values.wait as string, 10);
const baseName = values.name as string;
const isCompare = values.compare as boolean;
const isVideo = values.video as boolean;
const durationMs = parseInt(values.duration as string, 10);

const launchOptions = {
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
  ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
};

function resolveTarget(raw: string): string {
  if (raw.startsWith("http://") || raw.startsWith("https://")) return raw;
  const abs = path.resolve(raw);
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${abs}`);
  return `file://${abs}`;
}

async function captureScreenshot(url: string, outPath: string): Promise<string> {
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
    if (waitMs > 0) await page.waitForTimeout(waitMs);
    await page.screenshot({ path: outPath, fullPage, type: "png" });
    return outPath;
  } finally {
    await browser.close();
  }
}

async function captureVideo(url: string, outPath: string): Promise<string> {
  const videoDir = path.dirname(outPath);
  const browser = await chromium.launch(launchOptions);
  try {
    const context = await browser.newContext({
      viewport: { width, height },
      recordVideo: { dir: videoDir, size: { width, height } },
    });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
    await page.waitForTimeout(durationMs);
    await context.close();
    const videoFile = await page.video()?.path();
    if (videoFile && videoFile !== outPath) {
      fs.renameSync(videoFile, outPath);
    }
    return outPath;
  } finally {
    await browser.close();
  }
}

async function main() {
  fs.mkdirSync(HANDOFF, { recursive: true });

  if (isVideo) {
    if (positionals.length < 1) {
      console.error("--video requires a URL/path");
      process.exit(1);
    }
    const url = resolveTarget(positionals[0]!);
    const outPath = path.join(HANDOFF, `${baseName}.webm`);
    await captureVideo(url, outPath);
    console.log(outPath);
  } else if (isCompare) {
    if (positionals.length < 2) {
      console.error("--compare requires two URLs/paths: <before> <after>");
      process.exit(1);
    }
    const beforeUrl = resolveTarget(positionals[0]!);
    const afterUrl = resolveTarget(positionals[1]!);
    const beforePath = path.join(HANDOFF, `${baseName}-before.png`);
    const afterPath = path.join(HANDOFF, `${baseName}-after.png`);

    const browser = await chromium.launch(launchOptions);
    try {
      const page = await browser.newPage({ viewport: { width, height } });

      await page.goto(beforeUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
      if (waitMs > 0) await page.waitForTimeout(waitMs);
      await page.screenshot({ path: beforePath, fullPage, type: "png" });

      await page.goto(afterUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
      if (waitMs > 0) await page.waitForTimeout(waitMs);
      await page.screenshot({ path: afterPath, fullPage, type: "png" });

      console.log(beforePath);
      console.log(afterPath);
    } finally {
      await browser.close();
    }
  } else {
    if (positionals.length < 1) {
      console.error("Usage: bun scripts/capture-telegram-photo.ts <url-or-path>");
      process.exit(1);
    }
    const url = resolveTarget(positionals[0]!);
    const outPath = path.join(HANDOFF, `${baseName}.png`);
    await captureScreenshot(url, outPath);
    console.log(outPath);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
