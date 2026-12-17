import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "smoke", Path(__file__).resolve().parents[1] / "scripts" / "release-asset-smoke.py"
)
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)

ROW = {"tenant_slug": "fixture", "bucket_slug": "public", "object_key": "file.jpg", "size_bytes": 42}


class SmokeTests(unittest.TestCase):
    @patch.object(smoke.subprocess, "run")
    def test_real_curl_invocation_and_metadata(self, run):
        run.return_value = subprocess.CompletedProcess([], 0, "200\t42", "")
        self.assertEqual(smoke.verify([ROW]), [{"status": 200, "size": 42}])
        args = run.call_args.args[0]
        self.assertEqual(args[0:3], ["curl", "--disable", "--head"])
        self.assertNotIn("--location", args)
        self.assertNotIn("--user-agent", args)
        self.assertIn("--output", args)
        self.assertTrue(run.call_args.kwargs["capture_output"])

    @patch.object(smoke.subprocess, "run")
    def test_fail_closed_and_sanitized(self, run):
        for stdout in ("403\t0", "404\t0", "429\t0", "500\t0", "301\t0", "200\t", "200\t41", "bad"):
            run.return_value = subprocess.CompletedProcess([], 0, stdout, "private fixture URL")
            with self.assertRaises(SystemExit) as exc:
                smoke.verify([ROW])
            self.assertNotIn("fixture", str(exc.exception))
        run.return_value = subprocess.CompletedProcess([], 6, "", "private fixture URL")
        with self.assertRaisesRegex(SystemExit, "curl exit=6"):
            smoke.verify([ROW])
        run.side_effect = subprocess.TimeoutExpired("private fixture URL", 20)
        with self.assertRaisesRegex(SystemExit, "client failed"):
            smoke.verify([ROW])

    @patch.object(smoke, "head", return_value=(200, 42))
    def test_bound_and_baseline(self, head):
        with self.assertRaises(SystemExit):
            smoke.verify([ROW] * 4)
        head.assert_not_called()
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source.json"
            baseline = Path(directory) / "baseline.json"
            source.write_text(json.dumps([ROW]))
            smoke.main(source, baseline, "before")
            smoke.main(source, baseline, "after")
            baseline.write_text(json.dumps([{"status": 200, "size": 43}]))
            with self.assertRaisesRegex(SystemExit, "Post-release asset response changed"):
                smoke.main(source, baseline, "after")


if __name__ == "__main__":
    unittest.main()
