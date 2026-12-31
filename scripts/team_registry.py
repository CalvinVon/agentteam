#!/usr/bin/env python3
"""Persist coordination metadata for one Herdr Core parent."""

import argparse
from contextlib import closing
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid


class RegistryError(Exception):
    pass
FIELDS = {"address", "created_ms", "role", "name", "harness", "model", "cwd", "permissions", "tools", "retention",
          "project_id", "space", "tab", "creator", "delegator", "parent_created_ms", "parent_session", "launch",
          "control_epoch", "session_id", "phase", "db_identity", "launch_state", "launch_receipt", "launch_observation", "child_identity",
          "parent_pid", "launch_started_ms", "resumes"}



def hc(*args, missing_ok=False):
    try:
        result = subprocess.run(["hc", *args, "--json"], capture_output=True, text=True)
    except OSError as exc:
        raise RegistryError(f"hc {' '.join(args)}: {exc}") from exc
    if result.returncode:
        try:
            error = json.loads(result.stderr).get("error", {})
        except (ValueError, AttributeError):
            error = {}
        if missing_ok and isinstance(error, dict) and error.get("kind") == "not_found":
            return None
        raise RegistryError(f"hc {' '.join(args)} failed: {result.stderr.strip() or result.stdout.strip() or result.returncode}")
    try:
        value = json.loads(result.stdout)
    except ValueError as exc:
        raise RegistryError(f"hc {' '.join(args)} returned invalid JSON") from exc
    if not isinstance(value, dict):
        raise RegistryError(f"hc {' '.join(args)} returned invalid metadata")
    return value


def component(value, label):
    if not isinstance(value, str) or not value or value in (".", "..") or "/" in value or "\\" in value or "\x00" in value:
        raise RegistryError(f"invalid {label}")
    return value


def registry_path():
    parent = component(os.environ.get("HC_TERMINAL_ID"), "HC_TERMINAL_ID")
    status = hc("server", "status")
    core = status.get("core")
    core_id = component(core.get("id") if isinstance(core, dict) else None, "core.id")
    root = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state")
    return root / "herdr-agent-orchestration" / core_id / (parent + ".json"), parent


def load(path):
    try:
        with path.open(encoding="utf-8") as stream:
            records = json.load(stream)
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as exc:
        raise RegistryError(f"cannot read registry {path}: {exc}") from exc
    if not isinstance(records, list) or any(not isinstance(item, dict) or set(item) - FIELDS or not isinstance(item.get("address"), str) or not item["address"] or not isinstance(item.get("created_ms"), int) or isinstance(item.get("created_ms"), bool) for item in records) or len({item["address"] for item in records}) != len(records):
        raise RegistryError(f"invalid registry {path}")
    return records

def save(path, records):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    fd, temporary = tempfile.mkstemp(prefix=".team-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(records, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def inspect(address, parent, created_ms=None):
    info = hc("get", address, missing_ok=True)
    if info is None:
        return None, "not_found"
    created = info.get("created_ms")
    if not isinstance(created, int) or isinstance(created, bool) or not isinstance(info.get("state"), str) or "parent" not in info:
        raise RegistryError(f"hc get {address} returned incomplete metadata")
    if info.get("address", address) != address:
        raise RegistryError("terminal address mismatch")
    if created_ms is not None and created != created_ms:
        return info, "replaced"
    if info["parent"] != parent:
        return info, "parent_mismatch"
    if info["state"] != "live":
        return info, "not_live"
    return info, None


def scope(parent):
    info = hc("get", parent)
    labels = info.get("labels") or {}
    if info.get("address") != parent or info.get("state") != "live" or not labels.get("herdr.space"):
        raise RegistryError("cannot determine live parent space")
    return info, {"project_id": component(os.environ.get("HERDR_TASK_PROJECT"), "HERDR_TASK_PROJECT"),
                  "delegator": parent, "parent_created_ms": info["created_ms"],
                  "space": labels["herdr.space"], "tab": labels.get("herdr.tab")}


def matches(record, fields):
    return all(record.get(key) == value for key, value in fields.items())


def target_matches(info, record):
    labels = info.get("labels") or {}
    return (labels.get("herdr.space") == record["space"] and labels.get("herdr.tab") == record["tab"]
            and (not record.get("launch") or labels.get("agentteam.launch") == record["launch"]))


def receipt_identity(receipt):
    """Extract the host's terminal identity from a run receipt."""
    if not isinstance(receipt, dict):
        return None
    candidates = [receipt]
    for key in ("child", "terminal", "member"):
        value = receipt.get(key)
        if isinstance(value, dict):
            candidates.append(value)
    for value in candidates:
        address, created = value.get("address"), value.get("created_ms")
        if isinstance(address, str) and address:
            return {"address": address,
                    "created_ms": created if isinstance(created, int) and not isinstance(created, bool) else None,
                    "core_id": value.get("core_id"), "parent": value.get("parent")}
    return None


def receipt_parent_matches(value, parent, parent_info):
    if value is None:
        return True
    if isinstance(value, str):
        return value == parent
    if isinstance(value, dict):
        return value.get("address", parent) == parent and value.get("created_ms", parent_info["created_ms"]) == parent_info["created_ms"]
    return False


def check_fixed_seat(live, role, resuming, expansion=None):
    seat = os.environ.get("AGENTTEAM_SEAT")
    controller = (live.get("labels") or {}).get("agentteam.controller")
    if not seat and not controller and not expansion:
        return
    lines = (live.get("labels") or {}).get("agentteam.lines", "1")
    if lines not in ("1", "2", "3", "4", "5"):
        raise RegistryError("fixed team: invalid line count")
    roles = ("developer", "tester")
    slots = roles if lines == "1" else {f"{r}:{n}" for r in roles for n in range(1, int(lines) + 1)}
    bound = os.environ.get("HERDR_TASK_DB")
    if expansion or (bound and resuming and role not in slots and role != "designer"):
        if seat != "pm" or not controller or not bound or live["labels"].get("agentteam.expand") != "1":
            raise RegistryError("fixed team: expansion requires the original controller")
        request = json.loads(Path(bound).with_name("launch.json").read_text())
        original = request.get("partial") or {}
        change = request.get("change") or {}
        target = request.get("lines")
        if ((original.get("parent") or {}).get("address") == live["address"]
                and original.get("pid") == live["foreground"]["pid"] and request.get("repo") == live["foreground"]["cwd"]
                and isinstance(target, int) and int(lines) <= target <= 5):
            if resuming and not change and request["files"].get(role) and role in {
                    f"{r}:{n}" for r in roles for n in range(1, target + 1)}:
                return
            if (not resuming and expansion and change.get("kind") == "expand-lines"
                    and int(lines) <= change["from"] < target and change["sessions"].get(role) == expansion
                    and role in {f"{r}:{n}" for r in roles for n in range(change["from"] + 1, target + 1)}):
                return
        raise RegistryError("fixed team: seat outside the authorized line change")
    if role == "designer" and seat == "pm" and controller:
        if not bound and live["labels"].get("agentteam.designer") == "1":
            return
        if bound:
            request = json.loads(Path(bound).with_name("launch.json").read_text())
            original = request.get("partial") or {}
            adding = (request.get("change") or {}).get("kind") == "add-designer"
            if (request.get("designer") is True and (original.get("parent") or {}).get("address") == live["address"]
                    and original.get("pid") == live["foreground"]["pid"]
                    and (adding and not resuming or resuming and request["files"].get("designer"))):
                return
    if seat != "pm" or not controller or role not in slots or (bound and not resuming):
        raise RegistryError("fixed team: only authorized original seats may launch")


def launch(path, records, parent, args):
    live, fields = scope(parent)
    pending = next((r for r in records if r.get("launch") == args.launch and r.get("phase") == "pending"), None)
    if not pending or not matches(pending, fields) or pending.get("role") != args.role:
        raise RegistryError("launch does not match original request")
    expansion = pending.get("session_id") if not pending.get("resumes") else None
    check_fixed_seat(live, args.role, pending.get("resumes"), expansion)
    if expansion:
        session = args.program.index("--session-id") + 1 if args.program.count("--session-id") == 1 else None
        if (not session or session >= len(args.program) or args.program[session] != expansion
                or "--resume" in args.program or args.cwd != live["foreground"]["cwd"]):
            raise RegistryError("fixed team: expansion session mismatch")
    if pending.get("launch_state"):
        raise RegistryError("launch already has a recorded result")
    if args.retention and args.retention != pending.get("retention"):
        raise RegistryError("launch retention mismatch")
    if not args.cwd or not os.path.isabs(args.cwd):
        raise RegistryError("launch requires an absolute cwd")
    if not args.program:
        raise RegistryError("launch requires a command after --")
    if not pending.get("parent_pid") or pending["parent_pid"] != (live.get("foreground") or {}).get("pid"):
        raise RegistryError("launch requires the original parent process")
    bound = pending.get("db_identity") or os.environ.get("HERDR_TASK_DB")
    if bound and not matches(pending, runtime(path, live)):
        raise RegistryError("launch project or parent binding changed")
    labels = ["--label", f"herdr.space={fields['space']}", "--label", f"agentteam.launch={args.launch}"]
    if fields["tab"]:
        labels += ["--label", f"herdr.tab={fields['tab']}"]
    name = args.name or f"agentteam-{args.launch[:12]}"
    if pending.get("retention") == "keep" and (live.get("labels") or {}).get("agentteam.controller"):
        labels += ["--outlive-parent", "--label", "agentteam.retain=1"]
    command = ["hc", "run", "--bg", "--json", "--name", name, "--cwd", args.cwd,
               "--parent", parent, "--no-notify", *labels, "--", *args.program]
    pending["launch_state"] = "started"
    save(path, records)
    pending["launch_started_ms"] = time.time_ns() // 1_000_000
    try:
        result = subprocess.run(command, capture_output=True, text=True)
    except OSError as exc:
        pending["launch_state"] = "unknown"
        pending["launch_receipt"] = {"error": str(exc)}
        save(path, records)
        raise RegistryError(f"hc run: {exc}") from exc
    if result.returncode:
        pending["launch_state"] = "unknown"
        pending["launch_receipt"] = {"stdout": result.stdout, "stderr": result.stderr, "returncode": result.returncode}
        save(path, records)
        raise RegistryError("hc run returned an unknown result")
    try:
        receipt = json.loads(result.stdout)
    except ValueError as exc:
        pending["launch_state"] = "unknown"
        pending["launch_receipt"] = {"stdout": result.stdout, "stderr": result.stderr}
        save(path, records)
        raise RegistryError("hc run returned invalid JSON") from exc
    # Keep the original ticket and host receipt recoverable even if the first observation fails.
    pending.update(launch_state="unknown", launch_receipt=receipt)
    save(path, records)
    return confirm_launch(path, records, parent, live, fields, pending, bound)


def confirm_launch(path, records, parent, live, fields, pending, bound):
    identity = receipt_identity(pending["launch_receipt"])
    if not identity:
        raise RegistryError("hc run receipt lacks child identity")
    if identity.get("core_id") not in (None, path.parent.name) or not receipt_parent_matches(identity.get("parent"), parent, live):
        raise RegistryError("hc run receipt has the wrong Core or parent")
    if any(r["address"] == identity["address"] for r in records):
        raise RegistryError("hc run returned an already registered address; reconcile the original ticket")
    info, reason = inspect(identity["address"], parent)
    if (reason or info["created_ms"] <= max(pending["created_ms"], pending["launch_started_ms"])
            or identity.get("created_ms") not in (None, info["created_ms"]) or not target_matches(info, pending)):
        raise RegistryError("hc run child does not match its receipt or launch scope")
    current, current_scope = scope(parent)
    if (current_scope != fields or (current.get("foreground") or {}).get("pid") != pending["parent_pid"]
            or hc("server", "status")["core"]["id"] != path.parent.name or bound and not matches(pending, runtime(path, current))):
        raise RegistryError("launch scope changed while starting the child")
    pending.update(launch_state="returned", launch_observation=info,
                   child_identity={"core_id": path.parent.name, "parent": parent,
                                   "parent_created_ms": live["created_ms"], "project_id": fields["project_id"],
                                   "space": fields["space"], "tab": fields["tab"],
                                   "address": info["address"], "created_ms": info["created_ms"]},
                   address=info["address"], created_ms=info["created_ms"])
    save(path, records)
    return {"action": "launched", "launch": pending["launch"], "address": info["address"], "created_ms": info["created_ms"]}


def runtime(path, parent, child=None):
    db = Path(os.environ.get("HERDR_TASK_DB") or "").resolve(strict=True)
    if not db.is_file():
        raise RegistryError("need an existing HERDR_TASK_DB")
    stat = db.stat()
    def terminal(info):
        return {**{k: info.get(k) for k in ("address", "created_ms", "parent", "status", "state")},
                "foreground": {k: (info.get("foreground") or {}).get(k) for k in ("pid", "cwd")}}
    request = {"project_id": os.environ["HERDR_TASK_PROJECT"], "core": path.parent.name,
               "parent": terminal(parent), "child": terminal(child) if child else None}
    result = subprocess.run(["node", Path(__file__).with_name("team_obligations.mjs")], input=json.dumps(request),
                            text=True, capture_output=True)
    if result.returncode:
        raise RegistryError(result.stderr.strip() or "runtime unavailable")
    return {**json.loads(result.stdout), "db_identity": [stat.st_dev, stat.st_ino]}


def decision(path, parent, record, info):
    if not target_matches(info, record):
        return "reconcile"
    try:
        facts = runtime(path, parent, info)
    except RegistryError:
        return "reconcile"
    state = facts.pop("availability")
    if record["role"] in ("developer", "tester") and facts.get("role") == record["role"] + ":1":
        # Keep the signed launch role intact when checking a first seat registered before expansion.
        facts["role"] = record["role"]
    if (not matches(record, facts) or state == "reconcile" or record.get("harness") != info["status"]["app"]
            or record.get("cwd") != info["foreground"]["cwd"]):
        return "reconcile"
    if state == "wait" or (info.get("status") or {}).get("state") not in ("idle", "done"):
        return "wait"
    return state


def prepare(path, records, parent, args):
    live, fields = scope(parent)
    candidate = None
    waiting = False
    previous = None
    if args.expansion:
        check_fixed_seat(live, args.role, None, args.expansion)
        if args.resume or args.retention != "keep" or args.harness != "omp":
            raise RegistryError("fixed team: invalid expansion request")
        expansion_fields = {**fields, **runtime(path, live), "session_id": args.expansion}
    for record in records:
        # The original first pair was registered before the project had numbered lines.
        first = (args.resume and record["address"] == args.resume and record["role"] in ("developer", "tester")
                 and args.role == record["role"] + ":1")
        if record.get("project_id") != fields["project_id"] or (record["role"] != args.role and not first) or record.get("phase") in ("released", "superseded"):
            continue
        ref = {"launch": record.get("launch"), "address": record.get("address")}
        if args.expansion:
            if (not matches(record, expansion_fields) or record.get("parent_pid") != live["foreground"]["pid"]
                    or record.get("creator") != parent or not record.get("launch")):
                return {"action": "reconcile", **ref}
            if record["phase"] == "pending" and not record.get("launch_state"):
                return {"action": "create", **ref}
            if record["phase"] == "pending" and record.get("launch_state") == "unknown" and receipt_identity(record.get("launch_receipt")):
                return confirm_launch(path, records, parent, live, fields, record, True)
            if record.get("launch_state") == "returned" and record["phase"] in ("pending", "bound"):
                info, reason = inspect(record["address"], parent, record["created_ms"])
                if not reason and target_matches(info, record):
                    return {"action": "launched", **ref, "created_ms": record["created_ms"]}
            return {"action": "reconcile", **ref}
        if not matches(record, fields) or record.get("phase") != "bound":
            return {"action": "reconcile", **ref}
        info, reason = inspect(record["address"], parent, record["created_ms"])
        if args.resume:
            identity = record.get("child_identity") or {}
            if (previous or reason != "not_live" or info["state"] != "finished" or not target_matches(info, record)
                    or args.resume != record["address"] or not record.get("launch") or record.get("creator") != parent
                    or record.get("parent_pid") != (live.get("foreground") or {}).get("pid")
                    or record.get("harness") != args.harness or args.harness != "omp"
                    or record.get("retention") != "keep" or args.retention != "keep"
                    or not matches(identity, {"core_id": path.parent.name, "address": args.resume, "parent": parent,
                                              "created_ms": record["created_ms"], "project_id": fields["project_id"]})
                    or not matches({**record, "role": args.role}, runtime(path, live, info))):
                return {"action": "reconcile", **ref}
            previous = record
            continue
        state = "reconcile" if reason else decision(path, live, record, info)
        if state == "reconcile":
            return {"action": state, **ref}
        if all(getattr(args, k) in (None, record.get(k)) for k in ("harness", "model", "permissions", "tools")):
            if state == "wait":
                waiting = True
            elif candidate is None:
                candidate = ref
    if args.resume:
        if not previous:
            return {"action": "reconcile"}
        fields.update(resumes=previous["launch"], session_id=previous["session_id"])
    if candidate:
        return {"action": "reuse", **candidate}
    if waiting:
        return {"action": "wait"}
    if args.expansion:
        if Path(os.environ["HERDR_TASK_DB"]).with_name(args.expansion + ".start").exists():
            return {"action": "reconcile"}
        fields = expansion_fields
    else:
        check_fixed_seat(live, args.role, previous)
        if os.environ.get("HERDR_TASK_DB"):
            fields.update(runtime(path, live))
    launch = uuid.uuid4().hex
    labels = {"herdr.space": fields["space"], "agentteam.launch": launch}
    if fields["tab"]:
        labels["herdr.tab"] = fields["tab"]
    # Persist before launch. A lost host response must not authorize a second terminal.
    records.append({**fields, "address": "pending:" + launch, "created_ms": time.time_ns() // 1_000_000,
                    "phase": "pending", "creator": parent, "parent_pid": (live.get("foreground") or {}).get("pid"),
                    "launch": launch, "role": args.role,
                    "retention": args.retention or "keep", "harness": args.harness, "model": args.model,
                    "permissions": args.permissions, "tools": args.tools})
    save(path, records)
    return {"action": "create", "launch": launch, "labels": labels}


def bind(path, records, parent, args, info, existing):
    live, fields = scope(parent)
    if not target_matches(info, fields):
        raise RegistryError("child space/tab mismatch")
    if not isinstance(info.get("status"), dict) or not info["status"].get("app"):
        raise RegistryError("child status is not initialized")
    facts = runtime(path, live, info)
    facts.pop("availability")
    if facts.get("role", args.role) != args.role:
        raise RegistryError("fixed team: member belongs to another line")
    if existing:
        if (existing.get("phase") != "bound" or not matches(existing, {**fields, **facts})
                or existing.get("role") != args.role
                or not target_matches(info, existing) or args.launch and args.launch != existing.get("launch")
                or args.retention and args.retention != existing.get("retention")):
            raise RegistryError("cannot change registered ownership or lifecycle")
        return dict(existing)
    if not args.launch:
        if args.retention not in (None, "keep") or (info.get("labels") or {}).get("agentteam.launch"):
            raise RegistryError("existing members cannot acquire release authority")
        return {**fields, **facts, "phase": "bound", "retention": "keep", "creator": None}
    pending = next((r for r in records if r.get("launch") == args.launch and r.get("phase") == "pending"), None)
    identity = pending.get("child_identity") if pending else None
    if (not pending or pending.get("launch_state") != "returned" or not identity
            or identity.get("core_id") != path.parent.name or identity.get("parent") != parent
            or identity.get("parent_created_ms") != fields["parent_created_ms"]
            or identity.get("project_id") != fields["project_id"] or identity.get("space") != fields["space"]
            or identity.get("tab") != fields["tab"] or identity.get("address") != info.get("address")
            or identity.get("created_ms") != info.get("created_ms")
            or not matches(pending, fields) or pending["role"] != args.role or not target_matches(info, pending)
            or pending.get("harness") not in (None, info["status"]["app"])
            or not pending.get("launch_started_ms") or info["created_ms"] <= pending["launch_started_ms"]
            or pending.get("parent_pid") != (live.get("foreground") or {}).get("pid")
            or args.retention and args.retention != pending["retention"]
            or not matches(facts, {k: pending[k] for k in facts if k in pending})):
        raise RegistryError("launch does not match original request")
    if pending.get("resumes"):
        previous = next((r for r in records if r.get("launch") == pending["resumes"]), None)
        if not previous or previous["phase"] != "bound" or previous["session_id"] != facts["session_id"]:
            raise RegistryError("resumed member does not match the original launch")
        previous["phase"] = "superseded"
    records.remove(pending)
    return {**pending, **facts, "phase": "bound"}


def release(path, records, parent, args):
    live, fields = scope(parent)
    record = next((r for r in records if r["address"] == args.address), None)
    identity = record.get("child_identity") if record else None
    if (not record or not matches(record, fields) or record.get("creator") != parent or record.get("launch") != args.launch
            or record.get("retention") != "temporary" or record.get("phase") not in ("bound", "closing", "released")
            or not identity or identity.get("core_id") != path.parent.name or identity.get("parent") != parent
            or identity.get("project_id") != fields["project_id"] or identity.get("address") != record.get("address")
            or identity.get("created_ms") != record.get("created_ms")):
        raise RegistryError("release requires the original owned temporary launch")
    if record["phase"] == "released":
        return {"action": "released"}
    info, reason = inspect(args.address, parent, record["created_ms"])
    if record["phase"] == "bound":
        if reason:
            return {"action": "reconcile"}
        # Exclude new task/claim writes between checking the return and closing the child.
        db = Path(os.environ.get("HERDR_TASK_DB") or "").resolve(strict=True)
        stat = db.stat()
        if record.get("db_identity") != [stat.st_dev, stat.st_ino]:
            return {"action": "reconcile"}
        with closing(sqlite3.connect(db.as_uri() + "?mode=rw", uri=True, timeout=2)) as guard:
            guard.execute("BEGIN IMMEDIATE")
            state = decision(path, live, record, info)
            if state != "returned":
                return {"action": "wait" if state == "free" else state}
            fresh, reason = inspect(args.address, parent, record["created_ms"])
            current, current_scope = scope(parent)
            if (reason or not matches(record, current_scope) or current.get("foreground") != live.get("foreground")
                    or not target_matches(fresh, record) or hc("server", "status")["core"]["id"] != path.parent.name
                    or any(fresh.get(k) != info.get(k) for k in ("turn", "status", "foreground"))):
                return {"action": "reconcile"}
            record["phase"] = "closing"
            save(path, records)
            try:
                hc("kill", "--keep-children", args.address)
            except RegistryError:
                return {"action": "reconcile"}
        info, reason = inspect(args.address, parent, record["created_ms"])
    if reason != "not_live" or info["state"] != "finished":
        return {"action": "reconcile"}
    record["phase"] = "released"
    save(path, records)
    return {"action": "released"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list")
    upsert = commands.add_parser("upsert")
    upsert.add_argument("address")
    upsert.add_argument("--launch")
    reserve = commands.add_parser("prepare")
    reserve.add_argument("--harness")
    reserve.add_argument("--resume", metavar="FINISHED_ADDRESS")
    reserve.add_argument("--expansion", metavar="AUTHORIZED_SESSION")
    for command in (reserve, upsert):
        command.add_argument("--role", required=True)
        for flag in ("model", "permissions", "tools"):
            command.add_argument("--" + flag)
    upsert.add_argument("--retention")
    reserve.add_argument("--retention", choices=("keep", "stage", "temporary"))
    start = commands.add_parser("launch")
    start.add_argument("--launch", required=True)
    start.add_argument("--role", required=True)
    start.add_argument("--name")
    start.add_argument("--cwd", required=True)
    start.add_argument("--retention", choices=("keep", "stage", "temporary"))
    start.add_argument("program", nargs=argparse.REMAINDER)
    close = commands.add_parser("release")
    close.add_argument("address")
    close.add_argument("--launch", required=True)
    remove = commands.add_parser("remove")
    remove.add_argument("address")
    args = parser.parse_args()
    path, parent = registry_path()
    if args.command == "list":
        return execute(args, path, parent)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        execute(args, path, parent)


def execute(args, path, parent):
    records = load(path)
    project = os.environ.get("HERDR_TASK_PROJECT") or None
    if args.command == "prepare":
        print(json.dumps(prepare(path, records, parent, args)))
    elif args.command == "launch":
        args.program = [item for item in args.program if item != "--"]
        print(json.dumps(launch(path, records, parent, args)))
    elif args.command == "release":
        print(json.dumps(release(path, records, parent, args)))
    elif args.command == "list":
        live, fields = scope(parent) if project else (None, None)
        output = []
        for record in records:
            if record.get("project_id") != project:
                continue
            if fields and (record.get("phase") != "bound" or not matches(record, fields)):
                output.append({**record, "available": False, "unavailable_reason": record["phase"] if record["phase"] != "bound" else "scope_mismatch"})
                continue
            info, reason = inspect(record["address"], parent, record["created_ms"])
            if fields and not reason:
                state = decision(path, live, record, info)
                if state in ("reconcile", "wait"):
                    reason = state
            entry = dict(record)
            entry["available"] = reason is None
            if reason is not None:
                entry["unavailable_reason"] = reason
            if info is not None:
                status = info.get("status")
                if reason is None and isinstance(status, dict) and status.get("app"):
                    entry["harness"] = status["app"]
                entry["live"] = info["state"] == "live"
                for key in ("parent", "created_ms", "foreground", "status", "cwd"):
                    entry["live_" + key] = info.get(key)
            output.append(entry)
        print(json.dumps(output, ensure_ascii=False))
    elif args.command == "remove":
        if any(r["address"] == args.address and r.get("project_id") for r in records):
            raise RegistryError("retain project launch history for reconciliation")
        save(path, [record for record in records if record["address"] != args.address])
    else:
        info, reason = inspect(args.address, parent)
        if reason is not None:
            raise RegistryError(f"cannot register {args.address}: {reason}")
        existing = next((r for r in records if r["address"] == args.address and r.get("phase") != "pending"), None)
        if existing is not None and existing["created_ms"] != info["created_ms"]:
            raise RegistryError(f"cannot register {args.address}: address was replaced; remove the old record first")
        if project or args.launch or existing and existing.get("project_id"):
            record = bind(path, records, parent, args, info, existing)
        else:
            record = dict(existing) if existing else {}
        record.update(address=args.address, created_ms=info["created_ms"], role=args.role)
        for key in ("name", "cwd"):
            if info.get(key) is not None:
                record[key] = info[key]
        status = info.get("status")
        if isinstance(status, dict) and status.get("app"):
            record["harness"] = status["app"]
        foreground = info.get("foreground")
        if isinstance(foreground, dict) and foreground.get("cwd") is not None:
            record["cwd"] = foreground["cwd"]
        for key in ("model", "permissions", "tools", "retention"):
            value = getattr(args, key)
            if value is not None:
                record[key] = value
        records = [r for r in records if r["address"] != args.address]
        records.append(record)
        save(path, records)


if __name__ == "__main__":
    try:
        main()
    except (RegistryError, OSError, sqlite3.Error) as exc:
        print(f"team_registry: {exc}", file=sys.stderr)
        sys.exit(1)
