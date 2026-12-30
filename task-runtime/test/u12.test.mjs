import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';
import { spawnSync } from 'node:child_process';
import { TaskStore } from '../store.mjs';
import { recoveryContext } from '../context.mjs';

function earlierOperation(t) {
  const f = fixture(t);
  f.create();
  let task = f.call('coverage', { task_id: 'task', expected_revision: 1, coverage: 'complete', source: 'synthetic:inputs' }, f.pm);
  const step = (command, fields = {}) => task = f.call(command, { task_id: 'task', expected_revision: task.revision, ...fields });
  const run_id = step('claim').current_run_id;
  step('recover', { source: 'synthetic:restart', next_action: 'Resume' });
  const current = step('claim').current_run_id;
  const original = { run_id, operation_ref: `synthetic:${run_id}` };
  step('operation', { ...original, outcome: 'unknown', evidence: 'synthetic:missing-receipt' });
  const wait = () => step('wait', { dependency_id: 'input', provider: f.pm.address, condition: 'Return input', version: 'v1', request: 'Wait' });
  const reservation = () => f.s.get('reservation', 'project:task');
  return { ...f, step, current, original, wait, reservation };
}

for (const outcome of ['confirmed', 'failed']) {
  test(`WT2 历史操作 ${outcome} 清除最后一项风险时只释放一次，依赖继续等待`, t => {
    const f = earlierOperation(t), held = f.reservation();
    const waiting = f.wait(), notices = f.s.all('delivery');
    assert.equal(held.active, true);
    assert.deepEqual(f.reservation(), held);
    assert.deepEqual(waiting.runs.map(r => r.state), ['interrupted', 'waiting']);
    const request = { task_id: 'task', expected_revision: waiting.revision, operation_id: 'settle',
      ...f.original, outcome, evidence: `synthetic:receipt:${outcome}` };
    const settled = f.call('operation', request), released = f.reservation();
    assert.equal(released.active, false);
    assert.ok(released.released_at);
    assert.deepEqual(settled.runs.map(r => r.state), ['interrupted', 'waiting']);
    assert.equal(settled.state, 'waiting');
    assert.deepEqual(settled.dependencies, waiting.dependencies);
    assert.deepEqual(f.s.all('delivery'), notices);
    const events = f.s.events(), projection = events.at(-1).public[0];
    assert.equal(projection.reservation_active, false);
    assert.deepEqual(projection.execution_runs.map(r => r.reason), ['waiting']);
    assert.deepEqual(f.call('operation', request), settled);
    assert.deepEqual(f.reservation(), released);
    assert.deepEqual(f.s.events(), events);
  });
}

test('WT2 历史操作结算时当前运行仍在执行，保留预留', t => {
  const f = earlierOperation(t), held = f.reservation();
  const task = f.step('operation', { ...f.original, outcome: 'confirmed', evidence: 'synthetic:receipt' });
  assert.equal(task.runs.at(-1).state, 'running');
  assert.equal(held.active, true);
  assert.deepEqual(f.reservation(), held);
});

test('WT2 历史操作结算后仍有另一未结操作，直至后者结算才释放', t => {
  const f = earlierOperation(t), held = f.reservation();
  const other = { run_id: f.current, operation_ref: `synthetic:${f.current}` };
  f.step('operation', { ...other, outcome: 'unknown', evidence: 'synthetic:pending' });
  f.wait();
  f.step('operation', { ...f.original, outcome: 'failed', evidence: 'synthetic:failure' });
  assert.equal(held.active, true);
  assert.deepEqual(f.reservation(), held);
  const projection = f.s.events().at(-1).public[0];
  assert.equal(projection.reservation_active, true);
  assert.deepEqual(projection.execution_runs.map(r => r.reason), ['operation_unknown']);
  f.step('operation', { ...other, outcome: 'confirmed', evidence: 'synthetic:receipt' });
  assert.equal(f.reservation().active, false);
});

test('WT2 unknown end retains occupancy through wait/cancel and reopening', async t => {
  for (const disposition of ['wait', 'cancel']) {
    await t.test(disposition, t => {
      const f = fixture(t);
      const create = (id, owner, resources) => f.call('create', { task_id: id, expected_revision: 0,
        goal: id, source: 'synthetic:WT2', acceptance: ['WT2'], owner: owner.address, reviewer: f.qa.address,
        next_action: 'Synthetic work', resources });
      create('original', f.dev, ['shared']); create('overlap', f.pm, ['shared']);
      create('same-member', f.dev, ['independent']); create('independent', f.pm, ['other']);
      let task = f.call('claim', { task_id: 'original', expected_revision: 1 });
      task = f.call('end', { task_id: 'original', expected_revision: task.revision, run_id: task.current_run_id,
        reason: 'unknown', source: 'synthetic:unresolved-original-end' }, f.pm);
      const reservation = f.s.get('reservation', 'project:original');
      task = disposition === 'wait' ? f.call('wait', { task_id: 'original', expected_revision: task.revision,
        dependency_id: 'input', provider: f.pm.address, condition: 'Return evidence', version: 'v1', request: 'Wait' })
        : f.call('cancel', { task_id: 'original', expected_revision: task.revision, source: 'synthetic:cancel-intent' }, f.pm);
      assert.equal(task.runs[0].state, 'unknown');
      assert.deepEqual(f.s.get('reservation', 'project:original'), reservation);
      const reopened = new TaskStore(f.path);
      try { assert.equal(reopened.unsettledReason(reopened.get('task', 'original').runs[0]), 'run_unknown');
        assert.deepEqual(reopened.get('reservation', 'project:original'), reservation); } finally { reopened.close(); }
      assert.throws(() => f.call('claim', { task_id: 'overlap', expected_revision: 1 }, f.pm), { code: 'resource_conflict' });
      assert.throws(() => f.call('claim', { task_id: 'same-member', expected_revision: 1 }), { code: 'member_busy' });
      assert.equal(f.call('claim', { task_id: 'independent', expected_revision: 1 }, f.pm).state, 'active');
      if (disposition === 'wait') {
        task = f.call('satisfy', { task_id: 'original', expected_revision: task.revision, dependency_id: 'input',
          version: 'v1', evidence: 'synthetic:provider-result', next_action: 'Use result' }, f.pm);
        assert.equal(task.state, 'waiting');
        assert.equal(f.s.all('delivery').filter(d => d.task_id === 'original' && d.action === 'dependency_resolved').length, 0);
        task = f.call('assign', { task_id: 'original', expected_revision: task.revision, executor: f.pm.address,
          source: 'synthetic:alternate executor' }, f.pm);
        task = f.call('recover', { task_id: 'original', expected_revision: task.revision,
          source: 'synthetic:recover-does-not-settle', next_action: 'Verify original run' }, f.pm);
        assert.equal(task.state, 'needs_coordination');
        assert.throws(() => f.call('claim', { task_id: 'original', expected_revision: task.revision }, f.pm), { code: 'active_run' });
      }
    });
  }
});

// 仅替代终态来源边界：这些 native-event 原件属于本测试的新私有合成库。
function terminalEvidence(f, task, reason = 'natural') {
  const run = task.runs[0], event_id = `synthetic:terminal:${run.run_id}:${reason}`;
  const source = `synthetic:original-terminal:${run.run_id}:${reason}`;
  f.s.put('native-event', event_id, { project_id: 'project', task_id: task.task_id, run_id: run.run_id,
    member: run.member, kind: reason === 'natural' ? 'session_stop' : 'agent_end',
    stop_reason: reason === 'natural' ? 'stop' : reason === 'failed' ? 'error' : 'aborted',
    occurred_at: Date.now(), source, synthetic: true });
  if (reason === 'natural') {
    run.settlement = { event_id, source, pid: 123 };
    f.s.put('task', task.task_id, task);
  }
  return { settlement_event_id: event_id, source };
}

test('WT2 original late terminal settles once and respects waiting order and cancellation', async t => {
  for (const order of ['satisfy-first', 'end-first', 'cancel']) {
    await t.test(order, t => {
      const f = fixture(t);
      f.call('create', { task_id: 'task', expected_revision: 0, goal: 'Original work', source: 'synthetic:WT2',
        acceptance: ['WT2'], owner: f.dev.address, reviewer: f.qa.address, resources: ['owned'], next_action: 'Work' });
      let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
      const run_id = task.current_run_id;
      task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id,
        reason: 'unknown', source: 'synthetic:original-unknown' }, f.pm);
      const unknown = task.runs[0].end_reason;
      task = order === 'cancel' ? f.call('cancel', { task_id: 'task', expected_revision: task.revision,
        source: 'synthetic:cancel-after-unknown' }, f.pm) : f.call('wait', { task_id: 'task', expected_revision: task.revision,
        dependency_id: 'input', provider: f.pm.address, condition: 'Evidence', version: 'v1', request: 'Wait' });
      const satisfy = () => f.call('satisfy', { task_id: 'task', expected_revision: task.revision,
        dependency_id: 'input', version: 'v1', evidence: 'synthetic:provider-result', next_action: 'Use result' }, f.pm);
      if (order === 'satisfy-first') task = satisfy();
      const evidence = terminalEvidence(f, task);
      const fields = { task_id: 'task', expected_revision: task.revision, run_id, reason: 'natural',
        next_action: 'Use verified result', ...evidence };
      const before = { task, reservation: f.s.get('reservation', 'project:task'), events: f.s.events(), deliveries: f.s.all('delivery') };
      for (const [changes, actor, code] of [[{ settlement_event_id: undefined }, f.dev, 'end_evidence'],
        [{ settlement_event_id: 'synthetic:missing' }, f.dev, 'end_evidence'], [{ run_id: 'wrong-run' }, f.pm, 'active_run'],
        [{}, f.qa, 'role'], [{ source: 'synthetic:unrelated-text' }, f.dev, 'end_evidence']]) {
        assert.throws(() => f.call('end', { ...fields, ...changes }, actor), { code });
        assert.deepEqual({ task: f.s.get('task', 'task'), reservation: f.s.get('reservation', 'project:task'),
          events: f.s.events(), deliveries: f.s.all('delivery') }, before);
      }
      const originalEvent = f.s.get('native-event', evidence.settlement_event_id);
      for (const change of [{ project_id: 'other' }, { task_id: 'other' }, { run_id: 'other' },
        { member: f.qa }, { kind: 'settlement_timeout' }, { kind: 'agent_end', stop_reason: 'error' }, { occurred_at: 0 }]) {
        f.s.put('native-event', evidence.settlement_event_id, { ...originalEvent, ...change });
        assert.throws(() => f.call('end', fields), { code: 'end_evidence' });
        assert.deepEqual(f.s.get('task', 'task'), task);
        assert.deepEqual(f.s.get('reservation', 'project:task'), before.reservation);
      }
      f.s.put('native-event', evidence.settlement_event_id, originalEvent);
      task = f.call('end', fields);
      assert.equal(task.runs.length, 1); assert.equal(task.current_run_id, run_id);
      assert.equal(task.runs[0].state, 'completed');
      assert.deepEqual(task.runs[0].end_history[0].reason, unknown);
      assert.equal(task.runs[0].end_reason.settlement_event_id, evidence.settlement_event_id);
      assert.equal(f.s.get('reservation', 'project:task').active, false);
      const settled = { task, reservation: f.s.get('reservation', 'project:task'), events: f.s.events(), deliveries: f.s.all('delivery') };
      assert.deepEqual(f.call('end', { ...fields, expected_revision: task.revision }), task);
      assert.throws(() => f.call('end', { ...fields, expected_revision: task.revision, reason: 'failed' }), { code: 'end_conflict' });
      assert.deepEqual({ task: f.s.get('task', 'task'), reservation: f.s.get('reservation', 'project:task'),
        events: f.s.events(), deliveries: f.s.all('delivery') }, settled);
      if (order === 'end-first') { assert.equal(task.state, 'waiting'); task = satisfy(); }
      assert.equal(task.state, order === 'cancel' ? 'cancelled' : 'ready');
      assert.equal(f.s.all('delivery').filter(d => d.action === 'dependency_resolved').length, order === 'cancel' ? 0 : 1);
      assert.equal(f.s.all('delivery').filter(d => d.action === 'continue').length, 0);
      const reopened = new TaskStore(f.path);
      try { assert.deepEqual(reopened.get('task', 'task'), task); } finally { reopened.close(); }
    });
  }
});

test('WT2 known natural end keeps normal wait/cancel release behavior', async t => {
  for (const disposition of ['wait', 'cancel']) await t.test(disposition, t => {
    const f = fixture(t);
    f.call('create', { task_id: 'task', expected_revision: 0, goal: 'Known work', source: 'synthetic:control',
      acceptance: ['WT2'], owner: f.dev.address, reviewer: f.qa.address, resources: ['shared'], next_action: 'Work' });
    let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
    task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
      reason: 'natural', source: 'synthetic:known-original-end' }, f.pm);
    task = disposition === 'wait' ? f.call('wait', { task_id: 'task', expected_revision: task.revision,
      dependency_id: 'input', provider: f.pm.address, condition: 'Evidence', version: 'v1', request: 'Wait' })
      : f.call('cancel', { task_id: 'task', expected_revision: task.revision, source: 'synthetic:cancel-known' }, f.pm);
    assert.equal(task.runs[0].state, 'completed');
    assert.equal(f.s.get('reservation', 'project:task').active, false);
    f.call('create', { task_id: 'other', expected_revision: 0, goal: 'Other work', source: 'synthetic:control',
      acceptance: ['WT2'], owner: f.pm.address, reviewer: f.qa.address, resources: ['shared'], next_action: 'Work' });
    assert.equal(f.call('claim', { task_id: 'other', expected_revision: 1 }, f.pm).state, 'active');
  });
});

test('WT2 paused late terminal preserves satisfied wait without sending a new intent', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    reason: 'unknown', source: 'synthetic:unknown' }, f.pm);
  task = f.call('wait', { task_id: 'task', expected_revision: task.revision, dependency_id: 'input',
    provider: f.pm.address, condition: 'Evidence', version: 'v1', request: 'Wait' });
  task = f.call('satisfy', { task_id: 'task', expected_revision: task.revision, dependency_id: 'input',
    version: 'v1', evidence: 'synthetic:provider-result', next_action: 'Use result' }, f.pm);
  f.call('pause', { expected_revision: f.s.get('project', 'project').revision, source: 'synthetic:pause' }, f.pm);
  const project = f.s.get('project', 'project');
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    reason: 'natural', ...terminalEvidence(f, task) });
  assert.equal(task.state, 'waiting'); assert.equal(task.runs[0].state, 'completed');
  assert.equal(f.s.all('delivery').filter(d => d.action === 'dependency_resolved' || d.action === 'continue').length, 0);
  assert.deepEqual(f.s.get('project', 'project'), project);
});

test('WT2 pending tools cannot hide unknown run from replacement executor gate', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const run_id = task.current_run_id;
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'synthetic:native' });
  f.call('native', { kind: 'tool_call', native_pid: 123, tool_call_id: 'synthetic:pending', track_settlement: true,
    source: 'synthetic:admission', admission: { allowed: true, task_id: 'task', run_id, revision: task.revision, control_epoch: 0, tool: 'read' } });
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id,
    reason: 'unknown', source: 'synthetic:unknown-tool-run' }, f.pm);
  task = f.call('recover', { task_id: 'task', expected_revision: task.revision,
    source: 'synthetic:verify-original', next_action: 'Verify original tool' }, f.pm);
  assert.equal(f.s.unsettledReason(task.runs[0]), 'tool_pending');
  const before = task;
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.pm), { code: 'active_run' });
  assert.deepEqual(f.s.get('task', 'task'), before);
});

test('WT2 preliminary agent_end stop is insufficient to settle an unknown OMP run', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    reason: 'unknown', source: 'synthetic:timeout' }, f.pm);
  const source = 'synthetic:model-end-without-tool-settlement', event_id = 'synthetic:preliminary-end';
  f.s.put('native-event', event_id, { project_id: 'project', task_id: 'task', run_id: task.current_run_id,
    member: f.dev, kind: 'agent_end', stop_reason: 'stop', source, occurred_at: Date.now(), synthetic: true });
  assert.throws(() => f.call('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    reason: 'natural', source, settlement_event_id: event_id }), { code: 'end_evidence' });
  assert.deepEqual(f.s.get('task', 'task'), task);
});

test('TC56/57 cancel records owned stop intent, keeps unsettled run busy, and permits late evidence without revival', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const run_id = task.current_run_id, source = 'qa:parent cancellation';
  task = f.call('cancel', { task_id: 'task', expected_revision: task.revision, source }, f.pm);
  assert.equal(task.state, 'cancelled');
  assert.equal(task.runs.at(-1).state, 'running');
  assert.deepEqual(task.runs.at(-1).cancel_request, { source, at: task.runs.at(-1).cancel_request.at, scope: 'foreground', settled: false });
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision }), /terminal/);
  task = f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id,
    operation_ref: 'late-effect', outcome: 'confirmed', evidence: 'qa:late external receipt' });
  assert.equal(task.state, 'cancelled'); assert.equal(task.runs.at(-1).state, 'running');
  assert.equal(task.runs.at(-1).cancel_request.settled, false);
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id, reason: 'interrupted', source: 'qa:late settlement' });
  assert.equal(task.state, 'cancelled'); assert.equal(task.runs.at(-1).state, 'interrupted');
  assert.equal(task.runs.at(-1).cancel_request.settled, true); assert.equal(task.runs.at(-1).last_operation.outcome, 'confirmed');
  assert.equal(f.s.all('delivery').length, 0);
});

test('TC58 deadline creates exactly one named parent action after restart and never wakes the task', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('wait', { task_id: 'task', expected_revision: task.revision, dependency_id: 'late', provider: f.pm.address,
    condition: 'Provider returns evidence', version: 'v1', request: 'Provide evidence', deadline: Date.now() - 1 });
  const before = f.s.get('task', 'task');
  assert.equal(f.s.nextDeadline('project') < Date.now(), true);
  const actions = f.s.expireWaits('project'); assert.equal(actions.length, 1);
  const after = f.s.get('task', 'task');
  assert.equal(after.state, 'waiting'); assert.equal(after.dependencies[0].deadline_handled, true);
  assert.equal(after.deadline_action.owner, f.pm.address); assert.equal(after.revision, before.revision + 1);
  assert.equal(after.next_action, after.deadline_action.next_action);
  assert.equal(f.s.events().filter(e => e.kind === 'deadline').length, 1);
  assert.equal(f.s.nextDeadline('project'), null);
  assert.equal(f.s.expireWaits('project').length, 0);
  assert.equal(f.s.all('delivery').filter(d => d.action !== 'dependency').length, 0);
});

test('R22 new runs record unknown model and instruction versions despite unverified claim fields', t => {
  const f = fixture(t); f.create();
  const request = { task_id: 'task', expected_revision: 1, operation_id: 'r22-claim',
    model_version: 'synthetic-route', instruction_source_version: 'unverified' };
  const task = f.call('claim', request);
  const recovery = task.runs[0].recovery;
  assert.deepEqual(recovery, { version: 2, harness: 'omp', adapter_hash: null, host_version: null, tools: null,
    model_version: 'unknown', instruction_source_version: 'unknown' });
  assert.deepEqual(f.s.get('task', 'task').runs[0].recovery, recovery);
  assert.deepEqual(f.call('claim', request), task);
  const result = spawnSync(process.execPath, ['task-runtime/cli.mjs', 'context', '--db', f.path], {
    input: JSON.stringify({ project_id: 'project', task_id: 'task', actor: f.dev }), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const context = JSON.parse(result.stdout);
  assert.equal(context.control.enabled, false);
  assert.equal(context.history[0].run_id, task.current_run_id);
  assert.deepEqual(context.recovery, recovery);
});

test('TC59 recovery refuses a newer run recovery format without changing the run and context exposes the snapshot', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const run_id = task.current_run_id;
  assert.equal(task.runs.at(-1).recovery.version, 2);
  task.runs.at(-1).recovery.version = 3; f.s.put('task', 'task', task);
  assert.throws(() => f.call('recover', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision,
    source: 'qa:newer-recovery', next_action: 'Do not auto restart' }), /recovery_incompatible/);
  const unchanged = f.s.get('task', 'task');
  assert.equal(unchanged.runs.at(-1).state, 'running'); assert.equal(unchanged.state, 'active');
  const repaired = structuredClone(unchanged); repaired.runs.at(-1).recovery.version = 2; f.s.put('task', 'task', repaired);
  const recovered = f.call('recover', { task_id: 'task', expected_revision: unchanged.revision, source: 'qa:compatible-recovery',
    next_action: 'Resume only after the normal checks' });
  assert.equal(recovered.state, 'needs_coordination');
  assert.equal(recovered.recovery_from, run_id);
});

function sourceWait(t, delivered = true) {
  const f = fixture(t);
  let producer = f.call('create', { task_id: 'producer', expected_revision: 0, goal: 'Produce evidence', source: 'qa:source',
    acceptance: ['R1'], owner: f.pm.address, reviewer: f.qa.address, next_action: 'Deliver evidence' }, f.pm);
  producer = f.call('claim', { task_id: 'producer', expected_revision: producer.revision }, f.pm);
  const result = { task_id: 'producer', run_id: producer.current_run_id };
  const deliver = () => f.call('deliver', { task_id: 'producer', expected_revision: producer.revision, run_id: result.run_id,
    version: 'v1', artifact: 'qa:result-1', check: 'qa:source check', remaining: [] }, f.pm);
  if (delivered) producer = deliver();
  f.create();
  const fields = { task_id: 'task', expected_revision: 1, dependency_id: 'evidence', provider: f.pm.address,
    condition: 'Review this evidence for the original request', version: 'v1', request: 'Verify the saved result', result };
  const satisfy = (extra = {}, actor = f.pm) => f.call('satisfy', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision,
    dependency_id: 'evidence', version: 'v1', evidence: 'qa:result-1', next_action: 'Use verified evidence', ...extra }, actor);
  return { ...f, fields, result, deliver, satisfy };
}

test('TC58 prior committed result is explicitly bound and verified once through CLI after restart', t => {
  const f = sourceWait(t);
  let task = f.call('wait', f.fields);
  assert.equal(task.state, 'waiting'); assert.deepEqual(task.dependencies[0].result, f.result);
  assert.equal(task.dependencies[0].condition, f.fields.condition);
  const input = { project_id: 'project', operation_id: 'cli-result-check', actor: f.pm, control_epoch: 0,
    task_id: 'task', expected_revision: task.revision, dependency_id: 'evidence', version: 'v1',
    evidence: 'qa:result-1', next_action: 'Use verified evidence' };
  const cli = () => spawnSync(process.execPath, ['task-runtime/cli.mjs', 'satisfy', '--db', f.path], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 3000 });
  const first = cli(); assert.equal(first.status, 0, first.stderr); task = JSON.parse(first.stdout);
  assert.equal(task.state, 'ready'); assert.equal(task.dependencies[0].result_revision, f.s.get('task', 'producer').artifacts[0].revision);
  const after = { task, events: f.s.events(), deliveries: f.s.all('delivery') };
  const duplicate = cli(); assert.equal(duplicate.status, 0, duplicate.stderr); assert.deepEqual(JSON.parse(duplicate.stdout), task);
  f.satisfy();
  assert.deepEqual({ task: f.s.get('task', 'task'), events: f.s.events(), deliveries: f.s.all('delivery') }, after);
  assert.equal(f.s.all('delivery').filter(d => d.task_id === 'task' && d.action === 'dependency_resolved').length, 1);
  const restarted = new TaskStore(f.path);
  try { assert.deepEqual(recoveryContext(restarted, 'project', 'task').dependencies, task.dependencies); } finally { restarted.close(); }
});

test('TC58 bound wait rejects wrong source, actor, missing result, version and artifact without changing facts', t => {
  const f = sourceWait(t, false);
  f.call('init', { project_id: 'other', team_id: 'other', repo: 'qa:other', members: [f.pm, f.dev, f.qa], parent: f.pm, source: 'qa:other', mode: 'offline' }, f.pm);
  f.call('create', { project_id: 'other', task_id: 'foreign', expected_revision: 0, goal: 'Other project result', source: 'qa:other', acceptance: ['R1'],
    owner: f.dev.address, reviewer: f.qa.address, next_action: 'Produce' }, f.dev);
  const foreign = f.call('claim', { project_id: 'other', task_id: 'foreign', expected_revision: 1 }, f.dev);
  const rejected = action => {
    const snapshot = () => JSON.stringify({ tasks: f.s.all('task'), deliveries: f.s.all('delivery'), events: f.s.events() });
    const before = snapshot(); assert.throws(action, /dependency_result|dependency_mismatch/); assert.equal(snapshot(), before);
  };
  for (const result of [null, { task_id: 'producer', run_id: 'unknown-run' }, { task_id: 'foreign', run_id: foreign.current_run_id }])
    rejected(() => f.call('wait', { ...f.fields, result }));
  rejected(() => f.call('wait', { ...f.fields, provider: f.qa.address }));
  f.call('wait', f.fields);
  rejected(() => f.satisfy());
  f.deliver();
  rejected(() => f.satisfy({}, f.dev));
  rejected(() => f.satisfy({ version: 'v2' }));
  rejected(() => f.satisfy({ evidence: 'qa:different-artifact' }));
  f.create('wrong-version');
  f.call('wait', { ...f.fields, task_id: 'wrong-version', version: 'v2' });
  rejected(() => f.satisfy({ task_id: 'wrong-version', expected_revision: f.s.get('task', 'wrong-version').revision, version: 'v2' }));
  assert.equal(f.satisfy().dependencies[0].state, 'satisfied');
});

test('TC58 exact result keeps other manual conditions pending and pause prevents wakeup', t => {
  const f = sourceWait(t); let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('question-open', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    question_id: 'approval', question: 'Choose whether to proceed', source: 'qa:original question' });
  task = f.call('wait', { ...f.fields, expected_revision: task.revision });
  task = f.satisfy(); assert.equal(task.state, 'waiting'); assert.equal(task.questions[0].state, 'prepared');
  assert.equal(f.s.all('delivery').some(d => d.action === 'dependency_resolved'), false);
  f.create('paused'); f.call('wait', { ...f.fields, task_id: 'paused' });
  f.call('pause', { expected_revision: f.s.get('project', 'project').revision, source: 'qa:preserve original pause' }, f.pm);
  const paused = f.satisfy({ task_id: 'paused', expected_revision: f.s.get('task', 'paused').revision });
  assert.equal(paused.dependencies[0].state, 'satisfied'); assert.equal(f.s.get('project', 'project').paused, true);
  assert.throws(() => f.call('claim', { task_id: 'paused', expected_revision: paused.revision }), /paused/);
  assert.equal(f.s.all('delivery').some(d => d.action === 'dependency_resolved'), false);
});

test('TC58 same artifact text leaves legacy manual wait pending until provider explicitly satisfies it', t => {
  const f = sourceWait(t); const { result, ...manual } = f.fields;
  const task = f.call('wait', { ...manual, condition: 'qa:result-1' });
  assert.equal(task.state, 'waiting'); assert.equal(task.dependencies[0].result, undefined);
  assert.equal(f.satisfy().dependencies[0].state, 'satisfied');
});

test('TC60 cancelled native settlement timeout stays unresolved across restart and retains executor/resources', t => {
  const f = fixture(t);
  f.call('create', { task_id: 'task', expected_revision: 0, goal: 'Owned foreground work', source: 'qa:cancel regression',
    acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'Work', resources: ['owned'] });
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 }); const run_id = task.current_run_id;
  const native = (kind, fields = {}) => f.call('native', { kind, native_pid: 123, source: `qa:${kind}`, ...fields });
  native('session_start');
  task = f.call('cancel', { task_id: 'task', expected_revision: task.revision, source: 'qa:cancel owned run' }, f.pm);
  assert.equal(f.s.get('reservation', 'project:task').active, true);
  const binding = native('agent_end', { stop_reason: 'stop', settlement_id: 'cancel-cycle' });
  const timed = native('settlement_timeout', { settlement_id: binding.pending_settlement.event_id });
  assert.equal(timed.state, 'cancelled'); assert.equal(timed.runs.at(-1).state, 'unknown');
  assert.equal(timed.runs.at(-1).cancel_request.settled, false); assert.equal(timed.runs.at(-1).cancel_request.settled_at, undefined);
  f.s.releaseForTask('task', 'project'); assert.equal(f.s.get('reservation', 'project:task').active, true);
  f.create('next'); assert.throws(() => f.call('claim', { task_id: 'next', expected_revision: 1 }), /member_busy/);
  f.call('create', { task_id: 'overlap', expected_revision: 0, goal: 'Other executor', source: 'qa:resource overlap', acceptance: ['R1'],
    owner: f.pm.address, reviewer: f.qa.address, next_action: 'Work', resources: ['owned/nested'] }, f.pm);
  assert.throws(() => f.call('claim', { task_id: 'overlap', expected_revision: 1 }, f.pm), /resource_conflict/);
  const reopened = new TaskStore(f.path);
  try { assert.equal(recoveryContext(reopened, 'project', 'task').cancel_request.settled, false);
    assert.equal(reopened.get('reservation', 'project:task').active, true); } finally { reopened.close(); }
  const before = f.s.get('task', 'task');
  native('session_stop', { settlement_id: 'cancel-cycle' }); assert.deepEqual(f.s.get('task', 'task'), before);
  assert.throws(() => f.call('end', { task_id: 'task', expected_revision: before.revision, run_id,
    reason: 'interrupted', source: 'qa:wrong member' }, f.qa), /role/);
  task = f.call('end', { task_id: 'task', expected_revision: before.revision, run_id, reason: 'interrupted',
    ...terminalEvidence(f, before, 'interrupted') });
  assert.equal(task.state, 'cancelled'); assert.equal(task.current_run_id, run_id); assert.equal(task.runs.length, 1);
  assert.equal(task.runs[0].cancel_request.settled, true); assert.equal(task.runs[0].state, 'interrupted');
  assert.equal(f.s.get('reservation', 'project:task').active, false);
  assert.ok(f.s.events().some(e => e.kind === 'end' && e.source === 'qa:settlement_timeout'
    && e.public.some(record => record.run?.run_id === run_id && record.run.state === 'unknown')));
  assert.equal(f.s.all('delivery').length, 0);
  assert.equal(f.call('claim', { task_id: 'next', expected_revision: 1 }).state, 'active');
});

for (const reason of ['natural', 'interrupted', 'failed', 'user']) {
  test(`TC60 known ${reason} cancellation terminal settles exactly the original run`, t => {
    const f = fixture(t); f.create(); let task = f.call('claim', { task_id: 'task', expected_revision: 1 }); const run_id = task.current_run_id;
    task = f.call('cancel', { task_id: 'task', expected_revision: task.revision, source: 'qa:cancel' }, f.pm);
    task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id, reason, source: `qa:verified ${reason}` }, f.pm);
    assert.equal(task.state, 'cancelled'); assert.equal(task.runs[0].cancel_request.settled, true);
    assert.ok(task.runs[0].cancel_request.settled_at); assert.equal(f.s.all('delivery').length, 0);
    assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision }), /terminal/);
  });
}

test('TC57 cancellation settlement and unknown external effect are independently reconciled before releasing resources', t => {
  const f = fixture(t);
  f.call('create', { task_id: 'task', expected_revision: 0, goal: 'Owned effect', source: 'qa:effect', acceptance: ['R1'],
    owner: f.dev.address, reviewer: f.qa.address, next_action: 'Work', resources: ['owned'] });
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 }); const run_id = task.current_run_id;
  task = f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id, operation_ref: 'original-effect', outcome: 'unknown', evidence: 'qa:lost receipt' });
  task = f.call('cancel', { task_id: 'task', expected_revision: task.revision, source: 'qa:cancel' }, f.pm);
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id, reason: 'unknown', source: 'qa:timeout' });
  const verify = { task_id: 'task', expected_revision: task.revision, run_id, operation_ref: 'original-effect', outcome: 'confirmed', evidence: 'qa:verified original receipt' };
  assert.throws(() => f.call('operation', verify, f.qa), /role/);
  assert.throws(() => f.call('operation', { ...verify, operation_ref: 'other-effect' }), /operation_unknown/);
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id, reason: 'natural', ...terminalEvidence(f, task) });
  assert.equal(task.runs[0].cancel_request.settled, true); assert.equal(task.runs[0].last_operation.outcome, 'unknown');
  assert.equal(f.s.get('reservation', 'project:task').active, true);
  task = f.call('operation', { ...verify, expected_revision: task.revision });
  assert.equal(task.state, 'cancelled'); assert.equal(task.runs[0].last_operation.outcome, 'confirmed');
  assert.equal(f.s.get('reservation', 'project:task').active, false); assert.equal(f.s.all('delivery').length, 0);
});
