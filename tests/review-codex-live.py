"""Paid regression check against the installed Codex CLI; not part of `npm test`.

Runs the exact command the review runner builds with a trivial prompt, then applies the
runner's own effective-context check, so a CLI that ignores the requested approval policy,
sandbox, model or effort fails here before a full review spends its calls.

    python -B tests/review-codex-live.py --model <model> [--effort low] [--codex <path>]
"""
import argparse
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("run_review", ROOT / "skills/code-review/scripts/run_review.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)

parser = argparse.ArgumentParser()
parser.add_argument("--model", required=True)
parser.add_argument("--effort", default="low")
parser.add_argument("--codex", default=shutil.which("codex"))
args = parser.parse_args()

with tempfile.TemporaryDirectory(prefix="review-codex-live-") as folder:
    root = Path(folder)
    case = root / "case"
    case.mkdir()
    schema = root / "schema.json"
    schema.write_text(json.dumps({"type": "object", "properties": {"ok": {"type": "boolean"}},
                                  "required": ["ok"], "additionalProperties": False}), encoding="utf-8")
    command = runner.codex_command(argparse.Namespace(codex=args.codex, model=args.model, effort=args.effort),
                                   schema, root / "response.json")
    version = subprocess.run([args.codex, "--version"], capture_output=True, text=True,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout.strip()
    result = subprocess.run(command, cwd=case, input='Reply with {"ok": true}. Do not use tools.',
                            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    # Parse exactly as run_call does: any non-JSON stdout line fails, as it would fail a review.
    events = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
    runner.check_completion(result.returncode, events)
    threads = [e.get("thread_id") for e in events if e.get("type") == "thread.started"]
    runner.require(len(threads) == 1, "Independent session not identified")
    print(json.dumps({"codex": version, "thread": threads[0],
                      "effective": runner.effective_context(threads[0], args.model, args.effort)}))
sys.exit(0)
