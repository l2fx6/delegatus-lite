/**
 * Synthetic files for the knowledge shelf's tests. Nothing here is private:
 * the text is invented, and the PDFs are built byte by byte at test time.
 */

/** A valid PDF whose pages each show one line of Helvetica text. */
export function syntheticPdf(pages: readonly string[]): Uint8Array<ArrayBuffer> {
  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 4 + index * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  pages.forEach((text, index) => {
    const pageId = pageIds[index]!;
    const escaped = text.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
    const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objects[pageId + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = body.length;
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) body += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

/** A PDF with one page and no text on it, as a scan without OCR reads. */
export function textlessPdf(): Uint8Array<ArrayBuffer> {
  return syntheticPdf([""]);
}

/** A credential-shaped line, assembled at run time so this file holds none. */
export function credentialLine(): string {
  return ["api", "_key = ", "z".repeat(4), "9".repeat(12), "q".repeat(8)].join("");
}

/** A worker that never answers, for the extraction deadline. */
export const HANGING_WORKER_SOURCE = "setInterval(() => {}, 1000);\n";
