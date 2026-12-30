import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fixture } from './tasks.test.mjs';

function graphFixture(t) {
  const f = fixture(t);
  let sequence = 0;
  const request = (command, fields, actor = f.dev) => spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path], {
    input: JSON.stringify({ project_id: 'project', operation_id: `graph-claim-${sequence++}`, actor,
      control_epoch: f.s.get('project', 'project').control_epoch, ...fields }),
    encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin', NODE_NO_WARNINGS: '1' } });
  const cli = (command, fields, actor) => {
    const result = request(command, fields, actor);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const snapshot = () => ({
    records: f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    operations: f.s.db.prepare('SELECT * FROM operations ORDER BY id').all(),
    events: f.s.db.prepare('SELECT * FROM events ORDER BY seq').all(),
  });
  const reject = (task_id, code, extra = {}) => {
    const before = snapshot();
    const result = request('claim', { task_id, expected_revision: f.s.get('task', task_id).revision, ...extra });
    assert.equal(result.status, 1, `Unexpected claim: ${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, new RegExp(code));
    assert.deepEqual(snapshot(), before, 'Rejected claim changed records, operations or events');
  };
  const deliver = (id, version) => {
    const task = cli('claim', { task_id: id, expected_revision: f.s.get('task', id).revision });
    const artifact = join(dirname(f.path), `${id}-${version}`);
    writeFileSync(artifact, `合成 ${id} ${version}\n`);
    return cli('deliver', { task_id: id, expected_revision: task.revision, run_id: task.current_run_id,
      version, artifact, check: 'synthetic:check', remaining: [] });
  };
  const pass = id => {
    const task = cli('claim', { task_id: id, expected_revision: f.s.get('task', id).revision }, f.qa);
    return cli('review', { task_id: id, expected_revision: task.revision, run_id: task.current_run_id,
      version: task.artifacts.at(-1).version, result: 'pass', evidence: 'synthetic:independent-review', covered: task.acceptance }, f.qa);
  };
  return { ...f, cli, reject, deliver, pass };
}

test('GRAPH-CLAIM-UNSATISFIED-1 CLI blocks missing, delivered-only accepted, and partial joins atomically', t => {
  const f = graphFixture(t);
  for (const id of ['up', 'other', 'down']) f.create(id);
  f.cli('graph-set', { expected_revision: 1, source: 'synthetic:accepted graph', nodes: ['up', 'other', 'down'], edges: [
    { from: 'up', to: 'down', input: 'result', required_stage: 'accepted' },
    { from: 'other', to: 'down', input: 'additional', required_stage: 'delivered' },
  ] }, f.pm);
  assert.equal(f.s.get('project', 'project').enabled, false);
  assert.deepEqual(f.s.get('task', 'up').artifacts, []);
  assert.deepEqual(f.s.get('task', 'up').reviews, []);
  f.reject('down', 'graph_dependency');
  f.deliver('up', 'v1');
  f.reject('down', 'graph_dependency');
  f.pass('up');
  f.reject('down', 'graph_dependency');
  f.deliver('other', 'other-v1');
  const down = f.cli('claim', { task_id: 'down', expected_revision: 2 });
  assert.equal(down.state, 'active');
  assert.deepEqual(down.runs.at(-1).graph_input.inputs.map(input => [input.from, input.version, input.stage]),
    [['up', 'v1', 'accepted'], ['other', 'other-v1', 'delivered']]);
});

for (const withDelivery of [false, true]) {
  test(`GRAPH-CLAIM fixed input and pause survive CLI claim delivery=${withDelivery}`, t => {
    const f = graphFixture(t);
    f.create('up'); f.create('down');
    const edges = [{ from: 'up', to: 'down', input: 'result', required_stage: 'delivered' }];
    const graph = f.cli('graph-set', { expected_revision: 1, source: 'synthetic:graph', nodes: ['up', 'down'], edges }, f.pm).graph;
    f.deliver('up', 'v1');
    const delivery = f.s.all('delivery').find(d => d.action === 'graph_input');
    let up = f.cli('claim', { task_id: 'up', expected_revision: f.s.get('task', 'up').revision }, f.qa);
    up = f.cli('review', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
      version: 'v1', result: 'fail', covered: [], evidence: 'synthetic:repair', next_action: 'synthetic:v2' }, f.qa);
    f.deliver('up', 'v2');
    assert.equal(f.s.get('task', 'up').artifacts.at(-1).version, 'v2');
    if (!withDelivery) {
      f.cli('pause', { expected_revision: f.s.get('project', 'project').revision, source: 'synthetic:pause' }, f.pm);
      f.reject('down', 'paused');
      f.cli('resume', { expected_revision: f.s.get('project', 'project').revision, source: 'synthetic:resume' }, f.pm);
    }
    const down = f.cli('claim', { task_id: 'down', expected_revision: 2,
      ...(withDelivery ? { delivery_id: delivery.delivery_id } : {}) });
    const reopened = f.cli('show', { task_id: 'down' });
    assert.equal(down.state, 'active');
    assert.deepEqual(down.runs.at(-1).graph_input, delivery.graph_input);
    assert.equal(down.runs.at(-1).graph_input.graph_id, graph.graph_id);
    assert.equal(down.runs.at(-1).graph_input.inputs[0].version, 'v1');
    assert.equal(reopened.runs.at(-1).run_id, down.current_run_id);
    assert.deepEqual(f.s.get('task', 'down').runs.at(-1).graph_input, delivery.graph_input);
  });
}

test('GRAPH-CLAIM graph acceptance does not satisfy an independent manual dependency', t => {
  const f = graphFixture(t);
  f.create('up'); f.create('down');
  f.cli('graph-set', { expected_revision: 1, source: 'synthetic:graph', nodes: ['up', 'down'], edges: [
    { from: 'up', to: 'down', input: 'result', required_stage: 'accepted' }] }, f.pm);
  const waiting = f.cli('wait', { task_id: 'down', expected_revision: 2, dependency_id: 'manual', provider: f.pm.address,
    condition: 'synthetic:parent must supply approval', version: 'manual-v1', request: 'synthetic:await approval' });
  f.deliver('up', 'v1'); f.pass('up');
  assert.equal(f.s.get('task', 'down').state, 'waiting');
  assert.equal(f.s.get('task', 'down').dependencies[0].state, 'waiting');
  f.reject('down', 'state');
  const ready = f.cli('satisfy', { task_id: 'down', expected_revision: waiting.revision, dependency_id: 'manual',
    version: 'manual-v1', evidence: 'synthetic:parent approval', next_action: 'synthetic:use approved input' }, f.pm);
  assert.equal(ready.state, 'ready');
  const down = f.cli('claim', { task_id: 'down', expected_revision: ready.revision });
  assert.equal(down.state, 'active');
  assert.equal(down.dependencies[0].evidence, 'synthetic:parent approval');
  assert.equal(down.runs.at(-1).graph_input.inputs[0].version, 'v1');
});

test('GRAPH-CLAIM old graph satisfaction cannot authorize a new graph revision', t => {
  const f = graphFixture(t);
  f.create('up'); f.create('down');
  const fields = { source: 'synthetic:graph', nodes: ['up', 'down'], edges: [
    { from: 'up', to: 'down', input: 'result', required_stage: 'delivered' }] };
  f.cli('graph-set', { ...fields, expected_revision: 1 }, f.pm);
  f.deliver('up', 'v1');
  const old = f.s.all('graph-edge');
  const delivery = f.s.all('delivery').find(d => d.action === 'graph_input');
  f.cli('graph-set', { ...fields, expected_revision: 2 }, f.pm);
  f.reject('down', 'graph_dependency');
  assert.deepEqual(f.s.all('graph-edge'), old);
  assert.equal(f.s.get('delivery', delivery.delivery_id).state, 'superseded');
});
