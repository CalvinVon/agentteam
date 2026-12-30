import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, openSync, closeSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { TaskStore } from '../store.mjs';
import taskRuntime from '../omp-extension.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-parent-recovery-')), database = join(dir, 'tasks.sqlite');
  const store = new TaskStore(database), session = randomUUID(), session_file = join(dir, 'original-session.jsonl');
  writeFileSync(session_file, `${JSON.stringify({ type: 'title', title: 'Recovered parent' })}\n${JSON.stringify({ type: 'session', id: session, cwd: dir })}\n`);
  const fd = openSync(session_file, 'r');
  const parent = { role: 'pm', core_id: 'recovery-test-core', machine: 'local', address: 'old-parent', created_ms: 1, harness: 'omp', session_id: session, cwd: dir };
  const worker = { ...parent, role: 'developer', address: 'worker', created_ms: 2, session_id: randomUUID() };
  const reviewer = { ...parent, role: 'tester', address: 'tester', created_ms: 3, session_id: randomUUID() };
  const call = (command, fields, actor = parent) => store.execute(command, { operation_id: randomUUID(), project_id: 'project', actor, control_epoch: store.get('project', 'project')?.control_epoch ?? 0, ...fields });
  call('init', { team_id: 'team', repo: dir, members: [parent, worker, reviewer], parent, source: 'fixture', mode: 'live' });
  call('create', { task_id: 'task', expected_revision: 0, source: 'original requirement', goal: 'Retain goal', acceptance: ['R2'], owner: parent.address, reviewer: reviewer.address, next_action: 'Recover original task' });
  const observation = {
    server: { core: { id: parent.core_id }, version: 'test-boundary' },
    [parent.address]: { address: parent.address, created_ms: 1, state: 'finished', exit_code: 0 },
    'new-parent': { address: 'new-parent', created_ms: 4, state: 'live', status: { app: 'omp', state: 'working' },
      foreground: { pid: process.pid, cwd: dir, argv: ['omp', '--resume', session] } },
  };
  const observations = join(dir, 'core-observation.json'), bin = join(dir, 'bin'); mkdirSync(bin);
  // Core records are the substituted boundary; process ancestry, open session FD, header, CLI and SQLite are real.
  writeFileSync(join(bin, 'hc'), `#!/usr/bin/env node\nconst fs=require('node:fs'); const data=JSON.parse(fs.readFileSync(process.env.HC_TEST_OBSERVATION,'utf8'));\nconsole.log(JSON.stringify(process.argv[2]==='server'?data.server:data[process.argv[3]]));\n`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HC_TERMINAL_ID: 'new-parent', HC_TEST_OBSERVATION: observations };
  const request = { source: 'explicit original-session recovery authorization', native_session_id: session, native_pid: process.pid, session_file };
  const invoke = (fields = {}, command = 'restore-parent') => {
    writeFileSync(observations, JSON.stringify(observation));
    const project = store.get('project', 'project');
    return spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', database], { encoding: 'utf8', timeout: 5000, env,
      input: JSON.stringify({ operation_id: randomUUID(), project_id: 'project', expected_revision: project.revision, control_epoch: project.control_epoch, ...request, ...fields }) });
  };
  t.after(() => { closeSync(fd); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, dir, database, parent, worker, reviewer, session, session_file, observation, observations, env, call, request, invoke };
}

test('exited same-UUID parent restores through public CLI with actual new actor, live mode and old controls fenced', t => {
  const f = setup(t);
  f.call('enable', { expected_revision: 1, source: 'fixture:previous-enable' });
  f.call('pause', { expected_revision: 2, source: 'fixture:paused' });
  f.call('capability', { expected_revision: 3, source: 'fixture:unknown-capability', harness: 'omp', host_version: 'fixture', facts: { before_tool: { status: 'unknown', evidence: 'not qualified' } } }, f.reviewer);
  const before = f.store.get('project', 'project'), task = f.store.get('task', 'task');
  const result = f.invoke({ actor: f.worker, members: [], parent: f.worker, recovery_proof: { old_state: 'live' } });
  assert.equal(result.status, 0, result.stderr);
  const after = JSON.parse(result.stdout);
  assert.equal(after.mode, 'live'); assert.equal(after.enabled, false); assert.equal(after.paused, true);
  assert.equal(after.revision, before.revision + 1); assert.equal(after.control_epoch, before.control_epoch + 1);
  assert.equal(after.parent.address, 'new-parent'); assert.equal(after.parent.session_id, f.parent.session_id);
  assert.deepEqual(after.capabilities, {});
  assert.deepEqual(after.previous_bindings.at(-1).parent, f.parent);
  assert.deepEqual(after.previous_bindings.at(-1).capabilities, before.capabilities);
  assert.equal(after.previous_bindings.at(-1).recovery.native_pid, process.pid);
  const updated = f.store.get('task', 'task');
  assert.equal(updated.owner, 'new-parent'); assert.equal(updated.goal, task.goal);
  assert.deepEqual(updated.acceptance, task.acceptance); assert.deepEqual(updated.runs, task.runs);
  assert.equal(f.store.get('native', 'project:new-parent'), null);
  assert.equal(f.store.events().at(-1).kind, 'restore-parent');
  assert.equal(f.store.events().at(-1).actor.address, 'new-parent');
});

test('live old parent, changed Core, wrong cwd, UUID or PID reject without changing task or project', t => {
  for (const variant of ['old-live', 'wrong-core', 'wrong-cwd', 'wrong-resume', 'wrong-pid', 'wrong-request-session', 'stale-revision', 'stale-epoch']) {
    const f = setup(t), fields = {};
    if (variant === 'old-live') f.observation['old-parent'].state = 'live';
    if (variant === 'wrong-core') f.observation.server.core.id = 'different-core';
    if (variant === 'wrong-cwd') f.observation['new-parent'].foreground.cwd = '/different';
    if (variant === 'wrong-resume') f.observation['new-parent'].foreground.argv[2] = f.worker.session_id;
    if (variant === 'wrong-pid') fields.native_pid = process.pid + 1;
    if (variant === 'wrong-request-session') fields.native_session_id = f.worker.session_id;
    if (variant === 'stale-revision') fields.expected_revision = 0;
    if (variant === 'stale-epoch') fields.control_epoch = -1;
    const before = { project: f.store.get('project', 'project'), task: f.store.get('task', 'task'), events: f.store.events() };
    const result = f.invoke(fields);
    assert.equal(result.status, 1, variant);
    assert.match(result.stderr, /parent_recovery|native_identity|conflict/);
    assert.deepEqual({ project: f.store.get('project', 'project'), task: f.store.get('task', 'task'), events: f.store.events() }, before);
  }
});

test('session file must be open by the resumed process and its header must match the original UUID', t => {
  const f = setup(t), other = join(f.dir, 'not-open.jsonl');
  writeFileSync(other, `${JSON.stringify({ type: 'session', id: f.session })}\n`);
  const missing = f.invoke({ session_file: other });
  assert.equal(missing.status, 1); assert.match(missing.stderr, /native_identity/);
  writeFileSync(f.session_file, `${JSON.stringify({ type: 'title', title: 'Recovered' })}\n${JSON.stringify({ type: 'session', id: f.worker.session_id })}\n`);
  const wrong = f.invoke();
  assert.equal(wrong.status, 1); assert.match(wrong.stderr, /native session header/);
  writeFileSync(f.session_file, `${JSON.stringify({ type: 'title', title: 'Recovered' })}\n${Array.from({ length: 201 }, (_, n) => JSON.stringify({ type: 'message', n })).join('\n')}\n${JSON.stringify({ type: 'session', id: f.session })}\n`);
  const unbounded = f.invoke();
  assert.equal(unbounded.status, 1); assert.match(unbounded.stderr, /native session header/);
  assert.equal(f.store.get('project', 'project').parent.address, 'old-parent');
});

test('restoring a parent preserves unknown effects and requires actual session-start before recovery', t => {
  const f = setup(t);
  f.call('native', { kind: 'session_start', native_pid: 888, source: 'fixture:old-binding' });
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: 1 }), /input_coverage/);
  const covered = f.call('coverage', { task_id: 'task', expected_revision: 1, coverage: 'complete', source: 'fixture:parent verified original requirement' });
  let task = f.call('claim', { task_id: 'task', expected_revision: covered.revision });
  task = f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    operation_ref: 'unknown-effect', outcome: 'unknown', evidence: 'fixture:lost-result' });
  const runs = task.runs;
  const restored = f.invoke(); assert.equal(restored.status, 0, restored.stderr);
  assert.equal(f.store.get('native', 'project:new-parent'), null);
  assert.deepEqual(f.store.get('task', 'task').runs, runs);
  assert.equal(f.store.get('native', 'project:old-parent').connected, false);
  const start = f.invoke({ kind: 'session_start', source: 'fixture:new-session-start' }, 'native');
  assert.equal(start.status, 0, start.stderr);
  task = f.store.get('task', 'task');
  const recovered = f.invoke({ task_id: 'task', expected_revision: task.revision, source: 'fixture:reconcile', next_action: 'Verify unknown-effect before any work' }, 'recover');
  assert.equal(recovered.status, 0, recovered.stderr);
  const after = JSON.parse(recovered.stdout);
  assert.equal(after.state, 'needs_coordination');
  assert.equal(after.runs.length, runs.length);
  assert.equal(after.runs[0].last_operation.outcome, 'unknown');
  assert.match(after.next_action, /unknown-effect/);
});

test('unbound native lifecycle tool can restore parent then bind through a real session-start', async t => {
  const f = setup(t), names = ['HC_TERMINAL_ID', 'HC_TEST_OBSERVATION', 'PATH', 'HERDR_TASK_DB', 'HERDR_TASK_PROJECT', 'HERDR_TASK_TOOLS'];
  const old = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, { HC_TERMINAL_ID: 'new-parent', HC_TEST_OBSERVATION: f.observations, PATH: f.env.PATH, HERDR_TASK_DB: f.database, HERDR_TASK_PROJECT: 'project' });
  delete process.env.HERDR_TASK_TOOLS;
  t.after(() => { for (const name of names) if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name]; });
  writeFileSync(f.observations, JSON.stringify(f.observation));
  let lifecycle;
  taskRuntime({ on() {}, registerTool: tool => { lifecycle = tool; }, zod: { object: x => x, enum: x => x, string: () => ({ describe: x => x }) } });
  const ctx = { sessionManager: { getSessionId: () => f.session, getSessionFile: () => f.session_file }, ui: { notify() {} } };
  const restored = await lifecycle.execute('restore', { command: 'restore-parent', request: JSON.stringify({ expected_revision: 1, control_epoch: 0, source: 'fixture:approved-window' }) }, null, null, ctx);
  assert.notEqual(restored.isError, true, JSON.stringify(restored));
  assert.equal(restored.details.parent.address, 'new-parent');
  assert.equal(f.store.get('native', 'project:new-parent'), null);
  const shown = await lifecycle.execute('show', { command: 'show', request: '{}' }, null, null, ctx);
  assert.notEqual(shown.isError, true, JSON.stringify(shown));
  assert.equal(shown.details.mode, 'live'); assert.equal(shown.details.enabled, false);
  assert.equal(f.store.get('native', 'project:new-parent').connected, true);
});
