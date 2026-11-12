/**
 * The knowledge shelf's limits (docs/design/agents-entity.md §4.3, §4.5,
 * §4.6). The numbers are the design's proposals, not measurements; they live
 * in one place so the API can report them and the Knowledge tab can show them.
 */

const MiB = 1024 * 1024;

export const KNOWLEDGE_LIMITS = {
  /** One file upload. */
  fileBytes: 25 * MiB,
  /** Extracted text kept per version; a longer extraction is cut with a visible note. */
  textBytesPerVersion: 1_000_000,
  /** A text addition (the Knowledge tab's Text, and later `feed_agent`) is refused past this. */
  textBytesPerAddition: 1_000_000,
  /** Live sources per agent. */
  sources: 200,
  /** Live originals per agent. */
  originalBytes: 500 * MiB,
  /** Live extracted text per agent, which also bounds a run's snapshot. */
  textBytes: 50_000_000,
  /** Live versions kept per source; older ones go to the trash. */
  versionsPerSource: 24,
  /** Versions a source row holds, live and trashed together; past it the oldest trashed one is purged early. */
  versionRowsPerSource: 100,
  /** The index plus pinned text, in characters, in the always-in-context channel. */
  contextCharacters: 16_000,
  /** Additions per day from every tool together, and from one calling conversation. */
  toolAdditionsPerAgentPerDay: 50,
  toolAdditionsPerConversationPerDay: 20,
  /** How long removed knowledge stays restorable. */
  trashDays: 30,
  /** Extraction worker bounds. */
  extractionMs: 30_000,
  extractionPages: 2_000,
  titleCharacters: 120,
  summaryCharacters: 200,
} as const;

export const KNOWLEDGE_TRASH_RETENTION_MS = KNOWLEDGE_LIMITS.trashDays * 24 * 60 * 60 * 1000;

/** The file types the first release reads: PDF through pdfjs-dist, plain text and Markdown. */
export const KNOWLEDGE_FILE_TYPES: Readonly<Record<string, { mime: string; extraction: "pdf" | "text" | "markdown" }>> = {
  ".pdf": { mime: "application/pdf", extraction: "pdf" },
  ".md": { mime: "text/markdown", extraction: "markdown" },
  ".markdown": { mime: "text/markdown", extraction: "markdown" },
  ".txt": { mime: "text/plain", extraction: "text" },
  ".csv": { mime: "text/csv", extraction: "text" },
  ".tsv": { mime: "text/tab-separated-values", extraction: "text" },
  ".json": { mime: "application/json", extraction: "text" },
};

/** The note that ends a text cut to the per-version cap. */
export const KNOWLEDGE_TRUNCATION_NOTE = "\n\n[Delegatus cut the extracted text here: it passed the 1 MB limit per version. The original file is kept.]\n";
