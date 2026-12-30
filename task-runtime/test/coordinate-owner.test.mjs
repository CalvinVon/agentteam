import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { TaskStore } from '../store.mjs';
import { dispatch } from '../runner.mjs';
import { readTask } from '../task-read.mjs';
import { CoreHost } from '../hosts.mjs';

const cliPath = fileURLToPath(new URL('../cli.mjs', import.meta.url));

async function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-coordinate-owner-'))), path = join(dir, 'tasks.sqlite');
  const members = ['pm', 'developer', 'tester'].map((role, n) => ({ role, address: `synthetic-${n}`, created_ms: n + 1,
    core_id: 'synthetic-core', machine: 'local', harness: 'omp', session_id: `synthetic-session-${n}` }));
  const [pm, owner, qa] = members;
  let n = 0, epoch = 0, store;
  const commands = [], sent = [];
  const invoke = (command, fields = {}, actor = owner, success = true) => {
    const input = { project_id: 'p', actor, operation_id: `command:${n++}`, control_epoch: epoch, ...fields };
    const run = spawnSync(process.execPath, [cliPath, command, '--db', path], { input: JSON.stringify(input), encoding: 'utf8' });
    commands.push({ command, input, status: run.status });
    if (!success) { assert.equal(run.status, 1, run.stdout); return JSON.parse(run.stderr); }
    assert.equal(run.status, 0, run.stderr); return JSON.parse(run.stdout);
  };
  const project = invoke('init', { mode: 'offline', repo: dir, team_id: 'synthetic-team', parent: pm, members,
    source: 'synthetic:request' }, pm);
  epoch = invoke('enable', { expected_revision: project.revision, source: 'synthetic:enable' }, pm).control_epoch;
  let task = invoke('create', { task_id: 'task', expected_revision: 0, goal: 'Owner produces a verifiable result after coordination',
    acceptance: ['file'], source: 'synthetic:goal', owner: owner.address, reviewer: qa.address,
    resources: ['result.txt'], next_action: 'Write result.txt' });
  task = invoke('claim', { task_id: 'task', expected_revision: task.revision });
  task = invoke('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    reason: 'failed', source: 'synthetic:known-failure' });
  store = new TaskStore(path);
  const host = { inspect: async member => ({ valid: true, state: 'idle', source: { synthetic: true, address: member.address } }),
    send: async (delivery, message) => { sent.push({ delivery, message }); return { turn: sent.length, synthetic: true }; } };
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  await dispatch(store, host, 'p');
  const coordination = store.all('delivery').find(d => d.action === 'reconcile');
  assert.equal(coordination.state, 'host_accepted');
  task = invoke('claim', { task_id: task.task_id, expected_revision: task.revision, delivery_id: coordination.delivery_id }, pm);
  assert.equal(task.runs.at(-1).purpose, 'coordination');
  const coordinate = fields => invoke('coordinate', { task_id: 'task', expected_revision: task.revision,
    run_id: task.current_run_id, source: 'synthetic:resolved', next_action: 'Owner produces result.txt', ...fields }, pm);
  const snapshot = () => JSON.stringify([store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    store.db.prepare('SELECT * FROM operations ORDER BY id').all(), store.events()]);
  return { get store() { return store; }, path, dir, pm, owner, qa, task, coordination, invoke, coordinate, host, sent, commands, snapshot,
    control(command) { epoch = invoke(command, { expected_revision: store.get('project', 'p').revision, source: `synthetic:${command}` }, pm).control_epoch; return epoch; },
    reopen() { store.close(); store = new TaskStore(path); return store; } };
}

test('coordinate return creates one causal Owner handoff and the Owner delivers a real artifact', async t => {
  const f = await fixture(t);
  assert.equal(f.store.all('delivery').filter(d => d.action === 'coordinate_work').length, 0);
  const fields = { disposition: 'return_to_owner', operation_id: 'coordinate:owner' };
  const ready = f.coordinate(fields);
  const work = f.store.all('delivery').filter(d => d.action === 'coordinate_work');
  assert.equal(work.length, 1);
  const [delivery] = work;
  assert.equal(ready.coordination.delivery_id, delivery.delivery_id);
  assert.equal(delivery.coordination.run_id, f.task.current_run_id);
  assert.equal(delivery.coordination.original_delivery_id, f.coordination.delivery_id);
  assert.equal(delivery.revision, ready.revision);
  assert.equal(delivery.contract_digest, ready.contract.digest);
  assert.equal(delivery.contract_version, ready.contract.version);
  assert.deepEqual(delivery.recipient, f.owner);
  assert.equal(f.store.get('delivery', f.coordination.delivery_id).state, 'fulfilled');
  assert.deepEqual(f.coordinate(fields), ready);
  f.reopen();
  const shown = f.invoke('show', { task_id: 'task' });
  assert.equal(shown.coordination.delivery_id, delivery.delivery_id);
  assert.deepEqual(f.invoke('show', { task_id: 'task', delivery_id: delivery.delivery_id }), delivery);
  const claimed = f.invoke('claim', { task_id: 'task', expected_revision: ready.revision, delivery_id: delivery.delivery_id });
  assert.equal(claimed.runs.at(-1).purpose, 'work');
  assert.equal(claimed.runs.at(-1).delivery_id, delivery.delivery_id);
  assert.deepEqual(claimed.runs.at(-1).member, f.owner);
  const file = join(f.dir, 'result.txt'); writeFileSync(file, 'Owner B produced the result after coordination\n');
  const delivered = f.invoke('deliver', { task_id: 'task', expected_revision: claimed.revision, run_id: claimed.current_run_id,
    version: 'owner-v1', artifact: file, check: 'actual private file exists', remaining: [] });
  assert.equal(delivered.artifacts.at(-1).reference.path, file);
  assert.equal(typeof delivered.artifacts.at(-1).sha256, 'string');
  assert.equal(readFileSync(file, 'utf8'), 'Owner B produced the result after coordination\n');
  assert.equal(f.store.get('delivery', delivery.delivery_id).state, 'fulfilled');
  const again = f.coordinate({ ...fields, operation_id: 'coordinate:again' });
  assert.equal(again.coordination.delivery_id, delivery.delivery_id);
  assert.equal(f.store.all('delivery').filter(d => d.action === 'coordinate_work').length, 1);
});

test('accepted coordinate work permits only its exact native input approval before same-ID claim', async t => {
  const f = await fixture(t);
  const ready = f.coordinate({ disposition: 'return_to_owner' });
  const delivery_id = ready.coordination.delivery_id;
  await dispatch(f.store, f.host, 'p');
  assert.equal(f.store.get('delivery', delivery_id).state, 'host_accepted');
  let n = 0;
  const call = (command, fields = {}, actor = f.owner) => f.store.execute(command, { project_id: 'p', actor,
    operation_id: `native:${n++}`, control_epoch: f.store.get('project', 'p').control_epoch, ...fields });
  for (const actor of [f.pm, f.owner]) call('native', { kind: 'session_start', native_pid: 1234,
    source: `synthetic:session:${actor.address}` }, actor);
  for (const kind of ['input', 'prompt']) call('native', { kind, native_pid: 1234, source: `synthetic:${kind}`,
    text: 'synthetic:received coordinate_work hint', input_source: 'synthetic:native callback' });
  const task = f.store.get('task', 'task');
  assert.equal(task.input_coverage, 'unknown');
  let pending;
  assert.doesNotThrow(() => { pending = call('input-await', { task_id: 'task', expected_revision: task.revision,
    delivery_id, timeout_ms: 5000, native_session_id: f.owner.session_id, native_pid: 1234 }); });
  const project = f.store.get('project', 'p');
  for (const [scope, operation_id] of [['inputs', 'audit:inputs'], ['pending', 'audit:pending']])
    readTask(f.store, project, 'show', { actor: f.pm, audit: scope, operation_id, purpose: 'synthetic:verify exact inputs' });
  const approved = call('input-approve', { task_id: 'task', expected_revision: task.revision,
    approval_id: pending.approval_id, source: 'synthetic:parent verifies current batch', input_audit_id: 'audit:inputs',
    pending_audit_id: 'audit:pending', native_session_id: f.pm.session_id, native_pid: 1234 }, f.pm);
  assert.equal(approved.revision, task.revision + 1);
  const claimed = call('claim', { task_id: 'task', expected_revision: approved.revision, delivery_id, approval_id: approved.approval_id });
  assert.equal(claimed.runs.at(-1).purpose, 'work');
  assert.equal(claimed.runs.at(-1).delivery_id, delivery_id);
  assert.equal(f.store.get('delivery', delivery_id).input_approval_ref, approved.approval_ref);
});

test('coordinate return rejects invalid dispositions and unsettled original facts atomically', async t => {
  for (const mode of ['invalid-text', 'null', 'boolean', 'object', 'not-parent', 'old-epoch', 'old-revision',
    'wrong-run', 'missing-owner', 'owner-hold', 'contract', 'restriction', 'dependency', 'question', 'cancel',
    'unknown-operation', 'pending-tool', 'unknown-receipt', 'unknown-run', 'paused']) {
    await t.test(mode, async subtest => {
      const f = await fixture(subtest);
      const task = f.store.get('task', 'task'), project = f.store.get('project', 'p');
      const input = { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
        source: 'synthetic:resolved', next_action: 'Owner produces result.txt', disposition: 'return_to_owner' };
      let actor = f.pm, expected;
      if (mode === 'invalid-text') { input.disposition = 'report'; expected = 'coordination_disposition'; }
      if (mode === 'null') { input.disposition = null; expected = 'coordination_disposition'; }
      if (mode === 'boolean') { input.disposition = true; expected = 'coordination_disposition'; }
      if (mode === 'object') { input.disposition = {}; expected = 'coordination_disposition'; }
      if (mode === 'not-parent') { actor = f.owner; expected = 'role'; }
      if (mode === 'old-epoch') { input.control_epoch = project.control_epoch - 1; expected = 'epoch_conflict'; }
      if (mode === 'old-revision') { input.expected_revision--; expected = 'conflict'; }
      if (mode === 'wrong-run') { input.run_id = task.runs[0].run_id; expected = 'active_run'; }
      // 以下仅注入单项合成故障事实；原协调 run、投递与正向路径均由公开产品入口形成。
      if (mode === 'missing-owner') { project.members = project.members.filter(m => m.address !== task.owner); expected = 'identity'; }
      if (mode === 'owner-hold') { project.member_holds = [{ member: f.owner }]; expected = 'identity'; }
      if (mode === 'contract') { task.contract.version++; expected = 'run_contract'; }
      if (mode === 'restriction') { task.constraints.push({ active: true, source: 'synthetic:restriction', denied_actions: ['work'] }); expected = 'restricted'; }
      if (mode === 'dependency') { task.dependencies.push({ state: 'waiting' }); expected = 'waiting'; }
      if (mode === 'question') { task.questions = [{ state: 'pending' }]; expected = 'waiting'; }
      if (mode === 'cancel') { task.runs[0].cancel_request = { settled: false }; expected = 'coordination_unsettled'; }
      if (mode === 'unknown-operation') { task.runs[0].last_operation = { outcome: 'unknown' }; expected = 'coordination_unsettled'; }
      if (mode === 'pending-tool') { task.runs[0].pending_tools = ['synthetic:call']; expected = 'coordination_unsettled'; }
      if (mode === 'unknown-receipt') {
        f.store.put('rpc-receipt', 'synthetic:unknown', { receipt_id: 'synthetic:unknown', task_id: 'task', state: 'unknown' });
        expected = 'coordination_unsettled';
      }
      if (mode === 'unknown-run') { task.runs[0].state = 'unknown'; expected = 'coordination_unsettled'; }
      if (mode === 'paused') { project.paused = true; expected = 'paused'; }
      f.store.put('project', 'p', project); f.store.put('task', 'task', task);
      const before = f.snapshot(), sends = f.sent.length;
      assert.equal(f.invoke('coordinate', input, actor, false).error, expected);
      assert.equal(f.snapshot(), before);
      f.reopen(); assert.equal(f.snapshot(), before); assert.equal(f.sent.length, sends);
      assert.equal(f.store.all('delivery').filter(d => d.action === 'coordinate_work').length, 0);
    });
  }
});

test('native coordinate notice and Owner claim are separate receipts and dispatches only once', async t => {
  const f = await fixture(t), ready = f.coordinate({ disposition: 'return_to_owner', operation_id: 'native-return' });
  const id = ready.coordination.delivery_id, commands = [];
  const native = new CoreHost(f.store);
  native.inspect = f.host.inspect;
  native.command = async args => { commands.push(args); return { turn: 1, synthetic: true }; };
  await dispatch(f.store, native, 'p');
  const accepted = f.store.get('delivery', id);
  assert.equal(accepted.state, 'host_accepted'); assert.equal(accepted.attempt, 1);
  assert.equal(accepted.run_id, null); assert.equal(f.store.get('task', 'task').state, 'ready');
  assert.deepEqual(commands[0].slice(0, 4), ['send', '--if', 'idle', f.owner.address]);
  assert.match(commands[0][4], /coordinate_work/); assert(commands[0][4].includes(id));
  assert.equal(accepted.host_evidence.turn, 1);
  f.reopen(); native.store = f.store;
  await dispatch(f.store, native, 'p'); assert.equal(commands.length, 1);
  const claimed = f.invoke('claim', { task_id: 'task', delivery_id: id, expected_revision: ready.revision });
  assert.equal(claimed.runs.at(-1).purpose, 'work');
  const again = f.coordinate({ disposition: 'return_to_owner', operation_id: 'new-operation' });
  assert.equal(again.coordination.delivery_id, id);
  await dispatch(f.store, native, 'p'); assert.equal(commands.length, 1);
  assert.equal(f.store.all('delivery').filter(d => d.action === 'coordinate_work').length, 1);
});

test('coordinate dispatch respects controls, host eligibility, resource conflicts and RPC hold', async t => {
  for (const mode of ['disabled', 'paused', 'busy', 'identity', 'rpc', 'resources', 'contract-drift']) {
    await t.test(mode, async subtest => {
      const f = await fixture(subtest), ready = f.coordinate({ disposition: 'return_to_owner' });
      const id = ready.coordination.delivery_id, baseline = f.sent.length;
      let pipe = 0;
      if (mode === 'disabled') f.control('disable');
      if (mode === 'paused') f.control('pause');
      if (mode === 'busy') f.host.inspect = async () => ({ valid: true, state: 'working', source: { synthetic: true } });
      if (mode === 'identity') f.host.inspect = async () => ({ valid: false, state: 'unknown', source: { synthetic: true } });
      if (mode === 'rpc') {
        f.host.inspect = async () => ({ valid: true, state: 'idle', transport: 'rpc', source: { synthetic: true } });
        f.host.sendManaged = async () => { pipe++; assert.fail('coordinate_work cannot use a pipe'); };
      }
      if (mode === 'resources') f.store.put('reservation', 'p:other-task', { project_id: 'p', task_id: 'other-task', resources: ['result.txt'], active: true });
      if (mode === 'contract-drift') { const task = f.store.get('task', 'task'); task.contract.version++; f.store.put('task', 'task', task); }
      await dispatch(f.store, f.host, 'p');
      assert.equal(f.sent.length, baseline); assert.equal(pipe, 0);
      assert.equal(f.store.get('delivery', id).attempt, 0);
      if (mode === 'rpc') {
        assert.equal(f.store.get('delivery', id).state, 'held');
        assert.match(f.store.get('delivery', id).host_evidence.reason, /managed RPC is unsupported/);
      }
    });
  }
});

test('unknown coordinate send and interrupted dispatch never replay or mint a new intent', async t => {
  for (const mode of ['unknown-send', 'dispatching']) {
    await t.test(mode, async subtest => {
      const f = await fixture(subtest), fields = { disposition: 'return_to_owner', operation_id: 'return-once' };
      const ready = f.coordinate(fields), id = ready.coordination.delivery_id;
      let sends = 0;
      f.host.send = async () => { sends++; throw new Error('synthetic:lost sender receipt'); };
      if (mode === 'dispatching') f.store.dispatchUpdate(id, 'dispatching');
      else await dispatch(f.store, f.host, 'p');
      f.reopen(); await dispatch(f.store, f.host, 'p');
      assert.equal(f.store.get('delivery', id).state, 'unknown');
      assert.equal(f.store.get('delivery', id).attempt, 1);
      assert.equal(sends, mode === 'dispatching' ? 0 : 1);
      assert.equal(f.coordinate({ ...fields, operation_id: 'another-return' }).coordination.delivery_id, id);
      const before = f.snapshot();
      assert.equal(f.invoke('claim', { task_id: 'task', expected_revision: ready.revision, delivery_id: id }, f.owner, false).error, 'delivery_state');
      assert.equal(f.snapshot(), before); await dispatch(f.store, f.host, 'p');
      assert.equal(sends, mode === 'dispatching' ? 0 : 1);
      assert.equal(f.store.all('delivery').filter(d => d.action === 'coordinate_work').length, 1);
    });
  }
});

test('coordinate return conflicts cannot reuse another source, recipient, contract or epoch', async t => {
  const f = await fixture(t), fields = { disposition: 'return_to_owner', operation_id: 'return-original' };
  const ready = f.coordinate(fields), id = ready.coordination.delivery_id;
  for (const input of [{ ...fields, next_action: 'different' }, { ...fields, source: 'synthetic:different' }]) {
    const before = f.snapshot();
    assert.equal(f.invoke('coordinate', { task_id: 'task', expected_revision: f.task.revision, run_id: f.task.current_run_id,
      source: 'synthetic:resolved', next_action: 'Owner produces result.txt', ...input }, f.pm, false).error, 'operation_conflict');
    assert.equal(f.snapshot(), before);
  }
  const before = f.snapshot();
  assert.equal(f.invoke('coordinate', { task_id: 'task', expected_revision: f.task.revision, run_id: f.task.current_run_id,
    disposition: 'return_to_owner', source: 'synthetic:other-reason', next_action: 'Owner produces result.txt' }, f.pm, false).error, 'coordination_conflict');
  assert.equal(f.snapshot(), before);
  f.control('pause');
  assert.equal(f.invoke('claim', { task_id: 'task', expected_revision: ready.revision, delivery_id: id }, f.owner, false).error, 'paused');
});

test('coordinate work cannot bypass its original ID or create a second intent through redelivery', async t => {
  const f = await fixture(t), ready = f.coordinate({ disposition: 'return_to_owner' });
  const id = ready.coordination.delivery_id;
  f.store.dispatchUpdate(id, 'dispatching'); f.store.dispatchUpdate(id, 'unknown', { reason: 'synthetic:lost receipt' });
  const before = f.snapshot();
  assert.equal(f.invoke('claim', { task_id: 'task', expected_revision: ready.revision }, f.owner, false).error, 'delivery_required');
  assert.equal(f.snapshot(), before);
  assert.equal(f.invoke('redeliver', { task_id: 'task', expected_revision: ready.revision, delivery_id: id,
    source: 'synthetic:manual retry', evidence: 'synthetic:not_sent', outcome: 'not_sent' }, f.pm, false).error, 'coordination_delivery');
  assert.equal(f.snapshot(), before);
});

test('coordinate notice waits for the Owner current business run without consuming the intent', async t => {
  const f = await fixture(t), ready = f.coordinate({ disposition: 'return_to_owner' }), id = ready.coordination.delivery_id;
  let other = f.invoke('create', { task_id: 'other', expected_revision: 0, goal: 'Independent Owner work', acceptance: ['other'],
    source: 'synthetic:other', owner: f.owner.address, reviewer: f.qa.address, resources: ['other.txt'], next_action: 'Produce other' });
  other = f.invoke('claim', { task_id: 'other', expected_revision: other.revision });
  const before = f.sent.length;
  await dispatch(f.store, f.host, 'p');
  assert.equal(f.sent.length, before);
  assert.equal(f.store.get('delivery', id).state, 'queued');
  assert.equal(f.store.get('delivery', id).attempt, 0);
  f.invoke('deliver', { task_id: 'other', expected_revision: other.revision, run_id: other.current_run_id,
    version: 'other-v1', artifact: 'synthetic:other-result', check: 'synthetic:check', remaining: [] });
  await dispatch(f.store, f.host, 'p');
  assert.equal(f.store.get('delivery', id).state, 'host_accepted');
  assert.equal(f.sent.filter(row => row.delivery.delivery_id === id).length, 1);
});

test('coordinate input approval refuses queued hints and material or input drift', async t => {
  for (const mode of ['queued', 'contract', 'recipient', 'revision', 'extra-input', 'native-generation']) {
    await t.test(mode, async subtest => {
      const f = await fixture(subtest), ready = f.coordinate({ disposition: 'return_to_owner' }), delivery_id = ready.coordination.delivery_id;
      if (mode !== 'queued') await dispatch(f.store, f.host, 'p');
      let n = 0;
      const call = (command, fields, actor = f.owner) => f.store.execute(command, { project_id: 'p', actor,
        operation_id: `approval-negative:${n++}`, control_epoch: f.store.get('project', 'p').control_epoch, ...fields });
      for (const actor of [f.pm, f.owner]) call('native', { kind: 'session_start', native_pid: 1234, source: `synthetic:start:${actor.address}` }, actor);
      call('native', { kind: 'prompt', native_pid: 1234, source: 'synthetic:prompt', text: 'synthetic:hint', input_source: 'synthetic:native' });
      const task = f.store.get('task', 'task'), delivery = f.store.get('delivery', delivery_id);
      if (mode === 'contract') { task.contract.version++; f.store.put('task', 'task', task); }
      if (mode === 'recipient') { delivery.recipient = f.qa; f.store.put('delivery', delivery_id, delivery); }
      if (mode === 'revision') { task.revision++; f.store.put('task', 'task', task); }
      const awaitInput = () => call('input-await', { task_id: 'task', expected_revision: task.revision, delivery_id,
        timeout_ms: 5000, native_session_id: f.owner.session_id, native_pid: 1234 });
      if (!['extra-input', 'native-generation'].includes(mode)) {
        const before = f.snapshot(); assert.throws(awaitInput, { code: 'stale_delivery' });
        assert.equal(f.snapshot(), before); f.reopen(); assert.equal(f.snapshot(), before); return;
      }
      const pending = awaitInput(), project = f.store.get('project', 'p');
      for (const [scope, operation_id] of [['inputs', 'audit:negative:inputs'], ['pending', 'audit:negative:pending']])
        readTask(f.store, project, 'show', { actor: f.pm, audit: scope, operation_id, purpose: 'synthetic:verify current batch' });
      if (mode === 'extra-input') call('native', { kind: 'prompt', native_pid: 1234, source: 'synthetic:later', text: 'synthetic:changed', input_source: 'synthetic:native' });
      else call('native', { kind: 'session_start', native_pid: 1235, source: 'synthetic:new-native-generation' });
      const before = f.snapshot();
      assert.throws(() => call('input-approve', { task_id: 'task', expected_revision: task.revision, approval_id: pending.approval_id,
        source: 'synthetic:approve', input_audit_id: 'audit:negative:inputs', pending_audit_id: 'audit:negative:pending',
        native_session_id: f.pm.session_id, native_pid: 1234 }, f.pm), { code: mode === 'extra-input' ? 'input_batch' : 'input_identity' });
      assert.equal(f.snapshot(), before); f.reopen(); assert.equal(f.snapshot(), before);
    });
  }
});

test('legacy coordinate preserves its field-only meaning and original coordination delivery', async t => {
  const f = await fixture(t);
  const result = f.coordinate({ operation_id: 'coordinate:legacy' });
  assert.equal(result.state, 'ready');
  assert.equal(result.runs.at(-1).state, 'completed');
  assert.equal(f.store.get('delivery', f.coordination.delivery_id).state, 'fulfilled');
  assert.equal(f.store.all('delivery').filter(d => d.recipient.address === f.owner.address).length, 0);
  const before = f.snapshot();
  f.reopen();
  assert.deepEqual(await dispatch(f.store, f.host, 'p'), []);
  assert.equal(f.snapshot(), before);
});
