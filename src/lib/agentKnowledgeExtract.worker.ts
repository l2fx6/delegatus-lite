/**
 * The knowledge shelf's extraction worker (docs/design/agents-entity.md §4.1,
 * §4.6). One owned child process per file: it reads the original, writes the
 * extracted text, and prints one JSON line. The parent
 * (`src/lib/agents/knowledgeIntake.ts`) bounds it in time, kills it at the
 * deadline and reads at most a few kilobytes of its output.
 *
 * Arguments: <method pdf|text|markdown> <input file> <output file> <max text bytes> <max pages> <max input bytes>.
 *
 * It imports no state module and resolves no state directory; it touches only
 * the two files it was given. Failures print a reason code, never file text.
 */
import fs from "node:fs/promises";

type Reason = "too_large" | "invalid_utf8" | "binary" | "invalid_pdf" | "encrypted" | "no_text" | "worker_failed";

const [method, input, output, maxTextArg, maxPagesArg, maxInputArg] = process.argv.slice(2);
const maxText = Number(maxTextArg);
const maxPages = Number(maxPagesArg);
const maxInput = Number(maxInputArg);
const NOTE = "\n\n[Delegatus cut the extracted text here: it passed the 1 MB limit per version. The original file is kept.]\n";
const PAGES_NOTE = (read: number, total: number) => `\n\n[Delegatus read the first ${read} of ${total} pages; the rest were not extracted. The original file is kept.]\n`;

function publish(message: object): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function fail(reason: Reason): never {
  publish({ ok: false, reason });
  process.exit(0);
}

/** Cut `text` to `max` UTF-8 bytes at a character boundary, leaving room for `note`. */
function cut(text: string, max: number, note: string): string {
  const room = max - Buffer.byteLength(note, "utf8");
  let bytes = 0, end = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > room) break;
    bytes += size;
    end += character.length;
  }
  return text.slice(0, end) + note;
}

async function extractText(bytes: Uint8Array): Promise<{ text: string; truncated: boolean; pages: null }> {
  if (bytes.includes(0)) fail("binary");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes); }
  catch { fail("invalid_utf8"); }
  if (!text.trim()) fail("no_text");
  if (Buffer.byteLength(text, "utf8") <= maxText) return { text, truncated: false, pages: null };
  return { text: cut(text, maxText, NOTE), truncated: true, pages: null };
}

async function extractPdf(bytes: Uint8Array): Promise<{ text: string; truncated: boolean; pages: number }> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loading = getDocument({ data: bytes, isEvalSupported: false, useSystemFonts: false, stopAtErrors: true, verbosity: 0 } as Parameters<typeof getDocument>[0]);
  let document: Awaited<typeof loading.promise>;
  try { document = await loading.promise; }
  catch (error) {
    await loading.destroy().catch(() => {});
    fail(error instanceof Error && error.name === "PasswordException" ? "encrypted" : "invalid_pdf");
  }
  try {
    const total = document.numPages;
    if (!Number.isInteger(total) || total < 1) fail("invalid_pdf");
    const reading = Math.min(total, maxPages);
    const parts: string[] = [];
    let bytesSoFar = 0, truncated = false, read = 0;
    for (let number = 1; number <= reading; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("").trim();
      page.cleanup();
      read = number;
      if (!text) continue;
      const part = `${parts.length ? "\n\n" : ""}## Page ${number}\n\n${text}`;
      parts.push(part);
      bytesSoFar += Buffer.byteLength(part, "utf8");
      if (bytesSoFar > maxText) { truncated = true; break; }
    }
    if (!parts.length) fail("no_text");
    let text = parts.join("");
    if (truncated) text = cut(text, maxText, NOTE);
    else if (read < total) {
      const note = PAGES_NOTE(read, total);
      text = Buffer.byteLength(text + note, "utf8") > maxText ? cut(text, maxText, note) : text + note;
      truncated = true;
    }
    return { text, truncated, pages: total };
  } finally {
    await loading.destroy().catch(() => {});
  }
}

try {
  const stat = await fs.stat(input!);
  if (!stat.isFile() || stat.size > maxInput) fail("too_large");
  const bytes = new Uint8Array(await fs.readFile(input!));
  const result = method === "pdf" ? await extractPdf(bytes) : method === "text" || method === "markdown" ? await extractText(bytes) : fail("worker_failed");
  await fs.writeFile(output!, result.text, { encoding: "utf8", mode: 0o600, flag: "wx" });
  publish({ ok: true, bytes: Buffer.byteLength(result.text, "utf8"), chars: result.text.length, truncated: result.truncated, pages: result.pages });
} catch {
  publish({ ok: false, reason: "worker_failed" });
}
