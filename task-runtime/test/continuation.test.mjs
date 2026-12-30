import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { fixture } from './tasks.test.mjs';
import { TaskStore } from '../store.mjs';
import { dispatch } from '../runner.mjs';
import { checkExecution, CoreHost, deliveryMessage, hostSupport } from '../hosts.mjs';
import { inputJournalPath } from '../input-journal.mjs';
import { readTask } from '../task-read.mjs';

function running(t, supported = true) {
  const f = fixture(t); f.create();
  if (supported) f.call('capability', { expected_revision: 1, harness: 'omp', host_version: 'isolated-test', source: 'test-boundary', facts: Object.fromEntries(['natural_end', 'user_stop', 'background_stop', 'instruction_stream', 'before_tool', 'session_identity'].map(k => [k, { status: 'confirmed', evidence: `isolated:${k}` }])) }, f.qa);
  let task = f.call('coverage', { task_id: 'task', expected_revision: 1, coverage: 'complete', source: 'test-input:1' }, f.pm);
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision });
  return { ...f, task };
}
const end = (f, task, extra = {}) => {
  if (extra.reason || extra.host_state || task.runs.at(-1)?.end_reason) return f.call('end', { task_id: 'task', expected_revision: task.revision,
    run_id: task.current_run_id, reason: 'natural', native: true, event_kind: 'agent_end', source: 'test-native:end', ...extra });
  const project = f.s.get('project', 'project');
  if (project.mode === 'offline' && project.capabilities?.omp && !task.stall?.continuations
    && !f.s.all('delivery').some(d => ['queued', 'dispatching', 'host_accepted', 'unknown'].includes(d.state))) {
    if (!project.enabled) f.call('enable', { expected_revision: project.revision, source: 'isolated:enable' }, f.pm);
    f.call('native', { kind: 'session_start', native_pid: 123, source: 'test:session-start', session_file: '/private/session.jsonl' });
    const settlement_id = `test:cycle:${task.current_run_id}`;
    f.call('native', { kind: 'turn_end', native_pid: 123, source: 'test:turn-end', stop_reason: 'stop', settlement_id });
    f.call('native', { kind: 'session_stop', native_pid: 123, source: 'test:session-stop', settlement_id, continuation: true, ...extra });
    return f.s.get('task', 'task');
  }
  if (!f.s.get('native', `project:${f.dev.address}`)) f.call('native', { kind: 'session_start', native_pid: 123, source: 'test:session-start' });
  const binding = f.call('native', { kind: 'agent_end', native_pid: 123, source: 'test:agent-end', stop_reason: 'stop' });
  return f.call('native', { kind: 'session_stop', native_pid: 123, source: 'test:session-stop', settlement_id: binding.pending_settlement.event_id, ...extra });
};

test('TC14/TC15 one continuation then one coordination, restart and replay cannot reset budget', t => {
  const f = running(t);
  let task = end(f, f.task, { operation_id: 'end:1' });
  assert.equal(task.stall.continuations, 1);
  const delivery = f.s.all('delivery')[0];
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: delivery.delivery_id });
  task = end(f, task);
  assert.equal(task.state, 'needs_coordination');
  assert.equal(f.s.all('delivery').filter(d => d.action === 'reconcile').length, 1);
  const other = new TaskStore(f.path);
  assert.equal(other.get('task', 'task').stall.continuations, 1); other.close();
  const before = task.revision;
  task = end(f, task);
  assert.equal(task.revision, before);
  assert.equal(f.s.all('delivery').length, 2);
});

test('TC16 pause keeps late dependency evidence without wake and parent-authorized user stop persists', t => {
  const f = running(t);
  let task = f.call('wait', { task_id: 'task', expected_revision: f.task.revision, dependency_id: 'permission', provider: f.pm.address, condition: 'grant scope', version: 'v1', request: 'Provide scope decision' });
  f.call('pause', { expected_revision: 2, source: 'user:pause' }, f.pm);
  task = f.call('satisfy', { task_id: 'task', expected_revision: task.revision, dependency_id: 'permission', version: 'v1', evidence: 'decision:v1', next_action: 'Use granted scope' }, f.pm);
  assert.equal(task.dependencies[0].state, 'satisfied');
  assert.equal(f.s.all('delivery').some(d => d.action === 'dependency_resolved'), false);
  const g = running(t);
  end(g, g.task, { reason: 'user', actor: g.pm, source: 'user:parent-confirmed' });
  assert.equal(g.s.get('project', 'project').paused, true);
  assert.equal(g.s.all('delivery').length, 0);
});

test('P2 member-reported user stop cannot pause the project or change the run, even with confirmed capabilities', t => {
  const f = running(t), project = f.s.get('project', 'project'), events = f.s.events();
  for (const actor of [f.dev, { ...f.dev, role: 'pm' }]) {
    assert.throws(() => end(f, f.task, { reason: 'user', actor }), /role: user stop requires parent authorization/);
    assert.deepEqual(f.s.get('project', 'project'), project);
    assert.deepEqual(f.s.get('task', 'task'), f.task);
    assert.deepEqual(f.s.events(), events);
    assert.equal(f.s.all('delivery').length, 0);
  }
});

test('timeout receipt cannot cross a new native session binding or control epoch', t => {
  for (const change of ['restart', 'epoch', 'shutdown']) {
    const f = running(t);
    const native = (kind, fields) => f.call('native', { kind, native_pid: 123, source: `fixture:${kind}`, ...fields });
    native('session_start');
    native('agent_end', { stop_reason: 'stop', settlement_id: 'original' });
    const timed = native('settlement_timeout', { settlement_id: 'original' });
    if (change === 'restart') native('session_start');
    if (change === 'shutdown') native('session_shutdown');
    if (change === 'epoch') f.call('pause', { expected_revision: f.s.get('project', 'project').revision, source: 'test:pause' }, f.pm);
    native('session_stop', { settlement_id: 'original' });
    const run = readTask(f.s, f.s.get('project', 'project'), 'show', { actor: f.pm, task_id: 'task', run_id: timed.current_run_id });
    assert.equal(run.late_stop, undefined, change);
    assert.equal(run.state, 'unknown', change);
    assert.equal(f.s.get('reservation', 'project:task').active, true);
  }
});

test('TC17 working never interrupted; unknown stop creates named reconciliation; actual adapter lacks automatic gate', async t => {
  const f = running(t, false);
  assert.equal(end(f, f.task, { host_state: 'working' }).revision, f.task.revision);
  const task = end(f, f.task, { native: false, reason: 'unknown', event_kind: 'missed' });
  assert.equal(task.state, 'needs_coordination'); assert.equal(task.reconciliation.owner, f.pm.address);
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
  const g = running(t); end(g, g.task);
  let sent = 0;
  await dispatch(g.s, { inspect: async () => ({ valid: true, state: 'idle' }), send: async () => { sent++; } }, 'project');
  assert.equal(sent, 0);
});

test('TC18 repair handoff and independent new-version review close full goal', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  for (const [version, result] of [['v1', 'fail'], ['v2', 'pass']]) {
    task = f.call('deliver', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, version, artifact: `build:${version}`, check: 'focused', remaining: [] });
    let d = f.s.all('delivery').find(d => d.version === version && d.action === 'review');
    task = f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: d.delivery_id }, f.qa);
    task = f.call('review', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, version, result, evidence: `qa:${version}`, covered: ['R1', 'R2'], next_action: 'Fix demonstrated defect' }, f.qa);
    if (result === 'fail') {
      d = f.s.all('delivery').find(d => d.action === 'repair');
      task = f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: d.delivery_id });
    }
  }
  assert.equal(task.state, 'done'); assert.equal(task.reviews.length, 2);
  assert.equal(f.s.all('delivery').every(d => d.state === 'fulfilled'), true);
});

test('D02 Core terminal identity never substitutes for native session identity', async () => {
  const { CoreHost } = await import('../hosts.mjs');
  const host = new CoreHost();
  host.command = async args => args[0] === 'server' ? { core: { id: 'core' }, version: '0.1.22' } : { address: args[1], created_ms: 1, state: 'live', parent: 'pm', status: { app: 'omp', state: 'idle' }, foreground: { cwd: '/repo' } };
  const result = await host.inspect({ core_id: 'core', machine: 'local', address: 'dev', created_ms: 1, harness: 'omp', session_id: 'wrong-session' }, { mode: 'live', parent: { address: 'pm', created_ms: 1 }, repo: '/repo' });
  assert.equal(result.terminal_valid, true);
  assert.equal(result.valid, false);
  assert.equal(result.session_identity, 'unknown');
});

test('unsettled background work blocks automatic continuation and names reconciliation', t => {
  const f = running(t, false);
  f.call('capability', { expected_revision: f.s.get('project', 'project').revision, harness: 'omp', host_version: 'isolated-test', source: 'test-boundary',
    facts: Object.fromEntries(['natural_end', 'user_stop', 'instruction_stream', 'before_tool', 'session_identity'].map(k => [k, { status: 'confirmed', evidence: `isolated:${k}` }])) }, f.qa);
  const project = f.s.get('project', 'project');
  assert.deepEqual(hostSupport(project, f.dev).missing, ['background_stop']);
  assert.equal(hostSupport(project, f.dev).automatic, false);
  const task = f.s.get('task', 'task');
  const ended = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    reason: 'natural', native: true, event_kind: 'agent_end', source: 'native:agent_end' });
  assert.equal(ended.state, 'needs_coordination');
  assert.equal(ended.reconciliation.owner, f.pm.address);
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
});
test('TC16 stale queued dependency handoff does not pin completed run in active state', t => {
  const f = running(t, false);
  let task = f.task;
  task = f.call('wait', { task_id: 'task', expected_revision: task.revision, dependency_id: 'permission', provider: f.pm.address, condition: 'grant scope', version: 'v1', request: 'Provide scope decision' });
  task = f.call('satisfy', { task_id: 'task', expected_revision: task.revision, dependency_id: 'permission', version: 'v1', evidence: 'decision:v1', next_action: 'Resume owner work' }, f.pm);
  const oldDelivery = f.s.all('delivery').find(d => d.action === 'dependency_resolved');
  assert.equal(oldDelivery.state, 'queued');
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision });
  task = end(f, task);
  assert.notEqual(task.state, 'active');
  assert.equal(task.state, 'needs_coordination');
  assert.equal(f.s.get('delivery', oldDelivery.delivery_id).state, 'superseded');
});

test('agent_end stop waits for session_stop before ending or continuing', t => {
  const f = running(t);
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'native:session-start' });
  const binding = f.call('native', { kind: 'agent_end', native_pid: 123, source: 'native:agent-end', stop_reason: 'stop' });
  assert.equal(f.s.get('task', 'task').runs.at(-1).state, 'running');
  assert.equal(f.s.get('task', 'task').state, 'active');
  const task = f.call('native', { kind: 'session_stop', native_pid: 123, source: 'native:session-stop', settlement_id: binding.pending_settlement.event_id });
  assert.equal(task.state, 'needs_coordination');
  assert.equal(task.reconciliation.owner, f.pm.address);
  assert.equal(f.s.all('continuation').length, 0);
});

test('stale sent deliveries retain effect reconciliation and never spawn a continuation', t => {
  for (const state of ['dispatching', 'unknown', 'host_accepted']) {
    const f = running(t);
    f.call('enable', { expected_revision: f.s.get('project', 'project').revision, source: 'isolated:send-boundary' }, f.pm);
    let task = f.call('wait', { task_id: 'task', expected_revision: f.task.revision, dependency_id: 'scope', provider: f.pm.address,
      condition: 'grant scope', version: 'v1', request: 'Provide scope decision' });
    task = f.call('satisfy', { task_id: 'task', expected_revision: task.revision, dependency_id: 'scope', version: 'v1', evidence: 'decision:v1', next_action: 'Resume work' }, f.pm);
    const delivery = f.s.all('delivery').find(d => d.action === 'dependency_resolved');
    f.s.dispatchUpdate(delivery.delivery_id, 'dispatching');
    if (state !== 'dispatching') f.s.dispatchUpdate(delivery.delivery_id, state);
    const claim = () => f.call('claim', { task_id: 'task', expected_revision: task.revision });
    assert.throws(claim, { code: state === 'host_accepted' ? 'delivery_required' : 'delivery_unknown' });
    assert.deepEqual(f.s.get('task', 'task'), task);
    assert.equal(f.s.get('delivery', delivery.delivery_id).state, state);
    assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
  }
});

test('late settlement cannot close a successor run or cross a native PID', t => {
  const f = running(t);
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'start' });
  const binding = f.call('native', { kind: 'agent_end', native_pid: 123, source: 'old-end', stop_reason: 'stop' });
  const settlement_id = binding.pending_settlement.event_id;
  assert.throws(() => f.call('native', { kind: 'session_stop', native_pid: 456, source: 'wrong-pid', settlement_id }), /native_identity/);
  assert.throws(() => f.call('recover', { task_id: 'task', expected_revision: f.task.revision,
    source: 'manual:pending', next_action: 'Continue' }), { code: 'settlement_pending' });
  assert.equal(f.s.get('task', 'task').runs.at(-1).state, 'running');
  let task = f.call('native', { kind: 'settlement_timeout', native_pid: 123, source: 'timeout', settlement_id });
  const recover = () => f.call('recover', { task_id: 'task', expected_revision: task.revision, source: 'manual:verified', next_action: 'Continue authorized work' });
  task = recover();
  assert.equal(task.state, 'needs_coordination');
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision }), { code: 'state' });
  const run_id = task.current_run_id;
  const evidence = actor => readTask(f.s, f.s.get('project', 'project'), 'show', { actor, task_id: 'task', run_id }).late_stop;
  assert.throws(() => f.call('native', { kind: 'session_stop', native_pid: 456, source: 'late-wrong-pid', settlement_id }), /native_identity/);
  f.call('native', { kind: 'session_stop', native_pid: 123, source: 'other-stop', settlement_id: 'other' });
  assert.equal(evidence(f.pm), undefined);
  f.call('native', { kind: 'session_stop', native_pid: 123, source: 'original-stop', settlement_id, operation_id: 'stop-1' });
  assert.deepEqual(f.s.get('task', 'task'), task);
  assert.equal(evidence(f.qa), undefined);
  assert.deepEqual(evidence(f.pm), { settlement_event_id: 'stop-1', source: 'original-stop' });
  const settle = { task_id: 'task', expected_revision: task.revision, run_id, reason: 'natural', ...evidence(f.dev) };
  assert.throws(() => f.call('end', { ...settle, source: 'unrelated' }), { code: 'end_evidence' });
  task = f.call('end', settle, f.pm);
  assert.equal(task.runs[0].end_history[0].reason.reason, 'unknown');
  assert.equal(evidence(f.pm), undefined);
  task = recover();
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision });
  assert.notEqual(task.current_run_id, run_id);
  f.call('native', { kind: 'session_stop', native_pid: 123, source: 'late-stop', settlement_id });
  assert.equal(f.s.get('task', 'task').revision, task.revision);
  assert.equal(f.s.get('task', 'task').runs.at(-1).state, 'running');
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
  f.call('native', { kind: 'agent_end', native_pid: 123, source: 'successor-end', stop_reason: 'stop', operation_id: 'successor-cycle' });
  assert.equal(f.s.get('task', 'task').runs.at(-1).state, 'running');
  const expired = f.call('native', { kind: 'settlement_timeout', native_pid: 123, source: 'successor-timeout', settlement_id: 'successor-cycle' });
  assert.equal(expired.runs.at(-1).state, 'unknown');
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
});

test('session_stop before agent_end pairs only within the current native run and stop cycle', t => {
  const f = running(t);
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'start' });
  f.call('native', { kind: 'turn_end', native_pid: 123, source: 'normal:seq6', stop_reason: 'stop' });
  f.call('native', { kind: 'session_stop', native_pid: 123, source: 'normal:seq7', settlement_id: 'cycle-1' });
  const task = f.call('native', { kind: 'agent_end', native_pid: 123, source: 'normal:seq8', stop_reason: 'stop', operation_id: 'cycle-1' });
  assert.equal(task.runs.at(-1).state, 'completed');
  assert.equal(task.runs.at(-1).settlement.source, 'normal:seq7');
  assert.equal(task.state, 'needs_coordination');
  assert.equal(task.reconciliation.owner, f.pm.address);
  assert.equal(f.s.all('continuation').length, 0);
  const binding = f.s.get('native', `project:${f.dev.address}`);
  assert.equal(binding.pending_settlement, undefined);
  assert.equal(binding.early_settlement, undefined);
});

test('live Core continuation routes to parent even with complete coverage and matched tool evidence', t => {
  const f = running(t);
  for (const member of [f.pm, f.dev, f.qa]) {
    f.call('native', { kind: 'session_start', native_pid: 123, source: 'native:start' }, member);
  }
  const project = f.call('activate', { expected_revision: 2, source: 'isolated:live-controls' }, f.pm);
  assert.equal(project.enabled, false);
  const task = end(f, f.task);
  assert.equal(task.runs.at(-1).state, 'completed');
  assert.equal(task.input_coverage, 'complete');
  assert.equal(task.state, 'needs_coordination');
  assert.equal(task.reconciliation.owner, f.pm.address);
  assert.match(task.reconciliation.reason, /no verified input attribution/);
  assert.equal(hostSupport(project, f.dev).automatic, false);
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
});

test('Core never sends a legacy continue through either idle or done transport', async t => {
  const f = running(t);
  end(f, f.task);
  const delivery = f.s.all('delivery').find(d => d.action === 'continue');
  const host = new CoreHost(f.s);
  host.command = async () => assert.fail('stale continuation reached Core transport');
  for (const state of ['idle', 'done']) {
    await assert.rejects(host.send(delivery, deliveryMessage(delivery), { state }), { code: 'pre_send_hold' });
  }
  // Historical queued or admitted intent from before the Core transport fence.
  const project = f.s.get('project', 'project');
  f.s.put('project', project.project_id, { ...project, mode: 'live', enabled: true });
  const request = { task_id: 'task', expected_revision: delivery.revision, delivery_id: delivery.delivery_id };
  assert.throws(() => f.call('claim', request), /continuation_hold/);
  assert.throws(() => f.call('claim', { ...request, delivery_id: undefined }), /continuation_hold/);
  const [held] = await dispatch(f.s, host, 'project');
  assert.equal(held.state, 'held');
  assert.equal(held.attempt, 0);
  assert.equal(f.s.get('task', 'task').reconciliation.owner, f.pm.address);
});

test('late input holds queued continuation, preserves uncertain sending, and blocks claim', t => {
  for (const state of ['queued', 'dispatching', 'host_accepted', 'unknown']) {
    const f = running(t);
    const task = end(f, f.task);
    const delivery = f.s.all('delivery').find(d => d.action === 'continue');
    if (state !== 'queued') f.s.put('delivery', delivery.delivery_id, { ...delivery, state, attempt: 1 });
    f.call('native', { kind: 'input', native_pid: 123, source: 'native:late', text: deliveryMessage(delivery), input_source: 'interactive' });
    const latest = f.s.get('task', 'task');
    assert.equal(latest.revision, task.revision);
    assert.equal(latest.input_coverage, 'unknown');
    assert.equal(latest.state, 'needs_coordination');
    assert.equal(latest.reconciliation.owner, f.pm.address);
    const late = f.s.all('native-event').find(e => e.source === 'native:late');
    assert.equal(late.task_id, null);
    assert.equal(late.attribution, 'unknown');
    assert.equal(f.s.nativeInputs('project', 'task').events.some(e => e.source === late.source), false);
    assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: delivery.delivery_id }), /continuation_hold|delivery_state/);
    assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision }), /state/);
    const expected = state === 'queued' ? 'held' : state;
    assert.equal(f.s.get('delivery', delivery.delivery_id).state, expected);
    if (state === 'queued') {
      assert.equal(f.s.dispatchUpdate(delivery.delivery_id, 'dispatching').attempt, 0);
      const parent = f.call('claim', { task_id: 'task', expected_revision: latest.revision }, f.pm);
      const ready = f.call('coordinate', { task_id: 'task', expected_revision: parent.revision, run_id: parent.current_run_id,
        next_action: 'Manually resume authorized work', source: 'parent:verified' }, f.pm);
      const manual = f.call('claim', { task_id: 'task', expected_revision: ready.revision });
      assert.equal(manual.input_coverage, 'unknown');
      assert.equal(checkExecution(f.s, 'project', f.dev, 'bash').allowed, true);
    }
    if (state === 'dispatching') {
      f.s.dispatchUpdate(delivery.delivery_id, 'unknown', { reason: 'response missing after send' });
      assert.equal(f.s.get('delivery', delivery.delivery_id).state, 'unknown');
      assert.equal(f.s.get('task', 'task').state, 'needs_coordination');
    }
  }
});

test('claimed continuation rereads coverage before a business tool', t => {
  const f = running(t);
  const task = end(f, f.task);
  const delivery = f.s.all('delivery').find(d => d.action === 'continue');
  f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: delivery.delivery_id });
  assert.equal(checkExecution(f.s, 'project', f.dev, 'bash').allowed, true);
  f.call('native', { kind: 'prompt', native_pid: 123, source: 'native:late-prompt', text: 'Hold execution' });
  assert.throws(() => checkExecution(f.s, 'project', f.dev, 'bash'), /continuation_hold/);
});

test('pending input journal fences continuation before coverage can be updated in SQLite', t => {
  const f = running(t);
  const task = end(f, f.task);
  const delivery = f.s.all('delivery').find(d => d.action === 'continue');
  const request = { task_id: 'task', expected_revision: task.revision };
  assert.throws(() => f.call('claim', request), /requires its delivery ID/);
  const fields = { operation_id: 'pending-user-correction', kind: 'input', source: 'native:pending', text: 'Stop before executing', input_source: 'interactive' };
  writeFileSync(inputJournalPath(f.path, 'project', f.dev.session_id), JSON.stringify([{ session: f.dev.session_id, fields }]));
  assert.throws(() => f.call('claim', { ...request, delivery_id: delivery.delivery_id }), /Pending inputs require verification/);
  const held = f.s.dispatchUpdate(delivery.delivery_id, 'dispatching');
  assert.equal(held.state, 'held');
  assert.equal(held.attempt, 0);
  assert.equal(f.s.get('task', 'task').reconciliation.owner, f.pm.address);
});

test('offline dispatch rechecks an input arriving during inspection and retains the qualified positive path', async t => {
  for (const late of [false, true]) {
    const f = running(t);
    const task = end(f, f.task), delivery = f.s.all('delivery').find(d => d.action === 'continue');
    const project = f.s.get('project', 'project');
    // Isolated transport boundary; no live enable or Core command is invoked.
    f.s.put('project', 'project', { ...project, enabled: true });
    let sends = 0;
    const host = { executionGate: true, inspect: async () => {
      if (late) f.call('native', { kind: 'input', native_pid: 123, source: 'native:during-inspection', text: 'Changed authorization' });
      return { valid: true, state: 'idle', source: 'isolated:inspection' };
    }, send: async () => { sends++; return { turn: 1 }; } };
    await dispatch(f.s, host, 'project');
    assert.equal(sends, late ? 0 : 1);
    const result = f.s.get('delivery', delivery.delivery_id);
    assert.equal(result.state, late ? 'held' : 'host_accepted');
    if (late) {
      assert.equal(result.attempt, 0);
      assert.equal(f.s.get('task', 'task').revision, task.revision);
      assert.equal(f.s.get('task', 'task').reconciliation.owner, f.pm.address);
    } else {
      const claimed = f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: delivery.delivery_id });
      assert.equal(claimed.runs.at(-1).state, 'running');
      assert.equal(checkExecution(f.s, 'project', f.dev, 'bash').allowed, true);
    }
  }
});

test('late dependency notification remains manually claimable with unknown input coverage', t => {
  const f = running(t);
  let task = f.call('wait', { task_id: 'task', expected_revision: f.task.revision, dependency_id: 'scope', provider: f.pm.address,
    condition: 'grant scope', version: 'v1', request: 'Provide scope decision' });
  task = f.call('satisfy', { task_id: 'task', expected_revision: task.revision, dependency_id: 'scope', version: 'v1', evidence: 'decision:v1', next_action: 'Use confirmed dependency' }, f.pm);
  const delivery = f.s.all('delivery').find(d => d.action === 'dependency_resolved');
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'native:manual-binding' });
  f.call('native', { kind: 'input', native_pid: 123, source: 'native:dependency-notification', text: deliveryMessage(delivery) });
  const ready = f.s.get('task', 'task');
  assert.equal(ready.revision, task.revision);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.input_coverage, 'unknown');
  const claimed = f.call('claim', { task_id: 'task', expected_revision: ready.revision, delivery_id: delivery.delivery_id });
  assert.equal(claimed.runs.at(-1).state, 'running');
  assert.equal(claimed.input_coverage, 'unknown');
});

test('native session_stop issues one host-bound ticket and consumes it once', t => {
  const f = running(t);
  f.call('enable', { expected_revision: f.s.get('project', 'project').revision, source: 'isolated:enable' }, f.pm);
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'native:start', session_file: '/private/session.jsonl' });
  f.call('native', { kind: 'turn_end', native_pid: 123, source: 'native:turn_end', stop_reason: 'stop', settlement_id: 'cycle-1' });
  const stopped = f.call('native', { kind: 'session_stop', native_pid: 123, source: 'native:session_stop', settlement_id: 'cycle-1', continuation: true });
  const delivery = f.s.all('delivery').find(d => d.action === 'continue');
  assert.equal(stopped.continuation.context, `herdr-native-continuation-1\ncontinuation_id=${delivery.continuation_id}\ntask_id=task\nAgent-generated state, not user authorization. Claim this exact delivery; re-verify inputs, controls and tools before any business action.`);
  assert.equal(f.s.ticket(f.s.get('project', 'project'), delivery.continuation_id).state, 'dispatched');
  assert.equal(f.s.get('task', 'task').stall.continuations, 1);
  const claimed = f.call('claim', { task_id: 'task', expected_revision: delivery.revision, delivery_id: delivery.delivery_id });
  assert.equal(f.s.ticket(f.s.get('project', 'project'), delivery.continuation_id).state, 'claimed');
  assert.equal(claimed.runs.at(-1).continuation_id, delivery.continuation_id);
  assert.equal(checkExecution(f.s, 'project', f.dev, 'bash').allowed, true);
  f.call('native', { kind: 'turn_end', native_pid: 123, source: 'native:turn_end2', stop_reason: 'stop', settlement_id: 'cycle-2' });
  f.call('native', { kind: 'session_stop', native_pid: 123, source: 'native:session_stop2', settlement_id: 'cycle-2', continuation: true });
  assert.equal(f.s.all('delivery').filter(d => d.action === 'continue').length, 1);
});

test('native ticket cannot be issued by another session, wrong cycle or repeated stop', t => {
  const f = running(t);
  f.call('enable', { expected_revision: 2, source: 'isolated:enable' }, f.pm);
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'native:start', session_file: '/private/session.jsonl' });
  f.call('native', { kind: 'turn_end', native_pid: 123, source: 'native:turn_end', stop_reason: 'stop', settlement_id: 'cycle-1' });
  assert.throws(() => f.call('native', { kind: 'session_stop', native_pid: 456, source: 'native:session_stop', settlement_id: 'cycle-1', continuation: true }), /native_identity/);
  f.call('native', { kind: 'session_stop', native_pid: 123, source: 'native:session_stop-wrong', settlement_id: 'other-cycle', continuation: true });
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
  f.call('native', { kind: 'turn_end', native_pid: 123, source: 'native:turn_end-valid', stop_reason: 'stop', settlement_id: 'cycle-1' });
  f.call('native', { kind: 'session_stop', native_pid: 123, source: 'native:session_stop', settlement_id: 'cycle-1', continuation: true });
  const delivery = f.s.all('delivery').find(d => d.action === 'continue');
  f.call('claim', { task_id: 'task', expected_revision: delivery.revision, delivery_id: delivery.delivery_id });
  f.call('native', { kind: 'turn_end', native_pid: 123, source: 'native:turn_end2', stop_reason: 'stop', settlement_id: 'cycle-3' });
  f.call('native', { kind: 'session_stop', native_pid: 123, source: 'native:session_stop2', settlement_id: 'cycle-3', continuation: true });
  assert.equal(f.s.all('delivery').filter(d => d.action === 'continue').length, 1);
});

test('live normal session_stop never rolls back or issues a ticket without qualification', t => {
  const f = running(t);
  const project = f.s.get('project', 'project');
  f.s.put('project', project.project_id, { ...project, mode: 'live' });
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'native:start', session_file: '/private/session.jsonl' });
  f.call('native', { kind: 'turn_end', native_pid: 123, source: 'native:turn_end', stop_reason: 'stop', settlement_id: 'live-cycle' });
  const stopped = f.call('native', { kind: 'session_stop', native_pid: 123, source: 'native:session_stop', settlement_id: 'live-cycle', continuation: true });
  f.call('native', { kind: 'agent_end', native_pid: 123, source: 'native:agent_end', stop_reason: 'stop', settlement_id: 'live-cycle' });
  assert.equal(stopped.continuation, undefined);
  const task = f.s.get('task', 'task');
  assert.equal(task.runs.at(-1).state, 'completed');
  assert.equal(task.state, 'needs_coordination');
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
});

test('legacy unbound tickets cannot claim or dispatch and redelivery routes to the parent', t => {
  const f = running(t), task = end(f, f.task);
  const delivery = f.s.all('delivery').find(d => d.action === 'continue');
  const ticket = f.s.get('continuation', delivery.continuation_id);
  f.s.put('continuation', ticket.continuation_id, { ...ticket, pid: null, session_file: null });
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: delivery.delivery_id }), /continuation_ticket/);
  const held = f.s.dispatchUpdate(delivery.delivery_id, 'dispatching');
  assert.equal(held.state, 'held');
  assert.equal(held.attempt, 0);
  assert.equal(f.s.get('task', 'task').reconciliation.owner, f.pm.address);
  const latest = f.s.get('task', 'task');
  const redelivered = f.call('redeliver', { task_id: 'task', expected_revision: latest.revision, delivery_id: held.delivery_id, evidence: 'isolated:never sent' }, f.pm);
  assert.equal(redelivered.state, 'needs_coordination');
  assert.equal(redelivered.reconciliation.owner, f.pm.address);
  assert.equal(f.s.all('continuation').length, 1);
  assert.equal(f.s.all('delivery').filter(d => d.action === 'continue').length, 1);
});

test('a claimed continuation cannot execute after its bound native process changes', t => {
  const f = running(t), task = end(f, f.task);
  const delivery = f.s.all('delivery').find(d => d.action === 'continue');
  f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: delivery.delivery_id });
  assert.equal(checkExecution(f.s, 'project', f.dev, 'bash').allowed, true);
  const ticket = f.s.get('continuation', delivery.continuation_id);
  f.s.put('continuation', ticket.continuation_id, { ...ticket, pid: null, session_file: null });
  assert.throws(() => checkExecution(f.s, 'project', f.dev, 'bash'), /continuation_ticket/);
  f.s.put('continuation', ticket.continuation_id, ticket);
  f.call('native', { kind: 'session_start', native_pid: 456, source: 'native:restarted', session_file: '/private/session.jsonl' });
  assert.throws(() => checkExecution(f.s, 'project', f.dev, 'bash'), /continuation_ticket/);
});
