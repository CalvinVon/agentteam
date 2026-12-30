import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';
import { recoveryContext } from '../context.mjs';

function create(f, id, owner, resources) {
  return f.call('create', { task_id: id, expected_revision: 0, goal: `Unique goal ${id}`, source: `qa:${id}`,
    acceptance: [`R-${id}`], owner: owner.address, reviewer: f.qa.address, responsible: f.pm.address,
    resources, next_action: `Work ${id}` });
}

test('TC62/63 one stable responsible owner can have two executors and each context contains only its own task materials', t => {
  const f = fixture(t); create(f, 'a', f.dev, ['src/a']); create(f, 'b', f.pm, ['src/b']);
  const a = f.call('claim', { task_id: 'a', expected_revision: 1 });
  const b = f.call('claim', { task_id: 'b', expected_revision: 1 }, f.pm);
  const active = f.s.all('reservation').filter(r => r.active);
  assert.deepEqual(active.map(r => [r.task_id, r.resources]).sort(), [['a', ['src/a']], ['b', ['src/b']]]);
  const ca = recoveryContext(f.s, 'project', 'a'), cb = recoveryContext(f.s, 'project', 'b');
  assert.equal(ca.responsible, f.pm.address); assert.equal(ca.executor, f.dev.address);
  assert.equal(cb.responsible, f.pm.address); assert.equal(cb.executor, f.pm.address);
  assert.equal(ca.goal, 'Unique goal a'); assert.equal(cb.goal, 'Unique goal b');
  assert.equal(JSON.stringify(cb).includes('Unique goal a'), false);
  assert.equal(JSON.stringify(ca).includes('Unique goal b'), false);
  assert.equal(a.runs.at(-1).member.address, f.dev.address); assert.equal(b.runs.at(-1).member.address, f.pm.address);
});

test('TC64/65 parent assignment changes only unstarted allocation, preserves history and fences reviewers; old tasks read fallback', t => {
  const f = fixture(t); let task = create(f, 'task', f.dev);
  assert.throws(() => f.call('assign', { task_id: 'task', expected_revision: task.revision, executor: f.pm.address,
    source: 'qa:assign' }, f.dev), /role/);
  task = f.call('assign', { task_id: 'task', expected_revision: task.revision, executor: f.pm.address,
    responsible: f.dev.address, source: 'qa:approved assignment' }, f.pm);
  assert.equal(task.owner, f.pm.address); assert.equal(task.responsible, f.dev.address);
  assert.equal(task.assignment_history.length, 1);
  assert.throws(() => f.call('assign', { task_id: 'task', expected_revision: task.revision, executor: f.qa.address,
    source: 'qa:self review' }, f.pm), /unreachable/);
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.pm);
  assert.throws(() => f.call('assign', { task_id: 'task', expected_revision: task.revision, executor: f.dev.address,
    source: 'qa:running change' }, f.pm), /state/);
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    reason: 'natural', source: 'qa:native end' }, f.pm);
  const old_run = structuredClone(task.runs.at(-1));
  const assigned = f.call('assign', { task_id: 'task', expected_revision: task.revision, responsible: f.pm.address,
    source: 'qa:post-end allocation' }, f.pm);
  assert.deepEqual(assigned.runs.at(-1), old_run); assert.equal(assigned.runs.at(-1).member.address, f.pm.address);
  const legacy = structuredClone(assigned); delete legacy.responsible; f.s.put('task', 'task', legacy);
  assert.equal(recoveryContext(f.s, 'project', 'task').responsible, legacy.owner);
});
