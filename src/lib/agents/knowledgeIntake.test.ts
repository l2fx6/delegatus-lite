import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, test } from "bun:test";

/* A private state directory per test; every file is synthetic. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agents-intake-"));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
});
afterAll(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { prepareFileContent, prepareTextContent, runKnowledgeExtraction } = await import("./knowledgeIntake");
const { KnowledgeError, versionDirectory, knowledgeDirectory } = await import("./knowledgeStore");
const { KNOWLEDGE_LIMITS } = await import("./knowledgeLimits");
const { credentialLine, HANGING_WORKER_SOURCE, syntheticPdf, textlessPdf } = await import("./knowledge.fixture");

const AGENT = `agent-${"a".repeat(32)}`;
const encode = (text: string) => new TextEncoder().encode(text);

async function refusal(operation: () => unknown): Promise<InstanceType<typeof KnowledgeError>> {
  try { await operation(); } catch (error) {
    if (error instanceof KnowledgeError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** Nothing of a refused upload stays on disk. */
function shelfFiles(): string[] {
  const root = knowledgeDirectory(AGENT);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true }).map(String).filter(entry => fs.statSync(path.join(root, entry)).isFile());
}

test("a PDF's text is extracted page by page in the worker, and the original is kept beside it with private modes", async () => {
  const pdf = syntheticPdf(["Market insights for October", "Puzzle games rose in new releases"]);
  const content = await prepareFileContent(AGENT, { bytes: pdf, filename: "market-2026-10.pdf", lastModified: Date.parse("2026-10-31T12:00:00Z") });
  expect(content).toMatchObject({
    sourceKind: "file", original: { filename: "market-2026-10.pdf", ext: ".pdf", mime: "application/pdf", bytes: pdf.byteLength },
    extraction: { method: "pdf", pages: 2 }, text: { truncated: false }, scan: [], fileDate: "2026-10-31",
  });
  const folder = versionDirectory(AGENT, content.sourceId, content.versionId);
  const text = fs.readFileSync(path.join(folder, "text.md"), "utf8");
  expect(text).toContain("## Page 1");
  expect(text).toContain("Market insights for October");
  expect(text).toContain("Puzzle games rose in new releases");
  expect(content.text.bytes).toBe(Buffer.byteLength(text));
  expect(fs.readFileSync(path.join(folder, "original.pdf"))).toEqual(Buffer.from(pdf));
  expect(fs.statSync(path.join(folder, "text.md")).mode & 0o777).toBe(0o600);
  expect(fs.statSync(path.join(folder, "original.pdf")).mode & 0o777).toBe(0o600);
  expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
});

test("plain text and Markdown files are read as they are", async () => {
  const markdown = await prepareFileContent(AGENT, { bytes: encode("# Pillars\n\nShort sessions.\n"), filename: "pillars.md" });
  expect(markdown.extraction.method).toBe("markdown");
  expect(fs.readFileSync(path.join(versionDirectory(AGENT, markdown.sourceId, markdown.versionId), "text.md"), "utf8")).toBe("# Pillars\n\nShort sessions.\n");
  const csv = await prepareFileContent(AGENT, { bytes: encode("game,genre\nA,puzzle\n"), filename: "games.csv" });
  expect(csv).toMatchObject({ extraction: { method: "text", pages: null }, original: { mime: "text/csv" } });
});

test("a text addition is stored as text.md; past 1 MB it is refused with a named reason before anything is written", async () => {
  const content = prepareTextContent(AGENT, { text: "Notes on retention." });
  expect(content).toMatchObject({ sourceKind: "text", original: null, text: { bytes: 19, chars: 19, truncated: false }, extraction: { method: "none" } });
  const big = await refusal(() => prepareTextContent(AGENT, { text: "x".repeat(KNOWLEDGE_LIMITS.textBytesPerAddition + 1) }));
  expect(big.code).toBe("agent_knowledge_too_large");
  expect(big.detail).toMatchObject({ limit: KNOWLEDGE_LIMITS.textBytesPerAddition });
  expect((await refusal(() => prepareTextContent(AGENT, { text: "  " }))).code).toBe("agent_knowledge_invalid");
  expect(shelfFiles()).toEqual([`${content.sourceId}/${content.versionId}/text.md`]);
});

test("an upload over 25 MiB, of an unknown type, or whose bytes are not its type is refused before the worker runs", async () => {
  const oversized = await refusal(() => prepareFileContent(AGENT, { bytes: new Uint8Array(KNOWLEDGE_LIMITS.fileBytes + 1), filename: "big.txt" }));
  expect(oversized).toMatchObject({ code: "agent_knowledge_too_large", detail: { limit: KNOWLEDGE_LIMITS.fileBytes, bytes: KNOWLEDGE_LIMITS.fileBytes + 1 } });
  expect((await refusal(() => prepareFileContent(AGENT, { bytes: encode("x"), filename: "sheet.xlsx" }))).code).toBe("agent_knowledge_unsupported_type");
  expect((await refusal(() => prepareFileContent(AGENT, { bytes: encode("not a pdf"), filename: "fake.pdf" }))).code).toBe("agent_knowledge_unsupported_type");
  expect((await refusal(() => prepareFileContent(AGENT, { bytes: encode("PK\u0003\u0004zip"), filename: "notes.txt" }))).code).toBe("agent_knowledge_unsupported_type");
  expect((await refusal(() => prepareFileContent(AGENT, { bytes: new Uint8Array(0), filename: "empty.txt" }))).code).toBe("agent_knowledge_invalid");
  expect(shelfFiles()).toEqual([]);
});

test("a credential in the text refuses the upload by name unless the operator dismissed the warning", async () => {
  const text = `Team notes\n${credentialLine()}\n`;
  const fromText = await refusal(() => prepareTextContent(AGENT, { text }));
  expect(fromText).toMatchObject({ code: "agent_knowledge_credential", detail: { classes: ["credential"] } });
  const fromFile = await refusal(() => prepareFileContent(AGENT, { bytes: encode(text), filename: "notes.txt" }));
  expect(fromFile.code).toBe("agent_knowledge_credential");
  const fromPdf = await refusal(() => prepareFileContent(AGENT, { bytes: syntheticPdf([credentialLine()]), filename: "notes.pdf" }));
  expect(fromPdf.code).toBe("agent_knowledge_credential");
  expect(shelfFiles()).toEqual([]);
  const dismissed = prepareTextContent(AGENT, { text, allowCredential: true });
  expect(dismissed.scan).toEqual(["credential"]);
});

test("extraction failures are reported with their reason and leave no files: a broken PDF, a PDF without text, binary or non-UTF-8 text", async () => {
  const broken = await refusal(() => prepareFileContent(AGENT, { bytes: encode("%PDF-1.4\nthis is not a pdf body\n%%EOF\n"), filename: "broken.pdf" }));
  expect(broken).toMatchObject({ code: "agent_knowledge_extraction_failed", detail: { reason: "invalid_pdf" } });
  const scanned = await refusal(() => prepareFileContent(AGENT, { bytes: textlessPdf(), filename: "scan.pdf" }));
  expect(scanned).toMatchObject({ code: "agent_knowledge_extraction_failed", detail: { reason: "no_text" } });
  const binary = await refusal(() => prepareFileContent(AGENT, { bytes: new Uint8Array([0x61, 0x00, 0x62]), filename: "data.txt" }));
  expect(binary).toMatchObject({ code: "agent_knowledge_extraction_failed", detail: { reason: "binary" } });
  const latin1 = await refusal(() => prepareFileContent(AGENT, { bytes: new Uint8Array([0x63, 0x61, 0x66, 0xe9]), filename: "cafe.txt" }));
  expect(latin1).toMatchObject({ code: "agent_knowledge_extraction_failed", detail: { reason: "invalid_utf8" } });
  expect(shelfFiles()).toEqual([]);
});

test("extraction is bounded in time: a worker past its deadline is killed and the upload refused with reason timeout", async () => {
  const worker = path.join(sandbox, "hanging-worker.ts");
  fs.writeFileSync(worker, HANGING_WORKER_SOURCE);
  const started = performance.now();
  const timeout = await refusal(() => prepareFileContent(AGENT, { bytes: encode("plain"), filename: "slow.txt" }, { workerEntry: worker, timeoutMs: 300 }));
  expect(timeout).toMatchObject({ code: "agent_knowledge_extraction_failed", detail: { reason: "timeout" } });
  expect(performance.now() - started).toBeLessThan(10_000);
  expect(shelfFiles()).toEqual([]);
});

test("extraction is bounded in size: text past 1 MB per version is cut with a visible note, the original kept whole", async () => {
  const line = "Puzzle market line.\n";
  const long = line.repeat(Math.ceil((KNOWLEDGE_LIMITS.textBytesPerVersion + 50_000) / line.length));
  const content = await prepareFileContent(AGENT, { bytes: encode(long), filename: "long.txt" });
  const folder = versionDirectory(AGENT, content.sourceId, content.versionId);
  const text = fs.readFileSync(path.join(folder, "text.md"), "utf8");
  expect(content.text.truncated).toBe(true);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(KNOWLEDGE_LIMITS.textBytesPerVersion);
  expect(text).toContain("Delegatus cut the extracted text here");
  expect(fs.statSync(path.join(folder, "original.txt")).size).toBe(Buffer.byteLength(long));
});

test("a missing worker or one that prints nothing is reported, never read as success", async () => {
  const silent = path.join(sandbox, "silent-worker.ts");
  fs.writeFileSync(silent, "process.exit(0);\n");
  const input = path.join(sandbox, "input.txt");
  fs.writeFileSync(input, "x");
  await expect(runKnowledgeExtraction("text", input, path.join(sandbox, "out-silent.md"), { workerEntry: silent })).rejects.toMatchObject({ code: "agent_knowledge_extraction_failed", detail: { reason: "worker_failed" } });
  await expect(runKnowledgeExtraction("text", input, path.join(sandbox, "out-missing.md"), { workerEntry: path.join(sandbox, "absent-worker.ts") })).rejects.toMatchObject({ code: "agent_knowledge_extraction_failed" });
});
