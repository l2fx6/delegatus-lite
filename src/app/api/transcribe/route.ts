import { NextRequest, NextResponse } from "next/server";

import { polishTranscript } from "@/fork/dictation/polish";
import { isWav } from "@/fork/dictation/wav";
import { WhisperUnavailableError, whisperEngine } from "@/fork/dictation/whisperEngine";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { ApiError } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/* Ten minutes of 16 kHz mono 16-bit WAV is 19.2 MB; the composer stops there. */
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;

export interface TranscribeResponse {
  text: string;
  /** Present when the composer asked for the Haiku pass: whether the text
      is the polished rewrite (false: Haiku was unreachable, so the phrase
      comes as whisper heard it). */
  polished?: boolean;
}

/** Local dictation: a WAV from the composer's microphone → text, through
    whisper.cpp on this machine (src/fork/dictation/whisperEngine.ts). */
export async function POST(req: NextRequest): Promise<NextResponse<TranscribeResponse | (ApiError & { unavailable?: string; model?: string })>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;

  /* `?warm=1`: the microphone just opened; load the model while the
     operator speaks. Answers at once, whatever the engine's state. */
  if (req.nextUrl.searchParams.get("warm") === "1") {
    whisperEngine().warm();
    return NextResponse.json({ text: "" });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "expected multipart/form-data with a file field" }, { status: 400 });
  }
  const file = form.get("file");
  if (!(file instanceof Blob)) {
    return NextResponse.json({ error: "missing audio file in the file field" }, { status: 400 });
  }
  if (file.size > MAX_AUDIO_BYTES) {
    return NextResponse.json({ error: "audio is too large (24 MB limit)" }, { status: 413 });
  }
  const wav = new Uint8Array(await file.arrayBuffer());
  if (!isWav(wav)) {
    return NextResponse.json({ error: "expected a WAV recording" }, { status: 415 });
  }
  const engine = whisperEngine();
  try {
    const text = await engine.transcribe(wav);
    if (form.get("polish") !== "1" || !text) return NextResponse.json({ text });
    const polished = await polishTranscript(text);
    return NextResponse.json({ text: polished ?? text, polished: polished !== null });
  } catch (error) {
    if (error instanceof WhisperUnavailableError) {
      return NextResponse.json(
        { error: error.message, unavailable: error.hint, model: engine.status().model },
        { status: 503 },
      );
    }
    return NextResponse.json(
      { error: `local whisper: ${error instanceof Error ? error.message : String(error)}` },
      { status: 502 },
    );
  }
}
