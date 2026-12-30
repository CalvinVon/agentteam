import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixture } from './tasks.test.mjs';
import { recoveryContext, checkContext } from '../context.mjs';
import { hostSupport, resumeCommand } from '../hosts.mjs';

test('D01 stale epoch cannot resume even with current project revision', t => {
  const f = fixture(t); f.create();
  f.call('pause', { expected_revision: 1, source: 'pause' }, f.pm);
  assert.throws(() => f.call('resume', { expected_revision: 2, control_epoch: 0, source: 'stale' }, f.pm), /epoch_conflict/);
  assert.equal(f.s.get('project', 'project').paused, true);
});

test('TC9/TC11 recovery preserves latest restrictions, refreshes stale packets and never truncates', t => {
  const f = fixture(t); f.create();
  const before = recoveryContext(f.s, 'project', 'task');
  f.call('constraint', { task_id: 'task', expected_revision: 1, text: 'Test only after implementation approved', source: 'user:2', denied_actions: ['review'] }, f.pm);
  const refreshed = checkContext(f.s, before);
  assert.equal(refreshed.stale, true);
  assert.equal(refreshed.context.constraints[0].source, 'user:2');
  assert.throws(() => recoveryContext(f.s, 'project', 'task', 10), /context_too_large/);
  let task = f.call('claim', { task_id: 'task', expected_revision: 2 });
  task = f.call('deliver', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, version: 'v1', artifact: 'a1', check: 'c1', remaining: [] });
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.qa), /restricted/);
});

test('TC11 context CLI rejects a deleted local authority for goals and active constraints, including old packets', t => {
  for (const owner of ['goal', 'constraint']) {
    const f = fixture(t), file = join(dirname(f.path), 'authority.txt');
    writeFileSync(file, 'Current authority');
    const source = owner === 'goal' ? file : './authority.txt:1#restriction';
    f.call('create', { task_id: 'task', expected_revision: 0, goal: 'Recover current authority', source: owner === 'goal' ? source : 'request:1',
      acceptance: ['TC11'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'Inspect current authority' });
    const cli = fields => spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'context', '--db', f.path], {
      input: JSON.stringify({ project_id: 'project', task_id: 'task', actor: f.dev, ...fields }), encoding: 'utf8', timeout: 5000,
    });
    const initial = cli({});
    assert.equal(initial.status, 0, initial.stderr);
    const packet = JSON.parse(initial.stdout);
    f.call('constraint', { task_id: 'task', expected_revision: 1, text: 'Current restriction', source: owner === 'constraint' ? source : 'user:2' }, f.pm);
    const refreshed = cli({ packet });
    assert.equal(refreshed.status, 0, refreshed.stderr);
    assert.equal(JSON.parse(refreshed.stdout).stale, true);
    const task = f.s.get('task', 'task'), events = f.s.events();
    unlinkSync(file);
    for (const fields of [{}, { packet }]) {
      const missing = cli(fields);
      assert.equal(missing.status, 1, missing.stdout);
      const error = JSON.parse(missing.stderr);
      assert.equal(error.error, 'context_gap');
      assert(error.message.includes(source), error.message);
    }
    assert.deepEqual(f.s.get('task', 'task'), task);
    assert.deepEqual(f.s.events(), events);
  }
});

test('TC11 claim and recover reject missing authority atomically and succeed when the file is restored', t => {
  for (const command of ['claim', 'recover', 'review']) for (const owner of ['goal', 'constraint']) {
    const f = fixture(t), file = join(dirname(f.path), 'authority.txt');
    writeFileSync(file, 'Authority');
    const source = owner === 'goal' ? file : './authority.txt:1#restriction';
    let task = f.call('create', { task_id: 'task', expected_revision: 0, goal: 'Recover authority', source: owner === 'goal' ? source : 'request:1',
      acceptance: ['TC11'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'Inspect current authority' });
    if (owner === 'constraint') task = f.call('constraint', { task_id: 'task', expected_revision: task.revision,
      text: 'Current restriction', source }, f.pm);
    if (command === 'recover') {
      task = f.call('claim', { task_id: 'task', expected_revision: task.revision });
      task = f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
        operation_ref: 'existing-effect', outcome: 'unknown', evidence: 'No replay' });
    }
    if (command === 'review') {
      task = f.call('claim', { task_id: 'task', expected_revision: task.revision });
      task = f.call('deliver', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
        version: 'v1', artifact: 'build:v1', check: 'check:v1', remaining: [] });
    }
    const project = f.s.get('project', 'project'), events = f.s.events(), deliveries = f.s.all('delivery');
    const operations = f.s.db.prepare('SELECT COUNT(*) AS n FROM operations').get().n;
    const request = { project_id: 'project', task_id: 'task', operation_id: 'authority-retry',
      actor: command === 'claim' ? f.dev : command === 'review' ? f.qa : f.pm,
      expected_revision: task.revision, control_epoch: project.control_epoch, source: 'manual:recovery', next_action: 'Inspect authority',
      ...(command === 'review' ? { delivery_id: deliveries[0].delivery_id } : {}) };
    const cli = () => spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), command === 'review' ? 'claim' : command, '--db', f.path], {
      input: JSON.stringify(request), encoding: 'utf8', timeout: 5000,
    });
    unlinkSync(file);
    const rejected = cli();
    assert.equal(rejected.status, 1, rejected.stdout);
    const error = JSON.parse(rejected.stderr);
    assert.equal(error.error, 'context_gap');
    assert(error.message.includes(source), error.message);
    assert.deepEqual(f.s.get('task', 'task'), task);
    assert.deepEqual(f.s.get('project', 'project'), project);
    assert.deepEqual(f.s.events(), events);
    assert.deepEqual(f.s.all('delivery'), deliveries);
    assert.equal(f.s.db.prepare('SELECT COUNT(*) AS n FROM operations').get().n, operations);
    writeFileSync(file, 'Authority');
    const restored = cli();
    assert.equal(restored.status, 0, restored.stderr);
    const result = JSON.parse(restored.stdout);
    assert.equal(result.revision, task.revision + 1);
    assert.equal(result.state, command === 'claim' ? 'active' : command === 'review' ? 'review' : 'needs_coordination');
    if (command === 'recover') {
      assert.equal(result.runs.at(-1).last_operation.outcome, 'unknown');
    } else assert.equal(result.runs.at(-1).state, 'running');
  }
});

test('TC11 migration source lists resolve bare successors beside the preceding file and full paths from repo', t => {
  const cases = [
    ['.context/continuity-migration-source-v1/MIGRATION.md:28;acceptance.md:7-11',
      ['.context/continuity-migration-source-v1/MIGRATION.md', '.context/continuity-migration-source-v1/acceptance.md']],
    ['.context/continuity-migration-m2/sources/FREEZE.md;.context/continuity-migration-m2/B05.md',
      ['.context/continuity-migration-m2/sources/FREEZE.md', '.context/continuity-migration-m2/B05.md']],
    ['.context/continuity-migration-m4/sources/AUTOMATION-DECISION.md', ['.context/continuity-migration-m4/sources/AUTOMATION-DECISION.md']],
    ['./first.md:1;./second.md:2', ['first.md', 'second.md']],
    ['docs/source.md#scope;appendix.txt:2;other/more.md:3-4', ['docs/source.md', 'docs/appendix.txt', 'other/more.md']],
    ['./授权 中文 @v1(修正).txt', ['授权 中文 @v1(修正).txt']],
  ];
  for (const [source, files] of cases) for (const removed of files) {
    const f = fixture(t); f.create();
    const repo = dirname(f.path);
    for (const file of files) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), 'Authority');
    }
    // A same-name root file must not replace a missing same-directory shorthand.
    writeFileSync(join(repo, 'acceptance.md'), 'Unrelated root document');
    const task = f.call('constraint', { task_id: 'task', expected_revision: 1, text: 'Current restriction', source }, f.pm);
    const cli = (command, fields = {}) => spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), command, '--db', f.path], {
      input: JSON.stringify({ project_id: 'project', task_id: 'task', actor: f.dev, operation_id: `source-${command}`, expected_revision: task.revision,
        control_epoch: 0, source: 'manual:recovery', next_action: 'Inspect authority', ...fields }), encoding: 'utf8', timeout: 5000,
    });
    const initial = cli('context');
    assert.equal(initial.status, 0, initial.stderr);
    const packet = JSON.parse(initial.stdout);
    assert.equal(packet.constraints[0].source, source);
    const events = f.s.events();
    unlinkSync(join(repo, removed));
    for (const [command, fields] of [['context', {}], ['context', { packet }], ['claim', {}], ['recover', {}]]) {
      const result = cli(command, fields);
      assert.equal(result.status, 1, `${source}: ${removed}: ${result.stdout}`);
      const error = JSON.parse(result.stderr);
      assert.equal(error.error, 'context_gap');
      assert(error.message.includes(source), error.message);
    }
    assert.deepEqual(f.s.get('task', 'task'), task);
    assert.deepEqual(f.s.events(), events);
    writeFileSync(join(repo, removed), 'Authority');
    const accepted = cli('claim');
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).runs.at(-1).state, 'running');
  }
});

test('TC11 slash-containing opaque provenance remains usable through context, claim and recover', t => {
  const sources = [
    '原有效M1/F1/S1限制；用户要求自主决策下本轮B13/B14具体QA隔离窗口授权',
    '原W1已授权最终增量必要控制；研发已交U3-B12-DELTA.md；关联U6，不新增业务范围',
    'M1/F1/S1',
  ];
  for (const source of sources) {
    const f = fixture(t);
    let task = f.call('create', { task_id: 'task', expected_revision: 0, goal: 'Recover opaque provenance', source,
      acceptance: ['TC11'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'Inspect current inputs' });
    task = f.call('constraint', { task_id: 'task', expected_revision: task.revision, text: 'Keep scope', source }, f.pm);
    for (const command of ['context', 'claim', 'recover']) {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), command, '--db', f.path], {
        input: JSON.stringify({ project_id: 'project', task_id: 'task', operation_id: `opaque-${command}`, actor: f.dev,
          expected_revision: task.revision, control_epoch: 0, source, next_action: 'Inspect current inputs' }), encoding: 'utf8', timeout: 5000,
      });
      assert.equal(result.status, 0, result.stderr);
      const value = JSON.parse(result.stdout);
      assert.equal(value.source, source);
      assert.equal(value.constraints[0].source, source);
      if (command === 'context') assert.deepEqual(value.missing, []);
      else {
        task = value;
        assert.equal(task.state, command === 'claim' ? 'active' : 'needs_coordination');
      }
    }
  }
});

test('TC11 file URLs are checked while non-file source locators and inactive constraints retain their semantics', t => {
  const f = fixture(t); f.create();
  const file = join(dirname(f.path), 'authority with spaces.txt');
  const source = `${pathToFileURL(file).href}#restriction`;
  writeFileSync(file, 'Authority');
  let task = f.call('constraint', { task_id: 'task', expected_revision: 1, text: 'File restriction', source }, f.pm);
  const original = recoveryContext(f.s, 'project', 'task');
  assert.equal(original.constraints[0].source, source);
  unlinkSync(file);
  assert.throws(() => checkContext(f.s, original), { code: 'context_gap' });
  task = f.call('constraint', { task_id: 'task', expected_revision: task.revision, text: 'Directory is not an authority file',
    source: dirname(f.path), supersedes: task.constraints.find(c => c.active).id }, f.pm);
  assert.throws(() => recoveryContext(f.s, 'project', 'task'), { code: 'context_gap' });
  for (const locator of ['user:2', 'request:docs/authority.txt', 'omp:/missing/session.jsonl#input:1', 'https://example.test/authority', 'ledger.md@v1#task']) {
    task = f.call('constraint', { task_id: 'task', expected_revision: task.revision, text: 'Preserve locator', source: locator,
      supersedes: task.constraints.find(c => c.active).id }, f.pm);
    const context = recoveryContext(f.s, 'project', 'task');
    assert.equal(context.constraints[0].source, locator);
    assert.deepEqual(context.missing, []);
  }
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision });
  assert.equal(task.runs.at(-1).state, 'running');
  task = f.call('recover', { task_id: 'task', expected_revision: task.revision, source: 'manual:recovery', next_action: 'Inspect latest inputs' }, f.pm);
  assert.equal(task.state, 'needs_coordination');
});

test('TC10 unknown external operation requires effect verification before new run', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, operation_ref: 'external-1', outcome: 'unknown', evidence: 'timeout' });
  task = f.call('recover', { task_id: 'task', expected_revision: task.revision, source: 'restart', next_action: 'Resume remaining work' });
  assert.equal(task.state, 'needs_coordination');
  assert.match(recoveryContext(f.s, 'project', 'task').next_action, /Verify effect/);
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision }), /operation_unknown/);
});

test('long task recovery keeps recent native inputs and a reference instead of failing on size', t => {
  const f = fixture(t); f.create();
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'native:binding' });
  const task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const captured = { task_id: task.task_id, run_id: task.current_run_id };
  for (let n = 0; n < 1200; n++) f.call('native', { kind: 'input', captured, source: `native:input:${n}`, text: `Long task input ${n} ${'x'.repeat(100)}`, native_pid: 123 });
  const context = recoveryContext(f.s, 'project', 'task');
  assert.equal(context.native_inputs.length, 16);
  assert.equal(context.native_inputs_omitted, 1184);
  assert.equal(context.native_inputs_ref.command, 'show');
  assert.equal(context.native_inputs_ref.task_id, 'task');
  assert.equal(context.native_inputs_ref.native_inputs, true);
  const full = f.s.nativeInputs('project', 'task');
  assert.equal(full.count, 1200);
  assert.equal(full.events[0].text.includes('Long task input 0'), true);
  assert.equal(full.events.at(-1).text.includes('Long task input 1199'), true);
  assert.equal(full.revision, context.revision);
  assert.equal(full.control_epoch, context.control_epoch);
  assert.equal(context.native_inputs.at(-1).text.includes('Long task input 1199'), true);
  assert.equal(context.input_coverage, 'unknown');
  assert.equal(context.missing.length, 0);
  const refreshed = checkContext(f.s, context);
  assert.equal(refreshed.stale, false);
});

test('naturally ended run lets its own member record the verified effect without replay or overwrite', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, operation_ref: 'partial-write', outcome: 'unknown', evidence: 'exit 73, no confirmation' });
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, reason: 'natural', native: true, event_kind: 'agent_end', source: 'native:natural' });
  assert.equal(task.runs.at(-1).state, 'completed'); assert.equal(task.state, 'needs_coordination');
  const run_id = task.current_run_id;
  assert.match(recoveryContext(f.s, 'project', 'task').next_action, /Verify effect/);
  // Identity, the outstanding operation and control versions are still required.
  assert.throws(() => f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id, operation_ref: 'partial-write', outcome: 'confirmed', evidence: 'marker has expected content' }, f.qa), /role/);
  assert.throws(() => f.call('operation', { task_id: 'task', expected_revision: task.revision + 1, run_id, operation_ref: 'partial-write', outcome: 'confirmed', evidence: 'marker' }), /conflict/);
  assert.throws(() => f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id, operation_ref: 'different-operation', outcome: 'confirmed', evidence: 'marker' }), /operation_unknown/);
  assert.equal(f.s.get('task', 'task').runs.at(-1).last_operation.outcome, 'unknown');
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision }), /operation_unknown/);

  task = f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id, operation_ref: 'partial-write', outcome: 'confirmed', evidence: 'independent read shows QA_EFFECT_CREATED_ONCE' });
  assert.equal(task.runs.at(-1).last_operation.outcome, 'confirmed');
  assert.equal(task.runs.at(-1).state, 'completed'); assert.equal(task.runs.at(-1).last_operation.evidence, 'independent read shows QA_EFFECT_CREATED_ONCE');
  assert.equal(task.state, 'needs_coordination');
  assert.equal(task.revision, 5);
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision }), /state/);

  const coordination = f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.pm);
  task = f.call('coordinate', { task_id: 'task', expected_revision: coordination.revision, run_id: coordination.current_run_id, source: 'effect verified', next_action: 'Resume remaining work' }, f.pm);
  assert.equal(task.state, 'ready'); assert.equal(task.runs.at(-2).last_operation.outcome, 'confirmed');
  task = f.call('coverage', { task_id: 'task', expected_revision: task.revision, coverage: 'complete', source: 'parent verified remaining input' }, f.pm);
  task = f.call('recover', { task_id: 'task', expected_revision: task.revision, source: 'restart after verified effect', next_action: 'Resume remaining work' });
  assert.equal(task.state, 'ready');
  const resumed = f.call('claim', { task_id: 'task', expected_revision: task.revision });
  assert.equal(resumed.runs.at(-1).state, 'running'); assert.equal(resumed.runs.length, 3);
});

test('completed-run verification is limited to the latest run and never reopens or replaces it', t => {
  const f = fixture(t); f.create();
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, operation_ref: 'lost-write', outcome: 'unknown', evidence: 'no result' });
  task = f.call('end', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, reason: 'natural', native: true, event_kind: 'agent_end', source: 'native:natural' });
  const old_run = task.current_run_id;
  // An outstanding unknown blocks every new run, including coordination.
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.pm), /operation_unknown/);
  task = f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id: old_run, operation_ref: 'lost-write', outcome: 'failed', evidence: 'independent read shows no file' });
  assert.equal(task.runs.at(-1).state, 'completed');
  const coordination = f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.pm);
  task = f.call('coordinate', { task_id: 'task', expected_revision: coordination.revision, run_id: coordination.current_run_id, source: 'handled', next_action: 'Fresh attempt' }, f.pm);
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision });
  const fresh_run = task.current_run_id;
  assert.notEqual(fresh_run, old_run);
  assert.throws(() => f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id: old_run, operation_ref: 'lost-write', outcome: 'confirmed', evidence: 'later read' }), /role/);
  assert.equal(f.s.get('task', 'task').runs.at(-3).last_operation.outcome, 'failed');
});

test('TC12 capabilities remain host-specific, missing facts retain reconciliation owner', t => {
  const f = fixture(t); f.create();
  const p = f.call('capability', { expected_revision: 1, harness: 'omp', host_version: '19.2.1', source: 'probe:B01', facts: { user_stop: { status: 'unknown', evidence: 'CAP-03' }, resume: { status: 'unknown', evidence: 'CAP-03' } } }, f.qa);
  const support = hostSupport(p, f.dev);
  assert.equal(support.automatic, false); assert.equal(support.reconciliation_owner, f.pm.address);
  assert.equal(hostSupport(p, { ...f.dev, harness: 'codex' }).version, null);
  assert.throws(() => resumeCommand(p, f.s.get('task', 'task'), f.dev), /unsupported/);
  assert.throws(() => resumeCommand({ ...p, paused: true }, f.s.get('task', 'task'), f.dev), /paused/);
});

test('TC13 explicit rebind preserves history and fences old members and epochs', t => {
  const f = fixture(t); f.create();
  const p = f.call('rebind', { expected_revision: 1, source: 'user:new-parent', parent: { ...f.pm, session_id: 'new-parent' }, members: [{ ...f.pm, session_id: 'new-parent' }, { ...f.dev, session_id: 'new-dev' }, f.qa] }, f.pm);
  assert.equal(p.enabled, false); assert.equal(p.previous_bindings[0].parent.session_id, f.pm.session_id);
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: 1 }), /identity/);
  assert.equal(f.s.get('task', 'task').goal, 'Complete the goal');
});

test('D05 explicit terminal replacements migrate current roles and pending handoffs without rewriting history', t => {
  const f = fixture(t); f.create('work'); f.create('dependency');
  f.call('create', { task_id: 'review', expected_revision: 0, goal: 'Review release', source: 'request:review',
    acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, resources: ['release'], next_action: 'Prepare' });
  let review = f.call('claim', { task_id: 'review', expected_revision: 1 });
  review = f.call('deliver', { task_id: 'review', expected_revision: review.revision, run_id: review.current_run_id, version: 'v1', artifact: 'a1', check: 'c1', remaining: [] });
  const reviewDelivery = f.s.all('delivery').find(d => d.task_id === 'review');
  f.s.dispatchUpdate(reviewDelivery.delivery_id, 'unknown', 'send outcome unavailable');
  const waiting = f.call('wait', { task_id: 'dependency', expected_revision: 1, dependency_id: 'answer', provider: f.qa.address, condition: 'answer', version: 'v1', request: 'provide answer' });
  const oldDelivery = f.s.get('delivery', waiting.dependencies[0].delivery_id);
  const dev = { ...f.dev, address: 'new-dev', created_ms: 12 }, qa = { ...f.qa, address: 'new-qa', created_ms: 13 };
  const request = { expected_revision: 1, source: 'user:replace terminals', parent: f.pm, members: [f.pm, dev, qa] };
  assert.throws(() => f.call('rebind', request, f.pm), /rebind_mapping/);
  assert.equal(f.s.get('project', 'project').control_epoch, 0);
  assert.deepEqual(f.s.get('task', 'review'), review);
  assert.deepEqual(f.s.get('delivery', oldDelivery.delivery_id), oldDelivery);
  const p = f.call('rebind', { ...request, replacements: [{ from: f.dev.address, to: dev.address }, { from: f.qa.address, to: qa.address }] }, f.pm);
  assert.equal(p.enabled, false); assert.equal(p.control_epoch, 1);
  const migratedReview = f.s.get('task', 'review');
  assert.equal(migratedReview.owner, dev.address); assert.equal(migratedReview.reviewer, qa.address);
  assert.deepEqual(migratedReview.runs, review.runs); assert.deepEqual(migratedReview.artifacts, review.artifacts);
  assert.equal(f.s.get('delivery', reviewDelivery.delivery_id).state, 'unknown');
  assert.deepEqual(f.s.get('delivery', reviewDelivery.delivery_id).recipient, reviewDelivery.recipient);
  assert.throws(() => f.call('redeliver', { task_id: 'review', expected_revision: migratedReview.revision, delivery_id: reviewDelivery.delivery_id, evidence: 'replacement alone does not prove non-delivery' }, f.pm), /delivery_state/);
  const held = f.s.get('delivery', oldDelivery.delivery_id);
  assert.equal(held.state, 'held'); assert.deepEqual(held.recipient, oldDelivery.recipient); assert.deepEqual(held.rebound_recipient, qa);
  let dependency = f.s.get('task', 'dependency');
  assert.equal(dependency.dependencies[0].provider, qa.address);
  dependency = f.call('redeliver', { task_id: 'dependency', expected_revision: dependency.revision, delivery_id: held.delivery_id, evidence: 'old queued request never sent; replacement confirmed' }, f.pm);
  const newDelivery = f.s.get('delivery', dependency.dependencies[0].delivery_id);
  assert.notEqual(newDelivery.delivery_id, oldDelivery.delivery_id); assert.deepEqual(newDelivery.recipient, qa); assert.equal(newDelivery.control_epoch, 1);
  dependency = f.call('satisfy', { task_id: 'dependency', expected_revision: dependency.revision, dependency_id: 'answer', version: 'v1', evidence: 'answer received', next_action: 'use answer' }, qa);
  assert.equal(dependency.state, 'ready'); assert.equal(f.s.get('delivery', newDelivery.delivery_id).state, 'fulfilled');
  assert.throws(() => f.call('claim', { task_id: 'work', expected_revision: 2 }), /identity/);
  assert.equal(f.call('claim', { task_id: 'work', expected_revision: 2 }, dev).runs.at(-1).member.address, dev.address);
  const claimReview = { task_id: 'review', expected_revision: migratedReview.revision };
  assert.throws(() => f.call('claim', claimReview, qa), { code: 'delivery_unknown' });
  assert.equal(f.s.get('delivery', reviewDelivery.delivery_id).state, 'unknown');
  assert.deepEqual(f.s.get('task', 'review'), migratedReview);
  const retry = { task_id: 'review', expected_revision: migratedReview.revision,
    delivery_id: reviewDelivery.delivery_id, outcome: 'not_sent', evidence: 'transport:verified-not-sent' };
  const reconciled = f.call('redeliver', retry, f.pm);
  assert.throws(() => f.call('redeliver', { ...retry, expected_revision: reconciled.revision }, f.pm), { code: 'delivery_state' });
  const replacement = f.s.get('delivery', f.s.get('delivery', reviewDelivery.delivery_id).replaced_by);
  assert.deepEqual(replacement.recipient, qa);
  const requestReview = { task_id: 'review', expected_revision: reconciled.revision, delivery_id: replacement.delivery_id };
  assert.throws(() => f.call('claim', requestReview, qa), { code: 'resource_conflict' });
  assert.equal(f.s.get('delivery', replacement.delivery_id).state, 'queued');
  const work = f.s.get('task', 'work');
  f.call('deliver', { task_id: 'work', expected_revision: work.revision, run_id: work.current_run_id,
    version: 'v1', artifact: 'work:v1', check: 'work checked', remaining: [] }, dev);
  const claimed = f.call('claim', requestReview, qa);
  assert.deepEqual(claimed.runs.at(-1).member, qa);
  assert.equal(f.s.get('delivery', reviewDelivery.delivery_id).state, 'superseded');
});

test('same-UUID owner lineage preserves unassigned originals outside both task recovery entry points', t => {
  const f = fixture(t); f.create();
  const note = (member, text, operation_id) => {
    f.call('native', { kind: 'session_start', native_pid: 123, source: `binding:${operation_id}` }, member);
    f.call('native', { kind: 'prompt', native_pid: 123, source: `input:${operation_id}`, text, operation_id }, member);
  };
  note(f.dev, 'Original startup instruction', 'original-startup');
  note(f.qa, 'Unrelated reviewer instruction', 'reviewer-input');
  const middle = { ...f.dev, address: 'middle', created_ms: 20 };
  f.call('rebind', { expected_revision: 1, source: 'verified first replacement', parent: f.pm, members: [f.pm, middle, f.qa],
    replacements: [{ from: f.dev.address, to: middle.address }] }, f.pm);
  note(middle, 'Intermediate startup instruction', 'middle-startup');
  const current = { ...middle, address: 'current', created_ms: 30 };
  f.call('rebind', { expected_revision: 2, source: 'verified second replacement', parent: f.pm, members: [f.pm, current, f.qa],
    replacements: [{ from: middle.address, to: current.address }] }, f.pm);
  note(current, 'Current programmatic instruction', 'current-prompt');
  const before = f.s.all('native-event');
  const originals = before.filter(e => e.kind === 'prompt' && e.member.role === 'developer');
  assert.equal(originals.length, 3);
  assert.equal(originals.every(e => e.task_id === null), true);
  const full = f.s.nativeInputs('project', 'task'), context = recoveryContext(f.s, 'project', 'task');
  assert.deepEqual(full.events, []);
  assert.deepEqual(context.native_inputs, full.events);
  assert.equal(context.native_inputs_omitted, 0);
  assert.equal(context.input_coverage, 'unknown');
  assert.equal(originals.every(e => e.attribution === 'unknown'), true);
  assert.deepEqual(f.s.all('native-event'), before);
});

test('unassigned input never crosses session or native identity changes along replacement addresses', t => {
  for (const key of ['session_id', 'core_id', 'harness', 'machine']) {
    const f = fixture(t); f.create();
    f.call('native', { kind: 'session_start', native_pid: 123, source: 'old-binding' });
    f.call('native', { kind: 'prompt', native_pid: 123, source: 'old-input', text: 'Previous identity instruction' });
    const replacement = { ...f.dev, address: 'replacement', created_ms: 50, [key]: `changed-${key}` };
    f.call('rebind', { expected_revision: 1, source: 'different identity replacement', parent: f.pm, members: [f.pm, replacement, f.qa],
      replacements: [{ from: f.dev.address, to: replacement.address }] }, f.pm);
    assert.deepEqual(f.s.nativeInputs('project', 'task').events, []);
    assert.deepEqual(recoveryContext(f.s, 'project', 'task').native_inputs, []);
    assert.equal(f.s.all('native-event').some(e => e.text === 'Previous identity instruction'), true);
  }
  const f = fixture(t); f.create();
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'old-binding' });
  f.call('native', { kind: 'prompt', native_pid: 123, source: 'old-input', text: 'No replacement authorization' });
  const unrelated = { ...f.dev, address: 'unrelated', created_ms: 99 };
  const project = f.s.get('project', 'project'), task = f.s.get('task', 'task');
  f.s.put('project', 'project', { ...project, members: [f.pm, unrelated, f.qa] });
  f.s.put('task', 'task', { ...task, owner: unrelated.address });
  assert.deepEqual(f.s.nativeInputs('project', 'task').events, []);
  assert.deepEqual(recoveryContext(f.s, 'project', 'task').native_inputs, []);
});

test('returning to the original UUID through a different session cannot restore an unbound prompt', t => {
  const f = fixture(t); f.create();
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'old-binding' });
  f.call('native', { kind: 'prompt', native_pid: 123, source: 'old-input', text: 'Unbound original' });
  const different = { ...f.dev, address: 'different', created_ms: 50, session_id: 'another-session' };
  const renewed = { ...f.dev, address: 'renewed', created_ms: 51 };
  for (const [from, to, expected_revision] of [[f.dev, different, 1], [different, renewed, 2]]) {
    f.call('rebind', { expected_revision, source: 'explicit replacement', parent: f.pm, members: [f.pm, to, f.qa],
      replacements: [{ from: from.address, to: to.address }] }, f.pm);
  }
  assert.deepEqual(f.s.nativeInputs('project', 'task').events, []);
  assert.deepEqual(recoveryContext(f.s, 'project', 'task').native_inputs, []);
});
