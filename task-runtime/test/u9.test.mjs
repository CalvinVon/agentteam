import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';

function tasks(f) {
  const mk = id => f.call('create', { task_id: id, expected_revision: 0, goal: `Work ${id}`, source: 'qa:u9',
    acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'Work' });
  return { up1: mk('up1'), up2: mk('up2'), target: mk('target') };
}

function submit(f, fields = {}) {
  return f.call('decision-submit', { decision_id: 'd1', question_key: 'q1', text: 'Test only after all upstream changes are delivered',
    source: 'user:q1', source_kind: 'user', source_ref: 'user-msg-1', source_evidence: 'qa:original-message',
    task_ids: ['target'], condition: { upstream: ['up1', 'up2'], stage: 'delivered' }, ...fields }, f.dev);
}

test('TC40/41/42 decision stays pending until actual parent verifies source; condition releases exactly when all upstream delivered', t => {
  const f = fixture(t); tasks(f);
  const pending = submit(f); assert.equal(pending.status, 'pending');
  assert.equal(f.s.get('task', 'target').constraints.length, 0);
  assert.throws(() => f.call('decision-consume', { decision_id: 'd1', expected_revision: 1, source: 'user:q1',
    source_verified: true, source_evidence: 'qa:proof' }, f.dev), /role_or_source/);
  assert.throws(() => f.call('decision-consume', { decision_id: 'd1', expected_revision: 1, source: 'user:q1',
    source_verified: false, source_evidence: 'qa:proof' }, f.pm), /role_or_source/);
  const consumed = f.call('decision-consume', { decision_id: 'd1', expected_revision: 1, source: 'user:q1',
    source_verified: true, source_evidence: 'qa:proof' }, f.pm);
  assert.equal(consumed.status, 'consumed'); assert.equal(consumed.attribution, 'verified_by_parent');
  assert.equal(f.s.get('task', 'target').constraints[0].active, true);
  let up1 = f.call('claim', { task_id: 'up1', expected_revision: 1 });
  f.call('deliver', { task_id: 'up1', expected_revision: up1.revision, run_id: up1.current_run_id,
    version: 'v1', artifact: 'qa:up1', check: 'qa:check', remaining: [] });
  assert.equal(f.s.get('task', 'target').constraints[0].active, true);
  let up2 = f.call('claim', { task_id: 'up2', expected_revision: 1 });
  f.call('deliver', { task_id: 'up2', expected_revision: up2.revision, run_id: up2.current_run_id,
    version: 'v1', artifact: 'qa:up2', check: 'qa:check', remaining: [] });
  const target = f.s.get('task', 'target');
  assert.equal(target.constraints[0].active, false); assert.equal(target.constraint_version, 2);
  assert.equal(f.s.all('decision')[0].released_at > 0, true);
  assert.throws(() => submit(f, { source_kind: 'agent_message' }), /decision_source/);
});

test('TC36/37 first real exception is durable and deduplicated; coordination claim resolves it without a second notification', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    reason: 'unknown', source: 'qa:uncertain stop' });
  assert.equal(task.state, 'needs_coordination');
  const open = f.s.openExceptions('project', f.pm); assert.equal(open.length, 1);
  f.call('end', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision, run_id: task.current_run_id,
    reason: 'unknown', source: 'qa:duplicate event' });
  assert.equal(f.s.openExceptions('project', f.pm).length, 1);
  const claimed = f.call('claim', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision,
    run_id: task.current_run_id }, f.pm);
  assert.equal(claimed.state, 'needs_coordination');
  assert.equal(f.s.openExceptions('project', f.pm).length, 0);
});

test('TC43 revocation deactivates prior decision constraints while keeping decision history', t => {
  const f = fixture(t); tasks(f); submit(f);
  f.call('decision-consume', { decision_id: 'd1', expected_revision: 1, source: 'user:q1', source_verified: true,
    source_evidence: 'qa:proof' }, f.pm);
  const target = f.s.get('task', 'target'); assert.equal(target.constraints[0].active, true);
  f.call('decision-submit', { decision_id: 'd2', question_key: 'q2', text: 'Revoke the old test ordering',
    source: 'user:q2', source_kind: 'user', source_ref: 'user-msg-2', source_evidence: 'qa:proof2',
    task_ids: ['target'] }, f.dev);
  f.call('decision-consume', { decision_id: 'd2', expected_revision: 1, source: 'user:q2', source_verified: true,
    source_evidence: 'qa:proof2', supersedes: 'd1' }, f.pm);
  const after = f.s.get('task', 'target');
  assert.equal(after.constraints.find(c => c.decision_id === 'd1').active, false);
  assert.equal(f.s.all('decision').find(d => d.decision_id === 'd1').status, 'revoked');
  assert.equal(f.s.all('decision').filter(d => d.decision_id === 'd2').length, 1);
});

test('TC42 ordinary member cannot consume a decision; missing/expired source does not become authority', t => {
  const f = fixture(t); tasks(f); submit(f);
  assert.throws(() => f.call('decision-consume', { decision_id: 'd1', expected_revision: 1, source: 'user:q1',
    source_verified: true, source_evidence: 'x' }, f.dev), /role_or_source/);
  assert.throws(() => f.call('decision-consume', { decision_id: 'd1', expected_revision: 2, source: 'user:q1',
    source_verified: true, source_evidence: 'x' }, f.pm), /role_or_source/);
  assert.equal(f.s.get('task', 'target').constraints.length, 0);
});
