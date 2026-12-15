import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import { POST } from "./route";

function post(form: FormData | null, headers: Record<string, string> = {}) {
  return POST(new NextRequest("http://127.0.0.1/api/transcribe", {
    method: "POST",
    body: form ?? undefined,
    headers: { host: "127.0.0.1", ...headers },
  }));
}

describe("POST /api/transcribe", () => {
  test("refuses a cross-site page", async () => {
    const response = await post(new FormData(), { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
    expect(response.status).toBe(403);
  });

  test("asks for the audio when no file is sent", async () => {
    expect((await post(new FormData())).status).toBe(400);
  });

  test("refuses audio that is not a WAV, before any model is touched", async () => {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(200)], { type: "audio/webm" }), "x.webm");
    expect((await post(form)).status).toBe(415);
  });
});
