import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { staticSensitiveClasses, type StaticFindingClass } from "@/lib/privacy/staticDetectors";

import { KNOWLEDGE_FILE_TYPES, KNOWLEDGE_LIMITS } from "./knowledgeLimits";
import {
  discardPreparedContent,
  KnowledgeError,
  mintKnowledgeId,
  versionDirectory,
  type KnowledgeExtractionMethod,
  type PreparedKnowledgeContent,
} from "./knowledgeStore";

/**
 * Intake (docs/design/agents-entity.md §4.1, §4.5, §4.6): turn an upload or a
 * text into one version's files and its metadata, ready for the store.
 *
 * - Size is checked before anything is written: 25 MiB per file, 1 MB per text.
 * - A file's type comes from its extension and is checked against its bytes.
 * - Extraction runs in an owned child process (`agentKnowledgeExtract.worker.ts`)
 *   under a deadline; at the deadline it is killed and the upload is refused
 *   with `agent_knowledge_extraction_failed` and reason `timeout`. Every other
 *   failure is refused the same way with its own reason: nothing is stored
 *   from a file whose text could not be read, and nothing is swallowed.
 * - The text is scanned with the publication gate's detectors. A credential
 *   refuses the addition (`agent_knowledge_credential`); the operator may
 *   dismiss that warning for an upload of their own, a tool never can. Other
 *   classes are kept on the version.
 *
 * Files are written straight to the version's own folder with 0700 folders
 * and 0600 files (§8); any refusal removes the folder again, with the
 * folders above it that it left empty.
 */

export type ExtractionFailureReason = "timeout" | "too_large" | "invalid_utf8" | "binary" | "invalid_pdf" | "encrypted" | "no_text" | "worker_failed" | "unavailable";

const EXTRACTION_MESSAGES: Record<ExtractionFailureReason, string> = {
  timeout: "reading the file took longer than the 30-second limit",
  too_large: "the file is larger than the extraction limit",
  invalid_utf8: "the file is not valid UTF-8 text",
  binary: "the file holds binary data, not text",
  invalid_pdf: "the PDF could not be read",
  encrypted: "the PDF is password-protected",
  no_text: "the file holds no text that could be extracted (a scanned PDF needs OCR first)",
  worker_failed: "the extraction worker failed",
  unavailable: "the extraction worker is not installed",
};

function extractionFailed(reason: ExtractionFailureReason): KnowledgeError {
  return new KnowledgeError("agent_knowledge_extraction_failed", `the file's text could not be extracted: ${EXTRACTION_MESSAGES[reason]}`, { reason });
}

/** The privacy classes in a text, as the publication gate reads them. */
export function scanKnowledgeText(text: string): StaticFindingClass[] {
  return [...staticSensitiveClasses(text.normalize("NFKC"))].sort();
}

function sha256(bytes: Uint8Array | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function writePrivate(file: string, bytes: Uint8Array | string): void {
  fs.writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
}

function makeVersionDirectory(agentId: string, sourceId: string, versionId: string): string {
  const directory = versionDirectory(agentId, sourceId, versionId);
  fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  fs.mkdirSync(directory, { mode: 0o700 });
  return directory;
}

function checkCredential(scan: StaticFindingClass[], allowCredential: boolean): void {
  if (scan.includes("credential") && !allowCredential) {
    throw new KnowledgeError("agent_knowledge_credential", "the text looks like it holds a credential; remove it, or dismiss this warning to add it anyway", { classes: scan });
  }
}

export interface TextIntake {
  text: unknown;
  /** Set for a new version of an existing source. */
  sourceId?: string;
  /** The operator dismissed the credential warning for their own addition. */
  allowCredential?: boolean;
}

/** A text addition: refused past 1 MB; stored as `text.md`. */
export function prepareTextContent(agentId: string, input: TextIntake): PreparedKnowledgeContent {
  if (typeof input.text !== "string" || !input.text.trim()) throw new KnowledgeError("agent_knowledge_invalid", "text is required");
  const text = input.text;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > KNOWLEDGE_LIMITS.textBytesPerAddition) {
    throw new KnowledgeError("agent_knowledge_too_large", `a text addition is limited to ${KNOWLEDGE_LIMITS.textBytesPerAddition} bytes; this one has ${bytes}`, { limit: KNOWLEDGE_LIMITS.textBytesPerAddition, bytes });
  }
  if (text.includes("\u0000")) throw new KnowledgeError("agent_knowledge_invalid", "text holds a NUL character");
  const scan = scanKnowledgeText(text);
  checkCredential(scan, input.allowCredential === true);
  const sourceId = input.sourceId ?? mintKnowledgeId("ks");
  const versionId = mintKnowledgeId("kv");
  const directory = makeVersionDirectory(agentId, sourceId, versionId);
  try {
    writePrivate(path.join(directory, "text.md"), text);
  } catch (error) {
    discardPreparedContent(agentId, { sourceId, versionId });
    throw error;
  }
  return {
    sourceKind: "text", sourceId, versionId, sha256: sha256(text), original: null,
    text: { bytes, chars: text.length, truncated: false }, extraction: { method: "none", pages: null, ms: 0 }, scan, fileDate: null,
  };
}

export interface FileIntake {
  bytes: Uint8Array;
  filename: unknown;
  /** The file's modification time (ms), when the browser sent one. */
  lastModified?: number | null;
  sourceId?: string;
  allowCredential?: boolean;
}

export interface ExtractionRuntime {
  /** The worker script; defaults to the bundled worker, then its source. */
  workerEntry?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** The display name a file keeps: its base name, one line, at most 200 characters. */
function safeFilename(value: unknown): string {
  if (typeof value !== "string") throw new KnowledgeError("agent_knowledge_invalid", "the file needs a name");
  const base = value.replaceAll("\\", "/").split("/").pop()!.normalize("NFC").trim();
  if (!base || [...base].length > 200 || /[\u0000-\u001f\u007f]/.test(base)) throw new KnowledgeError("agent_knowledge_invalid", "the file name must be one line of at most 200 characters");
  return base;
}

function sniff(bytes: Uint8Array, method: KnowledgeExtractionMethod): void {
  if (method === "pdf") {
    const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
    if (!head.includes("%PDF-")) throw new KnowledgeError("agent_knowledge_unsupported_type", "the file is named .pdf but is not a PDF");
    return;
  }
  const head = Buffer.from(bytes.subarray(0, 4));
  if (head.subarray(0, 2).toString("latin1") === "MZ" || head.subarray(0, 2).toString("latin1") === "PK" || head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) || head.subarray(0, 4).toString("latin1") === "%PDF") {
    throw new KnowledgeError("agent_knowledge_unsupported_type", "the file's bytes do not match its text type");
  }
}

function workerPath(runtime: ExtractionRuntime): string | null {
  if (runtime.workerEntry) return runtime.workerEntry;
  const bundled = path.join(process.cwd(), ".next/server/agent-knowledge-extract-worker.js");
  const source = path.join(process.cwd(), "src/lib/agentKnowledgeExtract.worker.ts");
  const order = process.env.NODE_ENV === "production" ? [bundled, source] : [source, bundled];
  return order.find(candidate => fs.existsSync(candidate)) ?? null;
}

interface ExtractionResult { bytes: number; chars: number; truncated: boolean; pages: number | null; ms: number }

/** Run the worker once, killed at its deadline, its output read up to 16 KiB. */
export function runKnowledgeExtraction(method: "pdf" | "text" | "markdown", input: string, output: string, runtime: ExtractionRuntime = {}): Promise<ExtractionResult> {
  const entry = workerPath(runtime);
  if (!entry) return Promise.reject(extractionFailed("unavailable"));
  const timeoutMs = runtime.timeoutMs ?? KNOWLEDGE_LIMITS.extractionMs;
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, method, input, output,
      String(KNOWLEDGE_LIMITS.textBytesPerVersion), String(KNOWLEDGE_LIMITS.extractionPages), String(KNOWLEDGE_LIMITS.fileBytes)], {
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "", NODE_ENV: process.env.NODE_ENV ?? "production" },
    });
    let settled = false, outputText = "", failure: ExtractionFailureReason | null = null;
    const finish = (error: KnowledgeError | null, value?: ExtractionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      runtime.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error); else resolve(value!);
    };
    const kill = (reason: ExtractionFailureReason) => {
      failure ??= reason;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => kill("timeout"), timeoutMs);
    const onAbort = () => kill("timeout");
    runtime.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout!.on("data", (chunk: Buffer) => {
      outputText += chunk.toString("utf8");
      if (outputText.length > 16_384) kill("worker_failed");
    });
    child.once("error", () => { failure ??= "worker_failed"; });
    child.once("close", () => {
      if (failure) { finish(extractionFailed(failure)); return; }
      const line = outputText.trim().split("\n").pop() ?? "";
      let message: { ok?: unknown; reason?: unknown; bytes?: unknown; chars?: unknown; truncated?: unknown; pages?: unknown };
      try { message = JSON.parse(line); } catch { finish(extractionFailed("worker_failed")); return; }
      if (message.ok !== true) {
        const reason = typeof message.reason === "string" && message.reason in EXTRACTION_MESSAGES ? message.reason as ExtractionFailureReason : "worker_failed";
        finish(extractionFailed(reason));
        return;
      }
      if (!Number.isSafeInteger(message.bytes) || !Number.isSafeInteger(message.chars) || typeof message.truncated !== "boolean") { finish(extractionFailed("worker_failed")); return; }
      finish(null, {
        bytes: message.bytes as number, chars: message.chars as number, truncated: message.truncated,
        pages: Number.isSafeInteger(message.pages) ? message.pages as number : null, ms: Math.round(performance.now() - started),
      });
    });
    if (runtime.signal?.aborted) onAbort();
  });
}

/** A file upload: size, type and bytes checked, original kept, text extracted and scanned. */
export async function prepareFileContent(agentId: string, input: FileIntake, runtime: ExtractionRuntime = {}): Promise<PreparedKnowledgeContent> {
  const filename = safeFilename(input.filename);
  if (input.bytes.byteLength > KNOWLEDGE_LIMITS.fileBytes) {
    throw new KnowledgeError("agent_knowledge_too_large", `a file is limited to 25 MiB; this one has ${input.bytes.byteLength} bytes`, { limit: KNOWLEDGE_LIMITS.fileBytes, bytes: input.bytes.byteLength });
  }
  if (input.bytes.byteLength === 0) throw new KnowledgeError("agent_knowledge_invalid", "the file is empty");
  const ext = path.extname(filename).toLowerCase();
  const type = KNOWLEDGE_FILE_TYPES[ext];
  if (!type) {
    throw new KnowledgeError("agent_knowledge_unsupported_type", `the shelf reads PDF, Markdown and plain text files (${Object.keys(KNOWLEDGE_FILE_TYPES).join(", ")})`, { ext });
  }
  sniff(input.bytes, type.extraction);
  const sourceId = input.sourceId ?? mintKnowledgeId("ks");
  const versionId = mintKnowledgeId("kv");
  const directory = makeVersionDirectory(agentId, sourceId, versionId);
  try {
    const original = path.join(directory, `original${ext}`);
    writePrivate(original, input.bytes);
    const textFile = path.join(directory, "text.md");
    const extracted = await runKnowledgeExtraction(type.extraction, original, textFile, runtime);
    const text = fs.readFileSync(textFile, "utf8");
    const scan = scanKnowledgeText(text);
    checkCredential(scan, input.allowCredential === true);
    const lastModified = input.lastModified;
    const fileDate = Number.isFinite(lastModified) && (lastModified as number) > 0 ? new Date(lastModified as number).toISOString().slice(0, 10) : null;
    return {
      sourceKind: "file", sourceId, versionId, sha256: sha256(input.bytes),
      original: { filename, ext, mime: type.mime, bytes: input.bytes.byteLength },
      text: { bytes: extracted.bytes, chars: extracted.chars, truncated: extracted.truncated },
      extraction: { method: type.extraction, pages: extracted.pages, ms: extracted.ms },
      scan, fileDate,
    };
  } catch (error) {
    discardPreparedContent(agentId, { sourceId, versionId });
    throw error;
  }
}
