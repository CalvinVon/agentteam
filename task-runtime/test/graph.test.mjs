import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fixture } from './tasks.test.mjs';

function two(t) {
  const f = fixture(t), up = f.create('up'), down = f.create('down');
  const set = (edges, revision = f.s.get('project', 'project').revision) => f.call('graph-set', {
    expected_revision: revision, source: 'qa:approved graph', nodes: ['up', 'down'], edges }, f.pm);
  const artifact = name => {
    const path = join(dirname(f.path), name);
    writeFileSync(path, `合成产物 ${name}\n`);
    return path;
  };
  return { ...f, up, down, set, artifact };
}

test('TC28 delivered edge dispatches one downstream handoff with the fixed upstream version', t => {
  const f = two(t); f.set([{ from: 'up', to: 'down', input: 'result', required_stage: 'delivered' }]);
  assert.equal(f.s.get('task', 'down').revision, 2);
  let up = f.call('claim', { task_id: 'up', expected_revision: 1 });
  up = f.call('deliver', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v1', artifact: f.artifact('up-v1'), check: 'qa:check', remaining: [] });
  const input = f.s.all('delivery').find(d => d.action === 'graph_input');
  assert.equal(input.recipient.address, f.dev.address); assert.equal(input.graph_input.inputs[0].version, 'v1');
  assert.equal(input.graph_input.inputs[0].stage, 'delivered'); assert.equal(input.state, 'queued');
  assert.equal(f.s.all('delivery').filter(d => d.action === 'graph_input').length, 1);
  const down = f.call('claim', { task_id: 'down', expected_revision: 2, delivery_id: input.delivery_id });
  assert.equal(down.runs.at(-1).delivery_id, input.delivery_id);
  assert.equal(f.s.get('delivery', input.delivery_id).state, 'claimed');
});

for (const state of ['queued', 'host_accepted', 'unknown']) {
  test(`TC28 B48-GRAPH-DUP same-version CLI review preserves the original ${state} delivered input`, t => {
    const f = two(t); f.set([{ from: 'up', to: 'down', input: 'result', required_stage: 'delivered' }]);
    let up = f.call('claim', { task_id: 'up', expected_revision: 1 });
    up = f.call('deliver', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
      version: 'v1', artifact: f.artifact('up-v1'), check: 'qa:check', remaining: [] });
    const input = f.s.all('delivery').find(d => d.action === 'graph_input');
    if (state !== 'queued') f.s.dispatchUpdate(input.delivery_id, state, { source: `qa:${state}` });
    const before = f.s.get('delivery', input.delivery_id);
    up = f.call('claim', { task_id: 'up', expected_revision: up.revision }, f.qa);
    const request = { project_id: 'project', operation_id: `review-${state}`, actor: f.qa, control_epoch: 0,
      task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id, version: 'v1',
      result: 'pass', evidence: 'qa:independent-v1', covered: up.acceptance };
    const result = spawnSync(process.execPath, ['task-runtime/cli.mjs', 'review', '--db', f.path], {
      input: JSON.stringify(request), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).state, 'done');
    assert.deepEqual(f.s.all('delivery').filter(d => d.action === 'graph_input'), [before]);
    assert.equal(before.graph_input.inputs[0].stage, 'delivered');
    if (state !== 'unknown') {
      const down = f.call('claim', { task_id: 'down', expected_revision: 2, delivery_id: input.delivery_id });
      assert.equal(down.runs.at(-1).delivery_id, input.delivery_id);
    }
  });
}

test('TC28 upstream repair keeps the first fixed input until an explicit TC30 graph version change', t => {
  const f = two(t);
  let sequence = 0;
  const cli = (command, fields, actor = f.dev) => {
    const result = spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path], {
      input: JSON.stringify({ project_id: 'project', operation_id: `synthetic-version-pin-${sequence++}`,
        actor, control_epoch: 0, ...fields }), encoding: 'utf8', timeout: 5000,
      env: { PATH: '/usr/bin:/bin', NODE_NO_WARNINGS: '1' } });
    assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
  };
  const edges = [{ from: 'up', to: 'down', input: 'result', required_stage: 'delivered' }];
  f.set(edges);
  let up = cli('claim', { task_id: 'up', expected_revision: 1 });
  up = cli('deliver', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v1', artifact: f.artifact('up-v1'), check: 'synthetic:check', remaining: [] });
  const firstDelivery = f.s.all('delivery').filter(d => d.action === 'graph_input');
  const firstEdges = f.s.all('graph-edge');
  assert.equal(firstDelivery.length, 1);
  assert.equal(firstDelivery[0].state, 'queued');
  assert.equal(firstDelivery[0].graph_input.inputs[0].version, 'v1');
  up = cli('claim', { task_id: 'up', expected_revision: up.revision }, f.qa);
  up = cli('review', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v1', result: 'fail', covered: [], evidence: 'synthetic:repair-required', next_action: 'synthetic:deliver-v2' }, f.qa);
  up = cli('claim', { task_id: 'up', expected_revision: up.revision });
  up = cli('deliver', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v2', artifact: f.artifact('up-v2'), check: 'synthetic:check', remaining: [] });
  const reopened = cli('show', { task_id: 'up' });
  assert.deepEqual(reopened.artifacts.map(artifact => artifact.version), ['v1', 'v2']);
  assert.deepEqual(reopened.reviews.map(review => [review.version, review.result]), [['v1', 'fail']]);
  assert.equal(f.s.get('project', 'project').graph.version, 1);
  assert.deepEqual(f.s.all('delivery').filter(d => d.action === 'graph_input'), firstDelivery);
  assert.deepEqual(f.s.all('graph-edge'), firstEdges);

  const graph = f.set(edges).graph;
  up = cli('claim', { task_id: 'up', expected_revision: up.revision }, f.qa);
  cli('review', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v2', result: 'pass', covered: up.acceptance, evidence: 'synthetic:independent-v2' }, f.qa);
  const inputs = f.s.all('delivery').filter(d => d.action === 'graph_input');
  assert.equal(inputs.length, 2);
  assert.deepEqual(f.s.get('delivery', firstDelivery[0].delivery_id), { ...firstDelivery[0],
    state: 'superseded', reconciliation: 'Task graph contract changed' });
  const current = inputs.find(d => d.graph_input.graph_id === graph.graph_id);
  assert.equal(graph.version, 2);
  assert.equal(current.state, 'queued');
  assert.equal(current.graph_input.inputs[0].version, 'v2');
  assert.equal(f.s.get('project', 'project').enabled, false);
});

test('TC28 another graph branch cannot reset an already sent fixed input', t => {
  const f = two(t); f.create('other'); f.create('other-down');
  f.call('graph-set', { expected_revision: 1, source: 'qa:two independent branches',
    nodes: ['up', 'down', 'other', 'other-down'], edges: [
      { from: 'up', to: 'down', input: 'result', required_stage: 'delivered' },
      { from: 'other', to: 'other-down', input: 'result', required_stage: 'delivered' }] }, f.pm);
  let up = f.call('claim', { task_id: 'up', expected_revision: 1 });
  f.call('deliver', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v1', artifact: f.artifact('up-v1'), check: 'qa:check', remaining: [] });
  const input = f.s.all('delivery').find(d => d.action === 'graph_input');
  f.s.dispatchUpdate(input.delivery_id, 'host_accepted', { source: 'qa:sent' });
  const before = f.s.get('delivery', input.delivery_id);
  let other = f.call('claim', { task_id: 'other', expected_revision: 1 });
  f.call('deliver', { task_id: 'other', expected_revision: other.revision, run_id: other.current_run_id,
    version: 'other-v1', artifact: f.artifact('other-v1'), check: 'qa:check', remaining: [] });
  assert.deepEqual(f.s.get('delivery', input.delivery_id), before);
  const second = f.s.all('delivery').find(d => d.action === 'graph_input' && d.task_id === 'other-down');
  assert.equal(second.graph_input.inputs[0].version, 'other-v1'); assert.equal(second.state, 'queued');
});

test('TC31 mixed delivered and accepted inputs join once after independent same-version review', t => {
  const f = two(t); f.set([
    { from: 'up', to: 'down', input: 'artifact', output_key: 'result', required_stage: 'delivered' },
    { from: 'up', to: 'down', input: 'approval', output_key: 'result', required_stage: 'accepted' }]);
  let up = f.call('claim', { task_id: 'up', expected_revision: 1 });
  up = f.call('deliver', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v1', artifact: f.artifact('up-v1'), check: 'qa:check', remaining: [] });
  assert.equal(f.s.all('delivery').some(d => d.action === 'graph_input'), false);
  up = f.call('claim', { task_id: 'up', expected_revision: up.revision }, f.qa);
  f.call('review', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v1', result: 'pass', evidence: 'qa:independent-v1', covered: up.acceptance }, f.qa);
  const inputs = f.s.all('delivery').filter(d => d.action === 'graph_input');
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0].graph_input.inputs.map(input => [input.input, input.version, input.stage]),
    [['artifact', 'v1', 'delivered'], ['approval', 'v1', 'accepted']]);
});

test('TC31 accepted edge waits for independent same-version complete review; duplicate satisfaction never duplicates handoff', t => {
  const f = two(t); f.set([{ from: 'up', to: 'down', input: 'result', required_stage: 'accepted' }]);
  let up = f.call('claim', { task_id: 'up', expected_revision: 1 });
  up = f.call('deliver', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v1', artifact: f.artifact('up-v1'), check: 'qa:focused', remaining: [] });
  assert.equal(f.s.all('delivery').some(d => d.action === 'graph_input'), false);
  up = f.call('claim', { task_id: 'up', expected_revision: up.revision }, f.qa);
  const review_run = up.current_run_id;
  up = f.call('review', { task_id: 'up', expected_revision: up.revision, run_id: review_run, version: 'v1',
    result: 'pass', evidence: 'qa:independent-v1', covered: up.acceptance }, f.qa);
  const inputs = f.s.all('delivery').filter(d => d.action === 'graph_input');
  assert.equal(inputs.length, 1); assert.equal(inputs[0].graph_input.inputs[0].stage, 'accepted');
  assert.equal(f.s.all('delivery').filter(d => d.action === 'graph_input').length, 1);
  assert.equal(f.s.get('task', 'up').state, 'done');
});

test('TC29 unknown nodes, self loops, duplicate edges and multi-node cycles reject without graph/outbox mutation', t => {
  const f = two(t), before = JSON.stringify({ tasks: f.s.all('task'), deliveries: f.s.all('delivery') });
  const base = { expected_revision: 1, source: 'qa:bad graph', nodes: ['up', 'down'] };
  assert.throws(() => f.call('graph-set', { ...base, edges: [{ from: 'up', to: 'missing', input: 'x', required_stage: 'delivered' }] }, f.pm), /graph/);
  assert.throws(() => f.call('graph-set', { ...base, edges: [{ from: 'up', to: 'up', input: 'x', required_stage: 'delivered' }] }, f.pm), /graph/);
  assert.throws(() => f.call('graph-set', { ...base, edges: [{ from: 'up', to: 'down', input: 'x', required_stage: 'delivered' },
    { from: 'up', to: 'down', input: 'x', required_stage: 'accepted' }] }, f.pm), /graph/);
  assert.throws(() => f.call('graph-set', { ...base, edges: [{ from: 'up', to: 'down', input: 'x', required_stage: 'delivered' },
    { from: 'down', to: 'up', input: 'y', required_stage: 'delivered' }] }, f.pm), /graph_cycle/);
  assert.equal(JSON.stringify({ tasks: f.s.all('task'), deliveries: f.s.all('delivery') }), before);
  assert.equal(f.s.get('project', 'project').graph, undefined);
});

test('TC30 a new graph version supersedes only queued fixed inputs and preserves old run/artifact history', t => {
  const f = two(t);
  f.set([{ from: 'up', to: 'down', input: 'result', required_stage: 'delivered' }]);
  let up = f.call('claim', { task_id: 'up', expected_revision: 1 });
  up = f.call('deliver', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v1', artifact: f.artifact('up-v1'), check: 'qa:check', remaining: [] });
  const old = f.s.all('delivery').find(d => d.action === 'graph_input');
  const oldArtifact = f.s.get('task', 'up').artifacts[0];
  f.set([{ from: 'up', to: 'down', input: 'result', required_stage: 'delivered' }], 2);
  assert.equal(f.s.get('delivery', old.delivery_id).state, 'superseded');
  assert.equal(f.s.get('task', 'down').revision, 3); assert.equal(f.s.get('project', 'project').graph.version, 2);
  assert.deepEqual(f.s.get('task', 'up').artifacts[0], oldArtifact);
  assert.throws(() => f.call('claim', { task_id: 'down', expected_revision: 3, delivery_id: old.delivery_id }), /stale_delivery|delivery_state/);
  assert.equal(f.s.get('task', 'up').runs.at(-1).state, 'completed');
});
