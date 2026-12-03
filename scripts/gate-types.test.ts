import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cacheDirectory, workingInputsFingerprint } from "./gate-cache";
import { checkTypes, readTypesCache, TYPES_CACHE_ENTRIES, TYPES_CACHE_MAX_AGE_MS, TYPES_RUN_PREFIX, typesCacheFile, typesCacheKey, validBuildInfo, writeTypesCache, type TypesKey } from "./gate-types";

const repository = path.resolve(import.meta.dir, "..");
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const NOW = Date.parse("2026-11-08T00:00:00.000Z");

function scratch(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix)); roots.push(dir); return dir;
}
/** A checkout whose compiler is a stand-in package: keying reads only bytes. */
function fakeInstall(version = "5.9.3"): string {
  const root = scratch("types-key-");
  mkdirSync(path.join(root, "node_modules/typescript/lib"), { recursive: true });
  writeFileSync(path.join(root, "node_modules/typescript/package.json"), JSON.stringify({ name: "typescript", version }));
  writeFileSync(path.join(root, "node_modules/typescript/lib/_tsc.js"), "// compiler\n");
  writeFileSync(path.join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true}}');
  return root;
}
const info = (version = "5.9.3", extra: Record<string, unknown> = {}) => JSON.stringify({ fileNames: ["./src/a.ts"], fileInfos: [], version, ...extra });

test("the key changes with the compiler version, the compiler bytes and the tsconfig, and is absent without a compiler", () => {
  const root = fakeInstall();
  const base = typesCacheKey(root)!;
  expect(base.typescript).toBe("5.9.3");
  expect(typesCacheKey(root)).toEqual(base);
  // Another checkout with identical inputs shares the key: lanes reuse entries.
  expect(typesCacheKey(fakeInstall())!.key).toBe(base.key);
  writeFileSync(path.join(root, "tsconfig.json"), '{"compilerOptions":{"strict":false}}');
  const tsconfig = typesCacheKey(root)!.key;
  expect(tsconfig).not.toBe(base.key);
  writeFileSync(path.join(root, "node_modules/typescript/lib/_tsc.js"), "// patched compiler\n");
  const patched = typesCacheKey(root)!.key;
  expect(patched).not.toBe(tsconfig);
  expect(typesCacheKey(fakeInstall("5.10.0"))!.key).not.toBe(base.key);
  rmSync(path.join(root, "node_modules"), { recursive: true });
  expect(typesCacheKey(root)).toBeNull();
  writeFileSync(path.join(root, "node_modules"), "not a directory");
  expect(typesCacheKey(root)).toBeNull();
});

test("inherited config bytes and package config resolution separate entries across lanes", () => {
  const root = fakeInstall();
  writeFileSync(path.join(root, "tsconfig.json"), '{"extends":"./base.json"}');
  writeFileSync(path.join(root, "base.json"), '{"compilerOptions":{"strict":true}}');
  const base = typesCacheKey(root)!;
  writeFileSync(path.join(root, "base.json"), '{"compilerOptions":{"strict":false}}');
  expect(typesCacheKey(root)!.key).not.toBe(base.key);
  mkdirSync(path.join(root, "node_modules/config"));
  writeFileSync(path.join(root, "node_modules/config/package.json"), '{"name":"config","tsconfig":"one.json"}');
  for (const name of ["one", "two"]) writeFileSync(path.join(root, `node_modules/config/${name}.json`), '{"compilerOptions":{"strict":true}}');
  writeFileSync(path.join(root, "tsconfig.json"), '{"extends":"config"}');
  const packaged = typesCacheKey(root)!;
  writeFileSync(path.join(root, "node_modules/config/package.json"), '{"name":"config","tsconfig":"two.json"}');
  expect(typesCacheKey(root)!.key).not.toBe(packaged.key);
  writeFileSync(path.join(root, "node_modules/config/two.json"), '{"compilerOptions":{"strict":false}}');
  expect(typesCacheKey(root)!.key).not.toBe(packaged.key);
});

test("a build record is accepted only from this compiler version with its file list", () => {
  expect(validBuildInfo(info(), "5.9.3")).toBeTrue();
  expect(validBuildInfo(info("5.8.0"), "5.9.3")).toBeFalse();
  expect(validBuildInfo(info().slice(0, 20), "5.9.3")).toBeFalse();
  // The compiler itself crashes on this shape instead of ignoring it.
  expect(validBuildInfo(JSON.stringify({ version: "5.9.3", fileNames: 5 }), "5.9.3")).toBeFalse();
  expect(validBuildInfo(JSON.stringify({ version: "5.9.3", fileNames: [] }), "5.9.3")).toBeFalse();
  expect(validBuildInfo(JSON.stringify({ version: "5.9.3", fileNames: [1] }), "5.9.3")).toBeFalse();
  expect(validBuildInfo("null", "5.9.3")).toBeFalse();
});

const key = (name: string, typescript = "5.9.3"): TypesKey => ({ key: name.padEnd(64, "0"), typescript });

test("an entry round-trips, and every missing, expired, foreign or corrupt entry is a miss that removes it", () => {
  const dir = path.join(scratch("types-cache-"), "types");
  const k = key("a");
  expect(readTypesCache(dir, k, NOW)).toEqual({ miss: "no cache entry for this TypeScript and tsconfig" });
  expect(writeTypesCache(dir, k, "not a record", NOW)).toBeFalse();
  expect(existsSync(typesCacheFile(dir, k))).toBeFalse();
  expect(writeTypesCache(dir, k, info(), NOW)).toBeTrue();
  expect(readTypesCache(dir, k, NOW)).toEqual({ text: info(), written: "2026-11-08T00:00:00.000Z" });
  const file = typesCacheFile(dir, k), good = readFileSync(file);
  const corrupt = (bytes: Buffer | string, against = k) => {
    writeFileSync(file, bytes);
    const read = readTypesCache(dir, against, NOW);
    expect("miss" in read ? read.miss : "hit").toBe("the cache entry was corrupt and was removed");
    expect(existsSync(file)).toBeFalse();
  };
  corrupt(good.subarray(0, good.length - 5));
  corrupt(Buffer.from(good.toString("utf8").replace('"./src/a.ts"', '"./src/b.ts"')));
  corrupt(Buffer.from(good.toString("utf8").replace(/"schema":2/, '"schema":0')));
  corrupt(good.subarray(good.indexOf(10) + 1));
  corrupt("");
  // An entry copied under another key's name, or read for another compiler.
  writeFileSync(typesCacheFile(dir, key("b")), good);
  const foreign = readTypesCache(dir, key("b"), NOW);
  expect("miss" in foreign && foreign.miss).toBe("the cache entry was corrupt and was removed");
  corrupt(good, key("a", "5.10.0"));
  writeFileSync(file, good);
  expect(readTypesCache(dir, k, NOW + TYPES_CACHE_MAX_AGE_MS - 60_000)).toMatchObject({ text: info() });
  utimesSync(file, new Date(NOW), new Date(NOW));
  expect(readTypesCache(dir, k, NOW + TYPES_CACHE_MAX_AGE_MS + 60_000)).toEqual({ miss: "the cache entry expired" });
  expect(existsSync(file)).toBeFalse();
});

test("writes keep the newest entries within the bound and sweep abandoned temporary files", () => {
  const dir = path.join(scratch("types-cache-"), "types");
  for (let index = 0; index < TYPES_CACHE_ENTRIES + 2; index++) {
    writeTypesCache(dir, key(`k${index}`), info(), NOW + index * 1000);
    utimesSync(typesCacheFile(dir, key(`k${index}`)), new Date(NOW + index * 1000), new Date(NOW + index * 1000));
  }
  const abandoned = path.join(dir, ".write-abandoned");
  // A write interrupted two hours ago; one from a minute ago may still be in flight.
  writeFileSync(abandoned, "partial"); utimesSync(abandoned, new Date(NOW - 2 * 60 * 60_000), new Date(NOW - 2 * 60 * 60_000));
  const inFlight = path.join(dir, ".write-in-flight");
  writeFileSync(inFlight, "partial"); utimesSync(inFlight, new Date(NOW + 40_000), new Date(NOW + 40_000));
  expect(writeTypesCache(dir, key("last"), info(), NOW + 100_000)).toBeTrue();
  rmSync(inFlight);
  const kept = readdirSync(dir).sort();
  expect(kept).toHaveLength(TYPES_CACHE_ENTRIES);
  expect(kept).toContain(path.basename(typesCacheFile(dir, key("last"))));
  expect(kept).not.toContain(path.basename(typesCacheFile(dir, key("k0"))));
  expect(kept).not.toContain(".write-abandoned");
});

/** A small project checked by the repository's own compiler. */
function project(): { root: string; git: (...args: string[]) => string } {
  const root = scratch("types-project-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "noreply@example.invalid" } });
  git("init", "-q", "-b", "main");
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, ".gitignore"), "node_modules\n*.tsbuildinfo\n");
  writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, incremental: true, target: "ES2017", module: "esnext", moduleResolution: "bundler", skipLibCheck: true, types: [] }, include: ["src/**/*.ts"] }));
  writeFileSync(path.join(root, "src/a.ts"), "export function value(): number { return 1; }\n");
  writeFileSync(path.join(root, "src/b.ts"), 'import { value } from "./a";\nexport const b = value();\n');
  writeFileSync(path.join(root, "src/b.test.ts"), 'import { b } from "./b";\nexport const checked: number = b;\n');
  writeFileSync(path.join(root, "src/c.ts"), "export const unrelated = 1;\n");
  symlinkSync(path.join(repository, "node_modules"), path.join(root, "node_modules"), "dir");
  git("add", "."); git("commit", "-q", "-m", "base");
  return { root, git };
}
const tsc = [path.join(repository, "node_modules/.bin/tsc")];
async function run(root: string, compiler = tsc) {
  const lines: string[] = [];
  const code = await checkTypes(root, { compiler, say: line => lines.push(line), now: () => NOW });
  return { code, lines: lines.join("\n") };
}
/** The full check, as the gate ran it before: no build record at all. */
function full(root: string): { code: number | null; errors: string[] } {
  const result = spawnSync(tsc[0]!, ["--noEmit", "--incremental", "false"], { cwd: root, encoding: "utf8" });
  return { code: result.status, errors: errors(result.stdout + result.stderr) };
}
const errors = (output: string) => output.split("\n").filter(line => /error TS\d+/.test(line)).sort();
/** checkTypes streams the compiler's output to this process; capture it. */
async function captured(root: string, compiler = tsc) {
  const chunks: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => { chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")); return true; }) as typeof process.stdout.write;
  try { const result = await run(root, compiler); return { ...result, errors: errors(chunks.join("")) }; }
  finally { process.stdout.write = write; }
}

test("a seeded run catches a new error in a test file and in a file whose dependency changed, exactly as the full check does", async () => {
  const { root } = project();
  const cold = await captured(root);
  expect(cold.lines).toContain("types: full check: no cache entry for this TypeScript and tsconfig");
  expect(cold.code).toBe(0);
  expect(cold.lines).toContain("cache entry");
  const warm = await captured(root);
  expect(warm.lines).toContain("types: incremental check from cache entry");
  expect(warm.code).toBe(0);
  // An error introduced in a test file.
  writeFileSync(path.join(root, "src/b.test.ts"), 'import { b } from "./b";\nexport const checked: string = b;\n');
  const testError = await captured(root);
  expect(testError.lines).toContain("types: incremental check from cache entry");
  expect(testError.code).toBe(2);
  expect(testError.errors).toEqual(full(root).errors);
  expect(testError.errors).toHaveLength(1);
  expect(testError.errors[0]).toContain("src/b.test.ts");
  // Unchanged since the last run: the recorded error is reported again.
  const repeated = await captured(root);
  expect(repeated.lines).toContain("types: incremental check from cache entry");
  expect([repeated.code, repeated.errors]).toEqual([2, testError.errors]);
  writeFileSync(path.join(root, "src/b.test.ts"), 'import { b } from "./b";\nexport const checked: number = b;\n');
  expect((await captured(root)).code).toBe(0);
  // Seed an explicit source-file contract as well as the test two hops away.
  writeFileSync(path.join(root, "src/b.ts"), 'import { value } from "./a";\nexport const sourceContract: number = value();\nexport const b = value();\n');
  expect((await captured(root)).code).toBe(0);
  // Only a.ts changes: the dependent source file and its test both break.
  writeFileSync(path.join(root, "src/a.ts"), 'export function value(): string { return "x"; }\n');
  const dependent = await captured(root);
  expect(dependent.lines).toContain("types: incremental check from cache entry");
  expect(dependent.code).toBe(2);
  expect(dependent.errors).toEqual(full(root).errors);
  expect(dependent.errors).toHaveLength(2);
  expect(dependent.errors.some(error => error.includes("src/b.ts"))).toBeTrue();
  expect(dependent.errors.some(error => error.includes("src/b.test.ts"))).toBeTrue();
  // The run's record never stays in the checkout.
  expect(readdirSync(root).filter(name => name.startsWith(TYPES_RUN_PREFIX))).toEqual([]);
}, 60_000);

test("another worktree of the same repository seeds from the shared entry and still catches its own dependent error", async () => {
  const { root, git } = project();
  expect((await run(root)).code).toBe(0);
  const lane = path.join(scratch("types-lane-"), "lane");
  git("worktree", "add", "-q", "-b", "lane", lane);
  symlinkSync(path.join(repository, "node_modules"), path.join(lane, "node_modules"), "dir");
  expect(cacheDirectory(lane, "types")).toBe(cacheDirectory(root, "types"));
  writeFileSync(path.join(lane, "src/a.ts"), 'export function value(): string { return "x"; }\n');
  const result = await captured(lane);
  expect(result.lines).toContain("types: incremental check from cache entry");
  expect(result.code).toBe(2);
  expect(result.errors).toEqual(full(lane).errors);
  expect(result.errors[0]).toContain("src/b.test.ts");
  // The first checkout is unchanged and still passes from the entry the lane wrote.
  const back = await captured(root);
  expect(back.lines).toContain("types: incremental check from cache entry");
  expect([back.code, back.errors]).toEqual([0, []]);
}, 60_000);

test("a corrupt entry falls back to the full check, which reports the same errors and rewrites the entry", async () => {
  const { root } = project();
  expect((await run(root)).code).toBe(0);
  const k = typesCacheKey(root)!, file = typesCacheFile(cacheDirectory(root, "types"), k);
  const good = readFileSync(file, "utf8");
  writeFileSync(file, good.replace('"version":"', '"version":"0.'));
  writeFileSync(path.join(root, "src/b.test.ts"), 'import { b } from "./b";\nexport const checked: string = b;\n');
  const result = await captured(root);
  expect(result.lines).toContain("types: full check: the cache entry was corrupt and was removed");
  expect(result.code).toBe(2);
  expect(result.errors).toEqual(full(root).errors);
  expect(readTypesCache(cacheDirectory(root, "types"), k, NOW)).toMatchObject({ written: "2026-11-08T00:00:00.000Z" });
}, 60_000);

test.each(["missing", "expired", "unavailable"])("a %s entry runs a full check and retains test-file diagnostics", async kind => {
  const { root } = project();
  expect((await run(root)).code).toBe(0);
  const directory = cacheDirectory(root, "types"), k = typesCacheKey(root)!;
  const file = typesCacheFile(directory, k);
  if (kind === "missing") rmSync(file);
  if (kind === "expired") utimesSync(file, new Date(NOW - TYPES_CACHE_MAX_AGE_MS - 1), new Date(NOW - TYPES_CACHE_MAX_AGE_MS - 1));
  if (kind === "unavailable") {
    rmSync(directory, { recursive: true });
    writeFileSync(directory, "not a directory");
  }
  writeFileSync(path.join(root, "src/b.test.ts"), 'import { b } from "./b";\nexport const checked: string = b;\n');
  const result = await captured(root);
  expect(result.lines).toContain("types: full check:");
  expect(result.lines).not.toContain("types: incremental check");
  expect(result.code).toBe(2);
  expect(result.errors).toEqual(full(root).errors);
  if (kind !== "unavailable") expect(readTypesCache(directory, k, NOW)).toMatchObject({ written: "2026-11-08T00:00:00.000Z" });
}, 60_000);

test("a structurally broken compiler record with a valid cache digest recovers through the real compiler", async () => {
  const { root } = project();
  const directory = cacheDirectory(root, "types"), k = typesCacheKey(root)!;
  expect(writeTypesCache(directory, k, JSON.stringify({ fileNames: ["./src/a.ts"], fileInfos: null, version: k.typescript }), NOW)).toBeTrue();
  const result = await captured(root);
  expect(result.lines).toContain("repeating as a full check");
  expect(result.code).toBe(0);
  expect(result.errors).toEqual([]);
}, 60_000);

test("a seeded compiler that fails without a diagnostic is repeated as a full check and its entry replaced", async () => {
  const { root } = project();
  expect((await run(root)).code).toBe(0);
  // Fails like a compiler crash whenever it is handed a non-empty record.
  const crashing = path.join(scratch("types-crash-"), "tsc.ts");
  writeFileSync(crashing, `import { existsSync, statSync } from "node:fs";
    const file = process.argv[process.argv.indexOf("--tsBuildInfoFile") + 1]!;
    if (existsSync(file) && statSync(file).size > 0) { console.error("TypeError: _a.map is not a function"); process.exit(1); }
    const child = Bun.spawnSync([${JSON.stringify(tsc[0])}, ...process.argv.slice(2)], { stdout: "inherit", stderr: "inherit" });
    process.exit(child.exitCode ?? 1);`);
  const result = await run(root, [process.execPath, crashing]);
  expect(result.lines).toContain("types: incremental check from cache entry");
  expect(result.lines).toContain("types: the incremental check exited 1 without a TypeScript diagnostic; cache entry removed, repeating as a full check");
  expect(result.code).toBe(0);
  expect(result.lines).toContain("cache entry");
  expect(readTypesCache(cacheDirectory(root, "types"), typesCacheKey(root)!, NOW)).toMatchObject({ written: "2026-11-08T00:00:00.000Z" });
  // A full run that fails without a diagnostic keeps that failure and writes nothing.
  rmSync(cacheDirectory(root, "types"), { recursive: true });
  const failing = path.join(path.dirname(crashing), "fail.ts");
  writeFileSync(failing, 'console.error("out of memory"); process.exit(134);');
  const failed = await run(root, [process.execPath, failing]);
  expect(failed.code).toBe(134);
  expect(existsSync(cacheDirectory(root, "types"))).toBeFalse();
}, 60_000);

test("without an installed compiler to key against, the plain full check runs unchanged", async () => {
  const root = scratch("types-plain-");
  const record = path.join(root, "args.json"), recorder = path.join(root, "record.ts");
  writeFileSync(recorder, `require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2))); process.exit(2);`);
  const result = await run(root, [process.execPath, recorder]);
  expect(result.code).toBe(2);
  expect(result.lines).toBe("types: full check without the incremental cache: no installed TypeScript to key it");
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual(["--noEmit"]);
});

test("the run's record at the checkout root is not a working input of the gate's receipts, while other root files are", () => {
  const { root } = project();
  const before = workingInputsFingerprint(root);
  writeFileSync(path.join(root, `${TYPES_RUN_PREFIX}1-abc.tsbuildinfo`), info());
  expect(workingInputsFingerprint(root)).toBe(before);
  writeFileSync(path.join(root, "other.tsbuildinfo"), info());
  expect(workingInputsFingerprint(root)).not.toBe(before);
  rmSync(path.join(root, "other.tsbuildinfo"));
  mkdirSync(path.join(root, "nested"));
  writeFileSync(path.join(root, "nested", `${TYPES_RUN_PREFIX}1-abc.tsbuildinfo`), info());
  expect(workingInputsFingerprint(root)).not.toBe(before);
});

test("a run file a killed run left behind is swept after a day, and a fresh one is kept", async () => {
  const { root } = project();
  const stale = path.join(root, `${TYPES_RUN_PREFIX}1-stale.tsbuildinfo`), fresh = path.join(root, `${TYPES_RUN_PREFIX}2-fresh.tsbuildinfo`);
  writeFileSync(stale, "{}"); utimesSync(stale, new Date(NOW - 25 * 60 * 60_000), new Date(NOW - 25 * 60 * 60_000));
  writeFileSync(fresh, "{}"); utimesSync(fresh, new Date(NOW - 60_000), new Date(NOW - 60_000));
  expect((await run(root)).code).toBe(0);
  expect(existsSync(stale)).toBeFalse();
  expect(existsSync(fresh)).toBeTrue();
}, 60_000);

test("the compiler keeps an 8 GiB heap on full and incremental runs while preserving other Node options", async () => {
  const { root } = project();
  const record = path.join(scratch("types-heap-"), "calls.jsonl"), recorder = path.join(path.dirname(record), "tsc.ts");
  writeFileSync(recorder, `import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(record)}, JSON.stringify({ heap: process.env.NODE_OPTIONS, args: process.argv.slice(2) }) + "\\n");
    const child = Bun.spawnSync([${JSON.stringify(tsc[0])}, ...process.argv.slice(2)], { stdout: "inherit", stderr: "inherit" });
    process.exit(child.exitCode ?? 1);`);
  const env = { ...process.env, NODE_OPTIONS: "--no-warnings --max-old-space-size=11264" };
  for (let index = 0; index < 2; index++) {
    const code = await checkTypes(root, { compiler: [process.execPath, recorder], env, say: () => {}, now: () => NOW });
    expect(code).toBe(0);
  }
  const calls = readFileSync(record, "utf8").trim().split("\n").map(line => JSON.parse(line) as { heap: string; args: string[] });
  expect(calls.map(call => call.heap)).toEqual(["--no-warnings --max-old-space-size=8192", "--no-warnings --max-old-space-size=8192"]);
  for (const call of calls) {
    expect(call.args.slice(0, 3)).toEqual(["--noEmit", "--incremental", "--tsBuildInfoFile"]);
    expect(path.dirname(call.args[3]!)).toBe(root);
    expect(path.basename(call.args[3]!)).toStartWith(TYPES_RUN_PREFIX);
  }
}, 60_000);

test("a seeded compiler stopped from outside is reported as stopped, never repeated, and writes no entry", async () => {
  const { root } = project();
  expect((await run(root)).code).toBe(0);
  const k = typesCacheKey(root)!, file = typesCacheFile(cacheDirectory(root, "types"), k);
  const before = readFileSync(file);
  const marker = path.join(scratch("types-stop-"), "starts"), stopping = path.join(path.dirname(marker), "tsc.ts");
  writeFileSync(stopping, `import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(marker)}, "start\\n");
    process.kill(process.pid, "SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 5_000));`);
  const result = await run(root, [process.execPath, stopping]);
  expect(result.code).toBe(143);
  expect(result.lines).not.toContain("repeating as a full check");
  expect(readFileSync(marker, "utf8")).toBe("start\n");
  expect(readFileSync(file)).toEqual(before);
  expect(readdirSync(root).filter(name => name.startsWith(TYPES_RUN_PREFIX))).toEqual([]);
}, 60_000);
