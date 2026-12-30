import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, statSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TaskStore, sameSessionLineage } from '../store.mjs';
import { controlDigest } from '../leader-grant.mjs';
import { handleLeaderRequest } from '../leader-control.mjs';

const exact = ({ machine, core_id, address, created_ms, harness, session_id }) => ({ machine, core_id, address, created_ms, harness, session_id });
const fingerprint = ({ grant, receipt_grant, ...request }) => controlDigest(request);
function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-synthetic-lr4-')));
  const project_id = `synthetic-${randomUUID()}`, path = join(root, 'tasks.sqlite');
  const store = new TaskStore(path);
  // 新私有库使用 rollback journal；不操作任何现役 WAL 或迁移。
  store.db.exec('PRAGMA journal_mode=DELETE');
  t.after(() => { store.close(); rmSync(root, { recursive: true }); });
  const members = ['pm', 'developer', 'developer', 'tester'].map((role, n) => ({ role, machine: 'local', core_id: project_id,
    address: `${project_id}-${n}`, created_ms: n + 1, harness: 'omp', session_id: randomUUID() }));
  const [parent, old, other, qa] = members;
  const current = () => store.get('project', project_id);
  const call = (command, fields = {}, actor = parent) => store.execute(command, { project_id, operation_id: randomUUID(),
    actor, control_epoch: current()?.control_epoch ?? 0, source: 'synthetic:lr4', ...fields });
  call('init', { team_id: project_id, repo: root, members, parent, mode: 'offline' });
  call('native', { kind: 'session_start', native_pid: 101 });
  call('native', { kind: 'session_start', native_pid: 102 }, old);
  call('create', { task_id: 'old-work', expected_revision: 0, goal: '保留旧义务', acceptance: ['old'], owner: old.address,
    reviewer: qa.address, next_action: '保留', resources: ['old'] });
  let task = call('claim', { task_id: 'old-work', expected_revision: 1 }, old);
  call('operation', { task_id: 'old-work', expected_revision: task.revision, run_id: task.current_run_id,
    operation_ref: 'synthetic:old-unknown', outcome: 'unknown', evidence: 'synthetic:no-real-effect' }, old);
  call('create', { task_id: 'new-work', expected_revision: 0, goal: '可显式改派的新工作', acceptance: ['new'], owner: old.address,
    responsible: old.address, reviewer: qa.address, next_action: '等待改派', resources: ['new'] });
  // 只构造既有leader转移的合成后态；LR4转换、验票、SQL及门禁使用实际实现。
  const p = current();
  p.leader_transfer = { operation_id: `synthetic-transfer-${randomUUID()}` };
  p.member_holds = [{ member: exact(old), owner: parent.address, source: 'synthetic:target-hold' },
    { member: exact(other), owner: parent.address, source: 'synthetic:unrelated-hold' }];
  store.put('project', project_id, p);
  const target = { realpath: path, dev: statSync(path).dev, ino: statSync(path).ino };
  const pair = generateKeyPairSync('ed25519');
  const registration = { key_id: 'synthetic-lr4-key', public_key: pair.publicKey.export({ format: 'pem', type: 'spki' }),
    project_id, core_id: parent.core_id, database_identity: target, authority_generation: 1,
    valid_from: 0, valid_until: 10000, allowed_scopes: ['calibrate', 'receipt'], revoked_grant_ids: [] };
  const signGrant = payload => {
    const bytes = Buffer.from(JSON.stringify(payload));
    return { key_id: registration.key_id, payload_b64url: bytes.toString('base64url'),
      signature_b64url: sign(null, Buffer.concat([Buffer.from('herdr-lr-v1\0'), bytes]), pair.privateKey).toString('base64url') };
  };
  const grant = (request, scope = 'calibrate') => signGrant({ v: 1, grant_id: randomUUID(), scope, project_id,
    core_id: parent.core_id, database_identity: target, authority_generation: registration.authority_generation,
    subject: exact(parent), issued_at: 1000, expires_at: 5000,
    ...(scope === 'calibrate' ? { operation_id: request.operation_id, mode: request.mode, parent: exact(parent),
      expected_revision: request.expected_revision, control_epoch: request.control_epoch, request_sha256: fingerprint(request) } : {}) });
  const make = (mode = 'adopted', patch = {}) => {
    const p = current(), hold = p.member_holds[0];
    const request = { v: 1, command: 'member-calibrate', mode, project_id, operation_id: randomUUID(), expected_revision: p.revision,
      control_epoch: p.control_epoch, old_member: old, new_member: mode === 'adopted' ? old : { ...old, address: `${old.address}-new`, created_ms: 50, session_id: randomUUID() },
      hold_ref: `hold:${controlDigest({ operation_id: p.leader_transfer.operation_id, control_epoch: p.control_epoch, hold })}`,
      member_consent_ref: `synthetic:consent:${randomUUID()}`, topology_ref: 'synthetic:topology', host_proof_ref: 'synthetic:host', source: 'synthetic:request', ...patch };
    request.grant = grant(request); return request;
  };
  const proof = request => ({ request_sha256: fingerprint(request), observed_at: 1900, valid_until: 3000,
    parent: exact(parent), parent_pid: 101, parent_native_ref: 'synthetic:parent-native',
    hold_ref: request.hold_ref, topology_ref: request.topology_ref, host_proof_ref: request.host_proof_ref,
    writers_fenced: true, tools: [],
    topology: { core_id: parent.core_id, parent: exact(parent), member: exact(request.new_member), direct: true,
      adoption_ref: request.mode === 'adopted' ? 'synthetic:formal-adoption-operation' : null, previous: exact(old) },
    consent: { project_id, parent: exact(parent), old_member: exact(old), new_member: exact(request.new_member), mode: request.mode,
      operation_id: request.operation_id, control_epoch: request.control_epoch, reference: request.member_consent_ref,
      challenge: randomUUID(), expires_at: 3000, native_pid: 102, created_ms: request.new_member.created_ms,
      session_id: request.new_member.session_id, header_ref: 'synthetic:session-header', lease_ref: 'synthetic:lease', validator_ref: 'synthetic:validator' } });
  let time = 2000, entries = 0, observations = 0;
  const adapters = { now: () => time,
    authority: { lookup: async () => registration, withFence: async (_verified, run) => { entries++; return run(); } },
    host: { subject: async () => exact(parent), withMemberCalibrationProof: async (request, _snapshot, run) => {
      observations++; return run(proof(request));
    } },
    snapshot: { read: async (_identity, id, operation) => ({ project: store.get('project', id),
      records: store.db.prepare('SELECT kind,id,body FROM records ORDER BY kind,id').all().map(row => ({ ...row, body: JSON.parse(row.body) })),
      pending: store.pendingInputs(id), receipt: store.db.prepare('SELECT * FROM operations WHERE id=?').get(operation) }) },
  };
  // 外部只读来源的替身仍从同一真实私有库读取；回执正文按生产读取格式解码。
  const read = adapters.snapshot.read;
  adapters.snapshot.read = async (...args) => { const view = await read(...args); if (view.receipt) view.receipt.result = JSON.parse(view.receipt.result); return view; };
  const invoke = request => handleLeaderRequest(JSON.stringify(request), adapters, 'member-calibrate');
  const state = () => ({ bytes: readFileSync(path), files: readdirSync(root).sort(),
    records: store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    operations: store.db.prepare('SELECT * FROM operations ORDER BY id').all(), events: store.events() });
  return { root, path, store, parent, old, other, qa, current, call, make, invoke, state, adapters, registration, grant, proof,
    setTime: value => { time = value; }, counters: () => ({ entries, observations }) };
}

test('LR4-A 正式收养与本人确认仅解除指定hold，历史与控制资格保持', async t => {
  const f = setup(t), before = f.current(), tasks = f.store.all('task'), deliveries = f.store.all('delivery'), reservations = f.store.all('reservation');
  const request = f.make(), result = await f.invoke(request);
  assert.equal(result.status, 'accepted', JSON.stringify(result));
  assert.equal(result.mode, 'adopted'); assert.equal(result.operation_id, request.operation_id); assert.ok(result.receipt_ref);
  const after = f.current();
  assert.equal(after.revision, before.revision + 1); assert.equal(after.control_epoch, before.control_epoch);
  assert.equal(after.enabled, before.enabled); assert.equal(after.paused, before.paused);
  assert.deepEqual(after.members, before.members); assert.deepEqual(after.capabilities, before.capabilities);
  assert.deepEqual(after.member_holds, [before.member_holds[1]]);
  assert.deepEqual(f.store.all('task'), tasks); assert.deepEqual(f.store.all('delivery'), deliveries); assert.deepEqual(f.store.all('reservation'), reservations);
  t.diagnostic(JSON.stringify({ request, result }));
});

test('LR4-N 新UUID单独准入，原义务不迁移；显式assign后本人领取新run', async t => {
  const f = setup(t);
  f.call('create', { task_id: 'old-notice', expected_revision: 0, goal: '保留旧专属交接', acceptance: ['notice'],
    owner: f.parent.address, reviewer: f.qa.address, next_action: '等待旧成员', resources: ['notice'] });
  f.call('wait', { task_id: 'old-notice', expected_revision: 1, dependency_id: 'old-only', provider: f.old.address,
    condition: '旧身份专属', version: 'v1', request: '保留原收件身份' });
  const before = f.current(), tasks = f.store.all('task'), deliveries = f.store.all('delivery'), reservations = f.store.all('reservation');
  const request = f.make('admit'), next = request.new_member, result = await f.invoke(request);
  assert.equal(result.status, 'accepted', JSON.stringify(result));
  const after = f.current();
  assert.equal(after.revision, before.revision + 1); assert.equal(after.control_epoch, before.control_epoch);
  assert.equal(after.enabled, before.enabled); assert.equal(after.paused, before.paused);
  assert.deepEqual(after.member_holds, before.member_holds); assert.deepEqual(after.members, [...before.members, next]);
  assert.deepEqual(after.previous_bindings, before.previous_bindings);
  assert.equal(sameSessionLineage(f.old, next, after), false);
  assert.equal(f.store.get('native', `${after.project_id}:${f.old.address}`).connected, false);
  assert.deepEqual(f.store.all('task'), tasks); assert.deepEqual(f.store.all('delivery'), deliveries); assert.deepEqual(f.store.all('reservation'), reservations);
  assert.throws(() => f.call('claim', { task_id: 'old-notice', expected_revision: f.store.get('task', 'old-notice').revision,
    delivery_id: deliveries[0].delivery_id }, next), { code: 'identity' });
  const oldTask = f.store.get('task', 'old-work');
  assert.throws(() => f.call('operation', { task_id: oldTask.task_id, expected_revision: oldTask.revision,
    run_id: oldTask.current_run_id, operation_ref: 'synthetic:old-unknown', outcome: 'confirmed', evidence: 'synthetic:new-cannot-settle-old' }, next), { code: 'role' });
  assert.throws(() => f.call('claim', { task_id: 'new-work', expected_revision: 1 }, f.old), { code: 'topology_mismatch' });
  const assigned = f.call('assign', { task_id: 'new-work', expected_revision: 1, executor: next.address });
  assert.equal(assigned.responsible, f.old.address); assert.equal(assigned.reviewer, f.qa.address);
  f.call('native', { kind: 'session_start', native_pid: 103 }, next);
  const claimed = f.call('claim', { task_id: 'new-work', expected_revision: assigned.revision }, next);
  assert.deepEqual(claimed.runs.at(-1).member, next);
  assert.deepEqual(f.store.get('task', 'old-work'), oldTask);
  t.diagnostic(JSON.stringify({ request, result, new_run: claimed.current_run_id }));
});

test('LR4-P 真实CLI两模式缺受信提供方在开库前拒绝，caller配置不可登记来源', t => {
  const f = setup(t), files = readdirSync(f.root).sort();
  for (const mode of ['adopted', 'admit']) {
    const request = f.make(mode);
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'member-calibrate', '--db', join(f.root, 'never-created.sqlite')],
      { input: JSON.stringify(request), encoding: 'utf8', timeout: 5000, env: { ...process.env, HERDR_MEMBER_PROOF: '/synthetic/not-read' } });
    assert.equal(result.status, 1);
    assert.ok(result.stdout.trim(), `校准入口应返回结构化拒绝而不走普通业务入口: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), { v: 1, status: 'refused', code: 'authority_unavailable' });
    assert.deepEqual(readdirSync(f.root).sort(), files);
    const invalid = spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'member-calibrate', '--db', join(f.root, 'never-created.sqlite')],
      { input: JSON.stringify({ ...request, verifier: 'caller-selected.js' }), encoding: 'utf8', timeout: 5000 });
    assert.equal(JSON.parse(invalid.stdout).code, 'denied');
    assert.deepEqual(readdirSync(f.root).sort(), files);
  }
});

test('LR4-X 校准回执由现行独立读权重查，重复同指纹无第二效果', async t => {
  const f = setup(t), request = f.make(), accepted = await f.invoke(request);
  assert.equal(accepted.status, 'accepted');
  const after = f.state();
  const query = { v: 1, command: 'leader-receipt', project_id: request.project_id, operation_id: request.operation_id,
    grant: f.grant(request, 'receipt') };
  const receipt = await handleLeaderRequest(JSON.stringify(query), f.adapters);
  assert.equal(receipt.status, 'accepted', JSON.stringify(receipt));
  assert.equal(receipt.receipt_ref, accepted.receipt_ref); assert.equal(receipt.recorded_command, 'member-calibrate');
  assert.equal(receipt.mode, 'adopted');
  request.receipt_grant = query.grant;
  assert.deepEqual(await f.invoke(request), accepted);
  assert.deepEqual(f.state(), after);
  const changed = { ...request, source: 'synthetic:different' }; changed.grant = f.grant(changed);
  assert.equal((await f.invoke(changed)).code, 'operation_conflict'); assert.deepEqual(f.state(), after);
  const readPayload = JSON.parse(Buffer.from(query.grant.payload_b64url, 'base64url'));
  f.registration.revoked_grant_ids.push(readPayload.grant_id);
  assert.equal((await f.invoke(request)).code, 'revoked'); assert.deepEqual(f.state(), after);
});

test('LR4-I/C/T/F 错身份、同意挪用、拓扑、时效和fence逐项拒绝且零业务变化', async t => {
  for (const mode of ['adopted', 'admit']) {
    for (const [name, mutate, code] of [
      ['错当前parent', p => { p.parent.created_ms++; }, 'identity_mismatch'],
      ['错parent原生PID', p => { p.parent_pid++; }, 'identity_mismatch'],
      ['错请求指纹', p => { p.request_sha256 = 'wrong'; }, 'identity_mismatch'],
      ['错hold引用', p => { p.hold_ref = 'wrong'; }, 'identity_mismatch'],
      ['错拓扑引用', p => { p.topology_ref = 'wrong'; }, 'identity_mismatch'],
      ['错宿主引用', p => { p.host_proof_ref = 'wrong'; }, 'identity_mismatch'],
      ['缺本人确认', p => { delete p.consent; }, 'identity_mismatch'],
      ['同意错项目', p => { p.consent.project_id = 'wrong'; }, 'identity_mismatch'],
      ['同意错parent', p => { p.consent.parent.created_ms++; }, 'identity_mismatch'],
      ['同意错old', p => { p.consent.old_member.session_id = 'wrong'; }, 'identity_mismatch'],
      ['同意错new', p => { p.consent.new_member.session_id = 'wrong'; }, 'identity_mismatch'],
      ['同意错mode', p => { p.consent.mode = 'wrong'; }, 'identity_mismatch'],
      ['同意错operation', p => { p.consent.operation_id = 'wrong'; }, 'identity_mismatch'],
      ['同意错epoch', p => { p.consent.control_epoch++; }, 'identity_mismatch'],
      ['同意错reference', p => { p.consent.reference = 'wrong'; }, 'identity_mismatch'],
      ['同意过期', p => { p.consent.expires_at = 2000; }, 'identity_mismatch'],
      ['同意撤销', p => { p.consent.revoked = true; }, 'identity_mismatch'],
      ['缺challenge', p => { p.consent.challenge = ''; }, 'identity_mismatch'],
      ['错native代次', p => { p.consent.created_ms++; }, 'identity_mismatch'],
      ['错session header', p => { p.consent.session_id = 'wrong'; }, 'identity_mismatch'],
      ['缺租约', p => { p.consent.lease_ref = ''; }, 'identity_mismatch'],
      ['缺宿主验证器', p => { p.consent.validator_ref = ''; }, 'identity_mismatch'],
      ['错Core', p => { p.topology.core_id = 'wrong'; }, 'topology_mismatch'],
      ['非直接child', p => { p.topology.direct = false; }, 'topology_mismatch'],
      ['错直接parent', p => { p.topology.parent.created_ms++; }, 'topology_mismatch'],
      ['错拓扑成员代次', p => { p.topology.member.created_ms++; }, 'topology_mismatch'],
      ['无writer排他', p => { p.writers_fenced = false; }, 'fence_unavailable'],
      ['证明到期', p => { p.valid_until = 2000; }, 'denied'],
      ['扩大工具范围', p => { p.tools = ['bash']; }, 'denied'],
      ...(mode === 'adopted' ? [['缺正式收养', p => { p.topology.adoption_ref = null; }, 'topology_mismatch'],
        ['错收养原席', p => { p.topology.previous.created_ms++; }, 'topology_mismatch']] : []),
    ]) await t.test(`${mode}/${name}`, async t => {
      const f = setup(t), request = f.make(mode);
      f.adapters.host.withMemberCalibrationProof = async (r, _view, run) => { const proof = f.proof(r); mutate(proof); return run(proof); };
      const before = f.state();
      assert.equal((await f.invoke(request)).code, code); assert.deepEqual(f.state(), before);
    });
    for (const [name, patch, code] of [
      ['陈旧revision', { expected_revision: 99 }, 'stale_control'],
      ['陈旧epoch', { control_epoch: 99 }, 'stale_control'],
      ['错成员创建代次', { old_member: { created_ms: 999 } }, 'identity_mismatch'],
      ['错hold', { hold_ref: 'wrong' }, 'stale_control'],
    ]) await t.test(`${mode}/${name}`, async t => {
      const f = setup(t), request = f.make(mode, patch), before = f.state();
      assert.equal((await f.invoke(request)).code, code); assert.deepEqual(f.state(), before);
    });
    for (const missing of ['fence', 'consent-entry']) await t.test(`${mode}/缺${missing}`, async t => {
      const f = setup(t), before = f.state();
      if (missing === 'fence') delete f.adapters.authority.withFence;
      else delete f.adapters.host.withMemberCalibrationProof;
      assert.equal((await f.invoke(f.make(mode))).code, missing === 'fence' ? 'fence_unavailable' : 'host_unsupported');
      assert.deepEqual(f.state(), before);
    });
  }
  for (const name of ['same-address', 'same-uuid', 'role', 'capability']) await t.test(`admit/${name}`, async t => {
    const f = setup(t), request = f.make('admit');
    if (name === 'same-address') request.new_member.address = f.old.address;
    if (name === 'same-uuid') request.new_member.session_id = f.old.session_id;
    if (name === 'role') request.new_member.role = 'pm';
    if (name === 'capability') request.new_member.tools = ['bash'];
    request.grant = f.grant(request); const before = f.state();
    assert.equal((await f.invoke(request)).code, 'identity_mismatch'); assert.deepEqual(f.state(), before);
  });
});

test('LR4-I 不同地址不得重复准入已绑定成员的同一原生会话', async t => {
  const f = setup(t), request = f.make('admit');
  request.new_member.session_id = f.qa.session_id; request.grant = f.grant(request);
  const before = f.state();
  assert.equal((await f.invoke(request)).code, 'identity_mismatch'); assert.deepEqual(f.state(), before);
});

test('LR4-F 提交前授权或同意撤销、到期均回滚，窗口事实不得在提交前失效', async t => {
  for (const name of ['authority', 'consent', 'expiry']) await t.test(name, async t => {
    const f = setup(t), request = f.make(), before = f.state(), lookup = f.adapters.authority.lookup;
    let lookups = 0, observed;
    f.adapters.host.withMemberCalibrationProof = async (r, _view, run) => { observed = f.proof(r); return run(observed); };
    f.adapters.authority.lookup = async (...args) => {
      if (++lookups === 3) {
        if (name === 'authority') f.registration.authority_generation++;
        if (name === 'consent') observed.consent.revoked = true;
        if (name === 'expiry') f.setTime(3000);
      }
      return lookup(...args);
    };
    assert.equal((await f.invoke(request)).code, { authority: 'revoked', consent: 'identity_mismatch', expiry: 'denied' }[name]);
    assert.deepEqual(f.state(), before);
  });
});

test('LR4-I 跨宿主准入不能借目标宿主已有资格扩大工具范围', async t => {
  const f = setup(t), p = f.current();
  p.capabilities = { omp: { verified_tools: ['read'] }, codex: { verified_tools: ['read', 'bash'] } };
  f.store.put('project', p.project_id, p);
  const request = f.make('admit'); request.new_member.harness = 'codex'; request.grant = f.grant(request);
  const before = f.state();
  assert.equal((await f.invoke(request)).code, 'denied'); assert.deepEqual(f.state(), before);
});

test('LR4-H 校准保留enabled、暂停和同成员其他hold，单次challenge不能挪作新准入', async t => {
  for (const mode of ['adopted', 'admit']) await t.test(mode, async t => {
    const f = setup(t);
    f.call('enable', { expected_revision: f.current().revision });
    f.call('pause', { expected_revision: f.current().revision });
    const p = f.current(); p.member_holds.push({ ...p.member_holds[0], source: 'synthetic:other-reason' });
    f.store.put('project', p.project_id, p);
    const before = f.current(), result = await f.invoke(f.make(mode)), after = f.current();
    assert.equal(result.status, 'accepted'); assert.equal(after.enabled, true); assert.equal(after.paused, true);
    assert.equal(after.control_epoch, before.control_epoch); assert.deepEqual(after.capabilities, before.capabilities);
    assert.ok(after.member_holds.some(row => row.source === 'synthetic:other-reason'));
    assert.throws(() => f.call('claim', { task_id: 'new-work', expected_revision: 1 }, f.old), { code: 'topology_mismatch' });
  });
  const f = setup(t);
  f.adapters.host.withMemberCalibrationProof = async (request, _view, run) => {
    const proof = f.proof(request); proof.consent.challenge = 'synthetic:single-use'; return run(proof);
  };
  assert.equal((await f.invoke(f.make('admit'))).status, 'accepted');
  const second = f.make('admit'); second.new_member.address += '-second'; second.grant = f.grant(second);
  const before = f.state();
  assert.equal((await f.invoke(second)).code, 'identity_mismatch'); assert.deepEqual(f.state(), before);
});

test('LR4-X 两个独立请求竞争同一revision，排他区间保证只有一个提交', async t => {
  const f = setup(t), first = f.make(), second = f.make();
  let fence = Promise.resolve();
  const order = [];
  f.adapters.authority.withFence = (verified, run) => {
    const attempt = fence.then(async () => { order.push(['enter', verified.payload.operation_id]);
      try { return await run(); } finally { order.push(['exit', verified.payload.operation_id]); } });
    fence = attempt.catch(() => {}); return attempt;
  };
  const before = f.current();
  const results = await Promise.all([f.invoke(first), f.invoke(second)]);
  assert.equal(results.filter(row => row.status === 'accepted').length, 1);
  assert.equal(results.find(row => row.status === 'refused').code, 'stale_control');
  assert.equal(f.current().revision, before.revision + 1);
  assert.deepEqual(order.map(row => row[0]), ['enter', 'exit', 'enter', 'exit']);
  t.diagnostic(JSON.stringify({ operations: [first.operation_id, second.operation_id], results, order,
    limitation: '同进程两个独立调用，由合成authority fence串行保护，非真实跨宿主竞争' }));
});
