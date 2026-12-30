import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture } from './tasks.test.mjs';
import { canonicalJSON } from '../contracts.mjs';

function contractFixture(t) {
  const f = fixture(t);
  let seq = 0;
  const request = (command, fields, actor = f.dev) => spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path], {
    input: JSON.stringify({ project_id: 'project', operation_id: `m38-${seq++}`, control_epoch: 0, actor, ...fields }),
    encoding: 'utf8', env: { PATH: '/usr/bin:/bin', NODE_NO_WARNINGS: '1' }, timeout: 5000 });
  const cli = (command, fields, actor) => {
    const result = request(command, fields, actor);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const create = id => cli('create', { task_id: id, expected_revision: 0, goal: `目标 ${id}`, source: 'synthetic:approved',
    acceptance: ['字节与合同一致'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'synthetic:work',
    resources: [id], contract: { inputs: [], outputs: [{ key: 'result', requirements: ['字节与合同一致'] }],
      capabilities: [{ name: 'read', version: '1' }], read_scope: [id], write_scope: [id] } });
  const state = () => ({ records: f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    events: f.s.db.prepare('SELECT * FROM events ORDER BY seq').all(), operations: f.s.db.prepare('SELECT * FROM operations ORDER BY id').all() });
  return { ...f, cli, request, create, state,
    reject: (command, fields, pattern, actor) => {
      const before = state();
      const result = request(command, fields, actor);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, pattern);
      assert.deepEqual(state(), before);
    } };
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}` : JSON.stringify(value);

test('M38 public CLI fixes contract, run, raw bytes and delivery references across process restart', t => {
  const f = contractFixture(t);
  const up = f.create('up'); f.create('down');
  assert.equal(up.contract.schema_version, 1);
  const { digest, ...envelope } = up.contract;
  assert.equal(digest, sha(Buffer.from(canonical(envelope))));
  f.cli('graph-set', { expected_revision: 1, source: 'synthetic:graph', nodes: ['up','down'],
    edges: [{ from: 'up', to: 'down', input: 'result', required_stage: 'accepted' }] }, f.pm);
  const work = f.cli('claim', { task_id: 'up', expected_revision: up.revision });
  const run = f.cli('show', { task_id: 'up', run_id: work.current_run_id });
  assert.deepEqual(run.contract_snapshot, envelope);
  assert.equal(run.contract_digest, digest);
  assert.equal(run.source_task_revision, up.revision);
  const path = join(dirname(f.path), 'up', 'result.bin');
  const bytes = Buffer.from('原始产物\n\0\xff', 'utf8');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  let delivered = f.cli('deliver', { task_id: 'up', expected_revision: work.revision, run_id: work.current_run_id,
    version: 'v1', output_key: 'result', artifact: path, check: 'synthetic:check', remaining: [] });
  const artifact = f.cli('show', { task_id: 'up', output_key: 'result', version: 'v1' });
  assert.equal(artifact.sha256, sha(bytes));
  assert.equal(artifact.producer_task_id, 'up');
  assert.equal(artifact.run_id, work.current_run_id);
  assert.equal(artifact.contract_digest, digest);
  assert.equal(artifact.contract_version, 1);
  delivered = f.cli('claim', { task_id: 'up', expected_revision: delivered.revision }, f.qa);
  const done = f.cli('review', { task_id: 'up', expected_revision: delivered.revision, run_id: delivered.current_run_id,
    version: 'v1', result: 'pass', covered: up.acceptance, evidence: 'synthetic:independent' }, f.qa);
  assert.equal(done.contract.version, 1);
  const delivery = f.s.all('delivery').find(d => d.action === 'graph_input');
  const queued = f.cli('show', { task_id: 'down', delivery_id: delivery.delivery_id });
  assert.equal(queued.contract_digest, f.s.get('task', 'down').contract.digest);
  assert.equal(queued.resolved_inputs[0].artifact.sha256, sha(bytes));
  const down = f.cli('claim', { task_id: 'down', expected_revision: 2, delivery_id: queued.delivery_id });
  const consumed = f.cli('show', { task_id: 'down', run_id: down.current_run_id }, f.qa);
  assert.deepEqual(consumed.resolved_inputs, queued.resolved_inputs);
  assert.equal(consumed.delivery_id, queued.delivery_id);
  assert.deepEqual(f.cli('show', { task_id: 'up', run_id: work.current_run_id }), { ...run, state: 'completed' });
});

function produced(t, stage = 'delivered') {
  const f = contractFixture(t);
  f.create('up'); f.create('down');
  f.cli('graph-set', { expected_revision: 1, source: 'synthetic:graph', nodes: ['up', 'down'],
    edges: [{ from: 'up', to: 'down', input: 'result', required_stage: stage }] }, f.pm);
  const work = f.cli('claim', { task_id: 'up', expected_revision: 1 });
  const path = join(dirname(f.path), 'up/result');
  mkdirSync(dirname(path), { recursive: true });
  const bytes = Buffer.from('原件\n\0实际字节');
  writeFileSync(path, bytes);
  const delivered = f.cli('deliver', { task_id: 'up', expected_revision: work.revision, run_id: work.current_run_id,
    output_key: 'result', version: 'v1', artifact: path, check: 'synthetic:check', remaining: [] });
  return { ...f, work, artifactPath: path, bytes, delivered };
}

test('M38 semantic revisions preserve original run, artifact and delivery; stale contract rejects atomically', t => {
  const f = produced(t);
  f.reject('replan', { task_id: 'up', expected_revision: f.delivered.revision, source: 'synthetic:approved',
    acceptance: ['新验收'] }, /state/, f.pm);
  let task = f.cli('claim', { task_id: 'up', expected_revision: f.delivered.revision }, f.qa);
  task = f.cli('review', { task_id: 'up', expected_revision: task.revision, run_id: task.current_run_id,
    version: 'v1', result: 'fail', evidence: 'synthetic:repair', covered: [] }, f.qa);
  const oldRun = f.cli('show', { task_id: 'up', run_id: f.work.current_run_id });
  const artifact = f.cli('show', { task_id: 'up', output_key: 'result', version: 'v1' });
  const repair = f.s.all('delivery').find(d => d.action === 'repair');
  for (const fields of [{ acceptance: ['新验收'] }, { contract: { capabilities: [{ name: 'write', version: '2' }] } },
    { contract: { write_scope: ['up/restricted'] } }]) {
    const before = task.contract.version;
    task = f.cli('replan', { task_id: 'up', expected_revision: task.revision, source: 'synthetic:approved', ...fields }, f.pm);
    assert.equal(task.contract.version, before + 1);
    const { digest, ...envelope } = task.contract;
    assert.equal(digest, sha(Buffer.from(canonical(envelope))));
    assert.deepEqual(f.cli('show', { task_id: 'up', run_id: f.work.current_run_id }, f.qa), oldRun);
    assert.deepEqual(f.cli('show', { task_id: 'up', output_key: 'result', version: 'v1' }), artifact);
    assert.deepEqual(f.cli('show', { task_id: 'up', delivery_id: repair.delivery_id }), repair);
  }
  f.reject('claim', { task_id: 'up', expected_revision: task.revision, delivery_id: repair.delivery_id }, /delivery_contract/);
  const version = task.contract.version;
  task = f.cli('replan', { task_id: 'up', expected_revision: task.revision, source: 'synthetic:approved' }, f.pm);
  assert.equal(task.contract.version, version);
  task = f.cli('claim', { task_id: 'up', expected_revision: task.revision });
  const v2 = join(dirname(f.path), 'up/result-v2'); writeFileSync(v2, '新版产物');
  f.cli('deliver', { task_id: 'up', expected_revision: task.revision, run_id: task.current_run_id,
    output_key: 'result', version: 'v2', artifact: v2, check: 'synthetic:check', remaining: [] });
  assert.equal(f.s.all('graph-edge').length, 1);
  assert.equal(f.s.all('graph-edge')[0].artifact.contract_version, 1);
  assert.equal(f.s.all('delivery').filter(d => d.action === 'graph_input').length, 1);
});

test('M38 replacing bytes rejects downstream claim and already claimed run delivery without effects', t => {
  const f = produced(t);
  const input = f.s.all('delivery').find(d => d.action === 'graph_input');
  writeFileSync(f.path.replace('tasks.sqlite', 'up/result'), '替换同版本原件');
  f.reject('claim', { task_id: 'down', expected_revision: 2, delivery_id: input.delivery_id }, /artifact_changed/);
  writeFileSync(f.path.replace('tasks.sqlite', 'up/result'), f.bytes);
  const task = f.cli('claim', { task_id: 'down', expected_revision: 2, delivery_id: input.delivery_id });
  writeFileSync(f.path.replace('tasks.sqlite', 'up/result'), '再次替换');
  const path = join(dirname(f.path), 'down/result'); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '消费者产物');
  f.reject('deliver', { task_id: 'down', expected_revision: task.revision, run_id: task.current_run_id,
    version: 'down-v1', output_key: 'result', artifact: path, sha256: sha(f.bytes), check: 'synthetic:check', remaining: [] }, /artifact_changed/);
});

test('M38 file proof rejects invented hash, outside scope, cross-task and cross-output reuse', t => {
  const f = contractFixture(t); f.create('up');
  const work = f.cli('claim', { task_id: 'up', expected_revision: 1 });
  const path = join(dirname(f.path), 'up/result'); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '确切原件');
  const fields = { task_id: 'up', expected_revision: work.revision, run_id: work.current_run_id,
    version: 'v1', output_key: 'result', artifact: path, check: 'synthetic:check', remaining: [] };
  f.reject('deliver', { ...fields, sha256: '0'.repeat(64) }, /artifact_changed/);
  const outside = join(dirname(f.path), 'outside'); writeFileSync(outside, '私有范围外样本');
  f.reject('deliver', { ...fields, artifact: outside }, /artifact_scope/);
  f.cli('deliver', fields);
  const other = f.cli('create', { task_id: 'other', expected_revision: 0, goal: '另一任务', source: 'synthetic:approved',
    acceptance: ['R1'], owner: f.pm.address, reviewer: f.qa.address, next_action: '合成验证', resources: ['other'],
    contract: { read_scope: ['up'], write_scope: ['other'] } }, f.pm);
  const second = f.cli('claim', { task_id: 'other', expected_revision: other.revision }, f.pm);
  f.reject('deliver', { ...fields, task_id: 'other', expected_revision: second.revision, run_id: second.current_run_id }, /artifact_binding/, f.pm);
  let task = f.cli('claim', { task_id: 'up', expected_revision: f.s.get('task', 'up').revision }, f.qa);
  task = f.cli('review', { task_id: 'up', expected_revision: task.revision, run_id: task.current_run_id,
    version: 'v1', result: 'fail', evidence: 'synthetic:repair', covered: [] }, f.qa);
  task = f.cli('claim', { task_id: 'up', expected_revision: task.revision });
  f.reject('deliver', { ...fields, expected_revision: task.revision, run_id: task.current_run_id,
    output_key: 'report', version: 'report-v1' }, /artifact_binding/);
});

test('M38 historical queries reject other task, other project and unauthorized provider; reads do not write', t => {
  const f = produced(t);
  const task = f.s.get('task', 'down');
  task.owner = f.pm.address; task.responsible = f.pm.address; f.s.put('task', 'down', task);
  const delivery = f.s.all('delivery').find(d => d.action === 'graph_input');
  f.reject('show', { task_id: 'down', run_id: f.work.current_run_id }, /task_read_scope/);
  f.reject('show', { task_id: 'up', delivery_id: delivery.delivery_id }, /delivery_scope/, f.qa);
  f.cli('init', { project_id: 'other-project', team_id: 'other-team', repo: dirname(f.path), mode: 'offline',
    members: [f.pm, f.dev, f.qa], parent: f.pm, source: 'synthetic:other-project' }, f.pm);
  f.reject('show', { project_id: 'other-project', task_id: 'up', run_id: f.work.current_run_id }, /unknown_task/);
  f.reject('show', { task_id: 'down', run_id: f.work.current_run_id }, /run_scope/, f.pm);
  f.reject('show', { task_id: 'down', output_key: 'result', version: 'v1' }, /artifact_scope/, f.pm);
  const before = f.state();
  f.cli('show', { task_id: 'up', run_id: f.work.current_run_id }, f.qa);
  f.cli('show', { task_id: 'up', output_key: 'result', version: 'v1' }, f.qa);
  assert.deepEqual(f.state(), before);
});

test('M38 RFC8785 fixed vectors preserve Unicode, UTF16 ordering, escaping and number encoding', () => {
  const input = { 'é': '€', a: [-0, 1e30, 0.002, 333333333.33333329], z: '\n\u0000' };
  assert.equal(canonicalJSON(input), '{"a":[0,1e+30,0.002,333333333.3333333],"z":"\\n\\u0000","é":"€"}');
  assert.equal(canonicalJSON({ '�': 1, '😀': 2, '\r': 3 }), '{"\\r":3,"😀":2,"�":1}');
  assert.throws(() => canonicalJSON('\ud800'), /contract_json/);
  assert.throws(() => canonicalJSON(Infinity), /contract_json/);
});

test('M38 original fb6 legacy history is readable without migration, rejects claims, replan preserves unknown', t => {
  const f = contractFixture(t);
  const oldCli = existsSync('legacy/fb6/task-runtime/cli.mjs') ? 'legacy/fb6/task-runtime/cli.mjs'
    : '.context/graph-output-dev-20261205/candidate-graph-output-v1/task-runtime/cli.mjs';
  let seq = 0;
  const old = (command, fields, actor = f.dev) => {
    const r = spawnSync(process.execPath, [oldCli, command, '--db', f.path], { encoding: 'utf8', timeout: 5000,
      input: JSON.stringify({ project_id: 'project', operation_id: `legacy-${seq++}`, actor, control_epoch: 0, ...fields }) });
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
  };
  for (const task_id of ['old-up', 'old-down']) old('create', { task_id, expected_revision: 0, goal: '旧目标',
    acceptance: ['旧验收'], source: 'legacy:approved', owner: f.dev.address, reviewer: f.qa.address, next_action: '旧动作' });
  old('graph-set', { expected_revision: 1, source: 'legacy:graph', nodes: ['old-up', 'old-down'],
    edges: [{ from: 'old-up', to: 'old-down', input: 'result', required_stage: 'delivered' }] }, f.pm);
  const up = old('claim', { task_id: 'old-up', expected_revision: 1 });
  old('deliver', { task_id: 'old-up', expected_revision: up.revision, run_id: up.current_run_id,
    version: 'legacy-v1', artifact: 'synthetic:old-unverified', check: 'legacy:check', remaining: [] });
  const delivery = f.s.all('delivery').find(d => d.action === 'graph_input');
  f.s.dispatchUpdate(delivery.delivery_id, 'unknown', { source: 'synthetic:no-external-effect' });
  const before = f.state();
  assert.equal(f.cli('show', { task_id: 'old-up' }).legacy_incomplete, true);
  assert.equal(f.cli('show', { task_id: 'old-up', run_id: up.current_run_id }).legacy_incomplete, true);
  assert.equal(f.cli('show', { task_id: 'old-up', output_key: 'result', version: 'legacy-v1' }).legacy_incomplete, true);
  assert.equal(f.cli('show', { task_id: 'old-down', delivery_id: delivery.delivery_id }).legacy_incomplete, true);
  assert.deepEqual(f.state(), before);
  f.reject('claim', { task_id: 'old-down', expected_revision: 2, delivery_id: delivery.delivery_id }, /delivery_contract/);
  f.reject('claim', { task_id: 'old-down', expected_revision: 2 }, /graph_contract/);
  const unknown = f.s.get('delivery', delivery.delivery_id);
  const replan = f.cli('replan', { task_id: 'old-down', expected_revision: 2, source: 'legacy:approved',
    contract: { capabilities: [{ name: 'read', version: '1' }], read_scope: ['.'], write_scope: ['new-output'] } }, f.pm);
  assert.equal(replan.contract.schema_version, 1);
  assert.equal(replan.contract.version, 2);
  assert.deepEqual(f.s.get('delivery', delivery.delivery_id), unknown);
  assert.deepEqual(f.s.get('task', 'old-up').runs, before.records.filter(r => r.kind === 'task')
    .map(r => JSON.parse(r.body)).find(t => t.task_id === 'old-up').runs);
});


