"""Paid regression check against the installed Codex CLI; not part of `npm test`.

Runs the exact command the review runner builds with a trivial prompt, then applies the
runner's own effective-context check, so a CLI that ignores the requested approval policy,
sandbox, model or effort fails here before a full review spends its calls.

    python -B tests/review-codex-live.py --model <model> [--effort low] [--codex <path>]
"""
import argparse
import importlib.util
import json
import os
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
# An explicit path resolves against the caller's directory; the session runs in the case directory.
codex = os.path.abspath(args.codex) if os.path.dirname(args.codex) else args.codex


def run_bounded(command, cwd, prompt, timeout):
    # Same lifetime handling as run_call: kill the whole tree and bound the drain on timeout or interruption.
    process = runner.ReviewProcesses().start(command, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                             stderr=subprocess.PIPE, encoding="utf-8", errors="replace",
                                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        stdout, _ = process.communicate(prompt, timeout=timeout)
    except subprocess.TimeoutExpired:
        runner.kill_process_tree(process)
        runner.drain_terminated_process(process)
        raise ValueError(f"Codex did not finish within {timeout} seconds: {command[1:3]}")
    except BaseException:
        runner.kill_process_tree(process)
        runner.drain_terminated_process(process)
        raise
    return process.returncode, stdout


with tempfile.TemporaryDirectory(prefix="review-codex-live-") as folder:
    root = Path(folder)
    case = root / "case"
    case.mkdir()
    schema = root / "schema.json"
    schema.write_text(json.dumps({"type": "object", "properties": {"ok": {"type": "boolean"}},
                                  "required": ["ok"], "additionalProperties": False}), encoding="utf-8")
    command = runner.codex_command(argparse.Namespace(codex=codex, model=args.model, effort=args.effort),
                                   schema, root / "response.json")
    version = run_bounded([codex, "--version"], case, "", 60)[1].strip()
    exit_code, stdout = run_bounded(command, case, 'Reply with {"ok": true}. Do not use tools.', 300)
    # Parse exactly as run_call does: any non-JSON stdout line fails, as it would fail a review.
    events = [json.loads(line) for line in stdout.splitlines() if line.strip()]
    runner.check_completion(exit_code, events)
    threads = [e.get("thread_id") for e in events if e.get("type") == "thread.started"]
    runner.require(len(threads) == 1, "Independent session not identified")
    print(json.dumps({"codex": version, "thread": threads[0],
                      "effective": runner.effective_context(threads[0], args.model, args.effort)}))
sys.exit(0)
