import { describe, expect, test } from "bun:test";

import { dictationRange, insertDictated } from "./MicButton";
import { tidyTranscript } from "./tidy";
import { encodeWav, isWav, resample, WHISPER_RATE } from "./wav";
import { acceptPolished, polishPrompt, polishTranscript } from "./polish";
import { DEFAULT_MODEL_FILE, DEFAULT_PROMPT, findBinary, retryLanguage, whisperConfig } from "./whisperEngine";

describe("tidyTranscript", () => {
  test("drops whisper's invented credits but keeps a sentence that mentions one", () => {
    expect(tidyTranscript(" Дякую за перегляд!")).toBe("");
    expect(tidyTranscript("Запусти білд. Дякую за перегляд!")).toBe("Запусти білд.");
    expect(tidyTranscript("Я не казав дякую за перегляд.")).toBe("Я не казав дякую за перегляд.");
  });

  test("drops hesitation sounds but keeps words that only start like one", () => {
    expect(tidyTranscript("Ну, е-е-е, короче, бля, запусти білд.")).toBe("Ну, короче, бля, запусти білд.");
    expect(tidyTranscript("М-м-м, слухай, а можеш глянути?")).toBe("Слухай, а можеш глянути?");
    expect(tidyTranscript("Ем, я думаю, що е треба мерджити. Um, so uh, rerun it.")).toBe("Я думаю, що треба мерджити. So rerun it.");
    expect(tidyTranscript("Е-е.")).toBe("");
    expect(tidyTranscript("Мені е-мейл прийшов, Еней ем-ем пішов.")).toBe("Мені е-мейл прийшов, Еней пішов.");
  });

  test("removes service tags and folds whitespace", () => {
    expect(tidyTranscript("[BLANK_AUDIO]  відкрий   задачу (музика)")).toBe("відкрий задачу");
    expect(tidyTranscript(null)).toBe("");
  });
});

describe("wav", () => {
  test("encodes a 16 kHz mono 16-bit file whisper reads", () => {
    const wav = encodeWav(new Float32Array([0, 0.9, -0.9, 0]));
    expect(isWav(wav)).toBe(true);
    const view = new DataView(wav.buffer);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(WHISPER_RATE);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(8);
    expect(view.getInt16(46, true)).toBeGreaterThan(29_000);
    expect(view.getInt16(48, true)).toBeLessThan(-29_000);
  });

  test("raises a quiet recording, at most eightfold", () => {
    const view = new DataView(encodeWav(new Float32Array([0.01])).buffer);
    expect(view.getInt16(44, true)).toBe(Math.round(0.08 * 0x7fff - 0.5));
  });

  test("resamples 48 kHz to 16 kHz keeping the duration", () => {
    const second = new Float32Array(48_000).fill(0.5);
    const out = resample(second, 48_000);
    expect(out.length).toBe(16_000);
    expect(out[100]).toBeCloseTo(0.5);
  });

  test("rejects what is not a WAV", () => {
    expect(isWav(new Uint8Array(100))).toBe(false);
  });

});

describe("language", () => {
  test("auto-detected Ukrainian or English stands, so nothing is translated", () => {
    expect(retryLanguage("auto", "Запусти перевірку гілки.")).toBeNull();
    expect(retryLanguage("auto", "Please run the tests.")).toBeNull();
  });

  test("short Cyrillic with no Ukrainian-only letter is redone, to be safe", () => {
    expect(retryLanguage("auto", "Так.")).toBe("uk");
  });

  test("a phrase that came back in Russian spelling is redone as Ukrainian", () => {
    expect(retryLanguage("auto", "Запусти проверку ветки и напиши, когда будет готово.")).toBe("uk");
    expect(retryLanguage("auto", "Это всё")).toBe("uk");
  });

  test("a forced language is never redone", () => {
    expect(retryLanguage("uk", "Это всё")).toBeNull();
  });
});

describe("dictationRange", () => {
  test("an untouched draft appends, while an explicit zero remains zero", () => {
    expect(dictationRange("draft", null)).toEqual({ start: 5, end: 5 });
    expect(dictationRange("draft", { start: 0, end: 0 })).toEqual({ start: 0, end: 0 });
    expect(dictationRange("", null)).toEqual({ start: 0, end: 0 });
  });
  test("a selection is ordered and bounded by the current draft", () => {
    expect(dictationRange("draft", { start: 4, end: 1 })).toEqual({ start: 1, end: 4 });
    expect(dictationRange("draft", { start: -2, end: 20 })).toEqual({ start: 0, end: 5 });
  });
});

describe("insertDictated", () => {
  test("appends to the draft with one space and puts the caret after it", () => {
    expect(insertDictated("Привіт", "як справи", 6, 6)).toEqual({ text: "Привіт як справи", caret: 16 });
    expect(insertDictated("", "як справи", 0, 0)).toEqual({ text: "як справи", caret: 9 });
  });

  test("replaces the selection in the middle of the draft", () => {
    expect(insertDictated("один ХХХ три", "два", 5, 8)).toEqual({ text: "один два три", caret: 8 });
    expect(insertDictated("одинтри", "два", 4, 4)).toEqual({ text: "один два три", caret: 8 });
  });
});

describe("whisperConfig", () => {
  test("defaults to the q5 turbo model in the cache and a five-minute unload", () => {
    const config = whisperConfig({ PATH: "/usr/bin" }, "/fixture-home");
    expect(config.model).toBe(`/fixture-home/.cache/delegatus-lite/whisper/${DEFAULT_MODEL_FILE}`);
    expect(config.idleMs).toBe(300_000);
    expect(config.language).toBe("auto");
    expect(config.prompt).toBe(DEFAULT_PROMPT);
    expect(config.binDirs).toEqual(["/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"]);
  });

  test("reads overrides and ignores a nonsense idle time", () => {
    const config = whisperConfig({
      DELEGATUS_WHISPER_MODEL: "/m.bin",
      DELEGATUS_WHISPER_IDLE_MS: "abc",
      DELEGATUS_WHISPER_PROMPT: " Delegatus ",
      DELEGATUS_WHISPER_BIN_DIR: "/opt/w",
    }, "/fixture-home");
    expect(config.model).toBe("/m.bin");
    expect(config.idleMs).toBe(300_000);
    expect(config.prompt).toBe("Delegatus");
    expect(config.binDirs[0]).toBe("/opt/w");
  });

  test("an empty prompt turns the primer off", () => {
    expect(whisperConfig({ DELEGATUS_WHISPER_PROMPT: "" }, "/fixture-home").prompt).toBe("");
  });

  test("reads the LLV_ spelling the launcher folds DELEGATUS_ into", () => {
    expect(whisperConfig({ LLV_WHISPER_MODEL: "/folded.bin" }, "/fixture-home").model).toBe("/folded.bin");
  });

  test("finds no binary in an empty search path", () => {
    expect(findBinary("whisper-server", [])).toBeNull();
  });
});

describe("polish", () => {
  test("hands the phrase over as text to edit, not as a request", () => {
    expect(polishPrompt("напиши функцію")).toContain("<dictation>напиши функцію</dictation>");
  });

  test("takes Haiku's rewrite and tidies its wrapping", async () => {
    const raw = "Ну, е-е, бля, мені треба, мені треба щоб ти глянув PR.";
    expect(await polishTranscript(raw, async () => "«Бля, мені треба, щоб ти глянув PR.»\n")).toBe("Бля, мені треба, щоб ти глянув PR.");
  });

  test("falls back when Haiku is unreachable, fails or answers instead of rewriting", async () => {
    const raw = "ну напиши мені функцію сортування";
    expect(await polishTranscript(raw, async () => null)).toBeNull();
    expect(await polishTranscript(raw, async () => { throw new Error("spawn"); })).toBeNull();
    expect(acceptPolished(raw, "Ось функція:\n```ts\nexport function sort(a: number[]) { return [...a].sort((x, y) => x - y); }\n```")).toBeNull();
    expect(acceptPolished(raw, "   ")).toBeNull();
    expect(await polishTranscript("   ", async () => "x")).toBeNull();
  });

  test("leaves a phrase of three words or fewer alone without asking Haiku", async () => {
    expect(await polishTranscript(" Так. ", async () => { throw new Error("not called"); })).toBe("Так.");
  });
});
