import test from 'node:test';
import assert from 'node:assert/strict';
import { openSync, closeSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fixture } from './tasks.test.mjs';
import { CoreHost, checkExecution } from '../hosts.mjs';
import { spawnSync } from 'node:child_process';

function local(t) {
  const f = fixture(t);
  f.call('native', { kind: 'session_start', native_pid: 101, session_file: join(dirname(f.path), 'session.jsonl'), source: 'qa:original native binding' });
  const next = { ...f.dev, address: 'new-dev', created_ms: 20 };
  const proof = { kind: 'same-session-member-exit', previous: f.dev, member: next, old_state: 'finished', native_pid: 202, session_file: join(dirname(f.path), 'session.jsonl') };
  const request = { scope: 'member', expected_revision: 1, source: 'qa:verified isolated local endpoint', parent: f.pm,
    members: [f.pm, next, f.qa], replacements: [{ from: f.dev.address, to: next.address }], replacement_proof: proof };
  const create = (id, owner = f.dev, responsible = owner) => f.call('create', { task_id: id, expected_revision: 0,
    goal: id, source: 'qa:original requirement', acceptance: ['R1'], owner: owner.address, responsible: responsible.address,
    reviewer: f.qa.address, next_action: `Work ${id}` });
  return { ...f, next, proof, request, create };
}

test('first batch local replacement updates explicit responsible/current references and fences the old endpoint', t => {
  const f = local(t); f.create('work');
  const waiting = f.call('wait', { task_id: 'work', expected_revision: 1, dependency_id: 'input', provider: f.dev.address,
    condition: 'ready input', version: 'v1', request: 'provide input' });
  const delivery = f.s.get('delivery', waiting.dependencies[0].delivery_id);
  f.call('issue-create', { issue_id: 'question', entry_id: 'report', expected_revision: 0, title: 'Original question',
    type: 'question', owner: f.dev.address, source: 'qa:question', source_identity: 'qa:author', source_event_ref: 'q1',
    source_problem_key: 'one', body: 'Preserve original author', task_ids: ['work'] });
  const author = f.s.all('issue-entry').find(entry => entry.entry_id === 'report').author;
  const p = f.call('rebind', f.request, f.pm), moved = f.s.get('task', 'work');
  assert.equal(p.control_epoch, 0); assert.equal(p.enabled, false); assert.equal(p.paused, false);
  assert.equal(moved.owner, f.next.address); assert.equal(moved.responsible, f.next.address);
  assert.equal(moved.dependencies[0].provider, f.next.address);
  assert.equal(f.s.get('issue', 'question').owner, f.next.address);
  assert.deepEqual(f.s.all('issue-entry').find(entry => entry.entry_id === 'report').author, author);
  const refreshed = f.s.get('delivery', delivery.delivery_id);
  assert.equal(refreshed.delivery_id, delivery.delivery_id); assert.equal(refreshed.state, 'queued');
  assert.equal(refreshed.revision, moved.revision); assert.deepEqual(refreshed.recipient, f.next);
  assert.deepEqual(refreshed.binding_history[0].recipient, f.dev);
  assert.equal(f.s.get('native', `project:${f.dev.address}`).connected, false);
  assert.equal(f.s.get('native', `project:${f.next.address}`).connected, false);
  assert.throws(() => checkExecution(f.s, 'project', f.dev, 'read'), /identity/);
  f.call('native', { kind: 'session_start', native_pid: 202, source: 'qa:new native binding' }, f.next);
  const claimed = f.call('claim', { task_id: 'work', expected_revision: moved.revision, delivery_id: delivery.delivery_id }, f.next);
  assert.equal(claimed.runs.at(-1).delivery_id, delivery.delivery_id);
  assert.equal(p.rebind_receipt.owner, f.pm.address); assert.equal(p.rebind_receipt.evidence, f.request.source);
});

test('local replacement preserves switches/epoch and an unrelated PM delivery is still claimable', t => {
  const f = local(t); f.create('worker'); f.create('pm-input', f.pm);
  const enabled = f.call('enable', { expected_revision: 1, source: 'qa:isolated switch retention only' }, f.pm);
  const waiting = f.call('wait', { task_id: 'pm-input', expected_revision: 1, dependency_id: 'pm-action', provider: f.pm.address,
    condition: 'PM follows up', version: 'v1', request: 'PM action' }, f.pm);
  const before = f.s.get('delivery', waiting.dependencies[0].delivery_id);
  const result = f.call('rebind', { ...f.request, expected_revision: enabled.revision }, f.pm);
  assert.equal(result.enabled, true); assert.equal(result.control_epoch, enabled.control_epoch);
  assert.deepEqual(f.s.get('task', 'pm-input'), waiting);
  assert.deepEqual(f.s.get('delivery', before.delivery_id), before);
  const pm = f.call('claim', { task_id: 'pm-input', expected_revision: waiting.revision, delivery_id: before.delivery_id }, f.pm);
  assert.equal(pm.runs.at(-1).member.address, f.pm.address);
  assert.equal(pm.runs.at(-1).delivery_id, before.delivery_id);
});

test('local replacement retains project pause and its claim fence', t => {
  const f = local(t); f.create('work');
  const paused = f.call('pause', { expected_revision: 1, source: 'qa:original pause' }, f.pm);
  const after = f.call('rebind', { ...f.request, expected_revision: paused.revision }, f.pm);
  assert.equal(after.paused, true); assert.equal(after.enabled, paused.enabled); assert.equal(after.control_epoch, paused.control_epoch);
  assert.throws(() => f.call('claim', { task_id: 'work', expected_revision: f.s.get('task', 'work').revision }, f.next), /paused/);
});

test('local replacement keeps unknown operations and sent delivery identity without replay', t => {
  const f = local(t); f.create('effect'); f.create('sent', f.pm);
  let effect = f.call('claim', { task_id: 'effect', expected_revision: 1 });
  effect = f.call('operation', { task_id: 'effect', expected_revision: effect.revision, run_id: effect.current_run_id,
    operation_ref: 'already-attempted', outcome: 'unknown', evidence: 'qa:lost original result' });
  effect = f.call('end', { task_id: 'effect', expected_revision: effect.revision, run_id: effect.current_run_id,
    reason: 'natural', native: true, event_kind: 'agent_end', source: 'qa:old endpoint settled' });
  const waiting = f.call('wait', { task_id: 'sent', expected_revision: 1, dependency_id: 'sent-input', provider: f.dev.address,
    condition: 'input', version: 'v1', request: 'request' }, f.pm);
  const delivery_id = waiting.dependencies[0].delivery_id;
  f.s.dispatchUpdate(delivery_id, 'unknown', { source: 'qa:send result lost' });
  const before = f.s.get('delivery', delivery_id), count = f.s.all('delivery').length;
  f.call('rebind', f.request, f.pm);
  const after = f.s.get('task', 'effect'), sent = f.s.get('delivery', delivery_id);
  assert.deepEqual(after.runs, effect.runs); assert.equal(after.runs.at(-1).last_operation.outcome, 'unknown');
  assert.equal(sent.state, 'unknown'); assert.deepEqual(sent.recipient, before.recipient);
  assert.deepEqual(sent.host_evidence, before.host_evidence); assert.deepEqual(sent.rebound_recipient, f.next);
  assert.equal(f.s.all('delivery').length, count);
  assert.throws(() => f.call('claim', { task_id: 'effect', expected_revision: after.revision }, f.next), /operation_unknown/);
  assert.throws(() => f.call('redeliver', { task_id: 'sent', expected_revision: f.s.get('task', 'sent').revision,
    delivery_id, evidence: 'replacement is not proof of no effect' }, f.pm), /delivery_state/);
});

test('local replacement rejects changed UUID, live old endpoint proof, parent replacement and unsettled runs atomically', t => {
  const f = local(t); f.create('work');
  const before = { project: f.s.get('project', 'project'), task: f.s.get('task', 'work'), native: f.s.all('native'), events: f.s.events() };
  const changed = { ...f.next, session_id: 'other' };
  for (const request of [
    { ...f.request, members: [f.pm, changed, f.qa] },
    { ...f.request, replacement_proof: { ...f.proof, old_state: 'live' } },
    { ...f.request, replacements: [{ from: f.pm.address, to: f.next.address }] },
  ]) assert.throws(() => f.call('rebind', request, f.pm), /member_recovery|rebind_mapping/);
  assert.deepEqual({ project: f.s.get('project', 'project'), task: f.s.get('task', 'work'), native: f.s.all('native'), events: f.s.events() }, before);
  const running = f.call('claim', { task_id: 'work', expected_revision: 1 });
  assert.throws(() => f.call('rebind', f.request, f.pm), /active_run/);
  assert.deepEqual(f.s.get('task', 'work'), running);
});

test('live local proof verifies Core/endpoints/parent/resume PID and open same-UUID session file', async t => {
  const f = local(t), repo = dirname(f.path), session_file = join(repo, 'member.jsonl');
  writeFileSync(session_file, `${JSON.stringify({ type: 'title', title: 'Original member' })}\n${JSON.stringify({ type: 'session', id: f.dev.session_id })}\n`);
  const fd = openSync(session_file, 'r'); t.after(() => closeSync(fd));
  f.call('native', { kind: 'session_start', native_pid: process.pid, source: 'qa:synthetic current parent session' }, f.pm);
  const member_holds = [f.dev, f.qa].map(member => ({ member, owner: f.pm.address, source: 'qa:synthetic control-transfer hold' }));
  const project = { ...f.s.get('project', 'project'), mode: 'live', repo, member_holds };
  const observations = { server: { core: { id: f.dev.core_id } },
    [f.pm.address]: { address: f.pm.address, created_ms: f.pm.created_ms, state: 'live', status: { app: 'omp' },
      foreground: { cwd: repo, pid: process.pid } },
    [f.dev.address]: { address: f.dev.address, created_ms: f.dev.created_ms, state: 'finished' },
    [f.next.address]: { address: f.next.address, created_ms: f.next.created_ms, state: 'live', parent: f.pm.address,
      status: { app: 'omp' }, foreground: { cwd: repo, pid: process.pid, argv: ['omp', '--resume', f.dev.session_id] } } };
  const host = new CoreHost(f.s); host.command = async args => args[0] === 'server' ? observations.server : observations[args[1]];
  const request = { ...f.request, actor: f.pm, member_pid: process.pid, member_session_file: session_file };
  const proof = await host.memberReplacement(project, request);
  assert.equal(proof.native_pid, process.pid); assert.equal(proof.old_state, 'finished'); assert.deepEqual(proof.member, f.next);
  // Core records are substituted; CLI, open session FD/header and SQLite are real.
  const bin = join(repo, 'bin'), observationFile = join(repo, 'core.json'); mkdirSync(bin);
  writeFileSync(observationFile, JSON.stringify(observations));
  writeFileSync(join(bin, 'hc'), `#!/usr/bin/env node\nconst fs=require('node:fs');const o=JSON.parse(fs.readFileSync(process.env.HC_MEMBER_OBSERVATION,'utf8'));console.log(JSON.stringify(process.argv[2]==='server'?o.server:o[process.argv[3]]));\n`, { mode: 0o700 });
  f.create('calibration');
  f.s.put('project', 'project', project);
  assert.throws(() => f.call('claim', { task_id: 'calibration', expected_revision: 1 }, f.dev), /topology_mismatch/);
  assert.throws(() => f.call('rebind', { ...request, scope: undefined }, f.pm), /topology_mismatch/);
  const result = spawnSync(process.execPath, ['task-runtime/cli.mjs', 'rebind', '--db', f.path], {
    input: JSON.stringify({ ...request, project_id: 'project', operation_id: 'public-local-rebind', control_epoch: 0 }),
    encoding: 'utf8', timeout: 5000, env: { ...process.env, HC_TERMINAL_ID: f.pm.address,
      HC_MEMBER_OBSERVATION: observationFile, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).control_epoch, 0);
  const current = f.s.get('project', 'project');
  assert.equal(current.members[1].address, f.next.address);
  assert.deepEqual(current.member_holds, [member_holds[1]]);
  const calibrated = f.s.get('task', 'calibration');
  assert.throws(() => f.call('claim', { task_id: 'calibration', expected_revision: calibrated.revision }, f.next), /native_identity/);
  f.call('native', { kind: 'session_start', native_pid: process.pid, session_file, source: 'qa:synthetic member binding' }, f.next);
  const covered = f.call('coverage', { task_id: 'calibration', expected_revision: calibrated.revision,
    coverage: 'complete', source: 'qa:synthetic verified inputs' }, f.pm);
  const claimed = f.call('claim', { task_id: 'calibration', expected_revision: covered.revision }, f.next);
  assert.deepEqual(claimed.runs.at(-1).member, f.next);
  observations[f.dev.address].state = 'live';
  await assert.rejects(host.memberReplacement(project, request), /member_recovery/);
  observations[f.dev.address].state = 'finished'; observations[f.next.address].parent = 'unrelated';
  await assert.rejects(host.memberReplacement(project, request), /native_identity/);
  observations[f.next.address].parent = f.pm.address;
  writeFileSync(session_file, `${JSON.stringify({ type: 'session', id: 'wrong-uuid' })}\n`);
  await assert.rejects(host.memberReplacement(project, request), /native_identity/);
});
