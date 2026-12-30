import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fixture } from './tasks.test.mjs';

function outputFixture(t, stage = 'delivered') {
  const f = fixture(t);
  let sequence = 0;
  const request = (command, fields, actor = f.dev) => spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path], {
    input: JSON.stringify({ project_id: 'project', operation_id: `output-${sequence++}`, actor,
      control_epoch: f.s.get('project', 'project').control_epoch, ...fields }),
    encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin', NODE_NO_WARNINGS: '1' } });
  const cli = (command, fields, actor) => {
    const result = request(command, fields, actor);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  f.create('up'); f.create('down');
  cli('graph-set', { expected_revision: 1, source: 'synthetic:two output graph', nodes: ['up', 'down'], edges: [
    { from: 'up', to: 'down', input: 'manifest', required_stage: stage },
    { from: 'up', to: 'down', input: 'report', required_stage: stage },
  ] }, f.pm);
  const deliver = (version, output_key) => {
    const up = cli('claim', { task_id: 'up', expected_revision: f.s.get('task', 'up').revision });
    const artifact = join(dirname(f.path), version);
    writeFileSync(artifact, `合成输出 ${version}\n`);
    return cli('deliver', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
      version, artifact, check: 'synthetic:check', remaining: [],
      ...(output_key === undefined ? {} : { output_key }) });
  };
  const review = result => {
    const up = cli('claim', { task_id: 'up', expected_revision: f.s.get('task', 'up').revision }, f.qa);
    return cli('review', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
      version: up.artifacts.at(-1).version, result, evidence: 'synthetic:independent',
      covered: result === 'pass' ? up.acceptance : [], next_action: 'synthetic:continue outputs' }, f.qa);
  };
  return { ...f, cli, request, deliver, review, inputs: () => f.s.all('delivery').filter(d => d.action === 'graph_input') };
}

test('GRAPH-OUTPUT-MISMATCH-1 exact manifest does not satisfy report; both actual outputs join once', t => {
  const f = outputFixture(t);
  const manifest = f.deliver('manifest-v1', 'manifest');
  assert.equal(f.s.all('graph-edge').length, 1, 'One output must not broadcast to both edges');
  assert.equal(f.s.all('graph-edge')[0].input, 'manifest');
  assert.equal(manifest.artifacts[0].output_key, 'manifest');
  assert.equal(f.inputs().length, 0);
  f.review('fail');
  const report = f.deliver('report-v1', 'report');
  assert.equal(report.artifacts.at(-1).output_key, 'report');
  assert.equal(f.s.all('graph-edge').length, 2);
  assert.equal(f.inputs().length, 1);
  const first = f.inputs()[0];
  assert.deepEqual(first.graph_input.inputs.map(input => [input.input, input.version]),
    [['manifest', 'manifest-v1'], ['report', 'report-v1']]);
  f.review('pass');
  assert.deepEqual(f.inputs(), [first]);
  const edge = f.s.db.prepare("SELECT id,body FROM records WHERE kind='graph-edge' AND json_extract(body,'$.input')='manifest'").get();
  const original = JSON.parse(edge.body);
  for (const output_key of [undefined, 'report']) {
    f.s.put('graph-edge', edge.id, { ...original, output_key });
    const denied = f.request('claim', { task_id: 'down', expected_revision: 2 });
    assert.equal(denied.status, 1);
    assert.equal(JSON.parse(denied.stderr).error, 'graph_dependency');
    assert.equal(f.s.get('task', 'down').runs.length, 0);
    assert.deepEqual(f.inputs(), [first]);
  }
  f.s.put('graph-edge', edge.id, original);
  const down = f.cli('claim', { task_id: 'down', expected_revision: f.s.get('task', 'down').revision });
  assert.deepEqual(down.runs.at(-1).graph_input, first.graph_input);
});

for (const output_key of [undefined, 'other']) {
  test(`GRAPH-OUTPUT ambiguous or unmatched output ${output_key} leaves graph unresolved`, t => {
    const f = outputFixture(t);
    f.deliver('unmatched-v1', output_key);
    assert.deepEqual(f.s.all('graph-edge'), []);
    assert.equal(f.inputs().length, 0);
    f.review('pass');
    assert.deepEqual(f.s.all('graph-edge'), []);
    assert.equal(f.inputs().length, 0);
    const result = f.request('claim', { task_id: 'down', expected_revision: 2 });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stderr).error, 'graph_dependency');
  });
}

test('GRAPH-OUTPUT accepted review matches only the actual saved output key', t => {
  const f = outputFixture(t, 'accepted');
  f.deliver('manifest-v1', 'manifest');
  assert.deepEqual(f.s.all('graph-edge'), []);
  assert.equal(f.inputs().length, 0);
  f.review('pass');
  assert.equal(f.s.all('graph-edge').length, 1);
  assert.equal(f.s.all('graph-edge')[0].input, 'manifest');
  assert.equal(f.s.all('graph-edge')[0].stage, 'accepted');
  assert.equal(f.inputs().length, 0);
});

test('GRAPH-OUTPUT invalid declared output key rejects without effects', t => {
  const f = outputFixture(t);
  const up = f.cli('claim', { task_id: 'up', expected_revision: 1 });
  const snapshot = () => ({ records: f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    events: f.s.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    operations: f.s.db.prepare('SELECT * FROM operations ORDER BY id').all() });
  const before = snapshot();
  const result = f.request('deliver', { task_id: 'up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'v1', artifact: 'synthetic:artifact', check: 'synthetic:check', remaining: [], output_key: '' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /output_key/);
  assert.deepEqual(snapshot(), before);
});
