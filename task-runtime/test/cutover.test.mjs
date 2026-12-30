import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { statSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { fixture } from './tasks.test.mjs';
import { TaskStore } from '../store.mjs';
import { dispatch } from '../runner.mjs';
import { inputJournalPath, inputSnapshot } from '../input-journal.mjs';
import { recoveryContext } from '../context.mjs';

function source(f) {
  return { expected_revision: 1, source: 'ledger.md', source_version: 'v1', paused: true, tasks: [
    { source_ref: 'B01', goal: 'Finish remaining requirements', acceptance: ['R1', 'R2'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'Resolve dependency then finish R2', state: 'waiting',
      constraints: [{ id: 'c1', text: 'Test after implementation', source: 'user:2', active: true }],
      dependencies: [{ id: 'dep1', provider: f.pm.address, condition: 'Supply approved scope', version: 'v1', request: 'request:scope', state: 'waiting' }],
      artifacts: [{ version: 'v1', artifact: 'build:v1' }], reviews: [{ result: 'partial', version: 'v1', reviewer: f.qa, covered: ['R1'], evidence: 'qa:partial' }] },
  ] };
}

test('TC23 import preserves partial review, wait and pause; same source is idempotent across restart', t => {
  const f = fixture(t), input = source(f);
  const receipt = f.call('import', input, f.pm);
  const id = receipt.imported[0].task_id, original = f.s.get('task', id);
  assert.equal(original.state, 'waiting'); assert.deepEqual(original.constraints, input.tasks[0].constraints);
  assert.deepEqual(original.dependencies, input.tasks[0].dependencies); assert.deepEqual(original.reviews, input.tasks[0].reviews);
  const restarted = new TaskStore(f.path); t.after(() => restarted.close());
  assert.deepEqual(f.s.events().at(-1).public[0].acceptance.map(c => c.covered), [true, false]);
  const p = restarted.get('project', 'project');
  assert.equal(p.paused, true); assert.equal(p.enabled, false);
  assert.deepEqual(restarted.execute('import', { ...input, project_id: 'project', expected_revision: p.revision, control_epoch: p.control_epoch, actor: f.pm, operation_id: 'import-again' }), receipt);
  assert.deepEqual(restarted.all('task'), [original]);
});

test('TC24 changed source, duplicate ID and missing owner roll back the entire import', t => {
  const f = fixture(t), input = source(f);
  assert.throws(() => f.call('import', { ...input, tasks: [...input.tasks, { ...input.tasks[0], source_ref: 'B02', owner: '' }] }, f.pm), /owner/);
  assert.equal(f.s.all('task').length, 0); assert.equal(f.s.get('project', 'project').revision, 1);
  assert.throws(() => f.call('import', { ...input, tasks: [input.tasks[0], input.tasks[0]] }, f.pm), /duplicate/);
  f.call('import', input, f.pm);
  assert.throws(() => f.call('import', { ...input, expected_revision: 2, source_version: 'v2' }, f.pm), /source changed/);
  assert.equal(f.s.get('project', 'project').enabled, false);
  assert.equal(f.s.all('task').length, 1);
  assert.throws(() => f.call('import', { ...input, expected_revision: 2, paused: false }, f.pm), /source changed/);
});

test('TC25 CLI disable, export and consistent backup retain all outbox states and controls', async t => {
  const f = fixture(t);
  for (const id of ['queued', 'unknown', 'claimed']) {
    f.call('create', { task_id: id, expected_revision: 0, goal: 'Prepare review', source: 'request:review',
      acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, resources: ['reviews'], next_action: 'Work' });
    let task = f.call('claim', { task_id: id, expected_revision: 1 });
    task = f.call('deliver', { task_id: id, expected_revision: task.revision, run_id: task.current_run_id, version: id, artifact: `build:${id}`, check: 'focused', remaining: [] });
    const delivery = f.s.all('delivery').find(d => d.task_id === id);
    if (id === 'unknown') f.s.dispatchUpdate(delivery.delivery_id, 'unknown', { reason: 'transport result lost' });
    if (id === 'claimed') f.call('claim', { task_id: id, expected_revision: task.revision, delivery_id: delivery.delivery_id }, f.qa);
  }
  f.call('create', { task_id: 'held', expected_revision: 0, goal: 'Hold resource', source: 'request:hold',
    acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, resources: ['exclusive'], next_action: 'Work' });
  f.call('claim', { task_id: 'held', expected_revision: 1 });
  assert.deepEqual(f.s.get('reservation', 'project:claimed').resources, ['reviews']);
  assert.equal(f.s.get('reservation', 'project:claimed').active, true);
  let seq = 0;
  const cli = (command, extra = {}) => {
    const p = f.s.get('project', 'project');
    const result = spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path], { encoding: 'utf8', input: JSON.stringify({ project_id: 'project', actor: f.pm, operation_id: `cutover-cli-${seq++}`, expected_revision: p.revision, control_epoch: p.control_epoch, source: 'user:cutover', ...extra }) });
    assert.equal(result.status, 0, result.stderr); return result.stdout;
  };
  cli('pause'); cli('disable');
  const exported = cli('export');
  for (const state of ['queued', 'unknown', 'claimed']) assert.match(exported, new RegExp(`"state": "${state}"`));
  assert.match(exported, /"paused": true/);
  const reservations = JSON.parse(/## Resource reservations\n\n```json\n([\s\S]*?)\n```/.exec(exported)[1]);
  assert.deepEqual(reservations.find(r => r.task_id === 'held'), f.s.get('reservation', 'project:held'));
  assert.ok(reservations.some(r => r.task_id === 'held' && r.resources.includes('exclusive')));
  const destination = join(dirname(f.path), 'backup.sqlite');
  assert.equal(JSON.parse(cli('backup', { destination })).schema_version, 2);
  assert.equal(statSync(destination).mode & 0o777, 0o600);
  const backup = new TaskStore(destination); t.after(() => backup.close());
  assert.deepEqual(backup.all('task'), f.s.all('task')); assert.deepEqual(backup.all('delivery'), f.s.all('delivery'));
  assert.deepEqual(backup.all('reservation'), f.s.all('reservation'));
  const host = { inspect() { assert.fail('disabled project contacted host'); } };
  assert.deepEqual(await dispatch(backup, host, 'project'), []);
  assert.equal(backup.get('project', 'project').paused, true);
});

test('explicit redelivery requires not-sent evidence and never replays an unknown attempt', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('deliver', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, version: 'v1', artifact: 'v1', check: 'check', remaining: [] });
  const old = f.s.all('delivery')[0]; f.s.dispatchUpdate(old.delivery_id, 'unknown');
  const request = { task_id: task.task_id, expected_revision: task.revision, delivery_id: old.delivery_id, evidence: 'host log proves not submitted' };
  assert.throws(() => f.call('redeliver', request, f.pm), /delivery_state/);
  f.call('redeliver', { ...request, outcome: 'not_sent' }, f.pm);
  assert.equal(f.s.get('delivery', old.delivery_id).state, 'superseded');
  assert.equal(f.s.all('delivery').filter(d => d.state === 'queued').length, 1);
});

test('TC27 an unregistered project performs no host calls or task changes', async t => {
  const f = fixture(t); f.create(); const before = f.s.all('task');
  assert.deepEqual(await dispatch(f.s, { inspect() { assert.fail('unregistered project contacted host'); } }, 'not-managed'), []);
  assert.deepEqual(f.s.all('task'), before);
});

test('private pending snapshot exports, migrates atomically and repeated import keeps one original', t => {
  const f = fixture(t), event = { session: f.dev.session_id, fields: { operation_id: 'pending-original', kind: 'input', source: 'native:original', text: 'Do not publish', input_source: 'qa' } };
  writeFileSync(inputJournalPath(f.path, 'project', f.dev.session_id), JSON.stringify([event]), { mode: 0o600 });
  const exported = f.s.markdown('project');
  const snapshot = JSON.parse(/## Private pending input snapshot\n\n```json\n([\s\S]*?)\n```/.exec(exported)[1]);
  assert.equal(snapshot.events[0].fields.text, 'Do not publish');
  const request = { ...source(f), paused: false, pending_inputs: snapshot };
  const receipt = f.call('import', request, f.pm);
  assert.equal(receipt.pending_inputs.count, 1);
  assert.deepEqual(f.call('import', { ...request, expected_revision: 2 }, f.pm), receipt);
  const pending = f.s.pendingInputs('project');
  assert.equal(pending.snapshot.events.length, 1);
  assert.equal(pending.snapshot.control_epoch, f.s.get('project', 'project').control_epoch);
  const task_id = receipt.imported[0].task_id;
  assert.equal(recoveryContext(f.s, 'project', task_id).input_coverage, 'unknown');
  const task = f.s.get('task', task_id);
  const recovered = f.call('recover', { task_id, expected_revision: task.revision, source: 'qa:recover', next_action: 'Reconcile pending original' });
  assert.equal(recovered.state, 'needs_coordination');
  assert.equal(recovered.input_coverage, 'unknown');
});

test('tampered snapshot is refused without importing tasks or changing controls', t => {
  const f = fixture(t), snapshot = inputSnapshot(f.s.get('project', 'project'), []);
  snapshot.control_epoch++;
  assert.throws(() => f.call('import', { ...source(f), pending_inputs: snapshot }, f.pm), /snapshot checksum/);
  assert.equal(f.s.all('task').length, 0);
  assert.equal(f.s.get('project', 'project').revision, 1);
  assert.equal(f.s.get('project', 'project').control_epoch, 0);
});

test('backup preserves an existing destination and removes only its own unpublished temporary files', t => {
  const f = fixture(t), destination = `${f.path}.backup`;
  writeFileSync(destination, 'existing backup bytes');
  assert.throws(() => f.s.backup(destination), /EEXIST/);
  assert.equal(readFileSync(destination, 'utf8'), 'existing backup bytes');
  assert.equal(readdirSync(dirname(f.path)).some(name => name.endsWith('.tmp')), false);
});

test('backup excludes already committed input from pending recovery even when its sidecar remains', t => {
  const f = fixture(t); f.create();
  f.call('native', { kind: 'session_start', source: 'native:binding', native_pid: 123 });
  const fields = { operation_id: 'committed-original', kind: 'input', source: 'native:original', text: 'Committed once', input_source: 'qa' };
  f.call('native', { ...fields, native_pid: 123 });
  writeFileSync(inputJournalPath(f.path, 'project', f.dev.session_id), JSON.stringify([{ session: f.dev.session_id, fields }]), { mode: 0o600 });
  assert.deepEqual(f.s.pendingInputs('project').acknowledged, [fields.operation_id]);
  const destination = `${f.path}.backup`;
  assert.equal(f.s.backup(destination).pending_inputs, 0);
  const restored = new TaskStore(destination); t.after(() => restored.close());
  assert.equal(restored.pendingInputs('project').snapshot.events.length, 0);
  assert.equal(restored.all('native-event').filter(e => e.text === 'Committed once').length, 1);
});

test('parent records host denial then reassigns the owner through explicit rebind; no forged run or binding', t => {
  const f = fixture(t), task = f.create();
  const handoff = { task_id: task.task_id, expected_revision: task.revision, source: 'qa:codex-live-EPERM',
    evidence: 'read-only sandbox: chmod of project dir returns EPERM; claim produced no run', next_action: 'Reassign owner to an available developer and resume' };
  assert.throws(() => f.call('handoff', handoff), /role/);
  const recorded = f.call('handoff', handoff, f.pm);
  assert.equal(recorded.state, 'needs_coordination');
  assert.equal(recorded.handoff.reason, 'owner_unavailable');
  assert.equal(recorded.handoff.owner, f.dev.address);
  assert.equal(recorded.handoff.previous_state, 'ready');
  assert.equal(recorded.reconciliation.owner, f.pm.address);
  assert.match(recorded.next_action, /Reassign owner/);
  const reconcile = f.s.all('delivery').filter(d => d.action === 'reconcile');
  assert.equal(reconcile.length, 1); assert.equal(reconcile[0].recipient.address, f.pm.address);
  assert.deepEqual(recorded.runs, []);
  assert.equal(f.s.get('native', `project:${f.dev.address}`), null);

  const replacement = { ...f.dev, address: 't9', created_ms: 9, session_id: 's9' };
  const members = [f.pm, replacement, f.qa];
  const rebound = f.call('rebind', { expected_revision: f.s.get('project', 'project').revision, source: 'qa:owner reassignment after sandbox denial',
    parent: f.pm, members, replacements: [{ from: f.dev.address, to: replacement.address }] }, f.pm);
  assert.equal(rebound.parent.address, f.pm.address);
  assert.equal(rebound.members.find(m => m.role === 'developer').address, 't9');
  const moved = f.s.get('task', 'task');
  assert.equal(moved.owner, 't9'); assert.equal(moved.state, 'needs_coordination');
  assert.equal(moved.handoff.evidence, handoff.evidence);
  assert.equal(f.s.get('native', 'project:old-parent'), null);
  const coordination = f.call('claim', { task_id: 'task', expected_revision: moved.revision }, f.pm);
  const refreshed = f.call('coordinate', { task_id: 'task', expected_revision: coordination.revision,
    run_id: coordination.current_run_id,
    source: 'owner reassigned', next_action: 'Resume on the available owner' }, f.pm);
  const claimed = f.call('claim', { task_id: 'task', expected_revision: refreshed.revision }, replacement);
  assert.equal(claimed.runs.at(-1).member.address, 't9');
});

test('handoff refuses running or terminal tasks and keeps the denial in history only', t => {
  const f = fixture(t), task = f.create();
  const running = f.call('claim', { task_id: 'task', expected_revision: task.revision });
  assert.throws(() => f.call('handoff', { task_id: 'task', expected_revision: running.revision, source: 'qa', evidence: 'detail', next_action: 'x' }, f.pm), /state/);
  assert.equal(f.s.get('task', 'task').handoff, undefined);
  const cancelled = f.call('cancel', { task_id: 'task', expected_revision: running.revision, source: 'user:stop' }, f.pm);
  assert.throws(() => f.call('handoff', { task_id: 'task', expected_revision: cancelled.revision, source: 'qa', evidence: 'detail', next_action: 'x' }, f.pm), /terminal|state/);
});

test('rebound same-UUID owner verifies the completed run effect; other session or unrelated member cannot', t => {
  const f = fixture(t), task = f.create();
  let current = f.call('claim', { task_id: 'task', expected_revision: task.revision });
  current = f.call('operation', { task_id: 'task', expected_revision: current.revision, run_id: current.current_run_id,
    operation_ref: 'partial-write', outcome: 'unknown', evidence: 'exit 73' });
  current = f.call('end', { task_id: 'task', expected_revision: current.revision, run_id: current.current_run_id,
    reason: 'natural', native: true, event_kind: 'agent_end', source: 'native:natural' });
  const run_id = current.current_run_id;
  assert.equal(current.runs.at(-1).state, 'completed');
  const original_member = current.runs.at(-1).member;
  const successor = { ...f.dev, address: 't2p', created_ms: 99, session_id: f.dev.session_id };
  const rebound = f.call('rebind', { expected_revision: f.s.get('project', 'project').revision, source: 'explicit same-UUID owner replacement',
    parent: f.pm, members: [f.pm, successor, f.qa], replacements: [{ from: f.dev.address, to: successor.address }] }, f.pm);
  assert.equal(rebound.parent.address, f.pm.address);
  const after = f.s.get('task', 'task');
  assert.equal(after.owner, 't2p');
  assert.equal(after.runs.at(-1).member.address, original_member.address);
  assert.throws(() => f.call('operation', { task_id: 'task', expected_revision: after.revision, run_id,
    operation_ref: 'partial-write', outcome: 'confirmed', evidence: 'verified marker' }, f.qa), /role/);
  const other = { ...successor, session_id: 'different-session', address: 't2q', created_ms: 100 };
  const verified = f.call('operation', { task_id: 'task', expected_revision: after.revision, run_id,
    operation_ref: 'partial-write', outcome: 'confirmed', evidence: 'independent read of preserved marker' }, successor);
  assert.equal(verified.runs.at(-1).last_operation.outcome, 'confirmed');
  f.call('rebind', { expected_revision: f.s.get('project', 'project').revision, source: 'explicitly rebound to another session',
    parent: f.pm, members: [f.pm, other, f.qa], replacements: [{ from: successor.address, to: other.address }] }, f.pm);
  const latest = f.s.get('task', 'task');
  assert.throws(() => f.call('operation', { task_id: 'task', expected_revision: latest.revision, run_id,
    operation_ref: 'partial-write', outcome: 'failed', evidence: 'other session attempt' }, other), /role/);
  const coordination = f.call('claim', { task_id: 'task', expected_revision: latest.revision }, f.pm);
  const ready = f.call('coordinate', { task_id: 'task', expected_revision: coordination.revision, run_id: coordination.current_run_id,
    source: 'verified', next_action: 'Resume remaining work' }, f.pm);
  assert.equal(ready.state, 'ready');
});
