import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../store.mjs';
import { checkExecution } from '../hosts.mjs';

function live(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-managed-rpc-'));
  const s = new TaskStore(join(dir, 'tasks.sqlite'));
  const members = ['pm', 'developer', 'tester'].map((role, n) => ({ role, address: `m${n}`, created_ms: n + 1,
    core_id: 'isolated-core', machine: 'local', harness: 'omp', session_id: `s${n}` }));
  const [pm, dev, qa] = members;
  let n = 0;
  const call = (command, fields = {}, actor = dev) => s.execute(command, { project_id: 'p', operation_id: `op${n++}`,
    actor, control_epoch: s.get('project', 'p')?.control_epoch ?? 0, ...fields });
  call('init', { team_id: 't', repo: dir, members, parent: pm, source: 'isolated managed RPC', mode: 'live' }, pm);
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, call, pm, dev, qa, dir };
}

test('managed RPC binding allows live claim and execution gate without TUI identity', t => {
  const f = live(t);
  f.call('rpc-bind', { expected_revision: 1, source: 'managed relay', terminal: { address: f.dev.address, created_ms: f.dev.created_ms },
    relay_pid: 111, rpc_pid: 222, session_id: f.dev.session_id, session_file: '/isolated/session.jsonl' }, f.dev);
  assert.equal(f.s.get('project', 'p').revision, 2);
  let task = f.call('create', { task_id: 'task', expected_revision: 0, goal: 'Managed RPC', source: 'rpc:1',
    acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'Run one prompt' });
  task = f.call('coverage', { task_id: 'task', expected_revision: task.revision, coverage: 'complete', source: 'exclusive managed RPC idle' }, f.pm);
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.dev);
  assert.equal(task.state, 'active');
  assert.equal(checkExecution(f.s, 'p', f.dev, 'bash').allowed, true);
  assert.throws(() => f.call('rpc-bind', { expected_revision: 2, source: 'duplicate', terminal: { address: f.dev.address, created_ms: f.dev.created_ms },
    relay_pid: 333, rpc_pid: 444, session_id: f.dev.session_id, session_file: '/isolated/other.jsonl' }, f.dev), /rpc_binding|conflict/);
});

test('managed RPC settlement yields one continuation, consumes its ticket, then one coordination', t => {
  const f = live(t);
  f.call('rpc-bind', { expected_revision: 1, source: 'managed relay', terminal: { address: f.dev.address, created_ms: f.dev.created_ms },
    relay_pid: 111, rpc_pid: 222, session_id: f.dev.session_id, session_file: '/isolated/session.jsonl' }, f.dev);
  let task = f.call('create', { task_id: 'task', expected_revision: 0, goal: 'Managed RPC', source: 'rpc:1',
    acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'Run one prompt' });
  task = f.call('coverage', { task_id: 'task', expected_revision: task.revision, coverage: 'complete', source: 'exclusive managed RPC idle' }, f.pm);
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.dev);
  const firstRun = task.current_run_id;
  const receipt = { receipt_id: 'r1', project_id: 'p', task_id: 'task', run_id: firstRun, delivery_id: null,
    actor: f.dev, session_id: f.dev.session_id, pid: 222, state: 'consumed' };
  f.s.put('rpc-receipt', 'r1', receipt);
  task = f.call('rpc-settle', { task_id: 'task', expected_revision: task.revision, receipt_id: 'r1', source: 'rpc terminal' }, f.dev);
  assert.equal(task.state, 'ready'); assert.equal(task.stall.continuations, 1); assert.equal(task.runs.at(-1).state, 'completed');
  const delivery = f.s.all('delivery').find(d => d.action === 'continue');
  const ticket = f.s.get('continuation', delivery.continuation_id);
  assert.equal(ticket.kind, 'rpc'); assert.equal(ticket.state, 'issued'); assert.equal(delivery.revision, task.revision);
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: delivery.delivery_id }, f.dev);
  assert.equal(task.state, 'active'); assert.equal(task.runs.at(-1).continuation_id, delivery.continuation_id);
  assert.equal(f.s.get('continuation', delivery.continuation_id).state, 'claimed');
  assert.equal(checkExecution(f.s, 'p', f.dev, 'bash').allowed, true);
  const second = { ...receipt, receipt_id: 'r2', run_id: task.current_run_id, delivery_id: delivery.delivery_id };
  f.s.put('rpc-receipt', 'r2', second);
  task = f.call('rpc-settle', { task_id: 'task', expected_revision: task.revision, receipt_id: 'r2', source: 'rpc terminal' }, f.dev);
  assert.equal(task.state, 'needs_coordination'); assert.equal(task.stall.continuations, 1);
  assert.equal(f.s.all('delivery').filter(d => d.action === 'reconcile').length, 1);
  const before = JSON.stringify(task);
  assert.equal(JSON.stringify(f.call('rpc-settle', { task_id: 'task', expected_revision: task.revision, receipt_id: 'r2', source: 'rpc terminal' }, f.dev)), before);
});
