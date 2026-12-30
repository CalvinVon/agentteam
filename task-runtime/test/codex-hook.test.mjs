import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { TaskStore } from '../store.mjs';

const hook = resolve('task-runtime/codex-hook.mjs'), cli = resolve('task-runtime/cli.mjs');
const sha = value => createHash('sha256').update(value).digest('hex');
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-codex-hook-')), database = join(dir, 'tasks.sqlite');
  const store = new TaskStore(database);
  const members = ['pm', 'developer', 'tester'].map((role, n) => ({ role, address: `c${n}`, created_ms: n + 1,
    core_id: 'test-boundary', machine: 'local', harness: 'codex', session_id: `cs${n}` }));
  const [pm, dev] = members;
  const call = (command, fields, actor = dev) => store.execute(command, { operation_id: randomUUID(), project_id: 'project', control_epoch: 0, actor, ...fields });
  call('init', { team_id: 'team', repo: dir, parent: pm, members, source: 'test', mode: 'offline' }, pm);
  call('create', { task_id: 'task', expected_revision: 0, goal: 'Hook admission', acceptance: ['gate'], source: 'test', owner: dev.address, reviewer: members[2].address, next_action: 'Work' });
  const bin = join(dir, 'bin'); mkdirSync(bin);
  // Only Core observation is substituted; ancestry is the actual test parent, CLI and SQLite are real.
  const live = { foreground: { pid: process.pid }, status: { app: 'codex' } };
  writeFileSync(join(bin, 'hc'), `#!/usr/bin/env node\nif(process.argv[2]!=='get') process.exit(2);\nconsole.log(${JSON.stringify(JSON.stringify(live))});\n`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HC_TERMINAL_ID: dev.address, HERDR_TASK_DB: database, HERDR_TASK_PROJECT: 'project' };
  const event = { hook_event_name: 'PreToolUse', session_id: dev.session_id, turn_id: 'turn1', tool_use_id: 'call1', tool_name: 'Bash', tool_input: { command: 'PRIVATE_COMMAND_NOT_IN_AUDIT' } };
  const invoke = input => {
    const result = spawnSync(process.execPath, [hook], { encoding: 'utf8', timeout: 5000, env, input: JSON.stringify({ ...event, ...input }) });
    assert.equal(result.status, 0, result.stderr);
    return { ...result, output: JSON.parse(result.stdout) };
  };
  const audit = () => readFileSync(`${database}.codex-hooks.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, database, dev, call, invoke, audit };
}

test('unclaimed Codex tool returns exact deny with private per-hook identity and output evidence', t => {
  const f = setup(t), result = f.invoke({});
  assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(result.output.hookSpecificOutput.permissionDecisionReason, /active_run/);
  const entries = f.audit();
  assert.deepEqual(entries.map(e => e.phase), ['start', 'identity', 'result']);
  assert.equal(new Set(entries.map(e => e.invocation_id)).size, 1);
  for (const e of entries) {
    assert.equal(e.hook_path, hook); assert.equal(e.hook_sha256, sha(readFileSync(hook)));
    assert.equal(e.session_id, f.dev.session_id); assert.equal(e.turn_id, 'turn1'); assert.equal(e.tool_use_id, 'call1');
  }
  assert.equal(entries[1].native_pid, process.pid);
  assert.equal(entries[2].decision, 'deny'); assert.equal(entries[2].output_sha256, sha(result.stdout.trim()));
  assert.equal(statSync(`${f.database}.codex-hooks.jsonl`).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(entries).includes('PRIVATE_COMMAND_NOT_IN_AUDIT'), false);
  assert.deepEqual(f.store.get('task', 'task').runs, []);
});

test('claimed Codex business admission records exact task/run without overriding host permission', t => {
  const f = setup(t), task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const result = f.invoke({}); assert.deepEqual(result.output, {});
  const gate = f.audit().find(e => e.phase === 'gate');
  assert.equal(gate.route, 'business'); assert.equal(gate.admission.task_id, 'task');
  assert.equal(gate.admission.run_id, task.current_run_id); assert.equal(gate.admission.revision, task.revision);
  assert.equal(f.audit().at(-1).decision, 'no_override');
});

test('only canonical Bash gets the exact lifecycle exception; command-like MCP remains gated', t => {
  const f = setup(t);
  const request = Buffer.from(JSON.stringify({ project_id: 'project', native_session_id: f.dev.session_id, native_pid: process.pid })).toString('base64url');
  const command = `node '${cli}' activate --db '${f.database}' --request ${request}`;
  const shell = f.invoke({ tool_input: { command } });
  assert.deepEqual(shell.output, {}); assert.equal(f.audit().find(e => e.phase === 'gate').route, 'lifecycle');
  const mcp = f.invoke({ tool_name: 'mcp__shell__run', tool_use_id: 'mcp-call', tool_input: { command } });
  assert.equal(mcp.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(mcp.output.hookSpecificOutput.permissionDecisionReason, /active_run/);
  assert.deepEqual(f.store.get('task', 'task').runs, []);
});

test('C1 三条规范输入生命周期命令在领取前只作分流，不覆盖宿主权限', t => {
  const f = setup(t);
  for (const name of ['input-await', 'input-approve', 'result-confirm']) {
    const request = Buffer.from(JSON.stringify({ project_id: 'project', native_session_id: f.dev.session_id,
      native_pid: process.pid, operation_id: `synthetic:${name}`, task_id: 'task', expected_revision: 1, control_epoch: 0 })).toString('base64url');
    const command = `node '${cli}' ${name} --db '${f.database}' --request ${request}`;
    assert.deepEqual(f.invoke({ tool_input: { command } }).output, {});
    assert.equal(f.audit().filter(e => e.phase === 'gate').at(-1).route, 'lifecycle');
    assert.equal(f.invoke({ tool_name: 'mcp__shell__run', tool_input: { command } }).output.hookSpecificOutput.permissionDecision, 'deny');
  }
  assert.deepEqual(f.store.get('task', 'task').runs, []);
});

test('audit storage failure returns deny even for an otherwise claimed tool', t => {
  const f = setup(t); f.call('claim', { task_id: 'task', expected_revision: 1 });
  mkdirSync(`${f.database}.codex-hooks.jsonl`);
  const result = f.invoke({});
  assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(result.output.hookSpecificOutput.permissionDecisionReason, /EISDIR/);
  assert.match(result.stderr, /TASK_RUNTIME_AUDIT_ERROR/);
});
