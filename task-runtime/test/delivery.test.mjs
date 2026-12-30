import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './tasks.test.mjs';
import { dispatch, dispatcherLock } from '../runner.mjs';
import { CoreHost } from '../hosts.mjs';

function delivered(t) {
  const f = fixture(t); f.create();
  f.call('enable', { expected_revision: 1, source: 'user:enable' }, f.pm);
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('deliver', { task_id: 'task', expected_revision: 2, run_id: task.current_run_id, version: 'v1', artifact: 'build:v1', check: 'check:v1', remaining: [] });
  return { ...f, task, delivery: f.s.all('delivery')[0] };
}
const host = state => ({ inspect: async () => ({ valid: true, state, source: 'isolated-host-boundary' }), send: async () => ({ turn: 1, started: false }) });

test('TC5 result and outbox commit together; claim creates unique run and fulfillment', async t => {
  const f = delivered(t);
  await dispatch(f.s, host('idle'), 'project');
  assert.equal(f.s.get('delivery', f.delivery.delivery_id).state, 'host_accepted');
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: f.task.revision }, f.qa), { code: 'delivery_required' });
  const request = { task_id: 'task', expected_revision: f.task.revision, delivery_id: f.delivery.delivery_id, operation_id: 'claim-delivery' };
  const claimed = f.call('claim', request, f.qa);
  assert.deepEqual(f.call('claim', request, f.qa), claimed);
  assert.equal(f.s.get('delivery', f.delivery.delivery_id).run_id, claimed.current_run_id);
  f.call('review', { task_id: 'task', expected_revision: claimed.revision, run_id: claimed.current_run_id, version: 'v1', result: 'pass', covered: ['R1', 'R2'], evidence: 'qa:v1' }, f.qa);
  assert.equal(f.s.get('delivery', f.delivery.delivery_id).state, 'fulfilled');
});

test('an accepted review follows the same receipt through coverage or restrictions, never a second run', async t => {
  for (const change of ['coverage','constraint','deny']) {
    const f = delivered(t), { delivery_id, task_id } = f.delivery;
    await dispatch(f.s, host('idle'), 'project');
    const fields = { task_id, expected_revision: f.task.revision, source: 'fixture:update' };
    const task = change === 'coverage' ? f.call('coverage', { ...fields, coverage: 'complete' }, f.pm)
      : f.call('constraint', { ...fields, text: 'scope changed', denied_actions: [change === 'deny' ? 'review' : 'automatic'] }, f.pm);
    const claim = extra => f.call('claim', { task_id, expected_revision: task.revision, ...extra }, f.qa);
    assert.throws(() => claim(), { code: change === 'deny' ? 'restricted' : 'delivery_required' });
    if (change === 'deny') {
      assert.throws(() => claim({ delivery_id }), /restricted/);
      assert.equal(f.s.get('delivery', delivery_id).state, 'host_accepted');
      continue;
    }
    const active = claim({ delivery_id });
    assert.equal(active.runs.at(-1).delivery_id, delivery_id);
    f.call('review', { task_id, expected_revision: active.revision, run_id: active.current_run_id, version: 'v1', result: 'pass',
      covered: task.acceptance, evidence: 'qa:rechecked' }, f.qa);
    assert.equal(f.s.get('delivery', delivery_id).state, 'fulfilled');
    assert.equal(f.s.all('delivery').length, 1);
  }
});

test('owner repair notification expires coverage without invalidating its delivery; real constraints still fence it', t => {
  for (const correction of [false, true]) {
    const f = delivered(t);
    const review = f.call('claim', { task_id: 'task', expected_revision: f.task.revision, delivery_id: f.delivery.delivery_id }, f.qa);
    f.call('review', { task_id: 'task', expected_revision: review.revision, run_id: review.current_run_id, version: 'v1', result: 'fail', covered: [], evidence: 'qa:repair', next_action: 'Repair artifact' }, f.qa);
    const repair = f.s.all('delivery').find(d => d.action === 'repair');
    f.call('native', { kind: 'session_start', native_pid: 123, source: 'native:start' });
    for (const kind of ['input', 'prompt']) f.call('native', { kind, native_pid: 123, source: `native:${kind}`, text: 'Receive the repair handoff' });
    const task = f.s.get('task', 'task');
    assert.equal(task.input_coverage, 'unknown');
    assert.equal(task.revision, repair.revision);
    assert.deepEqual(f.s.get('delivery', repair.delivery_id), repair);
    if (correction) {
      const updated = f.call('constraint', { task_id: 'task', expected_revision: task.revision, text: 'New restriction', source: 'qa:constraint' }, f.pm);
      assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: updated.revision, delivery_id: repair.delivery_id }), /stale_delivery/);
      assert.equal(f.s.get('task', 'task').runs.some(r => r.state === 'running'), false);
    } else {
      const claimed = f.call('claim', { task_id: 'task', expected_revision: repair.revision, delivery_id: repair.delivery_id });
      assert.equal(claimed.input_coverage, 'unknown');
      assert.equal(claimed.runs.filter(r => r.state === 'running').length, 1);
      assert.equal(f.s.get('delivery', repair.delivery_id).run_id, claimed.current_run_id);
    }
  }
});

test('discussion and mentions stay readable without wake, claim or conversion to a new dispatch', async t => {
  const f = delivered(t);
  const project = f.s.get('project', 'project');
  const notes = ['review', 'mention'].map(action => f.s.queue(f.task, project, { actor: f.dev, operation_id: `note-${action}` },
    f.qa.address, action, action === 'review' ? 'ordinary' : 'necessary'));
  const sent = [];
  const transport = { ...host('idle'), send: async d => { sent.push(d.delivery_id); return { turn: 1 }; } };
  await dispatch(f.s, transport, 'project');
  await dispatch(f.s, transport, 'project');
  assert.deepEqual(sent, [f.delivery.delivery_id]);
  for (const note of notes) {
    assert.deepEqual(f.s.get('delivery', note.delivery_id), note);
    assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: f.task.revision, delivery_id: note.delivery_id }, f.qa), /delivery_scope/);
    assert.throws(() => f.call('redeliver', { task_id: 'task', expected_revision: f.task.revision, delivery_id: note.delivery_id, evidence: 'note' }, f.pm), /delivery_scope/);
  }
});

test('review goes only to QA and failed version only back to the author, never the parent', async t => {
  const f = delivered(t), sent = [];
  const transport = { ...host('idle'), send: async d => { sent.push([d.action, d.recipient.address, d.version]); return { turn: 1 }; } };
  await dispatch(f.s, transport, 'project');
  const review = f.call('claim', { task_id: 'task', expected_revision: f.task.revision, delivery_id: f.delivery.delivery_id }, f.qa);
  f.call('review', { task_id: 'task', expected_revision: review.revision, run_id: review.current_run_id,
    version: 'v1', result: 'fail', covered: [], evidence: 'qa:repair', next_action: 'Repair artifact' }, f.qa);
  await dispatch(f.s, transport, 'project'); await dispatch(f.s, transport, 'project');
  assert.deepEqual(sent, [['review', f.qa.address, 'v1'], ['repair', f.dev.address, 'v1']]);
  assert.equal(f.s.get('task', 'task').state, 'ready');
});

test('a managed-only recipient never receives a Core fallback, even when the pipe is unavailable', async t => {
  const f = delivered(t);
  let sends = 0;
  const transport = { inspect: async () => ({ valid: true, state: 'idle', transport: 'rpc' }),
    send: async () => { sends++; return { turn: 1 }; } };
  await dispatch(f.s, transport, 'project');
  assert.equal(sends, 0);
  const row = f.s.get('delivery', f.delivery.delivery_id);
  assert.equal(row.state, 'held'); assert.equal(row.attempt, 0);
});

test('QA handoff consumed during inspection does not wake the reviewer or replace the original run', async t => {
  const f = delivered(t);
  let claimed, sends = 0;
  await dispatch(f.s, { inspect: async () => {
    claimed = f.call('claim', { task_id: 'task', expected_revision: f.task.revision, delivery_id: f.delivery.delivery_id }, f.qa);
    return { valid: true, state: 'idle' };
  }, send: async () => { sends++; return { turn: 1 }; } }, 'project');
  assert.equal(sends, 0);
  assert.equal(f.s.get('delivery', f.delivery.delivery_id).run_id, claimed.current_run_id);
});

test('after a busy period the provider and original waiter receive only their own handoff', async t => {
  const f = fixture(t); f.create(); f.call('enable', { expected_revision: 1, source: 'user:enable' }, f.pm);
  const waiting = f.call('wait', { task_id: 'task', expected_revision: 1, dependency_id: 'input', provider: f.pm.address,
    version: 'v1', condition: 'ready', request: 'supply input' });
  const sent = [];
  const transport = { ...host('idle'), send: async d => { sent.push([d.action, d.recipient.address]); return { turn: 1 }; } };
  await dispatch(f.s, { ...transport, inspect: host('working').inspect }, 'project');
  assert.deepEqual(sent, []);
  await dispatch(f.s, transport, 'project');
  f.call('satisfy', { task_id: 'task', expected_revision: waiting.revision, dependency_id: 'input', version: 'v1',
    evidence: 'input:v1', next_action: 'resume' }, f.pm);
  await dispatch(f.s, transport, 'project'); await dispatch(f.s, transport, 'project');
  assert.deepEqual(sent, [['dependency', f.pm.address], ['dependency_resolved', f.dev.address]]);
});

test('an unknown review must use its original receipt; a dispatch in flight cannot be claimed as new work', t => {
  const f = delivered(t);
  const request = { task_id: 'task', expected_revision: f.task.revision };
  f.s.dispatchUpdate(f.delivery.delivery_id, 'dispatching');
  assert.throws(() => f.call('claim', request, f.qa), { code: 'delivery_unknown' });
  f.s.dispatchUpdate(f.delivery.delivery_id, 'unknown', { reason: 'response lost' });
  assert.throws(() => f.call('claim', request, f.qa), { code: 'delivery_unknown' });
  const claimed = f.call('claim', { ...request, delivery_id: f.delivery.delivery_id }, f.qa);
  assert.equal(claimed.runs.at(-1).delivery_id, f.delivery.delivery_id);
  assert.equal(f.s.get('delivery', f.delivery.delivery_id).attempt, 1);
});

test('a held or confirmed-unsent parent result retains the reviewed version and cannot be signed twice', async t => {
  for (const failure of ['held','unknown','late','not_sent','late_not_sent','uncertain','mismatch','contradictory','started','late_started','unrecognized']) {
    const f = fixture(t), task_id = 'final';
    f.call('enable', { expected_revision: 1, source: 'user:enable' }, f.pm);
    f.call('native', { kind: 'session_start', native_pid: 45, source: 'fixture:parent' }, f.pm);
    f.call('create', { task_id, expected_revision: 0, goal: 'ship', source: 'fixture', owner: f.dev.address,
      reviewer: f.qa.address, acceptance: ['R'], next_action: 'build', notify_parent_result: true }, f.pm);
    const work = f.call('claim', { task_id, expected_revision: 1 });
    const submitted = f.call('deliver', { task_id, expected_revision: work.revision, run_id: work.current_run_id,
      version: 'v1', artifact: 'build:v1', check: 'ok', remaining: [] });
    const qa = f.call('claim', { task_id, expected_revision: submitted.revision, delivery_id: f.s.all('delivery')[0].delivery_id }, f.qa);
    const done = f.call('review', { task_id, expected_revision: qa.revision, run_id: qa.current_run_id, version: 'v1',
      result: 'pass', covered: ['R'], evidence: 'qa:v1' }, f.qa);
    const old = f.s.all('delivery').find(d => d.action === 'parent_result');
    const adapter = new CoreHost(f.s);
    let attempts = 0;
    adapter.inspect = host(failure === 'held' ? 'blocked' : 'idle').inspect;
    adapter.command = async args => {
      assert.equal(args[0], 'send'); attempts++;
      if (failure === 'unknown' || failure === 'late') throw Error('receipt lost');
      if (failure.startsWith('late_')) f.s.dispatchUpdate(old.delivery_id, 'unknown', { reason: 'original call pending' });
      return { delivery_id: failure === 'mismatch' ? 'other' : old.delivery_id, outcome: 'not_sent', source: 'transport:1',
        ...(failure === 'contradictory' ? { turn: 5 } : {}), ...(failure === 'unrecognized' ? { accepted: true } : {}),
        started: failure === 'started' || failure === 'late_started' };
    };
    if (failure === 'uncertain') {
      f.s.dispatchUpdate(old.delivery_id, 'dispatching');
      f.s.dispatchUpdate(old.delivery_id, 'failed', { reason: 'uncertain' });
    } else await dispatch(f.s, adapter, 'project');
    const expected = failure === 'held' ? 'held' : ['not_sent','late_not_sent'].includes(failure) ? 'failed' : 'unknown';
    assert.equal(f.s.get('delivery', old.delivery_id).state, expected, failure);
    const retry = { task_id, expected_revision: done.revision, delivery_id: old.delivery_id, evidence: 'transport:unsent', outcome: 'not_sent' };
    const confirm = { ...retry, native_pid: 45, native_session_id: f.pm.session_id, source: 'fixture:consumed', review_event_id: old.event_id, version: 'v1' };
    assert.throws(() => f.call('redeliver', retry, f.dev), /role/);
    if (expected === 'unknown') {
      assert.throws(() => f.call('redeliver', retry, f.pm), /terminal/);
      await dispatch(f.s, adapter, 'project');
      assert.equal(attempts, failure === 'uncertain' ? 0 : 1);
      assert.throws(() => f.s.dispatchUpdate(old.delivery_id, 'failed', { delivery_id: 'other', outcome: 'not_sent', source: 'receipt' }), /delivery_state/);
      if (failure === 'late') {
        f.s.dispatchUpdate(old.delivery_id, 'host_accepted', { delivery_id: old.delivery_id, turn: 4 });
        assert.equal(f.call('result-confirm', confirm, f.pm).state, 'fulfilled');
        assert.equal(f.s.all('delivery').filter(d => d.action === 'parent_result').length, 1);
        continue;
      }
      f.s.dispatchUpdate(old.delivery_id, 'failed', { delivery_id: old.delivery_id, outcome: 'not_sent', source: 'receipt:1' });
    }
    assert.deepEqual(f.call('redeliver', retry, f.pm), done);
    assert.throws(() => f.call('redeliver', retry, f.pm), /delivery_state/);
    const next = f.s.get('delivery', f.s.get('delivery', old.delivery_id).replaced_by);
    assert.equal(next.event_id, old.event_id); assert.equal(next.revision, done.revision);
    const sends = [];
    const transport = { ...host('idle'), send: async d => ({ turn: sends.push(d.delivery_id) }) };
    await dispatch(f.s, transport, 'project'); await dispatch(f.s, transport, 'project');
    assert.deepEqual(sends, [next.delivery_id]);
    assert.throws(() => f.call('result-confirm', confirm, f.pm), /result_delivery/);
    assert.equal(f.call('result-confirm', { ...confirm, delivery_id: next.delivery_id }, f.pm).state, 'fulfilled');
  }
});

test('TC6 crash during send becomes unknown and never resends; OS lock excludes second runner', async t => {
  const f = delivered(t);
  f.s.dispatchUpdate(f.delivery.delivery_id, 'dispatching');
  let sends = 0;
  const adapter = { ...host('idle'), send: async () => { sends++; throw Error('transport'); } };
  await dispatch(f.s, adapter, 'project'); await dispatch(f.s, adapter, 'project');
  assert.equal(sends, 0); assert.equal(f.s.get('delivery', f.delivery.delivery_id).state, 'unknown');
  const unlock = await dispatcherLock(f.path);
  await assert.rejects(dispatcherLock(f.path), /dispatcher_lock/);
  await unlock();
  const again = await dispatcherLock(f.path); await again();
});

test('TC7 paused or disabled old epoch delivery is superseded before host contact and never retried', async t => {
  for (const control of ['pause', 'disable']) {
    const f = fixture(t); f.create();
    f.call('enable', { expected_revision: 1, source: 'user:enable' }, f.pm);
    const task = f.call('wait', { task_id: 'task', expected_revision: 1, dependency_id: 'scope', provider: f.pm.address,
      condition: 'grant scope', version: 'v1', request: 'Provide scope decision' });
    f.call(control, { expected_revision: 2, source: `user:${control}` }, f.pm);
    assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision, control_epoch: 1 }, f.qa), /epoch_conflict/);
    const before = f.s.all('delivery');
    const result = await dispatch(f.s, { inspect: async () => assert.fail('stale delivery reached host inspection') }, 'project');
    assert.equal(result.length, 0);
    assert.equal(f.s.all('delivery')[0].state, 'superseded');
    assert.equal(f.s.all('delivery')[0].attempt, 0);
    assert.deepEqual(f.s.all('delivery').map(d => ({ id: d.delivery_id, state: d.state, attempt: d.attempt })),
      before.map(d => ({ id: d.delivery_id, state: 'superseded', attempt: 0 })));
    assert.equal((await dispatch(f.s, { inspect: async () => assert.fail('superseded delivery retried') }, 'project')).length, 0);
  }
});

test('runner dispatches through a symlink and importing it leaves the outbox untouched', t => {
  const f = delivered(t);
  f.s.dispatchUpdate(f.delivery.delivery_id, 'dispatching');
  const runner = new URL('../runner.mjs', import.meta.url);
  const entry = join(dirname(f.path), 'runner.mjs');
  symlinkSync(runner, entry);
  const options = { encoding: 'utf8', timeout: 5000 };

  const imported = spawnSync(process.execPath, ['--input-type=module', '--eval',
    `import { dispatch } from ${JSON.stringify(runner.href)};`, '--',
    realpathSync(fileURLToPath(runner)), f.path, 'project'], options);
  assert.equal(imported.status, 0, imported.error?.message ?? imported.stderr);
  assert.equal(imported.stdout, '');
  assert.equal(f.s.get('delivery', f.delivery.delivery_id).state, 'dispatching');

  const direct = spawnSync(process.execPath, [entry, f.path, 'project'], options);
  assert.equal(direct.status, 0, direct.error?.message ?? direct.stderr);
  const [result] = JSON.parse(direct.stdout);
  assert.equal(result.delivery_id, f.delivery.delivery_id);
  assert.equal(result.state, 'unknown');
  assert.equal(result.attempt, 1);
  assert.equal(f.s.get('delivery', f.delivery.delivery_id).state, 'unknown');
});

test('TC7 pause and revision changes fence stale delivery and receiving claims', async t => {
  const f = delivered(t);
  f.call('constraint', { task_id: 'task', expected_revision: f.task.revision, text: 'defer testing', source: 'user:3' }, f.pm);
  await dispatch(f.s, host('idle'), 'project');
  assert.equal(f.s.get('delivery', f.delivery.delivery_id).state, 'superseded');
  f.call('pause', { expected_revision: 2, source: 'user:pause' }, f.pm);
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: 4, delivery_id: f.delivery.delivery_id }, f.qa), /paused/);
});

test('TC8 host boundary does not send to done/working/blocked or uncertain identity', async t => {
  for (const state of ['done', 'working', 'blocked', 'unknown']) {
    const f = delivered(t); let sends = 0;
    await dispatch(f.s, { ...host(state), send: async () => { sends++; } }, 'project');
    assert.equal(sends, 0);
  }
});

test('CAP-01 independently evidenced done delivery uses default non-force send exactly once', async t => {
  const f = delivered(t);
  f.call('capability', { expected_revision: 2, harness: 'omp', host_version: 'isolated', source: 'isolated:done-send', facts: { done_send: { status: 'confirmed', evidence: 'isolated:host-contract', core_version: 'isolated-core' } } }, f.qa);
  const adapter = new CoreHost(f.s), calls = [];
  adapter.inspect = async () => ({ valid: true, state: 'done', source: { version: 'isolated-core' } });
  adapter.command = async args => { calls.push(args); return { turn: 1, started: true }; };
  await dispatch(f.s, adapter, 'project');
  await dispatch(f.s, adapter, 'project');
  assert.equal(calls.length, 1); assert.equal(calls[0][0], 'send'); assert.equal(calls[0][1], f.qa.address);
  assert.equal(calls[0].includes('--force'), false); assert.equal(calls[0].includes('--if'), false);
  assert.equal(f.s.get('delivery', f.delivery.delivery_id).state, 'host_accepted');
});

test('CAP-01 done recheck holds changed identity, busy state, pause and task revision without sending', async t => {
  for (const change of ['identity', 'working', 'blocked', 'pause', 'revision']) {
    const f = delivered(t);
    f.call('capability', { expected_revision: 2, harness: 'omp', host_version: 'isolated', source: 'isolated:done-send', facts: { done_send: { status: 'confirmed', evidence: 'isolated:host-contract', core_version: 'isolated-core' } } }, f.qa);
    const adapter = new CoreHost(f.s); let inspections = 0, sends = 0;
    adapter.inspect = async () => {
      if (++inspections === 2) {
        if (change === 'pause') f.call('pause', { expected_revision: 3, source: 'user:pause' }, f.pm);
        if (change === 'revision') f.call('constraint', { task_id: 'task', expected_revision: f.task.revision, text: 'defer review', source: 'user:constraint' }, f.pm);
        if (change === 'identity') return { valid: false, state: 'done', source: { version: 'isolated-core' } };
        if (['working', 'blocked'].includes(change)) return { valid: true, state: change, source: { version: 'isolated-core' } };
      }
      return { valid: true, state: 'done', source: { version: 'isolated-core' } };
    };
    adapter.command = async () => { sends++; return { turn: 1 }; };
    await dispatch(f.s, adapter, 'project');
    assert.equal(sends, 0, change); assert.equal(f.s.get('delivery', f.delivery.delivery_id).state, 'held', change);
  }
});

test('CAP-01 Core version mismatch stays queued and uncertain done send is never retried', async t => {
  const f = delivered(t);
  f.call('capability', { expected_revision: 2, harness: 'omp', host_version: 'isolated', source: 'isolated:done-send', facts: { done_send: { status: 'confirmed', evidence: 'isolated:host-contract', core_version: 'isolated-core' } } }, f.qa);
  const adapter = new CoreHost(f.s); let version = 'other-core', sends = 0;
  adapter.inspect = async () => ({ valid: true, state: 'done', source: { version } });
  adapter.command = async () => { sends++; throw Error('send response missing'); };
  await dispatch(f.s, adapter, 'project');
  assert.equal(sends, 0); assert.equal(f.s.get('delivery', f.delivery.delivery_id).state, 'queued');
  version = 'isolated-core';
  await dispatch(f.s, adapter, 'project'); await dispatch(f.s, adapter, 'project');
  assert.equal(sends, 1); assert.equal(f.s.get('delivery', f.delivery.delivery_id).state, 'unknown');
});
