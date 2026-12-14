"""Paired isolated measurements; BASE is a disposable export of the pinned base.
Run heavy-command admission externally. Does not inspect live state/processes.
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile

parser = argparse.ArgumentParser()
for name in ("base", "candidate", "corpus", "output"):
    parser.add_argument("--" + name, required=True, type=Path)
args = parser.parse_args()
for key in ("base", "candidate", "corpus", "output"):
    setattr(args, key, getattr(args, key).resolve())
args.output.mkdir(parents=True, exist_ok=True)
for file in ("scripts/measure-catalog-memory.ts", "src/lib/scanner/filesResponseMemory.fixture.ts"):
    shutil.copyfile(args.candidate / file, args.base / file)

def digest():
    h = hashlib.sha256()
    size = 0
    count = 0
    for file in sorted(args.corpus.rglob("*.jsonl")):
        count += 1
        size += file.stat().st_size
        h.update(str(file.relative_to(args.corpus)).encode())
        with file.open("rb") as source:
            for block in iter(lambda: source.read(1024 * 1024), b""):
                h.update(block)
    return {"files": count, "bytes": size, "sha256": h.hexdigest()}

record = {"startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
          "base": "5ac200ae4e9d595293e33338d73a7332d05d7b61",
          "bun": subprocess.check_output(["bun", "--version"], text=True).strip(),
          "system": platform.system(), "machine": platform.machine(),
          "corpusBefore": digest(), "runs": [],
          "conditions": "Sequential fresh processes; fresh private HOME/XDG/TMPDIR/LLV_STATE_DIR per invocation; no owner token; closed control URL; same synthetic corpus, warm OS cache; full GC before heap samples. Two warmups then B,A,A,B,B,A. Worker idle callback fired by fixture; real timer tested separately. Import-only worker samples run no controller tick or MCP call."}
for revision, is_warmup in [("before", True), ("after", True)] + [(v, False) for v in ("before", "after", "after", "before", "before", "after")]:
    repo = args.base if revision == "before" else args.candidate
    for mode in (["measure"] if is_warmup else ["measure", "files-worker", "idle-import-migration", "idle-import-mcp"]):
        with tempfile.TemporaryDirectory(prefix="dlg15-measure-") as scratch:
            env = os.environ.copy()
            env.pop("LLV_STATE_OWNER", None)
            env["TMPDIR"] = scratch
            for variable, directory in [("HOME", "home"), ("XDG_CONFIG_HOME", "config"), ("LLV_STATE_DIR", "state")]:
                root = Path(scratch) / directory
                root.mkdir()
                env[variable] = str(root)
            env["LLV_VIEWER_CONTROL_URL"] = "http://127.0.0.1:1"
            # Home aliases must not escape the private startup home.
            for variable in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME", "DELEGATUS_CODEX_HOME", "DELEGATUS_CLAUDE_HOME", "COPILOT_HOME", "OPENCLAW_STATE_DIR"):
                env[variable] = str(Path(scratch) / variable.lower())
            env["DELEGATUS_CODEX_HOME"] = env["LLV_CODEX_HOME"]
            env["DELEGATUS_CLAUDE_HOME"] = env["LLV_CLAUDE_HOME"]
            command = ["bun", "src/lib/scanner/filesResponseMemory.fixture.ts"] if mode == "files-worker" else ["bun", "scripts/measure-catalog-memory.ts", mode, str(args.corpus)]
            start = datetime.datetime.now(datetime.timezone.utc).isoformat()
            result = subprocess.run(command, cwd=repo, env=env, text=True, capture_output=True, timeout=180)
            if result.returncode:
                # Diagnostics stay in the private evidence directory, not a PR.
                (args.output / "failure.log").write_text(result.stderr)
                raise RuntimeError(f"{revision} {mode} exited {result.returncode}")
            samples = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
            record["runs"].append({"revision": revision, "warmup": is_warmup, "mode": mode, "at": start, "samples": samples})
            (args.output / "memory.json").write_text(json.dumps(record, indent=2) + "\n")
            print(revision, mode, "warmup" if is_warmup else "measured", flush=True)
record["corpusAfter"] = digest()
if record["corpusAfter"] != record["corpusBefore"]:
    raise RuntimeError("corpus changed during measurement")
record["sourceHashes"] = {str(file.relative_to(args.candidate)): hashlib.sha256(file.read_bytes()).hexdigest()
                          for file in sorted(args.candidate.glob("src/**/*.ts")) if file.name in (
                              "caches.ts", "catalogRows.ts", "conversationCatalog.ts", "filesResponseWorker.ts", "response.ts")}
record["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
(args.output / "memory.json").write_text(json.dumps(record, indent=2) + "\n")
