import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { tidyTranscript } from "./tidy";

/* Local dictation: whisper.cpp on this machine, no keys, nothing leaves it.

   `whisper-server` holds the model in memory, so a phrase comes back in well
   under a second on Apple Silicon. Holding it costs ~1 GB of RAM for the q5
   turbo model, so the server starts on the first dictation and stops after
   `DELEGATUS_WHISPER_IDLE_MS` (5 min) without one: idle, dictation costs
   nothing. When `whisper-server` cannot start, `whisper-cli` loads the model
   for each phrase instead (slower, same text).

   Settings (environment of the Viewer process):
     DELEGATUS_WHISPER_MODEL    model file (default: the q5 turbo model in
                                ~/.cache/delegatus-lite/whisper/)
     DELEGATUS_WHISPER_IDLE_MS  unload after this much quiet (default 300000)
     DELEGATUS_WHISPER_PROMPT   vocabulary hint: project names and people,
                                never commands (they leak into the text)
     DELEGATUS_WHISPER_BIN_DIR  where whisper-server / whisper-cli live, when
                                they are not on PATH or in Homebrew's bin
     DELEGATUS_WHISPER_LANGUAGE `auto` (default) or one code (`uk`, `en`, …)

   LANGUAGE. Whisper told which language the speech is in writes that
   language: told `en` over Ukrainian speech it translates. So the UI locale
   never names it. By default whisper detects the language itself. A short
   Ukrainian phrase can be detected as Russian and come back in Russian;
   such a phrase is transcribed again as Ukrainian (see retryLanguage).
   Asking whisper which language it detected would cost ~1 s more per phrase
   (verbose_json); reading the letters costs nothing. */

export const DEFAULT_MODEL_FILE = "ggml-large-v3-turbo-q5_0.bin";
const DEFAULT_IDLE_MS = 5 * 60_000;
const START_TIMEOUT_MS = 60_000;
const THREADS = String(Math.max(1, Math.min(8, os.cpus().length - 2)));

const CYRILLIC = /\p{Script=Cyrillic}/u;
const RUSSIAN_ONLY = /[ыэъё]/iu;
const UKRAINIAN_ONLY = /[іїєґ'’ʼ]/iu;

/** The language to transcribe again in, or null when the first pass stands.
    Cyrillic with a letter only Russian has, or without a single letter only
    Ukrainian has, may be Russian: it is redone as Ukrainian. Redoing a
    Ukrainian phrase gives the same text back, and the phrases short enough
    to carry no і/ї/є («Так», «Добре») are the ones that redo quickly. */
export function retryLanguage(configured: string, text: string): string | null {
  if (configured !== "auto" || !CYRILLIC.test(text)) return null;
  return RUSSIAN_ONLY.test(text) || !UKRAINIAN_ONLY.test(text) ? "uk" : null;
}

export class WhisperUnavailableError extends Error {
  constructor(message: string, readonly hint: string) {
    super(message);
    this.name = "WhisperUnavailableError";
  }
}

/* Whisper continues the style of the text it is primed with. Without a
   primer it softens or splits swearing ("який спиздець") and spells the
   product in lowercase. The English opener keeps an English phrase English:
   a Ukrainian-only primer turned "Please run the tests" into Cyrillic
   gibberish. Fuller vocabulary lists leaked into silence and noise, so this
   stays two short sentences. An empty DELEGATUS_WHISPER_PROMPT turns it off. */
export const DEFAULT_PROMPT = "Hi Delegatus. Привіт, Делегатус, це якийсь пиздець, бля.";

export interface WhisperConfig {
  model: string;
  idleMs: number;
  prompt: string;
  binDirs: string[];
  /** `auto`, or a whisper language code forced for every phrase. */
  language: string;
}

export function whisperConfig(env: Readonly<Record<string, string | undefined>> = process.env, home = os.homedir()): WhisperConfig {
  /* `DELEGATUS_X` is the documented spelling; every entry point folds it into
     `LLV_X` before the server starts (bin/envAlias.mjs), so both are read. */
  const read = (name: string) => env[`DELEGATUS_${name}`] ?? env[`LLV_${name}`];
  const idle = Number(read("WHISPER_IDLE_MS"));
  const binDir = read("WHISPER_BIN_DIR");
  const extra = binDir ? [binDir] : [];
  /* A Viewer started from launchd or a Dock app gets a bare PATH without
     Homebrew, so its two prefixes are always searched after PATH. */
  const fromPath = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  return {
    model: read("WHISPER_MODEL") || path.join(home, ".cache", "delegatus-lite", "whisper", DEFAULT_MODEL_FILE),
    idleMs: Number.isFinite(idle) && idle > 0 ? idle : DEFAULT_IDLE_MS,
    prompt: (read("WHISPER_PROMPT") ?? DEFAULT_PROMPT).trim(),
    language: (read("WHISPER_LANGUAGE") ?? "").trim().toLowerCase() || "auto",
    binDirs: [...new Set([...extra, ...fromPath, "/opt/homebrew/bin", "/usr/local/bin"])],
  };
}

export function findBinary(name: string, dirs: readonly string[]): string | null {
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* next directory */
    }
  }
  return null;
}

interface Running {
  /** Null until the port is picked and the process spawned. */
  proc: ChildProcess | null;
  port: number;
  ready: Promise<boolean>;
}

export class WhisperEngine {
  private running: Running | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /* whisper-server answers one request at a time; queueing here keeps a
     second phrase from timing out behind the first. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly config: WhisperConfig) {
    const stop = () => this.stop();
    process.once("exit", stop);
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);
  }

  transcribe(wav: Uint8Array): Promise<string> {
    const job = this.queue.then(() => this.run(wav));
    this.queue = job.catch(() => undefined);
    return job;
  }

  /** Start loading the model now, while the operator is still speaking, so
      the cold start (~5 s with Metal's first compile) overlaps the phrase
      instead of following it. Missing pieces are left for transcribe() to
      report. */
  warm() {
    const server = findBinary("whisper-server", this.config.binDirs);
    if (!server || !fs.existsSync(this.config.model)) return;
    if (!this.running) this.start(server);
    this.armIdle();
  }

  /** What the settings and the doctor say: is everything in place. */
  status() {
    return {
      model: this.config.model,
      modelPresent: fs.existsSync(this.config.model),
      server: findBinary("whisper-server", this.config.binDirs),
      cli: findBinary("whisper-cli", this.config.binDirs),
      loaded: this.running !== null,
      idleMs: this.config.idleMs,
    };
  }

  stop() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const running = this.running;
    this.running = null;
    if (running?.proc && running.proc.exitCode === null) running.proc.kill("SIGTERM");
  }

  private async run(wav: Uint8Array): Promise<string> {
    const { model } = this.config;
    if (!fs.existsSync(model)) {
      throw new WhisperUnavailableError(`whisper model not found: ${model}`, "model");
    }
    const server = findBinary("whisper-server", this.config.binDirs);
    const cli = findBinary("whisper-cli", this.config.binDirs);
    if (!server && !cli) {
      throw new WhisperUnavailableError("whisper.cpp is not installed", "binary");
    }
    if (this.idleTimer) clearTimeout(this.idleTimer);
    try {
      if (server) {
        const running = this.running ?? this.start(server);
        if (await running.ready) {
          try {
            return await this.withRetry((language) => this.askServer(running.port, wav, language));
          } catch (error) {
            /* A server that died mid-phrase is restarted on the next one;
               this phrase still gets its text through the CLI. */
            console.warn(`[dictation] whisper-server failed, using whisper-cli: ${error instanceof Error ? error.message : String(error)}`);
            if (!running.proc || running.proc.exitCode !== null) this.running = null;
            if (!cli) throw error;
          }
        } else {
          console.warn("[dictation] whisper-server did not start, using whisper-cli");
        }
      }
      if (!cli) throw new WhisperUnavailableError("whisper-server did not start", "binary");
      return this.withRetry((language) => this.askCli(cli, wav, language));
    } finally {
      this.armIdle();
    }
  }

  /** Each pass is tidied before it is judged: on noise whisper invents a
      Cyrillic credit, and redoing that as Ukrainian turned silence into a
      stray word. */
  private async withRetry(ask: (language: string) => Promise<string>): Promise<string> {
    const first = tidyTranscript(await ask(this.config.language));
    const again = first ? retryLanguage(this.config.language, first) : null;
    return again ? tidyTranscript(await ask(again)) : first;
  }

  private armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), this.config.idleMs);
    this.idleTimer.unref?.();
  }

  private start(binary: string): Running {
    const running: Running = { proc: null, port: 0, ready: Promise.resolve(false) };
    running.ready = (async () => {
      running.port = await freePort();
      const proc = spawn(binary, [
        "-m", this.config.model, "-l", this.config.language, "-t", THREADS, "-bs", "5", "-nt",
        "--host", "127.0.0.1", "--port", String(running.port),
      ], { cwd: os.tmpdir(), stdio: "ignore" });
      running.proc = proc;
      let failed = false;
      const ended = () => {
        failed = true;
        if (this.running === running) this.running = null;
      };
      proc.once("error", () => {
        ended();
        // A failed spawn owns no child, including no event-loop lifetime.
        proc.unref();
      });
      proc.once("exit", () => {
        if (this.running === running) this.running = null;
      });
      /* stop() may have run while the port was being picked. */
      if (this.running !== running) {
        proc.kill("SIGTERM");
        return false;
      }
      const deadline = Date.now() + START_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (failed || this.running !== running || proc.exitCode !== null || proc.signalCode !== null) return false;
        try {
          const response = await fetch(`http://127.0.0.1:${running.port}/`, { signal: AbortSignal.timeout(500) });
          await response.body?.cancel();
          return !failed && this.running === running;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      proc.kill("SIGTERM");
      return false;
    })().catch(() => false).then(ready => {
      if (!ready && this.running === running) this.running = null;
      return ready;
    });
    this.running = running;
    return running;
  }

  private async askServer(port: number, wav: Uint8Array, language: string): Promise<string> {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "in.wav");
    form.set("response_format", "json");
    form.set("temperature", "0");
    form.set("language", language);
    if (this.config.prompt) form.set("prompt", this.config.prompt);
    const response = await fetch(`http://127.0.0.1:${port}/inference`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    const raw = await response.text();
    let body: { text?: unknown; error?: unknown } = {};
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      /* whisper-server answers some refusals in plain text */
    }
    if (!response.ok || typeof body.text !== "string") {
      throw new Error(`whisper-server ${response.status}: ${String(body.error ?? raw).slice(0, 200)}`);
    }
    return body.text;
  }

  private async askCli(binary: string, wav: Uint8Array, language: string): Promise<string> {
    /* The working directory is a temp one: ggml looks for its backends
       through the current directory, and a folder macOS has not granted the
       process (Desktop, Documents) kills whisper-cli before the model loads. */
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delegatus-dictation-"));
    try {
      const input = path.join(dir, "in.wav");
      const output = path.join(dir, "out");
      fs.writeFileSync(input, wav);
      const args = ["-m", this.config.model, "-f", input, "-l", language, "-t", THREADS,
        "-bs", "5", "-nt", "-np", "-otxt", "-of", output];
      if (this.config.prompt) args.push("--prompt", this.config.prompt);
      await new Promise<void>((resolve, reject) => {
        execFile(binary, args, { cwd: dir, timeout: 120_000 }, (error, _stdout, stderr) => {
          if (error) reject(new Error(`whisper-cli: ${String(stderr).trim().split("\n").slice(-2).join(" | ") || error.message}`));
          else resolve();
        });
      });
      return fs.readFileSync(`${output}.txt`, "utf8");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

/* One engine per Viewer process. Route modules can be evaluated more than
   once by the bundler, and two engines would mean two loaded models. */
const KEY = Symbol.for("delegatus.fork.whisperEngine");
type Holder = { [KEY]?: WhisperEngine };

export function whisperEngine(): WhisperEngine {
  const holder = globalThis as Holder;
  holder[KEY] ??= new WhisperEngine(whisperConfig());
  return holder[KEY];
}
