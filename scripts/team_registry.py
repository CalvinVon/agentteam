#!/usr/bin/env python3
"""Persist coordination metadata for one Herdr Core parent."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


class RegistryError(Exception):
    pass
FIELDS = {"address", "created_ms", "role", "name", "harness", "model", "cwd", "permissions", "tools", "retention"}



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
    if created_ms is not None and created != created_ms:
        return info, "replaced"
    if info["parent"] != parent:
        return info, "parent_mismatch"
    if info["state"] != "live":
        return info, "not_live"
    return info, None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list")
    upsert = commands.add_parser("upsert")
    upsert.add_argument("address")
    upsert.add_argument("--role", required=True)
    for flag in ("model", "permissions", "tools", "retention"):
        upsert.add_argument("--" + flag)
    remove = commands.add_parser("remove")
    remove.add_argument("address")
    args = parser.parse_args()
    path, parent = registry_path()
    records = load(path)
    if args.command == "list":
        output = []
        for record in records:
            info, reason = inspect(record["address"], parent, record["created_ms"])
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
        save(path, [record for record in records if record["address"] != args.address])
    else:
        info, reason = inspect(args.address, parent)
        if reason is not None:
            raise RegistryError(f"cannot register {args.address}: {reason}")
        existing = next ( (r for r in records if r["address"] == args.address), None)
        if existing is not None and existing["created_ms"] != info["created_ms"]:
            raise RegistryError(f"cannot register {args.address}: address was replaced; remove the old record first")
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
    except (RegistryError, OSError) as exc:
        print(f"team_registry: {exc}", file=sys.stderr)
        sys.exit(1)
