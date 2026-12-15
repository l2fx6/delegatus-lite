"""Repeat the reviewer's exact 10k-row probe, then trace cursor continuations.
Exports are read-only inputs. Every invocation has private state and homes.
No live transcripts, accounts or process discovery are used.
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import platform
import signal
import subprocess
import tempfile

CURSOR_TRACE = r"""
const cursorTimes: number[] = [];
let cursor = mod.paginateConversationCatalog(mod.conversationCatalogSnapshot(), { limit: 40 }).nextCursor;
for (let i = 0; i < 25; i++) {
  const started = performance.now();
  const page = mod.paginateConversationCatalog([], { cursor, limit: 40 });
  cursorTimes.push(performance.now() - started);
  if (page.items.length !== 40 || page.total !== n || !page.items[0].path.includes(String(n - 1 - 40 * (i + 1)).padStart(6, "0"))) throw new Error("bad cursor page");
  cursor = page.nextCursor;
}
Bun.gc(true);
console.log(JSON.stringify({ phase: "cursor-continuations", requests: 25, timesMs: cursorTimes,
  heapDeltaMiB: (heapStats().heapSize - heap0) / 1048576,
  rssDeltaMiB: (process.memoryUsage().rss - rssBase) / 1048576 }));
"""
parser = argparse.ArgumentParser()
for name in ("base", "candidate", "output"):
    parser.add_argument("--" + name, required=True, type=Path)
parser.add_argument("--reviewed", type=Path)
args = parser.parse_args()
args.output.mkdir(parents=True, exist_ok=True)
probe = Path(__file__).resolve().parent.parent / "evidence/delegatus-memory-review/catalog-bench-fair.ts.txt"
probe_bytes = probe.read_bytes()
repos = {"base": args.base.resolve(), "corrected": args.candidate.resolve()}
if args.reviewed:
    repos["reviewed"] = args.reviewed.resolve()
source_files = ["src/lib/scanner/conversationCatalog.ts", "src/lib/scanner/caches.ts", "src/lib/scanner/filesResponseWorker.ts", "src/lib/scanner/filesResponseMemory.fixture.ts"]
def hashes(root):
    return {file: hashlib.sha256((root / file).read_bytes()).hexdigest() for file in source_files if (root / file).exists()}
record = {"startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
          "baseRevision": "843037f49d452ae0fd74224ae9d9add5c0e05fb5",
          "reviewedRevision": "4341ce9a9debf5397cfe8c7238d2c77ef8ed9410",
          "candidateCodeRevision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=args.candidate, text=True).strip(),
          "sourceHashes": {label: hashes(root) for label, root in repos.items()},
          "probeSha256": hashlib.sha256(probe_bytes).hexdigest(),
          "cursorTraceSha256": hashlib.sha256(CURSOR_TRACE.encode()).hexdigest(),
          "bun": subprocess.check_output(["bun", "--version"], text=True).strip(),
          "system": platform.system(), "machine": platform.machine(),
          "conditions": "Serial fresh processes. Exactly the original reviewer probe prefix: 10,000 fixed synthetic rows, released producer array, full GC, 25 first pages. After its original output, 25 validated cursor continuations. Every run isolates HOME/XDG/TMPDIR/LLV_STATE_DIR and provider homes; no LLV_STATE_OWNER; closed control URL. External load recorded, not controlled. No live Viewer savings claim.",
          "runs": []}
order = ["base", "corrected", "corrected", "base", "base", "corrected"]
if args.reviewed:
    order = ["base", "corrected", "reviewed", "corrected", "base", "reviewed", "base", "corrected", "reviewed"]
for index, label in enumerate(order):
    with tempfile.TemporaryDirectory(prefix="dlg15-fair-", dir=os.environ["TMPDIR"]) as scratch:
        script = Path(scratch) / "probe.ts"
        script.write_bytes(probe_bytes + CURSOR_TRACE.encode())
        env = os.environ.copy()
        env.pop("LLV_STATE_OWNER", None)
        env["TMPDIR"] = scratch
        for key in ("HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME", "COPILOT_HOME", "OPENCLAW_STATE_DIR"):
            root = Path(scratch) / key.lower()
            root.mkdir()
            env[key] = str(root)
        env["DELEGATUS_CODEX_HOME"] = env["LLV_CODEX_HOME"]
        env["DELEGATUS_CLAUDE_HOME"] = env["LLV_CLAUDE_HOME"]
        env["LLV_VIEWER_CONTROL_URL"] = "http://127.0.0.1:1"
        at = datetime.datetime.now(datetime.timezone.utc).isoformat()
        load_before = os.getloadavg()
        command = ["/usr/bin/time", "-l", "bun", str(script), str(repos[label]), "10000"]
        child = subprocess.Popen(command, cwd=args.candidate, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        try:
            stdout, stderr = child.communicate(timeout=60)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.communicate()
            raise RuntimeError("owned fair probe exceeded its outer execution bound")
        if child.returncode:
            (args.output / "failure.log").write_text(stderr)
            raise RuntimeError(f"{label} probe exited {child.returncode}")
        run = {"revision": label, "at": at, "exit": child.returncode,
               "command": "/usr/bin/time -l bun <unchanged-review-probe+cursor-trace> <revision-export> 10000",
               "loadBefore": load_before, "loadAfter": os.getloadavg(),
               "stdout": stdout, "timeTrace": stderr,
               "samples": [json.loads(line) for line in stdout.splitlines() if line.strip()]}
        record["runs"].append(run)
        (args.output / "fair.json").write_text(json.dumps(record, indent=2) + "\n")
        print(label, run["samples"][0], flush=True)
assert record["sourceHashes"] == {label: hashes(root) for label, root in repos.items()}, "measured sources changed during probe"
record["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
(args.output / "fair.json").write_text(json.dumps(record, indent=2) + "\n")
