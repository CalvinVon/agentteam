import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';
import { TaskStore } from '../store.mjs';
import { checkExecution } from '../hosts.mjs';
import { recoveryContext } from '../context.mjs';

function setup(t, dependency = true) {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const run_id = task.current_run_id;
  if (dependency) task = f.call('wait', { task_id: 'task', expected_revision: task.revision, dependency_id: 'provider',
    provider: f.pm.address, condition: 'Provide the existing evidence', version: 'v1', request: 'Return evidence v1' });
  task = f.call('question-open', { task_id: 'task', expected_revision: task.revision, run_id, question_id: 'q1',
    question: 'Choose the next authorized action', source: 'qa:native question intent' });
  const q = task.questions[0];
  const event = (command, fields = {}, actor = f.dev) => f.call(command, { task_id: 'task', expected_revision: 0,
    question_id: q.question_id, open_revision: q.open_revision, question_epoch: q.control_epoch,
    host_request_id: 'omp-tool:session:question-call', source: 'qa:native question callback', ...fields }, actor);
  event('question-present'); event('question-pending');
  const satisfy = () => f.call('satisfy', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision,
    dependency_id: 'provider', version: 'v1', evidence: 'qa:provider-v1', next_action: 'Continue with the answer and evidence' }, f.pm);
  return { ...f, event, satisfy, run_id };
}

test('TC16 provider result retains pending question across end/restart; answer wakes exactly once', t => {
  const f = setup(t);
  assert.throws(() => checkExecution(f.s, 'project', f.dev, 'ask'), /active_run/);
  const task = f.s.get('task', 'task'), dependencyDelivery = f.s.get('delivery', task.dependencies[0].delivery_id);
  assert.equal(dependencyDelivery.revision, task.revision);
  f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: dependencyDelivery.delivery_id }, f.pm);
  f.satisfy();
  assert.equal(f.s.get('task', 'task').state, 'waiting');
  f.call('end', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision, run_id: f.run_id,
    reason: 'natural', source: 'qa:native end while question remains' });
  assert.equal(f.s.all('delivery').some(d => ['continue', 'dependency_resolved'].includes(d.action)), false);
  const reopened = new TaskStore(f.path);
  try { assert.equal(recoveryContext(reopened, 'project', 'task').questions[0].state, 'pending'); } finally { reopened.close(); }
  f.event('question-answer', { answer: 'Use approved evidence v1' });
  f.event('question-answer', { answer: 'Use approved evidence v1' });
  f.satisfy();
  assert.equal(f.s.get('task', 'task').state, 'ready');
  assert.equal(f.s.all('delivery').filter(d => d.action === 'dependency_resolved').length, 1);
});

test('TC16 answer first keeps provider wait; late pause/cancel facts never revive a task', t => {
  const f = setup(t);
  f.event('question-answer', { answer: 'Accepted answer' });
  assert.equal(f.s.get('task', 'task').state, 'waiting'); f.satisfy();
  assert.equal(f.s.get('task', 'task').state, 'ready');
  const paused = setup(t, false);
  paused.call('pause', { expected_revision: 1, source: 'qa:pause' }, paused.pm);
  paused.event('question-answer', { answer: 'Late answer is retained' });
  assert.equal(paused.s.get('project', 'project').paused, true);
  assert.equal(paused.s.get('task', 'task').state, 'waiting');
  assert.equal(paused.s.all('delivery').filter(d => d.action === 'dependency_resolved').length, 0);
  const cancelled = setup(t, false);
  cancelled.call('cancel', { task_id: 'task', expected_revision: cancelled.s.get('task', 'task').revision, source: 'qa:cancel' }, cancelled.pm);
  cancelled.event('question-answer', { answer: 'Late historical answer' });
  assert.equal(cancelled.s.get('task', 'task').state, 'cancelled');
  assert.equal(cancelled.s.all('delivery').length, 0);
});

test('TC16 unknown question cannot be re-presented, claimed, or answered by another member', t => {
  const f = setup(t, false);
  assert.throws(() => f.event('question-answer', { answer: 'forged' }, f.qa), /question_identity/);
  f.event('question-unknown', { reason: 'Native UI receipt lost' });
  assert.throws(() => f.event('question-present'), /question_state/);
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision }), /question_pending/);
  f.call('recover', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision, source: 'qa:restart', next_action: 'Reconcile original question without reasking' });
  assert.equal(f.s.get('task', 'task').state, 'needs_coordination');
  assert.equal(f.s.get('task', 'task').questions[0].attempt, 1);
});
