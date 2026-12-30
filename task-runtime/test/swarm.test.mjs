import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fixture } from './tasks.test.mjs';
import { TaskStore } from '../store.mjs';
import { readTask } from '../task-read.mjs';
import { checkExecution } from '../hosts.mjs';
import { chooseStrategy } from '../lead.mjs';

function setup(t) {
  const f = fixture(t);
  const [a,b,other] = ['network','render','outside'].map((address, n) => ({ ...f.dev, address, session_id: `helper-${n}`, created_ms: n+10 }));
  f.call('rebind', { expected_revision: 1, source: 'fixture:join', parent: f.pm, members: [f.pm,f.dev,f.qa,a,b,other] }, f.pm);
  const project = () => f.s.get('project', 'project');
  const root = f.call('create', { task_id: 'feature', expected_revision: 0, goal: '按 PRD 持续交付', source: 'request:feature',
    acceptance: ['result'], owner: f.dev.address, reviewer: f.qa.address, resources: ['src'],
    contract: { write_scope: ['src/net', 'src/render'] }, next_action: 'deliver', notify_parent_result: true }, f.pm);
  const request = { task_id: root.task_id, expected_revision: root.revision, source: 'request:investigate', budget_minor: 5,
    max_parallel: 2, max_depth: 1, directions: [
      { task_id: 'A', goal: 'Network trace', member: a, resources: ['src/net'], write_scope: ['src/net'], limit_minor: 3 },
      { task_id: 'B', goal: 'Render trace', member: b, resources: ['src/render'], limit_minor: 2 }] };
  const show = (actor, fields, store = f.s) => readTask(store, project(), 'show', { project_id: 'project', actor, ...fields });
  const task = id => f.s.get('task', id);
  const step = (command, id, actor, fields = {}) => f.call(command, { task_id: id, expected_revision: task(id).revision,
    run_id: task(id).current_run_id, ...fields }, actor);
  const open = (fields = {}) => f.call('swarm-open', { ...request, ...fields }, f.pm);
  const handoff = id => f.s.all('delivery').find(d => d.task_id === id && d.state === 'queued');
  const submit = (id, actor, fields) => step('deliver', id, actor, { version: 'v1', check: 'trace:1', conclusion: 'reproduced',
    remaining: [], open_items: ['confirm on device'], cost_minor: 2, ...fields });
  const review = (id, result = 'pass') => {
    step('claim', id, f.qa, { delivery_id: handoff(id).delivery_id });
    return step('review', id, f.qa, { version: task(id).artifacts.at(-1).version, evidence: 'fixture:QA', result,
      covered: task(id).acceptance, next_action: 'recheck' });
  };
  return { ...f, a,b,other, project, root, request, open, show, step, task, submit, review, handoff };
}

test('Lead chooses by goal without creating tasks, granting authority or discarding project obligations', t => {
  for (const [goal, mode] of [['请另一个 Agent 看一段代码','Quick'],['一次性审查','Quick'],['多方向性能调查','Swarm'],
    ['从网络、渲染、数据处理三个方向排查性能','Swarm'],['按 PRD 持续交付，包含并行调查和独立验收','Project']]) {
    assert.equal(chooseStrategy({goal}).mode, mode);
  }
  assert.equal(chooseStrategy({ goal: '排查性能', directions: ['network','render'] }).mode, 'Swarm');
  assert.equal(chooseStrategy({ goal: '排查性能', directions: ['network','network'] }).mode, 'Quick');
  assert.equal(chooseStrategy({ goal: '一次排查', continuity: true }).mode, 'Project');
  assert.equal(chooseStrategy({ goal: '只排查1个方向' }).mode, 'Quick');
  assert.equal(chooseStrategy({ goal: '多个方向必须串行调查' }).mode, 'Quick');
  const f = setup(t), fields = { lead: true, task_id: 'feature', goal: '多方向性能调查' };
  const before = f.s.events();
  const advice = f.show(f.pm, fields);
  assert.equal(advice.mode, 'Project'); assert.equal(advice.strategy, 'Swarm'); assert.equal(advice.action, 'swarm-open');
  assert.equal(advice.notify_parent_result, true);
  assert.throws(() => f.show(f.a, fields), /lead_scope/);
  assert.throws(() => f.show(f.pm, { ...fields, board: true }), /collaboration_scope/);
  assert.deepEqual(before, f.s.events()); assert.deepEqual(f.task('feature'), f.root);
});

test('two branches reuse CAS, binding and independent QA before original responsible integrates and resumes', t => {
  const f = setup(t), ticket = f.open({ operation_id: 'one' });
  assert.deepEqual(f.open({ operation_id: 'one' }), ticket);
  assert.throws(() => f.step('claim', 'feature', f.dev), /swarm_pending/);
  assert.throws(() => f.step('claim', 'A', f.b), /swarm_identity/);
  f.step('claim', 'A', f.a); f.step('claim', 'B', f.b);
  assert.equal(f.s.all('reservation').filter(r => r.active).length, 2);
  assert.throws(() => checkExecution(f.s, 'project', f.a, 'bash'), /swarm_scope/);
  assert.throws(() => f.submit('A', f.a, { cost_minor: 4 }), /swarm_budget/);
  assert.throws(() => f.submit('B', f.b, { changes: [{ path: 'src/render/out', content: 'draft' }] }), /swarm_scope/);
  for (const path of ['src/net/../b', 'src/net2/file', '/src/net', 'src/net//out']) {
    assert.throws(() => f.submit('A', f.a, { changes: [{ path, content: 'draft' }] }), /swarm_scope/);
  }
  f.submit('A', f.a, { changes: [{ path: 'src/net/trace', content: 'draft' }] });
  f.submit('B', f.b);
  assert.throws(() => f.step('claim', 'A', f.qa), /delivery_required/);
  assert.throws(() => f.step('review', 'A', f.a, { result: 'pass' }), /role/);
  const fields = { swarm: true, task_id: 'feature' };
  assert.deepEqual(f.show(f.a, fields).branches.map(b => b.task_id), ['A']);
  assert.throws(() => f.show(f.other, fields), /swarm_identity/);
  assert.equal(f.show(f.qa, { task_id: 'A' }).delegation.reports[0].changes[0].content, 'draft');
  const merge = { swarm_id: ticket.swarm_id, summary: 'cross-checked both', next_action: 'Fix regression', source: 'fixture:merge' };
  assert.throws(() => f.step('swarm-integrate', 'feature', f.dev, merge), /swarm_pending/);
  f.review('A'); f.review('B');
  const other = TaskStore.openExisting(f.path);
  try { merge.results = f.show(f.dev, fields, other).results; } finally { other.close(); }
  assert.throws(() => f.step('swarm-integrate', 'feature', f.pm, merge), /swarm_responsible/);
  assert.throws(() => f.step('swarm-integrate', 'feature', f.dev, { ...merge, results: [] }), /swarm_results/);
  assert.equal(f.show(f.pm, { board: true, task_id: 'feature' }).rows[0].state, 'awaiting_integration');
  f.step('swarm-integrate', 'feature', f.dev, merge);
  const integrated = f.show(f.dev, fields).integration;
  assert.equal(integrated.spent_minor, 4); assert.equal(integrated.results[0].changes[0].content, 'draft');
  assert.deepEqual(integrated.results[1].open_items, ['confirm on device']);
  assert.deepEqual(f.task('feature'), { ...f.root, swarm_history: [ticket.swarm_id] });
  assert.equal(f.step('claim', 'feature', f.dev).state, 'active');
});

test('branch authority, depth and budget fail atomically before a member can work', t => {
  const f = setup(t), [a,b] = f.request.directions;
  for (const [fields, code] of [[{ max_depth: 2 },'swarm_limits'], [{ max_parallel: 0 },'swarm_limits'],
    [{ budget_minor: 4 },'swarm_budget'], [{ budget_minor: 5.5 },'swarm_budget'],
    [{ directions: [a,{...b, limit_minor: -1}] },'swarm_budget'], [{ directions: [a,{...b, member: f.qa}] },'swarm_identity'],
    [{ directions: [a,{...b, member: f.a}] },'swarm_identity'], [{ directions: [a,{...b, resources: ['src2']}] },'swarm_scope'],
    [{ directions: [a,{...b, resources: ['src'], write_scope: ['src']}] },'swarm_scope'],
    [{ directions: [a,{...b, member: {...f.b, created_ms: 99}}] },'identity']]) {
    assert.throws(() => f.open(fields), { code });
    assert.equal(f.task('A'), null); assert.deepEqual(f.task('feature'), f.root);
  }
  assert.throws(() => f.call('swarm-open', f.request, f.dev), /swarm_parent/);
  f.open();
  assert.throws(() => f.open({ task_id: 'A' }), /swarm_state/);
  assert.throws(() => f.step('assign', 'A', f.pm, { executor: f.b.address, source: 'test' }), /swarm_scope/);
  assert.throws(() => f.call('create', {task_id: 'sub',expected_revision: 0}, f.a), /swarm_scope/);
  assert.throws(() => f.call('enable', { expected_revision: f.project().revision, source: 'test' }, f.pm), /swarm_pending/);
});

test('limits and overlapping paths serialize real claims, including repair costs', t => {
  for (const overlap of [false,true]) {
    const f = setup(t), [a,b] = f.request.directions;
    f.open(overlap ? { directions: [a,{ ...b, resources: ['src/net/sub'] }] } : { max_parallel: 1 });
    f.step('claim', 'A', f.a);
    assert.throws(() => f.step('claim', 'B', f.b), { code: overlap ? 'resource_conflict' : 'swarm_parallel' });
    assert.equal(f.task('B').runs.length, 0);
    f.submit('A', f.a); f.review('A', 'fail');
    f.step('claim', 'A', f.a, { delivery_id: f.handoff('A').delivery_id });
    assert.throws(() => f.submit('A', f.a, { version: 'v2' }), /swarm_budget/);
    f.submit('A', f.a, { version: 'v2', cost_minor: 1 });
    assert.equal(f.task('A').delegation.spent_minor, 3);
    assert.equal(f.step('claim', 'B', f.b).state, 'active');
  }
});

test('a stale epoch cannot submit work or hide outstanding effects on cancellation', t => {
  const f = setup(t), { swarm_id } = f.open();
  f.step('claim', 'A', f.a);
  f.step('operation', 'A', f.a, { operation_ref: 'effect', outcome: 'unknown', evidence: 'unresolved' });
  f.call('pause', { expected_revision: f.project().revision, source: 'pause' }, f.pm);
  f.call('resume', { expected_revision: f.project().revision, source: 'resume' }, f.pm);
  assert.throws(() => f.submit('A', f.a), /swarm_stale/);
  f.step('swarm-cancel', 'feature', f.pm, { swarm_id, source: 'stop' });
  assert.equal(f.task('A').state, 'cancelled');
  const merge = { swarm_id, results: [['A', null],['B',null]], summary: 'unresolved', next_action: 'replan', source: 'test' };
  assert.throws(() => f.step('swarm-integrate','feature',f.dev, merge), /swarm_pending/);
  f.step('end', 'A', f.a, { reason: 'interrupted', source: 'confirmed' });
  assert.throws(() => f.step('swarm-integrate','feature', f.dev, merge), /swarm_pending/);
  f.step('operation', 'A', f.a, { operation_ref: 'effect', outcome: 'failed', evidence: 'verified' });
  assert.equal(f.step('swarm-integrate','feature', f.dev, merge).state, 'integrated');
  assert.equal(f.task('feature').state, 'ready');
});

test('a cancelled review stays reserved until its run ends, then the original unsent handoff is retired', t => {
  const f = setup(t), { swarm_id } = f.open();
  f.step('claim', 'A', f.a); f.step('claim', 'B', f.b);
  f.submit('A', f.a, { operation_id: 'report' });
  assert.throws(() => f.submit('B', f.b, { cost_minor: -1 }), /swarm_budget/);
  f.submit('B', f.b);
  const a = f.handoff('A'), b = f.handoff('B');
  f.step('claim', 'A', f.qa, { delivery_id: a.delivery_id });
  f.step('swarm-cancel', 'feature', f.pm, { swarm_id, source: 'cancel' });
  const merge = { swarm_id, results: [['A', null],['B', null]], summary: 'stopped', next_action: 'reassess', source: 'ack' };
  assert.throws(() => f.step('swarm-integrate', 'feature', f.dev, merge), /swarm_pending/);
  assert.equal(f.s.get('reservation','project:A').active, true);
  f.step('end', 'A', f.qa, { reason: 'interrupted', source: 'confirmed' });
  f.step('swarm-integrate', 'feature', f.dev, merge);
  for (const d of [a,b]) assert.equal(f.s.get('delivery', d.delivery_id).state, 'superseded');
  assert.deepEqual(f.show(f.dev, { swarm: true, task_id: 'feature' }).integration.results.flatMap(r => r.open_items), ['Network trace','Render trace']);
  assert.equal(f.step('claim', 'feature', f.dev).state, 'active');
});

test('offline CLI uses the same proposal, group and authority records', t => {
  const f = setup(t);
  const call = (command, fields, actor = f.pm) => {
    const r = spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path], { encoding: 'utf8',
      input: JSON.stringify({ project_id: 'project', actor, control_epoch: f.project().control_epoch, operation_id: `cli:${command}`, ...fields }) });
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
  };
  assert.equal(call('show', {lead: true, goal: '一次审查'}).mode, 'Quick');
  const ticket = call('swarm-open', f.request);
  assert.equal(call('show', {lead: true, task_id: 'feature'}).active_swarm, ticket.swarm_id);
  assert.equal(call('show', {swarm: true, task_id: 'feature'}, f.b).branches[0].task_id, 'B');
});
