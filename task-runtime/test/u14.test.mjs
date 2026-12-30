import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';

function create(f, id) {
  return f.call('create', { task_id: id, expected_revision: 0, goal: `Independent ${id}`, source: `qa:${id}`,
    acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, next_action: `Work ${id}` });
}

test('TC66 a task waiting for a user/provider does not block an unrelated ready task; waiting task remains waiting', t => {
  const f = fixture(t); create(f, 'waiting'); create(f, 'ready');
  let waiting = f.call('claim', { task_id: 'waiting', expected_revision: 1 });
  waiting = f.call('wait', { task_id: 'waiting', expected_revision: waiting.revision, dependency_id: 'user-choice',
    provider: f.pm.address, condition: 'user chooses the branch', version: 'v1', request: 'Ask the user and return the choice' });
  let ready = f.call('claim', { task_id: 'ready', expected_revision: 1 });
  ready = f.call('deliver', { task_id: 'ready', expected_revision: ready.revision, run_id: ready.current_run_id,
    version: 'v1', artifact: 'qa:ready-v1', check: 'qa:focused', remaining: [] });
  assert.equal(ready.state, 'review'); assert.equal(f.s.get('task', 'waiting').state, 'waiting');
  assert.equal(f.s.get('task', 'waiting').next_action, 'Ask the user and return the choice');
});

test('satisfying claimed provider work releases the shared resource while the user question stays open', t => {
  const f = fixture(t);
  for (const task_id of ['waiting', 'branch']) {
    f.call('create', { task_id, expected_revision: 0, goal: task_id, source: 'qa:resource', acceptance: ['R1'],
      owner: f.dev.address, reviewer: f.qa.address, next_action: 'Work', resources: ['shared'] });
  }
  let task = f.call('claim', { task_id: 'waiting', expected_revision: 1 });
  task = f.call('wait', { task_id: 'waiting', expected_revision: task.revision, dependency_id: 'input',
    provider: f.pm.address, condition: 'provider result', version: 'v1', request: 'Return result' });
  const id = task.dependencies[0].delivery_id;
  f.s.put('delivery', id, { ...f.s.get('delivery', id), state: 'host_accepted' });
  task = f.call('question-open', { task_id: 'waiting', expected_revision: task.revision, run_id: task.current_run_id,
    question_id: 'q', question: 'Which branch?', source: 'qa:question' });
  assert.equal(task.dependencies[0].delivery_id, id);
  task = f.call('claim', { task_id: 'waiting', expected_revision: task.revision, delivery_id: task.dependencies[0].delivery_id }, f.pm);
  assert.throws(() => f.call('claim', { task_id: 'branch', expected_revision: 1 }), /resource_conflict/);
  task = f.call('satisfy', { task_id: 'waiting', expected_revision: task.revision, dependency_id: 'input', version: 'v1', evidence: 'qa:result' }, f.pm);
  assert.equal(task.state, 'waiting');
  assert.equal(task.questions[0].state, 'prepared');
  const projection = JSON.parse(f.s.db.prepare('SELECT body FROM events ORDER BY rowid DESC LIMIT 1').get().body).public[0];
  assert.equal(projection.execution, 'waiting');
  assert.deepEqual(projection.execution_runs.map(r => [r.run_id, r.state, r.capacity_held]),
    [[task.questions[0].run_id, 'waiting', false], [task.current_run_id, 'stopped', false]]);
  assert.equal(f.call('claim', { task_id: 'branch', expected_revision: 1 }).state, 'active');
});

test('TC67/69 one branch stays waiting while another is delivered, QA fails, owner repairs and independent QA passes v2', t => {
  const f = fixture(t); create(f, 'blocked'); create(f, 'repair');
  let blocked = f.call('claim', { task_id: 'blocked', expected_revision: 1 });
  f.call('wait', { task_id: 'blocked', expected_revision: blocked.revision, dependency_id: 'external',
    provider: f.pm.address, condition: 'external user answer', version: 'v1', request: 'Wait for user' });
  let repair = f.call('claim', { task_id: 'repair', expected_revision: 1 });
  repair = f.call('deliver', { task_id: 'repair', expected_revision: repair.revision, run_id: repair.current_run_id,
    version: 'v1', artifact: 'qa:repair-v1', check: 'qa:focused', remaining: [] });
  let reviewed = f.call('claim', { task_id: 'repair', expected_revision: repair.revision }, f.qa);
  reviewed = f.call('review', { task_id: 'repair', expected_revision: reviewed.revision, run_id: reviewed.current_run_id,
    version: 'v1', result: 'fail', evidence: 'qa:defect-v1', covered: [], next_action: 'Fix the demonstrated defect' }, f.qa);
  assert.equal(reviewed.state, 'ready'); assert.equal(f.s.get('task', 'blocked').state, 'waiting');
  const repair_delivery = f.s.all('delivery').find(d => d.task_id === 'repair' && d.action === 'repair');
  let fixed = f.call('claim', { task_id: 'repair', expected_revision: reviewed.revision, delivery_id: repair_delivery.delivery_id });
  fixed = f.call('deliver', { task_id: 'repair', expected_revision: fixed.revision, run_id: fixed.current_run_id,
    version: 'v2', artifact: 'qa:repair-v2', check: 'qa:fix', remaining: [] });
  let final = f.call('claim', { task_id: 'repair', expected_revision: fixed.revision }, f.qa);
  final = f.call('review', { task_id: 'repair', expected_revision: final.revision, run_id: final.current_run_id,
    version: 'v2', result: 'pass', evidence: 'qa:independent-v2', covered: ['R1'] }, f.qa);
  assert.equal(final.state, 'done'); assert.equal(f.s.get('task', 'blocked').state, 'waiting');
  assert.equal(f.s.get('task', 'blocked').runs.at(-1).state, 'waiting');
});
