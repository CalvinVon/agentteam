#!/usr/bin/env bash
# Run from the source tree or the unpacked candidate. No host or model needed.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
box=$(mktemp -d /tmp/atp0.XXXXXXXX)
trap 'rm -rf -- "$box"' EXIT
mkdir "$box/tmp"
clean=(env -i "PATH=$PATH" "HOME=$box" "TMPDIR=$box/tmp")
(
  cd agentteam/offline
  shasum -a 256 --quiet -c SHA256SUMS
  shasum -a 256 --quiet -c RUN.sha256
)
"${clean[@]}" node --test --test-reporter=spec \
  task-runtime/test/{board,delivery,continuation,cutover,recovery,u12,native,omp-observation}.test.mjs \
  task-runtime/test/{coordinate-owner,dependency-managed,managed-dispatch,graph-claim,u14,questions,tc58-runner,leader-control,member-rebind}.test.mjs \
  task-runtime/test/{discussion,swarm,u8,u13,resource-default}.test.mjs \
  task-runtime/test/{first-chain-wiring,codex-input-lifecycle,codex-hook}.test.mjs \
  tests/{team-lifecycle,agentteam-lead}.test.mjs
"${clean[@]}" python3 -B tests/test_team_registry.py
"${clean[@]}" node --no-warnings agentteam/lead/agentteam.mjs --demo
