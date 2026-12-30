import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../../task-runtime/store.mjs';
import { Store } from '../store.mjs';
import { Collector } from '../collector.mjs';
import { normalize } from '../normalize.mjs';

test('WT7 legacy projection and generation change retain evidence until a current run observation arrives', t => {
  const f = setup(t);
  f.tasks.put('reservation', 'project:task-1', {active: true});
  f.call('claim', {task_id: 'task-1', expected_revision: 1});
  const record = f.tasks.events().at(-1).public[0];
  const cursor = generation => ({team: f.source.team, generation, status: 'available'});
  const emit = (r, generation) => f.store.commit(f.source.id, normalize(r, f.source, {generation, offset: 1}), cursor(generation));
  function snapshot(label, executing, generation, current) {
    const {tasks: [card], executionSummary: summary} = f.store.snapshot();
    console.log(JSON.stringify({label, card, summary}));
    assert.equal(card.reservation_active, true);
    assert.equal(summary.reservations, 1);
    assert.deepEqual([card.execution, card.observed_generation, card.source_generation, summary.executing, summary.members, summary.unknown, summary.incomplete],
      [executing ? 'executing' : 'unknown', generation, current, executing, executing, 1 - executing, !executing]);
    return card;
  }
  emit({...record, projection_version: undefined}, 1);
  snapshot('legacy', 0, 1, 1);
  const fresh = {...record, event_id: 'verified', revision: record.revision + 1};
  emit(fresh, 1);
  const first = snapshot('current', 1, 1, 1);
  f.store.commit(f.source.id, [], cursor(2));
  const last = snapshot('generation-gap', 0, 1, 2);
  assert.equal(last.evidenceId, first.evidenceId); assert.equal(last.at, first.at);
  emit(fresh, 2); emit(fresh, 2);
  const restored = snapshot('restored', 1, 2, 2);
  emit({...fresh, event_id: 'missing-runs', revision: fresh.revision + 1, at: restored.at + 1000, execution_runs: undefined}, 2);
  const degraded = snapshot('missing-runs', 0, 2, 2);
  assert.equal(degraded.revision, fresh.revision + 1);
  const expected = {source: restored.source, generation: 2, revision: restored.revision, at: restored.at, evidenceId: restored.evidenceId};
  assert.deepEqual(degraded.last_trusted_observation, expected);
  assert.notEqual(degraded.evidenceId, restored.evidenceId);
  assert.equal(degraded.at, restored.at + 1000);
  assert.equal(f.store.snapshot({from: degraded.at}).tasks[0].last_trusted_observation, null);
  assert.deepEqual(f.store.snapshot({to: restored.at}).tasks[0].last_trusted_observation, expected);
  emit({...fresh, revision: degraded.revision + 1, event_id: 'gap-again', at: degraded.at + 1, execution_runs: undefined}, 2);
  emit({...fresh, revision: degraded.revision + 2, event_id: 'late-old', at: degraded.at + 2}, 1);
  assert.deepEqual(f.store.snapshot().tasks[0].last_trusted_observation, expected);
  const recovered = {...fresh, revision: degraded.revision + 3, event_id: 'valid-again', at: degraded.at + 3};
  emit(recovered, 2); emit(recovered, 2);
  const current = snapshot('valid-again', 1, 2, 2);
  assert.equal(current.last_trusted_observation.evidenceId, current.evidenceId);
  assert.equal(current.last_trusted_observation.at, recovered.at);
});

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-task-view-'))), path = join(root, 'tasks.sqlite');
  const tasks = new TaskStore(path), store = new Store(join(root, 'observatory.sqlite'));
  const members = ['pm', 'developer', 'tester'].map((role, n) => ({ role, address: `t${n}`, core_id: 'isolation', machine: 'local', created_ms: n + 1, harness: 'omp', session_id: `s${n}` }));
  let n = 0;
  const call = (command, fields, actor = members[1]) => tasks.execute(command, { operation_id: `op${n++}`, project_id: 'project', control_epoch: 0, actor, ...fields });
  call('init', { team_id: 'isolation', repo: root, parent: members[0], members, mode: 'offline', source: 'PRIVATE_INIT' }, members[0]);
  call('create', { task_id: 'task-1', expected_revision: 0, owner: 't1', reviewer: 't2', goal: 'PRIVATE_GOAL', source: 'PRIVATE_SOURCE', acceptance: ['PRIVATE_ACCEPTANCE'], next_action: 'PRIVATE_ACTION' });
  const source = { id: 'tasks', format: 'task-runtime', path, team: 'isolation', project: 'project' };
  const collector = new Collector(store, { sources: [source] });
  t.after(() => { collector.close(); store.close(); tasks.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, tasks, store, collector, source, call, members };
}

test('TC19 task/run/delivery remain distinct and raw task content never reaches observer', t => {
  const f = setup(t);
  let task = f.call('claim', { task_id: 'task-1', expected_revision: 1 });
  task = f.call('deliver', { task_id: 'task-1', expected_revision: task.revision, run_id: task.current_run_id, version: 'PRIVATE_VERSION', artifact: 'PRIVATE_ARTIFACT', check: 'PRIVATE_CHECK', remaining: [] });
  const before = f.tasks.events().length;
  f.collector.scan();
  const snapshot = f.store.snapshot();
  assert.equal(snapshot.tasks[0].state, 'review'); assert.equal(snapshot.tasks[0].run.state, 'completed'); assert.equal(snapshot.tasks[0].deliveries[0].state, 'queued');
  assert.equal(snapshot.tasks[0].responsible, 't1'); assert.equal(snapshot.tasks[0].executor, 't1');
  assert.equal(snapshot.members[0].fields.status, undefined);
  assert.equal(snapshot.tasks[0].acceptance[0].covered, false);
  assert.ok(!JSON.stringify(snapshot).includes('PRIVATE_'));
  assert.ok(!JSON.stringify(f.store.evidence(snapshot.tasks[0].evidenceId)).includes('PRIVATE_'));
  assert.equal(f.tasks.events().length, before);
});

test('TC20 absent task source is unknown, not proof of zero tasks', t => {
  const f = setup(t);
  assert.equal(f.store.snapshot().taskCoverage, 'unknown');
  f.collector.scan();
  assert.equal(f.store.snapshot({ team: 'uncovered' }).taskCoverage, 'unknown');
});

test('TC21 observer restart catches durable events once and failure does not stop task writes', t => {
  const f = setup(t); f.collector.scan();
  const before = f.store.sequence();
  f.collector.scan(); assert.equal(f.store.sequence(), before);
  const task = f.call('claim', { task_id: 'task-1', expected_revision: 1 });
  const unavailable = new Collector(f.store, { sources: [{ ...f.source, path: join(f.root, 'missing.sqlite') }] });
  unavailable.scan(); unavailable.close();
  f.call('operation', { task_id: 'task-1', expected_revision: task.revision, run_id: task.current_run_id, operation_ref: 'operation', outcome: 'confirmed', evidence: 'PRIVATE_EVIDENCE' });
  const restarted = new Collector(f.store, { sources: [f.source] }); restarted.scan();
  const snapshot = f.store.snapshot();
  assert.equal(snapshot.tasks[0].revision, 3);
  assert.equal(snapshot.sources[0].status, 'available');
  assert.equal(snapshot.tasks.length, 1);
  const seq = f.store.sequence(); restarted.scan(); assert.equal(f.store.sequence(), seq); restarted.close();
});
