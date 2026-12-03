#!/usr/bin/env bun
/** The pre-push "types" step: the whole-project `tsc --noEmit`, made incremental.
 *
 * TypeScript's own build information records, per file, a hash of its text, a
 * hash of its declaration shape, what it references and its diagnostics. A run
 * seeded with it re-checks only changed files and the files their change
 * reaches, and reports every other file's cached diagnostics again; with no
 * seed it is the full check. The compiler writes that record next to the
 * project, with file names relative to the record's directory, so it is written
 * under a run-unique ignored name at the checkout root (the same names in every
 * worktree of the repository) and kept between runs in the repository's shared
 * gate cache, outside every checkout (scripts/gate-cache.ts cacheDirectory).
 *
 * An entry is keyed by the installed compiler's bytes and the project
 * configuration, so it is never handed to another TypeScript or tsconfig.
 * A missing, expired, unreadable or corrupt entry, or a compiler that fails
 * without a diagnostic on a seeded run, falls back to the full check.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { cacheDirectory, fileFingerprint, fingerprint } from "./gate-cache";

/** Bumped whenever the entry format or what the key covers changes. */
export const TYPES_CACHE_SCHEMA = 2;
export const TSC_ARGS = ["--noEmit"] as const;
/** The per-run build information at the checkout root. `*.tsbuildinfo` is
 * ignored by Git, and the gate's working-input fingerprint skips this prefix. */
export const TYPES_RUN_PREFIX = ".delegatus-gate-types-";
const ENTRY_SUFFIX = ".tsbuildinfo-cache";
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;
export const TYPES_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const TYPES_CACHE_ENTRIES = 4;

export interface TypesKey { key: string; typescript: string }

/** null when there is no installed compiler to key an entry against. */
export function typesCacheKey(root: string): TypesKey | null {
  const install = path.join(root, "node_modules", "typescript");
  let typescript: unknown;
  try { typescript = JSON.parse(readFileSync(path.join(install, "package.json"), "utf8")).version; } catch { return null; }
  if (typeof typescript !== "string" || !typescript) return null;
  try {
    const compiler = ["package.json", "lib/_tsc.js", "lib/tsc.js", "lib/typescript.js"].map(file => [file, fileFingerprint(path.join(install, file))]);
    // Let TypeScript resolve extends (including package exports and arrays).
    // Only config reads participate here; source enumeration belongs to tsc.
    const configs = new Map<string, string>();
    const parsed = ts.getParsedCommandLineOfConfigFile(path.join(root, "tsconfig.json"), {}, {
      ...ts.sys,
      getCurrentDirectory: () => root,
      readDirectory: () => [],
      readFile: file => {
        const text = ts.sys.readFile(file);
        configs.set(path.relative(root, file).split(path.sep).join("/"), fingerprint(text ?? null));
        if (configs.size > 256) throw new Error("configuration input limit");
        return text;
      },
      onUnRecoverableConfigFileDiagnostic: () => { throw new Error("unreadable configuration"); },
    });
    if (!parsed) return null;
    const key = fingerprint([TYPES_CACHE_SCHEMA, process.platform, typescript, compiler, ts.version,
      [...configs].sort(([a], [b]) => a.localeCompare(b)), TSC_ARGS]);
    return { key, typescript };
  } catch { return null; } // Unreadable inputs cannot certify reuse.
}

/** What the compiler can read back without failing: its own JSON record, of
 * this compiler's version, naming the files it describes. */
export function validBuildInfo(text: string, typescript: string): boolean {
  try {
    const info = JSON.parse(text) as { version?: unknown; fileNames?: unknown };
    return !!info && typeof info === "object" && info.version === typescript
      && Array.isArray(info.fileNames) && info.fileNames.length > 0 && info.fileNames.every(name => typeof name === "string");
  } catch { return false; }
}

const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const typesCacheFile = (directory: string, key: TypesKey) => path.join(directory, `${key.key}${ENTRY_SUFFIX}`);

export type CacheRead = { text: string; written: string } | { miss: string };

/** One file per key: a JSON header line, then the compiler's record. The
 * header binds the key, the compiler version and the record's digest, so a
 * truncated, edited or misplaced entry is a miss and is removed. */
export function readTypesCache(directory: string, key: TypesKey, now = Date.now()): CacheRead {
  const file = typesCacheFile(directory, key);
  let bytes: Buffer;
  try {
    const stat = statSync(file);
    if (now - stat.mtimeMs > TYPES_CACHE_MAX_AGE_MS) { rmSync(file, { force: true }); return { miss: "the cache entry expired" }; }
    if (stat.size > MAX_ENTRY_BYTES) { rmSync(file, { force: true }); return { miss: "the cache entry is oversized" }; }
    bytes = readFileSync(file);
  } catch (error) {
    return { miss: (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "no cache entry for this TypeScript and tsconfig" : "the cache entry is unreadable" };
  }
  try {
    const end = bytes.indexOf(10);
    const header = JSON.parse(bytes.subarray(0, end).toString("utf8")) as Record<string, unknown>;
    const body = bytes.subarray(end + 1);
    const text = body.toString("utf8");
    if (end > 0 && header.schema === TYPES_CACHE_SCHEMA && header.key === key.key && header.typescript === key.typescript
      && header.digest === digest(body) && typeof header.written === "string" && validBuildInfo(text, key.typescript)) {
      return { text, written: header.written };
    }
  } catch { /* Corrupt below. */ }
  try { rmSync(file, { force: true }); } catch { /* The next write replaces it. */ }
  return { miss: "the cache entry was corrupt and was removed" };
}

export function removeTypesCache(directory: string, key: TypesKey): void {
  try { rmSync(typesCacheFile(directory, key), { force: true }); } catch { /* A miss next time either way. */ }
}

/** Atomic replace; keeps the newest entries within the bound. An unwritable
 * cache costs the next push a full check, never a verdict. */
export function writeTypesCache(directory: string, key: TypesKey, text: string, now = Date.now()): boolean {
  if (Buffer.byteLength(text) > MAX_ENTRY_BYTES || !validBuildInfo(text, key.typescript)) return false;
  let temporary: string | undefined;
  try {
    mkdirSync(directory, { recursive: true });
    const header = JSON.stringify({ schema: TYPES_CACHE_SCHEMA, key: key.key, typescript: key.typescript, digest: digest(text), written: new Date(now).toISOString() });
    if (Buffer.byteLength(header) + 1 + Buffer.byteLength(text) > MAX_ENTRY_BYTES) return false;
    temporary = path.join(directory, `.write-${randomUUID()}`);
    writeFileSync(temporary, `${header}\n${text}`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, typesCacheFile(directory, key));
    temporary = undefined;
    const entries = readdirSync(directory).flatMap(name => {
      const file = path.join(directory, name);
      try {
        const stat = statSync(file);
        if (name.startsWith(".write-")) return now - stat.mtimeMs > 60 * 60_000 ? [{ file, time: -Infinity }] : [];
        return name.endsWith(ENTRY_SUFFIX) ? [{ file, time: stat.mtimeMs }] : [];
      } catch { return []; }
    }).sort((a, b) => b.time - a.time || a.file.localeCompare(b.file));
    for (const [index, entry] of entries.entries()) {
      if (index >= TYPES_CACHE_ENTRIES || now - entry.time > TYPES_CACHE_MAX_AGE_MS) rmSync(entry.file, { force: true });
    }
    return true;
  } catch { return false; }
  finally { if (temporary) try { rmSync(temporary, { force: true }); } catch { /* Swept by a later write. */ } }
}

interface Compiled { code: number; diagnostics: boolean; stopped: boolean }
/** Streams the compiler's output unchanged and notes whether it reported a
 * TypeScript diagnostic, which tells a refusal from a compiler failure. */
async function compile(command: string[], root: string, env: NodeJS.ProcessEnv, track: (stop: () => void) => void): Promise<Compiled> {
  const child = Bun.spawn({ cmd: command, cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  track(() => { try { child.kill("SIGTERM"); } catch { /* Already gone. */ } });
  let diagnostics = false;
  const forward = async (stream: ReadableStream<Uint8Array>, sink: NodeJS.WriteStream) => {
    const decoder = new TextDecoder();
    let tail = "";
    const reader = stream.getReader();
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      sink.write(chunk);
      const text = tail + decoder.decode(chunk, { stream: true });
      if (/error TS\d+/.test(text)) diagnostics = true;
      tail = text.slice(-32);
    }
  };
  await Promise.all([forward(child.stdout, process.stdout), forward(child.stderr, process.stderr)]);
  const code = await child.exited;
  // Stopped from outside (a deadline, a cancelled push): report it, never repeat it.
  const external = ({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as Record<string, number>)[child.signalCode ?? ""];
  return { code: external ?? code ?? 1, diagnostics, stopped: external !== undefined };
}

export interface TypesOptions {
  env?: NodeJS.ProcessEnv;
  say?: (line: string) => void;
  /** The compiler command; the gate runs the project's own `bunx tsc`. */
  compiler?: string[];
  /** Defaults to the repository's shared gate cache. */
  cacheDir?: string;
  now?: () => number;
}

/** Resolves with the compiler's exit code. */
export async function checkTypes(root: string, options: TypesOptions = {}): Promise<number> {
  const say = options.say ?? ((line: string) => console.error(line));
  const inherited = options.env ?? process.env;
  // The slot runner has a larger default for builds; this check keeps 8 GiB.
  const env = { ...inherited, NODE_OPTIONS: `${(inherited.NODE_OPTIONS ?? "").replace(/--max[-_]old[-_]space[-_]size(?:=|\s+)\d+/g, "").trim()} --max-old-space-size=8192`.trim() };
  const compiler = options.compiler ?? ["bunx", "tsc"];
  const now = options.now ?? Date.now;
  const stops: (() => void)[] = [];
  const track = (stop: () => void) => { stops.push(stop); };
  const key = typesCacheKey(root);
  let directory: string | undefined;
  try { directory = options.cacheDir ?? cacheDirectory(root, "types"); } catch { /* Not a Git checkout: no shared cache. */ }
  if (!key || !directory) {
    say(`types: full check without the incremental cache: ${key ? "no repository gate cache directory" : "no installed TypeScript to key it"}`);
    return (await compile([...compiler, ...TSC_ARGS], root, env, track)).code;
  }
  // Leftovers of a run that was killed before its own cleanup.
  for (const name of readdirSync(root)) {
    if (!name.startsWith(TYPES_RUN_PREFIX) || !name.endsWith(".tsbuildinfo")) continue;
    try { if (now() - statSync(path.join(root, name)).mtimeMs > 24 * 60 * 60_000) rmSync(path.join(root, name), { force: true }); } catch { /* Raced. */ }
  }
  const runFile = path.join(root, `${TYPES_RUN_PREFIX}${process.pid}-${randomUUID()}.tsbuildinfo`);
  const command = [...compiler, ...TSC_ARGS, "--incremental", "--tsBuildInfoFile", runFile];
  const signals = (["SIGINT", "SIGTERM"] as const).map(signal => {
    const handler = () => {
      for (const stop of stops) stop();
      try { rmSync(runFile, { force: true }); } catch { /* Swept by a later run. */ }
      process.exit(signal === "SIGINT" ? 130 : 143);
    };
    process.on(signal, handler);
    return () => process.off(signal, handler);
  });
  try {
    const cached = readTypesCache(directory, key, now());
    if ("text" in cached) {
      writeFileSync(runFile, cached.text, { flag: "wx" });
      say(`types: incremental check from cache entry ${key.key.slice(0, 12)} (TypeScript ${key.typescript}, written ${cached.written}); unchanged files keep their recorded diagnostics`);
    } else say(`types: full check: ${cached.miss}`);
    let result = await compile(command, root, env, track);
    if ("text" in cached && result.code !== 0 && !result.diagnostics && !result.stopped) {
      say(`types: the incremental check exited ${result.code} without a TypeScript diagnostic; cache entry removed, repeating as a full check`);
      removeTypesCache(directory, key);
      rmSync(runFile, { force: true });
      result = await compile(command, root, env, track);
    }
    // A completed run's record carries its errors too, so the next run
    // re-reports them; a failed compiler leaves nothing worth keeping.
    if (!result.stopped && (result.code === 0 || result.diagnostics)) {
      let text: string | undefined;
      try { text = readFileSync(runFile, "utf8"); } catch { /* The compiler wrote none. */ }
      if (text !== undefined && writeTypesCache(directory, key, text, now())) say(`types: cache entry ${key.key.slice(0, 12)} updated`);
    }
    return result.code;
  } finally {
    for (const off of signals) off();
    try { rmSync(runFile, { force: true }); } catch { /* Swept by a later run. */ }
  }
}

if (import.meta.main) {
  if (process.argv.length > 2) { console.error("usage: gate-types.ts (run from the project root)"); process.exit(2); }
  process.exit(await checkTypes(process.cwd()));
}
