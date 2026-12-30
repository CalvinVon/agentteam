import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "team_registry.py"


class TeamRegistryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.fixture = self.root / "hc.json"
        self.data = {"core": "core-a", "terminals": {"t2": {"state": "live", "parent": "t1", "created_ms": 42, "name": "worker", "cwd": "/launch", "foreground": {"name": "codex", "cwd": "/current"}, "status": {"app": "codex", "state": "idle"}}}}
        self.write_fixture()
        fake = self.bin / "hc"
        fake.write_text('''#!/usr/bin/env python3
import json, os, sys
with open(os.environ["HC_FIXTURE"]) as f:
    data = json.load(f)
if data.get("failure"):
    print(json.dumps({"error": {"kind": data["failure"], "message": "failure"}}), file=sys.stderr)
    sys.exit(1)
if sys.argv[1:3] == ["server", "status"]:
    print(json.dumps({"core": {"id": data["core"]}}))
elif sys.argv[1] == "get":
    value = data["terminals"].get(sys.argv[2])
    if data.get("get_failure"):
        print(json.dumps({"error": {"kind": data["get_failure"], "message": "failure"}}), file=sys.stderr)
        sys.exit(1)
    if value is None:
        print(json.dumps({"error": {"kind": "not_found", "message": "missing"}}), file=sys.stderr)
        sys.exit(3)
    print(json.dumps(value))
else:
    sys.exit(2)
''', encoding="utf-8")
        fake.chmod(0o700)
        self.env = dict(os.environ, PATH=str(self.bin) + os.pathsep + os.environ.get("PATH", ""), HC_FIXTURE=str(self.fixture), HC_TERMINAL_ID="t1", XDG_STATE_HOME=str(self.root / "state"))
        self.env.pop("HERDR_TASK_PROJECT", None)
        self.env.pop("HERDR_TASK_DB", None)
        self.path = self.root / "state" / "herdr-agent-orchestration" / "core-a" / "t1.json"

    def write_fixture(self):
        self.fixture.write_text(json.dumps(self.data), encoding="utf-8")

    def run_cli(self, *args, ok=True, env=None):
        result = subprocess.run([sys.executable, str(SCRIPT), *args], env=env or self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        return result

    def test_fixed_team_cannot_reserve_helpers_or_recursively_launch(self):
        self.data["terminals"]["t1"] = {"address": "t1", "state": "live", "created_ms": 1,
                                        "labels": {"herdr.space": "demo", "agentteam.controller": "original"},
                                        "foreground": {"pid": 123}}
        self.write_fixture()
        parent = dict(self.env, HERDR_TASK_PROJECT="demo", AGENTTEAM_SEAT="pm")
        for role, env in [("reviewer", parent), ("tester", dict(parent, AGENTTEAM_SEAT="developer")),
                          ("developer", dict(parent, HERDR_TASK_DB="existing"))]:
            result = self.run_cli("prepare", "--role", role, env=env, ok=False)
            self.assertIn("fixed team", result.stderr)
            self.assertFalse(self.path.exists())
        ticket = json.loads(self.run_cli("prepare", "--role", "developer", "--harness", "omp", env=parent).stdout)
        before = self.path.read_bytes()
        result = self.run_cli("launch", "--role", "developer", "--launch", ticket["launch"], "--cwd", str(self.root),
                              "--", "/usr/bin/true", env=dict(parent, AGENTTEAM_SEAT="tester"), ok=False)
        self.assertIn("fixed team", result.stderr)
        self.assertEqual(self.path.read_bytes(), before)

    def test_line_reservations_are_independent_and_bounded(self):
        self.data["terminals"]["t1"] = {"address": "t1", "state": "live", "created_ms": 1,
                                        "labels": {"herdr.space": "demo", "agentteam.controller": "original", "agentteam.lines": "2"},
                                        "foreground": {"pid": 123}}
        self.write_fixture()
        env = dict(self.env, HERDR_TASK_PROJECT="demo", AGENTTEAM_SEAT="pm")
        for slot in ("developer:1", "developer:2", "tester:1", "tester:2"):
            ticket = json.loads(self.run_cli("prepare", "--role", slot, "--harness", "omp", env=env).stdout)
            self.assertEqual(ticket["action"], "create")
            duplicate = json.loads(self.run_cli("prepare", "--role", slot, "--harness", "omp", env=env).stdout)
            self.assertEqual(duplicate["action"], "reconcile")
        for slot in ("developer", "tester:0", "tester:3", "developer:01", "lead:1", "designer", "designer:1", "researcher"):
            self.assertIn("fixed team", self.run_cli("prepare", "--role", slot, env=env, ok=False).stderr)
        self.assertEqual(len(json.loads(self.path.read_text())), 4)
        self.data["terminals"]["t1"]["labels"]["agentteam.designer"] = "1"
        self.write_fixture()
        for expected in ("create", "reconcile"):
            result = json.loads(self.run_cli("prepare", "--role", "designer", "--harness", "omp", env=env).stdout)
            self.assertEqual(result["action"], expected)
        self.assertEqual(len(json.loads(self.path.read_text())), 5)

    def test_roundtrip_and_live_state(self):
        self.run_cli("upsert", "t2", "--role", "reviewer", "--model", "model-a", "--permissions", "read", "--tools", "shell", "--retention", "keep")
        self.run_cli("upsert", "t2", "--role", "writer")
        record = json.loads(self.run_cli("list").stdout)[0]
        self.assertEqual((record["role"], record["model"], record["cwd"], record["harness"]), ("writer", "model-a", "/current", "codex"))
        self.assertTrue(record["available"])
        self.assertEqual((record["live_parent"], record["live_created_ms"], record["live_status"]["state"]), ("t1", 42, "idle"))
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.path.parent.stat().st_mode), 0o700)
        self.assertNotIn("prompt", self.path.read_text())
        self.run_cli("remove", "t2")
        self.assertEqual(json.loads(self.run_cli("list").stdout), [])

    def test_agent_reports_harness_after_registration(self):
        self.data["terminals"]["t2"]["status"] = None
        self.write_fixture()
        self.run_cli("upsert", "t2", "--role", "reviewer")
        self.assertNotIn("harness", json.loads(self.path.read_text())[0])
        self.data["terminals"]["t2"]["status"] = {"app": "codex", "state": "idle"}
        self.write_fixture()
        self.assertEqual(json.loads(self.run_cli("list").stdout)[0]["harness"], "codex")
        self.run_cli("upsert", "t2", "--role", "reviewer")
        self.assertEqual(json.loads(self.path.read_text())[0]["harness"], "codex")

    def test_missing_replacement_and_ownership(self):
        self.run_cli("upsert", "t2", "--role", "review")
        self.data["terminals"]["t2"]["created_ms"] = 43
        self.write_fixture()
        self.assertEqual(json.loads(self.run_cli("list").stdout)[0]["unavailable_reason"], "replaced")
        self.run_cli("upsert", "t2", "--role", "new", ok=False)
        self.data["terminals"]["t2"].update(created_ms=42, parent="other")
        self.write_fixture()
        self.assertEqual(json.loads(self.run_cli("list").stdout)[0]["unavailable_reason"], "parent_mismatch")
        self.run_cli("upsert", "t2", "--role", "new", ok=False)
        self.data["terminals"]["t2"]["parent"] = None
        self.write_fixture()
        self.assertEqual(json.loads(self.run_cli("list").stdout)[0]["unavailable_reason"], "parent_mismatch")
        self.data["terminals"]["t2"].update(parent="t1", state="finished")
        self.write_fixture()
        self.assertEqual(json.loads(self.run_cli("list").stdout)[0]["unavailable_reason"], "not_live")
        self.data["terminals"].clear()
        self.write_fixture()
        self.assertEqual(json.loads(self.run_cli("list").stdout)[0]["unavailable_reason"], "not_found")

    def test_failures_and_corruption_do_not_overwrite(self):
        self.run_cli("upsert", "t2", "--role", "review")
        original = self.path.read_text()
        self.data["failure"] = "unavailable"
        self.write_fixture()
        self.assertIn("failed", self.run_cli("list", ok=False).stderr)
        self.assertEqual(self.path.read_text(), original)
        del self.data["failure"]
        self.write_fixture()
        self.data["get_failure"] = "temporarily_unavailable"
        self.write_fixture()
        self.assertIn("temporarily_unavailable", self.run_cli("list", ok=False).stderr)
        self.assertEqual(self.path.read_text(), original)
        del self.data["get_failure"]
        self.write_fixture()
        self.path.write_text("broken")
        self.assertIn("cannot read registry", self.run_cli("upsert", "t2", "--role", "review", ok=False).stderr)
        self.assertEqual(self.path.read_text(), "broken")

    def test_core_and_parent_isolation_and_identity_required(self):
        self.run_cli("upsert", "t2", "--role", "review")
        other = dict(self.env, HC_TERMINAL_ID="other")
        self.assertEqual(json.loads(self.run_cli("list", env=other).stdout), [])
        self.data["core"] = "core-b"
        self.write_fixture()
        self.assertEqual(json.loads(self.run_cli("list").stdout), [])
        missing = dict(self.env)
        del missing["HC_TERMINAL_ID"]
        self.assertIn("HC_TERMINAL_ID", self.run_cli("list", env=missing, ok=False).stderr)
        self.data["core"] = "../bad"
        self.write_fixture()
        self.run_cli("list", ok=False)


if __name__ == "__main__":
    unittest.main()
