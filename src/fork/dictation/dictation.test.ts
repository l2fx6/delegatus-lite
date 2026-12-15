import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";


import { describe, expect, test } from "bun:test";

import { dictationRange, insertDictated } from "./MicButton";
import { tidyTranscript } from "./tidy";
import { encodeWav, isWav, resample, WHISPER_RATE } from "./wav";
import { acceptPolished, polishTranscript } from "./polish";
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
  test("rejects short answers and refusals while accepting grounded cleanups", async () => {
    const raw = "Please check the build and tell me what failed.";
    for (const answer of ["Sure, I can help.", "I cannot assist with that request."])
      expect(await polishTranscript(raw, async () => answer)).toBeNull();
    for (const [spoken, cleaned] of [
      ["um please please run the tests", "Please run the tests."],
      ["ну перевір перевір білд у Делегатусі", "Перевір білд у Делегатусі."],
      ["uh перевір API route і rerun bun test", "Перевір API route і rerun bun test."],
    ]) expect(await polishTranscript(spoken!, async () => cleaned!)).toBe(cleaned!);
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

// Exercise the actual worklet and hook with deterministic media and hook fakes.
function captureHarness(options: { constructorFails?: boolean; moduleWait?: Promise<void>; resumeWait?: Promise<void>; reached?: (point: string) => void; noAck?: boolean } = {}) {
  let Processor: new () => { process: (inputs: Float32Array[][]) => boolean; port: { onmessage: (event: { data: string }) => void } };
  let deliver: (data: Float32Array | string) => void = () => {};
  const worklet = fs.readFileSync(path.join(import.meta.dir, "useLocalDictation.ts"), "utf8").match(/const TAP_SOURCE = `([\s\S]*?)`;/)![1]!;
  vm.runInNewContext(worklet, { Float32Array, AudioWorkletProcessor: class { port = { postMessage: (data: Float32Array | string) => deliver(data), onmessage: null }; }, registerProcessor: (_name: string, ctor: typeof Processor) => { Processor = ctor; } });
  const processor = new Processor!();
  const values: unknown[] = [], states: unknown[][] = [], cleanups: (() => void)[] = [], requests: FormData[] = [];
  let stopped = 0, closed = 0, now = 0;
  let flushDeadline: (() => void) | undefined;
  const port = { onmessage: null as ((event: { data: Float32Array | string }) => void) | null, close() {}, postMessage(data: string) { if (!options.noAck) queueMicrotask(() => processor.port.onmessage({ data })); } };
  deliver = data => port.onmessage?.({ data });
  const context = {
    useCallback: (f: unknown) => f,
    useEffect: (f: () => void | (() => void)) => { const cleanup = f(); if (cleanup) cleanups.push(cleanup); },
    useRef: (current: unknown) => ({ current }),
    useState: (initial: unknown) => { const i = values.length; values.push(initial); states[i] = []; return [initial, (v: unknown) => { values[i] = v; states[i]!.push(v); }]; },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => { stopped++; } }] }) } },
    AudioContext: class {
      sampleRate = 48_000; state = options.resumeWait ? "suspended" : "running"; destination = {};
      constructor() { if (options.constructorFails) throw new Error("synthetic setup failure"); }
      createMediaStreamSource() { return { connect() {} }; }
      audioWorklet = { addModule: async () => { options.reached?.("moduleWait"); await options.moduleWait; } };
      resume = async () => { options.reached?.("resumeWait"); await options.resumeWait; };
      close = async () => { closed++; };
    },
    AudioWorkletNode: class { port = port; connect() {} },
    URL: { createObjectURL: () => "blob:synthetic", revokeObjectURL() {} },
    Blob, FormData, Uint8Array, Float32Array, DOMException, Error,
    performance: { now: () => now },
    setTimeout: (fn: () => void) => { flushDeadline = fn; return 1; }, clearTimeout() {},
    setInterval: () => 1, clearInterval() {},
    fetch: async (_url: string, init: { body?: FormData }) => { if (init.body) requests.push(init.body); return { ok: true, json: async () => ({ text: "recognized phrase" }) }; },
    encodeWav, resample,
  };
  const source = fs.readFileSync(path.join(import.meta.dir, "useLocalDictation.ts"), "utf8").replace(/^import .*;$/gm, "").replace(/^export /gm, "");
  const scope = vm.createContext(context);
  vm.runInContext(new Bun.Transpiler({ loader: "ts" }).transformSync(source) + "\nglobalThis.hook = useLocalDictation({onText:()=>{}, polish:false});", scope);
  const hook = (scope as unknown as { hook: { start(): Promise<void>; stop(): Promise<void>; cancel(): void } }).hook;
  return { hook, values, states, requests, feed: (n: number) => { for (let i = 0; i < n; i += 128) processor.process([[new Float32Array(Math.min(128, n - i)).fill(i >= 16384 ? 0.8 : 0.2)]]); }, advance: () => { now = 2000; }, stopped: () => stopped, closed: () => closed, expire: () => flushDeadline?.(), unmount: () => cleanups.forEach(f => f()) };
}

describe("capture lifecycle", () => {
  test("flushes all 19200 samples including the final signal into the WAV", async () => {
    const h = captureHarness(); await h.hook.start(); h.feed(19200); h.advance(); await h.hook.stop();
    expect(h.requests).toHaveLength(1);
    const bytes = await (h.requests[0]!.get("file") as Blob).arrayBuffer();
    expect(isWav(new Uint8Array(bytes))).toBe(true);
    expect(new DataView(bytes).getUint32(40, true)).toBe(6400 * 2);
    expect(new DataView(bytes).getInt16(bytes.byteLength - 2, true)).toBeGreaterThan(20000);
    expect(h.values[0]).toBe("idle"); expect(h.closed()).toBe(1);
  });
  test("cancel before permission resolves releases the later stream", async () => {
    const h = captureHarness(); const starting = h.hook.start(); h.hook.cancel(); await starting;
    expect(h.stopped()).toBe(1); expect(h.closed()).toBe(0); expect(h.values[0]).toBe("idle"); expect(h.requests).toHaveLength(0);
  });
  test("constructor failure releases the acquired stream and returns a controlled error", async () => {
    const h = captureHarness({ constructorFails: true }); await h.hook.start();
    expect(h.stopped()).toBe(1); expect(h.values[0]).toBe("idle"); expect(h.values[3]).toBe("failed");
  });
  test("cancel and unmount during each setup await release only their capture", async () => {
    for (const point of ["moduleWait", "resumeWait"] as const) for (const unmount of [false, true]) {
      let resolve!: () => void; const wait = new Promise<void>(r => { resolve = r; });
      let reached!: () => void; const entered = new Promise<void>(r => { reached = r; });
      const h = captureHarness({ [point]: wait, reached: at => { if (at === point) reached(); } }); const starting = h.hook.start();
      await entered;
      if (unmount) h.unmount(); else h.hook.cancel();
      resolve(); await starting;
      expect(h.stopped()).toBe(1); expect(h.closed()).toBe(1); expect(h.requests).toHaveLength(0);
    }
  });
  test("cancel during flush and a missing ack never upload partial audio", async () => {
    for (const cancel of [false, true]) {
      const h = captureHarness({ noAck: true }); await h.hook.start(); h.feed(19200); h.advance();
      const stopping = h.hook.stop(); if (cancel) h.hook.cancel(); else h.expire(); await stopping;
      expect(h.requests).toHaveLength(0); expect(h.values[0]).toBe("idle"); expect(h.closed()).toBe(1);
      if (!cancel) expect(h.values[3]).toBe("failed");
    }
  });
  test("a cancelled flush cannot release a replacement recording", async () => {
    const h = captureHarness({ noAck: true }); await h.hook.start(); h.feed(19200); h.advance();
    const stopping = h.hook.stop(); h.hook.cancel(); await h.hook.start(); await stopping;
    expect(h.closed()).toBe(1); expect(h.values[0]).toBe("recording"); expect(h.requests).toHaveLength(0);
    h.hook.cancel(); expect(h.closed()).toBe(2);
  });
  test("cancel without stop drops the take", async () => {
    const h = captureHarness(); await h.hook.start(); h.feed(19200); h.hook.cancel();
    expect(h.requests).toHaveLength(0); expect(h.stopped()).toBe(1); expect(h.closed()).toBe(1);
  });
});

test("polish choice survives blocked storage and follows cross-tab changes", () => {
  const source = fs.readFileSync(path.join(import.meta.dir, "MicButton.tsx"), "utf8");
  const block = source.slice(source.indexOf("const POLISH_KEY"), source.indexOf("function clock"));
  for (const blocked of [true, false]) {
    let value: string | null = null, storage!: (event: { key: string | null }) => void;
    const scope = vm.createContext({ window: { localStorage: { getItem() { if (blocked) throw new Error("blocked"); return value; }, setItem(_key: string, next: string) { if (blocked) throw new Error("blocked"); value = next; } }, addEventListener(_name: string, f: typeof storage) { storage = f; }, removeEventListener() {} } });
    vm.runInContext(new Bun.Transpiler({ loader: "ts" }).transformSync(block) + "\nglobalThis.read=readPolish;globalThis.write=writePolish;subscribePolish(()=>{});", scope);
    const api = scope as unknown as { read(): boolean; write(on: boolean): void };
    expect(api.read()).toBe(true); api.write(false); expect(api.read()).toBe(false); api.write(true); expect(api.read()).toBe(true);
    if (!blocked) { value = "0"; storage({ key: "delegatus.fork.dictation.polish" }); expect(api.read()).toBe(false); value = null; storage({ key: null }); expect(api.read()).toBe(true); }
  }
});

test("failed server spawns fall back without escaping the real process", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dictation-spawn-test-"));
  try {
    fs.writeFileSync(path.join(dir, "model.bin"), "synthetic model");
    fs.writeFileSync(path.join(dir, "whisper-cli"), '#!/bin/sh\nwhile [ "$1" != "-of" ]; do shift; done\nshift\nprintf "recognized phrase" > "$1.txt"\n', { mode: 0o755 });
    const engine = path.join(import.meta.dir, "whisperEngine.ts");
    for (const removed of [false, true]) {
      fs.writeFileSync(path.join(dir, "whisper-server"), "#!/nonexistent-synthetic-interpreter\n", { mode: 0o755 });
      // A separate process proves error events cannot terminate the Viewer.
      // warm() discovers synchronously; port acquisition yields before spawn.
      const code = `import fs from "node:fs"; import {WhisperEngine} from ${JSON.stringify(engine)}; const e=new WhisperEngine({model:process.env.DELEGATUS_WHISPER_MODEL,binDirs:[process.env.DELEGATUS_WHISPER_BIN_DIR],language:"auto",prompt:"",idleMs:300000}); e.warm(); ${removed ? 'fs.unlinkSync(process.env.DELEGATUS_WHISPER_BIN_DIR+"/whisper-server");' : ''} try { for(let i=0;i<2;i++) { const text=await e.transcribe(new Uint8Array(44)); if(text!=="recognized phrase") throw new Error(text); } console.log("controlled fallback"); } finally { e.stop(); } process.exit(0);`;
      const proc = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, DELEGATUS_WHISPER_BIN_DIR: dir, DELEGATUS_WHISPER_MODEL: path.join(dir, "model.bin") }, stdout: "pipe", stderr: "pipe" });
      let expired = false;
      const deadline = setTimeout(() => { expired = true; proc.kill(); }, 3000);
      const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      clearTimeout(deadline);
      if (expired || exit !== 0) console.error({ removed, out, err, exit });
      expect(expired).toBe(false); expect(exit).toBe(0); expect(out.trim()).toBe("controlled fallback"); expect(err).not.toContain("Unhandled");
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
