"""Run a synthetic OpenCode stage without contacting a model or the user's session store."""
import json
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skills/code-review/scripts"))
import run_review as review


class OpenCodeReview(unittest.TestCase):
    @patch.object(review, "opencode_executable", return_value="opencode")
    def test_scoped_run_and_native_identity(self, executable):
        with tempfile.TemporaryDirectory() as output:
            directory = Path(output)
            schema = directory / "schema.json"
            schema.write_text('{"type":"object","properties":{},"required":[]}')
            args = SimpleNamespace(runtime="opencode", model="test/example", case=directory, output=directory,
                                   timeout_seconds=5, seal="abc", strategy="generic", effort=None)
            metrics = {"calls": [], "thread_ids": []}
            session = "ses_test"
            events = [{"sessionID": session, "type": "text", "part": {"messageID": "msg_1", "text": "{}"}},
                      {"sessionID": session, "type": "step_finish", "part": {"messageID": "msg_1", "reason": "stop",
                                                                            "tokens": {"output": 7}}}]
            native = {"info": {"id": session, "outcome": "succeeded"}, "messages": [
                {"type": "assistant", "model": {"providerID": "test", "id": "example", "variant": "default"}, "agent": "geppetto-review",
                 "content": [{"type": "text", "text": "{}"}]}]}
            read = {"type": "tool", "name": "read", "state": {"status": "completed", "input": {"path": "after/app"}}}
            native["messages"][0]["content"].append(read)
            frozen = {"after/app": "hash", "before/lib/helper.py": "hash"}
            with patch.object(review.ReviewProcesses, "start") as start:
                process, export = Mock(), Mock(returncode=0)
                start.side_effect = [process, export] * 3
                process.returncode = 0
                process.communicate.return_value = ("\n".join(map(json.dumps, events)).encode(), b"")
                export.communicate.return_value = (json.dumps(native).encode(), b'')
                self.assertEqual(review.run_call(args, frozen, "search-1", "Review", schema, metrics), {})
                run, archive = start.call_args_list
                command = run.args[0]
                self.assertEqual(archive.args[0][1:], ["session", "export", session, "--standalone"])
                self.assertLessEqual(export.communicate.call_args.kwargs["timeout"], args.timeout_seconds)
                self.assertIn("--standalone", command)
                self.assertNotIn("--auto", command)
                config = json.loads(run.kwargs["env"]["OPENCODE_CONFIG_CONTENT"])
                rules = config["agents"]["geppetto-review"]["permissions"]
                self.assertEqual(rules[0], {"action": "*", "resource": "*", "effect": "deny"})
                self.assertEqual({(r["action"], r["resource"], r["effect"]) for r in rules[1:]},
                                 {("read", path, "allow") for path in ("before/*", "after/*", "diff.patch", "contract.md", "manifest.json", "AGENTS.md")})
                self.assertIn(b"before/lib/helper.py", process.communicate.call_args.args[0])
                self.assertIn(schema.read_bytes(), process.communicate.call_args.args[0])
                self.assertEqual(metrics["thread_ids"], [session])
                self.assertEqual(metrics["calls"][0]["effective"]["model"], "test/example#default")
                self.assertEqual(metrics["calls"][0]["usage"]["output_tokens"], 7)
                read["state"]["input"]["path"] = "../outside"
                export.communicate.return_value = (json.dumps(native).encode(), b'')
                with self.assertRaisesRegex(ValueError, "exceeded the case files"):
                    review.run_call(args, frozen, "search-2", "Review", schema, {"calls": [], "thread_ids": []})
                read["state"]["input"]["path"] = "after/app"
                native["messages"][0]["model"]["id"] = "different"
                export.communicate.return_value = (json.dumps(native).encode(), b'')
                with self.assertRaisesRegex(ValueError, "Effective OpenCode model differs from request"):
                    review.run_call(args, frozen, "search-2", "Review", schema, {"calls": [], "thread_ids": []})


if __name__ == "__main__":
    unittest.main()
