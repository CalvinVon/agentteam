import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskStore } from '../store.mjs';
import { readTask } from '../task-read.mjs';
import { spawnSync } from 'node:child_process';

const version = 'g234-cc03-files-v1';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const policyFile = new URL('../g234-cc03-files.spec.json', import.meta.url);
const sources = [
  ['plan', 'docs/plans/2026-11-26-001-feat-herdr-team-continuity-plan.md'],
  ['manifest', '.context/leader-replacement-dev-20261205/candidate-tc23-import-fields-v1/manifest.json'],
  ['fields', '.context/leader-replacement-qa-20261205/tc23-fields-cc03-review-v1.md'],
  ['downstream', '.context/leader-replacement-qa-20261205/tc23-downstream-cc03-review-v1.md'],
  ['related', '.context/leader-replacement-qa-20261205/tc23-related-cc03-facts-v1.md'],
];
let repo = fileURLToPath(new URL('../../', import.meta.url));
while (!existsSync(join(repo, sources[1][1]))) {
  assert.notEqual(repo, dirname(repo), '缺少冻结 cc03 原件');
  repo = dirname(repo);
}
function legacySources() {
  const spec = '.context/first-chain-business-materials-41e1262b-20261206/spec.json';
  const { sources } = JSON.parse(readFileSync(join(repo, spec)));
  const policy = JSON.parse(readFileSync(new URL('../first-chain-files.spec.json', import.meta.url)));
  return policy.inputs.map(({ key, path }) => {
    const source = path.startsWith('inputs/candidate/')
      ? path.replace('inputs/candidate/', '.context/history-release-dev-20261206/candidate-historical-release-v1/')
      : path === 'inputs/spec.json' ? spec : sources.find(s => s.mount === path).path;
    return [key, source, path];
  });
}
function setup(t, legacy = false) {
  const root = mkdtempSync(join(tmpdir(), 'g234-private-'));
  let store, seq = 0;
  t.after(() => { store?.close(); rmSync(root, { recursive: true, force: true }); });
  for (const dir of ['inputs', 'work/A', 'work/B']) mkdirSync(join(root, dir), { recursive: true });
  const inputs = legacy ? legacySources() : sources.map(([name, source]) => [`input.${name}`, source, `inputs/${basename(source)}`]);
  const files = inputs.map(([file_key, source, path]) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(repo, source), join(root, path));
    const bytes = readFileSync(join(root, path));
    return { file_key, path, bytes: bytes.length, sha256: sha(bytes) };
  });
  const reference = 'synthetic:staging';
  writeFileSync(join(root, 'inputs/staging-receipt.json'), JSON.stringify({ source: reference, files }));
  const domain = { root, reference: 'synthetic:domain', generation: 'g1', expires_at: Date.now() + 600000,
    stable_directories: true, read_only_inputs: true, fixed_outputs: true, covers_auxiliary: true,
    effective_tools: true, context_restricted: true, durable_file_and_directory: true };
  const fileProvider = { withStaging: (_, use) => use({ root, reference }), withDomain: (_, use) => use(domain) };
  function reopen() { store?.close(); store = new TaskStore(join(root, 'private.sqlite'), { fileProvider }); }
  reopen();
  const members = ['pm', 'developer', 'developer', 'tester'].map((role, n) => ({ role, address: `test-${n}`,
    core_id: 'synthetic', machine: 'local', created_ms: n + 1, harness: 'omp', session_id: `synthetic-${n}` }));
  const [pm, a, b, reviewer] = members;
  const slots = { a: a.address, b: b.address, reviewer: reviewer.address };
  const call = (command, fields, actor = pm) => store.execute(command, { project_id: 'private', actor,
    operation_id: `op-${seq++}`, control_epoch: store.get('project', 'private')?.control_epoch ?? 0, ...fields });
  const init = (access = { slots, policy_version: version }, actor = pm) => call('init', { team_id: 'test', repo: root,
    parent: pm, members, mode: 'offline', source: 'synthetic:init', file_access: access }, actor);
  const get = id => store.get('task', id);
  const task = (id, command, actor, fields = {}) => call(command, { task_id: id, expected_revision: get(id)?.revision ?? 0, ...fields }, actor);
  const policy = JSON.parse(readFileSync(legacy ? new URL('../first-chain-files.spec.json', import.meta.url) : policyFile));
  const create = (id, fields) => task(id, 'create', pm, { ...policy.tasks.find(row => row.task_id === id).create_fields,
    owner: id === 'A' ? a.address : b.address, reviewer: reviewer.address, source: 'synthetic:scope', ...fields });
  const wait = fields => task('A', 'wait', a, { dependency_id: 'B-reviewed-index', provider: b.address, version: 'B-index-v1',
    condition: 'synthetic:missing', request: 'synthetic:provide', result: { task_id: 'B', run_id: get('B').current_run_id }, ...fields });
  function rejected(use, code) {
    const snapshot = () => ['records', 'events', 'operations'].map(table => store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot();
    assert.throws(use, { code });
    assert.deepEqual(snapshot(), before);
  }
  return { root, get s() { return store; }, call, init, reopen, members, pm, a, b, reviewer, slots, files, domain,
    get, task, create, wait, rejected };
}

function chain(t, legacy = false) {
  const f = setup(t, legacy), { call, task, pm, a, b, reviewer, rejected } = f;
  const project = f.init(legacy ? { slots: f.slots } : undefined);
  f.reopen();
  call('enable', { expected_revision: project.revision, source: 'synthetic:private' });
  const native = actor => ({ native_pid: 100 + actor.created_ms, native_session_id: actor.session_id });
  for (const actor of f.members) call('native', { ...native(actor), kind: 'session_start', source: 'synthetic:start',
    session_file: join(f.root, actor.session_id + '.jsonl') }, actor);
  f.create('B'); f.create('A');
  const producer = task('B', 'claim', b).current_run_id;
  const initial = task('A', 'claim', a).current_run_id;
  const read = (file_key, actor) => call('file-read', { file_key }, actor);
  const write = (file_key, actor) => call('file-write', { file_key, content: `synthetic:${actor.address}\n` }, actor);
  const index = 'output.B.index.v1', summary = 'output.A.summary.v1';
  const satisfy = (evidence = 'work/B/index.md') => task('A', 'satisfy', legacy ? pm : b,
    { dependency_id: 'B-reviewed-index', version: 'B-index-v1', evidence, next_action: 'synthetic:resume' });
  function accept(id, action) {
    const rows = f.s.all('delivery').filter(d => d.task_id === id && d.action === action);
    assert.equal(rows.length, 1);
    const { delivery_id } = rows[0];
    assert.equal(f.s.dispatchUpdate(delivery_id, 'dispatching').attempt, 1);
    return f.s.dispatchUpdate(delivery_id, 'host_accepted', { source: 'synthetic:transport', delivery_id });
  }
  function receive(id, action, actor) {
    const { delivery_id } = accept(id, action);
    if (!legacy && id === 'A' && actor === a) {
      rejected(() => task(id, 'claim', actor), 'delivery_required');
      rejected(() => task(id, 'claim', actor, { delivery_id }), 'delivery_required');
    }
    for (const kind of ['input', 'prompt']) call('native', { ...native(actor), kind, text: `synthetic:${delivery_id}`,
      input_source: 'synthetic:inbound', source: `synthetic:${kind}:${delivery_id}` }, actor);
    const { approval_id } = task(id, 'input-await', actor, { ...native(actor), delivery_id, timeout_ms: 10000 });
    const audits = { input_audit_id: `inputs-${delivery_id}`, pending_audit_id: `pending-${delivery_id}` };
    for (const [audit, operation_id] of [['inputs', audits.input_audit_id], ['pending', audits.pending_audit_id]])
      readTask(f.s, f.s.get('project', 'private'), 'show', { actor: pm, audit, operation_id, purpose: 'synthetic:batch' });
    const { approval_ref } = task(id, 'input-approve', pm, { ...native(pm), approval_id, ...audits, source: 'synthetic:approved' });
    const run = task(id, 'claim', actor, { delivery_id, approval_id }).runs.at(-1);
    assert.equal(run.input_approval_ref, approval_ref);
    assert.equal(run.delivery_id, delivery_id);
    assert.equal(f.s.get('delivery', delivery_id).run_id, run.run_id);
    return run;
  }
  function finish(id, actor, file_key, output_key, version, artifact) {
    const created = write(file_key, actor);
    assert.equal(created.state, 'confirmed');
    assert.equal(created.sha256, sha(`synthetic:${actor.address}\n`));
    rejected(() => write(file_key, actor), 'file_slot');
    const delivered = task(id, 'deliver', actor, { run_id: created.run_id, version, output_key, artifact,
      check: 'synthetic:checked', remaining: [] }).artifacts.at(-1);
    assert.equal(delivered.creation_ref, created.creation_ref);
    const run = receive(id, 'review', reviewer);
    assert.equal(read(file_key, reviewer).text, `synthetic:${actor.address}\n`);
    if (!legacy && id === 'B') rejected(satisfy, 'file_input_unaccepted');
    const done = task(id, 'review', reviewer, { run_id: run.run_id, version, covered: f.get(id).acceptance,
      result: 'pass', evidence: 'synthetic:independent' });
    if (!legacy && id === 'B') rejected(satisfy, 'file_input_unaccepted');
    const notice = accept(id, 'parent_result');
    assert.equal(notice.event_id, done.reviews.at(-1).event_id);
    const confirm = fields => task(id, 'result-confirm', pm, { ...native(pm), delivery_id: notice.delivery_id,
      review_event_id: notice.event_id, source: 'synthetic:received', version, ...fields });
    rejected(() => confirm({ review_event_id: 'other' }), 'result_delivery');
    if (!legacy && id === 'B') rejected(satisfy, 'file_input_unaccepted');
    const result = confirm();
    assert.equal(result.state, 'fulfilled');
    assert.equal(result.consumption.review_event_id, notice.event_id);
    assert.deepEqual(confirm(), result);
    return { delivered, result };
  }
  return { ...f, producer, initial, read, write, index, summary, receive, finish, satisfy };
}

test('G234 同库 B 原签收后满足依赖，A 原批准恢复再独立签收', t => {
  const f = chain(t), { a, b, pm, index, summary, rejected } = f;
  for (const file of f.files) {
    const input = f.read(file.file_key, b);
    assert.equal(input.version, 'cc031cc493f89f644f319b25670b804e23cce7daf4fad2ccdd560b5987bb56a0');
    assert.equal(sha(input.text), file.sha256);
  }
  rejected(() => f.read('input.spec', b), 'file_key_denied');
  rejected(() => f.write(index, pm), 'file_write_denied');
  rejected(() => f.read(index, a), 'file_unconfirmed');
  rejected(() => f.write(summary, a), 'file_input_unaccepted');
  rejected(() => f.task('A', 'deliver', a, { run_id: f.initial, version: 'A-summary-v1', output_key: 'summary',
    artifact: 'work/A/summary.md', check: 'synthetic:early', remaining: [] }), 'file_input_unaccepted');
  assert.equal(existsSync(join(f.root, 'work/A/summary.md')), false);
  assert.equal(f.s.all('file-creation').length, 0);
  f.wait();
  const first = f.finish('B', b, index, 'index', 'B-index-v1', 'work/B/index.md');
  assert.equal(first.delivered.run_id, f.producer);
  assert.equal(f.s.all('delivery').filter(d => d.action === 'dependency_resolved').length, 0);
  rejected(() => f.satisfy('wrong'), 'dependency_result');
  f.domain.generation = 'changed';
  rejected(f.satisfy, 'file_scope_unavailable');
  f.domain.generation = 'g1';
  const ready = f.satisfy();
  assert.equal(ready.dependencies[0].result_revision, first.delivered.revision);
  assert.notEqual(first.delivered.revision, f.get('B').revision);
  assert.deepEqual(f.satisfy(), ready);
  const resumed = f.receive('A', 'dependency_resolved', a);
  assert.notEqual(resumed.run_id, f.initial);
  const input = f.read(index, a);
  assert.equal(input.text, `synthetic:${b.address}\n`);
  assert.equal(input.sha256, first.delivered.sha256);
  assert.equal(input.run_id, f.producer);
  assert.equal(input.contract_digest, first.delivered.contract_digest);
  assert.equal(input.contract_version, first.delivered.contract_version);
  assert.equal(input.review_event_id, first.result.event_id);
  const second = f.finish('A', a, summary, 'summary', 'A-summary-v1', 'work/A/summary.md');
  assert.equal(second.delivered.run_id, resumed.run_id);
  assert.notEqual(first.result.delivery_id, second.result.delivery_id);
  assert.notEqual(first.result.event_id, second.result.event_id);
  const events = f.s.events().filter(e => ['review', 'result-confirm', 'satisfy'].includes(e.kind));
  assert.deepEqual(events.map(e => [e.task_id, e.kind]), [['B', 'review'], ['B', 'result-confirm'], ['A', 'satisfy'], ['A', 'review'], ['A', 'result-confirm']]);
  assert.deepEqual([events[1].event_id, events[4].event_id], [first.result.consumption.event_id, second.result.consumption.event_id]);
  t.diagnostic(JSON.stringify({ synthetic: true, dependency: ready.dependencies[0], initial: f.initial, recovery: resumed.delivery_id,
    approval: resumed.input_approval_ref, resumed: resumed.run_id, results: [first, second].map(({ delivered, result }) => ({
      task_id: result.task_id, run_id: delivered.run_id, sha256: delivered.sha256, creation_ref: delivered.creation_ref,
      contract_digest: delivered.contract_digest, revision: result.revision, control_epoch: result.control_epoch, version: result.version,
      delivery_id: result.delivery_id, attempt: result.attempt, review_event_id: result.event_id, consumption: result.consumption })) }));
});

test('G234 旧 41e 省略策略重开，保留 parent 人工等待和索引读取', t => {
  const f = chain(t, true);
  assert.equal(f.s.get('project', 'private').file_access.version, 'first-chain-files-v1');
  const dep = f.wait({ provider: f.pm.address, result: undefined }).dependencies[0];
  assert.equal(dep.result, undefined);
  f.finish('B', f.b, f.index, 'index', 'B-index-v1', 'work/B/index.md');
  assert.equal(f.satisfy().state, 'ready');
  f.receive('A', 'dependency_resolved', f.a);
  assert.equal(f.read(f.index, f.a).text, `synthetic:${f.b.address}\n`);
});

test('G234 公开 CLI 未登记提供方时三入口在开库前关闭', t => {
  const root = mkdtempSync(join(tmpdir(), 'g234-no-provider-')), db = join(root, 'absent.sqlite');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [command, fields] of [['init', { file_access: { slots: { a: 'a', b: 'b', reviewer: 'r' }, policy_version: version } }],
    ['file-read', { file_key: 'input.plan' }], ['file-write', { file_key: 'output.B.index.v1', content: 'synthetic' }]]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), command, '--db', db],
      { input: JSON.stringify({ project_id: 'private', ...fields }), encoding: 'utf8', env: { NODE_NO_WARNINGS: '1' }, timeout: 5000 });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stderr).error, 'file_scope_unavailable');
    assert.equal(existsSync(db), false);
  }
});

test('G234 创建固定合同，A 等待仅绑定当前 B 生产 run', t => {
  const f = setup(t);
  f.init(); f.reopen();
  for (const fields of [{ notify_parent_result: false }, { resources: ['work'] }, { contract: {} },
    { owner: f.a.address }, { goal: 'changed' }, { acceptance: ['changed'] }])
    f.rejected(() => f.create('B', fields), 'file_policy_stale');
  f.create('B'); f.create('A');
  const bRun = f.task('B', 'claim', f.b).current_run_id;
  const aRun = f.task('A', 'claim', f.a).current_run_id;
  for (const fields of [{ result: undefined }, { provider: f.pm.address }, { version: 'other' }, { dependency_id: 'other' },
    { result: { task_id: 'B', run_id: aRun } }, { result: { task_id: 'B', run_id: 'old' } },
    { result: { task_id: 'A', run_id: bRun } }]) f.rejected(() => f.wait(fields), 'dependency_result');
  const waiting = f.wait();
  assert.equal(waiting.state, 'waiting');
  assert.deepEqual(waiting.dependencies[0].result, { task_id: 'B', run_id: bRun });
  assert.deepEqual(f.s.all('reservation').filter(r => r.active).map(r => r.task_id), ['B']);
});

test('G234 绑定五份 cc03 输入，拒绝换绑、假策略、漂移和错误回执', t => {
  const f = setup(t), { slots } = f;
  const { file_access: bound } = f.init();
  const policy = JSON.parse(readFileSync(policyFile));
  assert.equal(bound.version, version);
  assert.equal(bound.policy_sha256, sha(readFileSync(policyFile)));
  assert.equal(bound.frozen_input_candidate, 'cc031cc493f89f644f319b25670b804e23cce7daf4fad2ccdd560b5987bb56a0');
  assert.equal(bound.base_spec_sha256, '768478d80df6daece94f78c9e2a97e2d5c2b9a74b664ee2942b7661c80e746f1');
  assert.deepEqual(policy.inputs.map(i => i.source_path), sources.map(([, path]) => path));
  assert.equal(bound.inputs.length, 6);
  assert.deepEqual(bound.inputs.slice(0, 5).map(({ key, path, bytes, sha256 }) => ({ file_key: key, path, bytes, sha256 })), f.files);
  f.reopen();
  assert.deepEqual(f.s.get('project', 'private').file_access, bound);
  assert.throws(() => f.init({ slots }), { code: 'conflict' });
  const bad = setup(t);
  for (const extra of [{ policy_version: 'unknown' }, { policy_version: version, root: bad.root }, { policy: policy }])
    assert.throws(() => bad.init({ slots, ...extra }), { code: 'file_request' });
  assert.throws(() => bad.init(undefined, bad.a), { code: 'role' });
  const path = join(bad.root, bad.files[0].path), bytes = readFileSync(path);
  const changed = Buffer.from(bytes); changed[0] ^= 1;
  writeFileSync(path, changed);
  assert.throws(() => bad.init(), { code: 'file_object_changed' });
  writeFileSync(path, bytes);
  writeFileSync(join(bad.root, 'inputs/staging-receipt.json'), JSON.stringify({ source: 'synthetic:staging', files: bad.files.slice(1) }));
  assert.throws(() => bad.init(), { code: 'file_staging' });
  assert.equal(bad.s.get('project', 'private'), null);
  for (const mismatch of [{ version: 'first-chain-files-v1' }, { policy_sha256: '0'.repeat(64) }]) {
    const project = f.s.get('project', 'private');
    f.s.put('project', 'private', { ...project, file_access: { ...bound, ...mismatch } });
    f.reopen();
    assert.throws(() => f.call('file-read', { file_key: 'input.plan' }, f.a), { code: 'file_policy_stale' });
  }
});
