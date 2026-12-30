import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';
import { dispatch } from '../runner.mjs';

function task(f, id, resources, owner = f.dev, reviewer = f.qa) {
  return f.call('create', { task_id: id, expected_revision: 0, goal: `Work ${id}`, source: 'qa:resource test',
    acceptance: ['R1'], owner: owner.address, reviewer: reviewer.address, next_action: 'Work', resources });
}
test('TC32/33 declared disjoint resources proceed; ancestor/child overlap and undeclared repo scope conflict atomically', t => {
  const f = fixture(t);
  const a = task(f, 'a', ['src/a']), b = task(f, 'b', ['src/b']), c = task(f, 'c', ['src/a/nested']), d = task(f, 'd', []);
  f.s.reserveTask(a); f.s.reserveTask(b);
  assert.throws(() => f.s.reserveTask(c), /resource_conflict/);
  assert.throws(() => f.s.reserveTask(d), /resource_conflict/);
  f.s.releaseForTask('a', 'project'); f.s.releaseForTask('b', 'project');
  f.s.reserveTask(c); assert.equal(f.s.get('reservation', 'project:c').active, true);
  f.s.releaseForTask('c', 'project'); f.s.reserveTask(d);
  assert.equal(f.s.get('reservation', 'project:d').active, true);
});

test('TC32 a waiting task releases its reservation and does not block unrelated ready work', t => {
  const f = fixture(t), a = task(f, 'a', ['src/a']), b = task(f, 'b', ['src/a']);
  let current = f.call('claim', { task_id: 'a', expected_revision: 1 });
  f.call('wait', { task_id: 'a', expected_revision: current.revision, dependency_id: 'external', provider: f.pm.address,
    condition: 'external evidence', version: 'v1', request: 'Provide evidence' });
  assert.equal(f.s.get('reservation', 'project:a').active, false);
  const claimed = f.call('claim', { task_id: 'b', expected_revision: 1 });
  assert.equal(claimed.state, 'active');
});

test('TC34 overlapping ready review deliveries reserve one task and leave the other queued; duplicate dispatch does not send twice', async t => {
  const f = fixture(t);
  f.call('enable', { expected_revision: 1, source: 'qa:isolated resource scheduling' }, f.pm);
  task(f, 'a', ['src/shared']);
  task(f, 'b', ['src/shared/nested']);
  for (const id of ['a', 'b']) {
    let current = f.call('claim', { task_id: id, expected_revision: 1 }, f.dev);
    f.call('deliver', { task_id: id, expected_revision: current.revision, run_id: current.current_run_id,
      version: `v-${id}`, artifact: `qa:${id}`, check: 'qa:check', remaining: [] }, f.dev);
  }
  const sent = [];
  const host = { inspect: async () => ({ valid: true, state: 'idle', source: 'qa:host' }),
    send: async d => { sent.push(d.task_id); return { turn: 1 }; } };
  await dispatch(f.s, host, 'project');
  assert.equal(sent.length, 1);
  assert.equal(f.s.all('delivery').filter(d => d.state === 'queued').length, 1);
  assert.equal(f.s.all('delivery').filter(d => d.state === 'host_accepted').length, 1);
  await dispatch(f.s, host, 'project');
  assert.equal(sent.length, 1);
  const accepted = f.s.all('delivery').find(d => d.state === 'host_accepted');
  f.s.releaseForTask(accepted.task_id, 'project');
  await dispatch(f.s, host, 'project');
  assert.equal(sent.length, 2);
});
