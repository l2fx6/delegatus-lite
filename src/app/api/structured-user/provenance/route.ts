import { NextRequest, NextResponse } from "next/server";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { readStructuredUserProvenanceAsync } from "@/lib/selection/structuredUserMetadata";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

// 100 compact references fit comfortably inside this ceiling. The streamed
// bound also covers requests without Content-Length and stalled bodies.
const MAX_BODY_BYTES = 16_384;

/** The body as text, or null once it exceeds `limit` bytes, fails or the signal aborts. */
async function readBounded(body: ReadableStream<Uint8Array>, limit: number, signal: AbortSignal): Promise<string | null> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) { abort(); return null; }
    for (;;) {
      const result = await reader.read();
      if (signal.aborted) return null;
      if (result.done) break;
      bytes += result.value.byteLength;
      if (bytes > limit) { void reader.cancel().catch(() => undefined); return null; }
      parts.push(result.value);
    }
    const joined = new Uint8Array(bytes);
    let offset = 0;
    for (const part of parts) { joined.set(part, offset); offset += part.byteLength; }
    return new TextDecoder().decode(joined);
  } catch { return null; }
  finally { signal.removeEventListener("abort", abort); reader.releaseLock(); }
}

export async function POST(request: NextRequest): Promise<Response> {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;
  return withViewerOperation("structured-user.provenance", async () => {
    if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
      return NextResponse.json({ error: "provenance request is too large" }, { status: 413 });
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]);
    const body = request.body ? await readBounded(request.body, MAX_BODY_BYTES, signal) : null;
    if (body === null) return NextResponse.json({ error: "provenance body is unavailable or too large" }, { status: 400 });
    let refs: string[];
    try {
      const value = JSON.parse(body);
      refs = value?.refs;
      // The reader validates the shape and each reference before any I/O.
      const result = await readStructuredUserProvenanceAsync(refs);
      return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
    } catch {
      return NextResponse.json({ error: "invalid structured-user reference batch" }, { status: 400 });
    }
  });
}
