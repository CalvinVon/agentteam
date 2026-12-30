import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { TaskStore } from '../store.mjs';

export function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-task-'));
  const path = join(dir, 'tasks.sqlite');
  const members = ['pm', 'developer', 'tester'].map((role, n) => ({ role, address: `t${n}`, created_ms: n + 1, core_id: 'isolated', machine: 'local', harness: 'omp', session_id: `s${n}` }));
  const [pm, dev, qa] = members;
  const s = new TaskStore(path);
  let sequence = 0;
  const call = (command, fields = {}, actor = dev) => s.execute(command, { project_id: 'project', operation_id: `op${sequence++}`, actor, control_epoch: s.get('project', 'project')?.control_epoch ?? 0, ...fields });
  call('init', { team_id: 'team', repo: dir, members, parent: pm, source: 'user request', mode: 'offline' }, pm);
  const create = (task_id = 'task') => call('create', { task_id, expected_revision: 0, goal: 'Complete the goal', source: 'request:1', acceptance: ['R1', 'R2'], owner: dev.address, reviewer: qa.address, next_action: 'Implement goal' });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, call, create, pm, dev, qa, path };
}

test('TC1 CLI survives process restart and only same-version complete review closes task', t => {
  const f = fixture(t);
  let op = 0;
  const cli = (command, fields, actor = f.dev) => {
    const r = spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path], { input: JSON.stringify({ project_id: 'project', operation_id: `cli${op++}`, control_epoch: 0, actor, ...fields }), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
  };
  let task = cli('create', { task_id: 'cli-task', expected_revision: 0, goal: 'CLI persistence', source: 'user:1', acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'Implement' });
  task = cli('claim', { task_id: task.task_id, expected_revision: task.revision });
  task = cli('deliver', { task_id: task.task_id, expected_revision: task.revision, run_id: task.current_run_id, version: 'v1', artifact: 'artifact:v1', check: 'focused check passed', remaining: [] });
  task = cli('claim', { task_id: task.task_id, expected_revision: task.revision }, f.qa);
  task = cli('review', { task_id: task.task_id, expected_revision: task.revision, run_id: task.current_run_id, version: 'v1', result: 'pass', evidence: 'qa:v1', covered: ['R1'] }, f.qa);
  assert.equal(task.state, 'done');
  const restored = cli('show', { task_id: task.task_id });
  for (const key of ['task_id', 'revision', 'state', 'current_run_id', 'artifacts', 'reviews']) assert.deepEqual(restored[key], task[key]);
  assert.deepEqual(restored.runs.map(r => r.run_id), task.runs.map(r => r.run_id));
});

test('TC2 CAS and operation dedup preserve latest constraint', t => {
  const f = fixture(t); f.create();
  const request = { task_id: 'task', expected_revision: 1, text: 'Test after implementation', source: 'user:2', operation_id: 'same-op' };
  const updated = f.call('constraint', request, f.pm);
  assert.deepEqual(f.call('constraint', request, f.pm), updated);
  assert.throws(() => f.call('constraint', { ...request, operation_id: 'other-op', text: 'stale overwrite' }, f.pm), /conflict/);
  assert.equal(f.s.get('task', 'task').constraints[0].text, request.text);
  assert.throws(() => f.call('constraint', { ...request, text: 'id reused' }, f.pm), /operation_conflict/);
});

test('TC3 developer self-acceptance, incomplete coverage and stale build rejected atomically', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('deliver', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, version: 'v2', artifact: 'build:v2', check: 'check:v2', remaining: [] });
  assert.throws(() => f.call('review', { task_id: 'task', expected_revision: task.revision, result: 'pass' }), /role/);
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.qa);
  const review = { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, version: 'v1', result: 'pass', evidence: 'qa', covered: ['R1', 'R2'] };
  assert.throws(() => f.call('review', review, f.qa), /stale_version/);
  assert.throws(() => f.call('review', { ...review, version: 'v2', covered: ['R1'] }, f.qa), /coverage/);
  assert.deepEqual(f.s.get('task', 'task'), task);
});

test('TC4 pause fences claims, cancel persists and cannot be revived', t => {
  const f = fixture(t); f.create();
  f.call('pause', { expected_revision: 1, source: 'user:pause' }, f.pm);
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: 1, control_epoch: 0 }), /epoch_conflict/);
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: 1 }), /paused/);
  f.call('cancel', { task_id: 'task', expected_revision: 1, source: 'user:cancel' }, f.pm);
  f.call('resume', { expected_revision: 2, source: 'user:resume' }, f.pm);
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: 2 }), /terminal/);
  assert.equal(f.s.get('task', 'task').runs.length, 0);
});
