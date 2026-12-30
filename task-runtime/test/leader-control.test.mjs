import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, realpathSync, statSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { TaskStore, sameSessionLineage } from '../store.mjs';
import { checkExecution } from '../hosts.mjs';
import { handleLeaderRequest } from '../leader-control.mjs';
import { canonicalJSON, controlDigest } from '../leader-grant.mjs';
import { inputJournalPath } from '../input-journal.mjs';

// 只用新合成身份/库/输入。签名、SQL事务、CAS、保全和回执均运行候选代码。
// 仅替换外部授权登记、宿主观测及fence来源；不注册生产提供方，不启动Core或服务。
const exact = ({ machine, core_id, address, created_ms, harness, session_id }) => ({ machine, core_id, address, created_ms, harness, session_id });
function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-synthetic-leader-control-'))), dir = join(root, 'project'); mkdirSync(dir);
  const path = join(dir, 'tasks.sqlite');
  // 合成私钥仅在测试内存及签名子进程 stdin 中，不读写密钥文件，不传给候选验证器。
  const pair = generateKeyPairSync('ed25519');
  const privateKey = pair.privateKey.export({ format: 'pem', type: 'pkcs8' });
  const publicKey = pair.publicKey.export({ format: 'pem', type: 'spki' });
  const db = new DatabaseSync(path);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  db.exec('CREATE TABLE records(kind TEXT,id TEXT,body TEXT NOT NULL,PRIMARY KEY(kind,id)); CREATE TABLE operations(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL); CREATE TABLE events(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,body TEXT NOT NULL); PRAGMA user_version=2;'); db.close();
  const store = TaskStore.openExisting(path);
  const members = ['pm', 'developer', 'developer', 'tester'].map((role, n) => ({ role, machine: 'local', core_id: 'synthetic-core', address: `synthetic-${n}`, created_ms: n + 1, harness: 'omp', session_id: `synthetic-session-${n}` }));
  const [pm, a, b, qa] = members, next = { ...pm, address: 'synthetic-next', created_ms: 9, session_id: 'synthetic-new-parent-session' };
  let sequence = 0;
  const call = (command, fields = {}, actor = pm) => store.execute(command, { project_id: 'synthetic-project', operation_id: `synthetic-fixture-${sequence++}`,
    control_epoch: store.get('project', 'synthetic-project')?.control_epoch ?? 0, actor, ...fields });
  call('init', { team_id: 'synthetic-team', parent: pm, members, repo: dir, mode: 'offline', source: 'synthetic:original' });
  call('native', { kind: 'session_start', native_pid: 101, source: 'synthetic:original-binding' });
  const create = (task_id, owner) => call('create', { task_id, expected_revision: 0, goal: task_id, acceptance: ['synthetic-R1'], owner: owner.address, reviewer: qa.address, next_action: 'synthetic:execute', source: 'synthetic:requirement', resources: [`synthetic/${task_id}`] });
  create('A', a); let task = call('claim', { task_id: 'A', expected_revision: 1 }, a);
  call('operation', { task_id: 'A', expected_revision: task.revision, run_id: task.current_run_id, operation_ref: 'synthetic-unknown', outcome: 'unknown', evidence: 'synthetic:no-real-effect' }, a);
  create('B', b); create('coordination', pm);
  call('wait', { task_id: 'coordination', dependency_id: 'synthetic-coordination-dependency', expected_revision: 1, provider: pm.address, condition: 'synthetic coordination', version: 'v1', request: 'synthetic coordinate once' });
  create('unknown-delivery', pm);
  task = call('wait', { task_id: 'unknown-delivery', dependency_id: 'synthetic-unknown-dependency', expected_revision: 1, provider: a.address, condition: 'synthetic input', version: 'v1', request: 'synthetic retained request' });
  store.dispatchUpdate(task.dependencies[0].delivery_id, 'unknown', { source: 'synthetic:no-external-send' });
  call('capability', { expected_revision: 1, harness: 'omp', host_version: 'synthetic-version', facts: { before_tool: { status: 'unknown', evidence: 'synthetic:unqualified' } }, source: 'synthetic:capability' }, qa);
  const info = statSync(path), target = { realpath: path, dev: info.dev, ino: info.ino };
  let actual = exact(next), lookups = 0, fenceEntries = 0, opened = 0;
  const registration = { key_id: 'synthetic-key', public_key: publicKey, project_id: 'synthetic-project', core_id: pm.core_id,
    database_identity: target, authority_generation: 1, valid_from: 0, valid_until: 10000, allowed_scopes: ['inspect', 'receipt', 'offer', 'transfer'], revoked_grant_ids: [] };
  const plan = members.map(member => ({ old: exact(member), target: member === pm ? exact(next) : member === a ? null : exact(member),
    action: member === pm ? 'rebind' : member === a ? 'hold' : 'retain', topology_ref: `synthetic:topology:${member.address}`,
    task_ids: store.all('task').filter(task => member === pm || [task.owner, task.reviewer].includes(member.address)
      || task.dependencies.some(dependency => dependency.provider === member.address)).map(task => task.task_id).sort(),
    delivery_ids: store.all('delivery').filter(delivery => member === pm || delivery.recipient.address === member.address).map(delivery => delivery.delivery_id).sort() }))
    .sort((left, right) => canonicalJSON(left.old) < canonicalJSON(right.old) ? -1 : 1);
  const snapshotScript = `
    import assert from 'node:assert/strict';import {openSync,closeSync} from 'node:fs';
    import {readControlSnapshot} from ${JSON.stringify(new URL('../leader-control.mjs', import.meta.url).href)};
    const [identity,project,operation]=JSON.parse(process.argv[1]);
    const source={withRollbackSnapshot(target,read){assert.throws(()=>{const fd=openSync(target.realpath,'r+');closeSync(fd)},/EPERM|EACCES/);return read();}};
    console.log(JSON.stringify(readControlSnapshot(identity,source,project,operation)));
  `;
  const adapters = {
    now: () => 2000,
    authority: { lookup: async () => { lookups++; return registration; }, withFence: async (_verified, run) => { fenceEntries++; return run(); } },
    host: { subject: async () => actual, handoff: async (request, view) => {
      const { grant, receipt_grant, ...business } = request;
      return { request_sha256: controlDigest(business), member_plan_sha256: controlDigest(request.member_plan),
        preservation_ref: request.preservation_ref, proof_refs: request.proof_refs, pending_sha256: view.pending.snapshot.sha256,
        effects: 'isolated', writers: 'fenced', observed_at: 1900, valid_until: 3000,
        old_parent: exact(pm), new_parent: request.new_parent,
        old_state: request.mode === 'exited' ? 'finished' : 'live', old_process: request.mode === 'exited' ? 'exited' : 'agent', old_lease: request.mode === 'exited' ? 'released' : 'fenced',
        members: [b, qa].map(member => ({ member: exact(member), parent: next.address, source: `synthetic:topology:${member.address}`, state: 'live' })) };
    } },
    snapshot: { read: async (identity, project, operation) => {
      opened++;
      const result = spawnSync('/usr/bin/sandbox-exec', ['-p', `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(dir)}))`, process.execPath,
        '--input-type=module', '-e', snapshotScript, JSON.stringify([identity, project, operation])], { encoding: 'utf8', timeout: 5000 });
      assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
    } },
  };
  const sign = payload => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import {readFileSync} from 'node:fs';import {sign} from 'node:crypto';
      const {payload,private_key}=JSON.parse(readFileSync(0,'utf8'));const bytes=Buffer.from(JSON.stringify(payload));
      console.log(JSON.stringify({key_id:'synthetic-key',payload_b64url:bytes.toString('base64url'),signature_b64url:sign(null,Buffer.concat([Buffer.from('herdr-lr-v1\\0','ascii'),bytes]),private_key).toString('base64url')}));`],
      { input: JSON.stringify({ payload, private_key: privateKey }), encoding: 'utf8', timeout: 2000 });
    assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
  };
  const make = (command, patch = {}, subject = command === 'leader-offer' ? exact(pm) : exact(next)) => {
    const p = store.get('project', 'synthetic-project'), scope = { 'leader-inspect': 'inspect', 'leader-receipt': 'receipt', 'leader-offer': 'offer', 'leader-accept': 'transfer' }[command];
    const write = ['offer', 'transfer'].includes(scope);
    const request = { v: 1, command, project_id: p.project_id,
      ...(write ? { operation_id: `synthetic-control-${sequence++}`, mode: 'exited', old_parent: exact(pm), new_parent: exact(next), expected_revision: p.revision,
        expected_epoch: p.control_epoch, member_plan: plan, proof_refs: ['synthetic:external-proof'], preservation_ref: 'synthetic:preserved' } : {}), ...patch };
    const payload = { v: 1, grant_id: `synthetic-grant-${sequence++}`, scope, project_id: p.project_id, core_id: p.parent.core_id,
      database_identity: target, authority_generation: registration.authority_generation, subject, issued_at: 1000, expires_at: 5000,
      ...(write ? { operation_id: request.operation_id, mode: request.mode, old_parent: request.old_parent, new_parent: request.new_parent, expected_revision: request.expected_revision,
        expected_epoch: request.expected_epoch, member_plan_sha256: controlDigest(request.member_plan) } : {}) };
    request.grant = sign(payload); return request;
  };
  const invoke = (request, caller = request.command === 'leader-offer' ? pm : next) => { actual = exact(caller); return handleLeaderRequest(JSON.stringify(request), adapters); };
  const state = () => ({ data: readFileSync(path), files: readdirSync(dir).sort(), records: store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    operations: store.db.prepare('SELECT * FROM operations ORDER BY id').all(), events: store.events() });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, call, pm, a, b, qa, next, target, plan, registration, adapters, make, invoke, state,
    counters: () => ({ lookups, fenceEntries, opened }) };
}
const supported = { skip: process.platform !== 'darwin' ? '合成正例需实际 macOS 写保护来源' : false };

test('退出接管经真实验票及同库事务保全 A 的 unknown，B独立领取交付且QA本人签回', supported, async t => {
  const f = setup(t), beforeA = f.store.get('task', 'A'), oldProject = f.store.get('project', 'synthetic-project');
  const unknown = f.store.all('delivery').find(row => row.state === 'unknown');
  const request = f.make('leader-accept'), result = await f.invoke(request);
  assert.equal(result.status, 'accepted', JSON.stringify(result));
  const p = f.store.get('project', 'synthetic-project');
  assert.equal(p.parent.address, f.next.address); assert.equal(p.enabled, false); assert.deepEqual(p.capabilities, {});
  assert.equal(p.revision, oldProject.revision + 1); assert.equal(p.control_epoch, oldProject.control_epoch + 1);
  assert.deepEqual(f.store.get('task', 'A'), beforeA); assert.equal(f.store.get('delivery', unknown.delivery_id).state, 'unknown');
  assert.deepEqual(f.store.get('delivery', unknown.delivery_id).recipient, unknown.recipient);
  assert.equal(f.store.all('delivery').find(row => row.state === 'held').recipient.address, f.pm.address);
  assert.equal(sameSessionLineage(f.pm, p.parent, p), false);
  assert.equal(f.store.get('native', `${p.project_id}:${f.pm.address}`).connected, false);
  assert.throws(() => f.call('disable', { expected_revision: p.revision, source: 'synthetic:old-control' }, f.pm), /identity/);
  assert.throws(() => f.call('claim', { task_id: 'A', expected_revision: beforeA.revision }, f.a), /topology_mismatch/);
  assert.throws(() => checkExecution(f.store, p.project_id, f.a, 'read'), /topology_mismatch/);
  let task = f.call('claim', { task_id: 'B', expected_revision: 1 }, f.b);
  task = f.call('deliver', { task_id: 'B', expected_revision: task.revision, run_id: task.current_run_id, version: 'synthetic-v1', artifact: 'synthetic:artifact', check: 'synthetic:selfcheck', remaining: [] }, f.b);
  assert.throws(() => f.call('review', { task_id: 'B', expected_revision: task.revision, version: 'synthetic-v1', result: 'pass' }, f.b), /role/);
  task = f.call('claim', { task_id: 'B', expected_revision: task.revision }, f.qa);
  task = f.call('review', { task_id: 'B', expected_revision: task.revision, run_id: task.current_run_id, version: 'synthetic-v1', result: 'pass', covered: ['synthetic-R1'], evidence: 'synthetic:independent-qa' }, f.qa);
  assert.equal(task.state, 'done'); assert.deepEqual(f.store.get('task', 'A').runs, beforeA.runs);
  let coordination = f.store.get('task', 'coordination');
  coordination = f.call('redeliver', { task_id: coordination.task_id, expected_revision: coordination.revision,
    delivery_id: coordination.dependencies[0].delivery_id, evidence: 'synthetic:proven-unsent-current-recipient-and-contract' }, f.next);
  const claim = { operation_id: 'synthetic-coordination-claim-once', task_id: coordination.task_id,
    expected_revision: coordination.revision, delivery_id: coordination.dependencies[0].delivery_id };
  const claimed = f.call('claim', claim, f.next);
  assert.deepEqual(f.call('claim', claim, f.next), claimed); assert.equal(claimed.runs.length, 1);
  assert.equal(claimed.runs[0].member.address, f.next.address);
  const receipt = await f.invoke(f.make('leader-receipt', { operation_id: request.operation_id }));
  assert.equal(receipt.status, 'accepted'); assert.equal(receipt.recorded_command, 'leader-accept'); assert.equal(receipt.epoch, p.control_epoch);
});

test('在线旧控制者提出、继任者本人接受；提案不转移控制，接受只提交一次', supported, async t => {
  const f = setup(t), before = f.store.get('project', 'synthetic-project');
  const offered = await f.invoke(f.make('leader-offer', { mode: 'online', transfer_id: 'synthetic-transfer', expires_at: 4000 }), f.pm);
  assert.equal(offered.status, 'accepted', JSON.stringify(offered));
  assert.equal(f.store.get('project', before.project_id).parent.address, f.pm.address); assert.equal(offered.epoch, before.control_epoch);
  const request = f.make('leader-accept', { mode: 'online', transfer_id: 'synthetic-transfer' });
  const accepted = await f.invoke(request); assert.equal(accepted.status, 'accepted', JSON.stringify(accepted));
  const after = f.state();
  const deniedReplay = await f.invoke(request); assert.equal(deniedReplay.code, 'denied'); assert.deepEqual(f.state(), after);
  request.receipt_grant = f.make('leader-receipt', { operation_id: request.operation_id }).grant;
  assert.deepEqual(await f.invoke(request), accepted); assert.deepEqual(f.state(), after);
  const changed = { ...request, preservation_ref: 'synthetic:changed' };
  assert.equal((await f.invoke(changed)).code, 'operation_conflict'); assert.deepEqual(f.state(), after);
});

test('在线接受在提交前发现提案到期时完整回滚', supported, async t => {
  const f = setup(t);
  const offer = f.make('leader-offer', { mode: 'online', transfer_id: 'synthetic-expiring-offer', expires_at: 2500 });
  assert.equal((await f.invoke(offer)).status, 'accepted');
  const request = f.make('leader-accept', { mode: 'online', transfer_id: offer.transfer_id });
  const before = f.state(), lookup = f.adapters.authority.lookup;
  let lookups = 0, time = 2000;
  f.adapters.now = () => time;
  f.adapters.authority.lookup = async (...args) => {
    if (++lookups === 3) time = offer.expires_at;
    return lookup(...args);
  };
  assert.equal((await f.invoke(request)).code, 'unsafe_handoff');
  assert.deepEqual(f.state(), before);
});

test('shell、仅失联、租约未知、错父级、缺fence和保全缺口均拒绝且零业务变化', supported, async t => {
  for (const [name, mutate, code] of [
    ['shell', proof => { proof.old_state = 'live'; proof.old_process = 'shell'; }, 'unsafe_handoff'],
    ['仅失联', proof => { proof.old_state = 'unknown'; }, 'unsafe_handoff'],
    ['租约未知', proof => { proof.old_lease = 'unknown'; }, 'unsafe_handoff'],
    ['在途未隔离', proof => { proof.effects = 'unknown'; }, 'unsafe_handoff'],
    ['pending未保全', proof => { proof.pending_sha256 = 'changed'; }, 'unsafe_handoff'],
    ['成员错父级', proof => { proof.members[0].parent = 'another-parent'; }, 'topology_mismatch'],
  ]) await t.test(name, async t => {
    const f = setup(t), original = f.adapters.host.handoff;
    f.adapters.host.handoff = async (...args) => { const proof = await original(...args); mutate(proof); return proof; };
    const before = f.state(); assert.equal((await f.invoke(f.make('leader-accept'))).code, code); assert.deepEqual(f.state(), before);
  });
  const f = setup(t); delete f.adapters.authority.withFence;
  const before = f.state(); assert.equal((await f.invoke(f.make('leader-accept'))).code, 'fence_unavailable'); assert.deepEqual(f.state(), before);
});

test('CAS竞争输家与提交前撤销均保全全部对象、回执与outbox', supported, async t => {
  const f = setup(t), winner = f.make('leader-accept'), loser = f.make('leader-accept');
  let fence = Promise.resolve(), committed;
  f.adapters.authority.withFence = (_verified, run) => {
    const attempt = fence.then(async () => {
      const result = await run();
      if (result.status === 'accepted') committed = f.state();
      return result;
    });
    fence = attempt.catch(() => {});
    return attempt;
  };
  const results = await Promise.all([f.invoke(winner), f.invoke(loser)]);
  assert.deepEqual(results.map(row => row.code).sort(), ['ok', 'stale_control']);
  assert.deepEqual(f.state(), committed);
  const g = setup(t), request = g.make('leader-accept'), lookup = g.adapters.authority.lookup;
  g.adapters.authority.lookup = async (...args) => { const value = await lookup(...args); if (g.counters().lookups === 3) value.authority_generation++; return value; };
  const before = g.state(); assert.equal((await g.invoke(request)).code, 'revoked'); assert.deepEqual(g.state(), before);
});

test('暂停、取消、输入、历史作者保全；只读inspect不披露输入正文，回执需当前独立读授权', supported, async t => {
  const f = setup(t);
  let p = f.store.get('project', 'synthetic-project'); f.call('pause', { expected_revision: p.revision, source: 'synthetic:pause' });
  f.call('cancel', { task_id: 'B', expected_revision: 1, source: 'synthetic:cancel' });
  const old = f.store.get('task', 'B');
  const inputPath = inputJournalPath(f.target.realpath, 'synthetic-project', f.a.session_id);
  writeFileSync(inputPath, JSON.stringify([{ session: f.a.session_id, fields: { operation_id: 'synthetic-pending-input', kind: 'input',
    source: 'synthetic:user-original', text: 'SYNTHETIC_PRIVATE_INPUT_MUST_NOT_LEAK' } }]));
  const originalInput = readFileSync(inputPath);
  const before = f.state(); const inspected = await f.invoke(f.make('leader-inspect'));
  assert.equal(inspected.status, 'accepted'); assert.ok(inspected.snapshot.coverage_gaps.length); assert.deepEqual(f.state(), before);
  assert.equal(inspected.snapshot.pending_inputs.entries.length, 1);
  assert.deepEqual(inspected.snapshot.bindings.map(binding => binding.member.address), [f.pm.address]);
  assert.equal(JSON.stringify(inspected).includes('SYNTHETIC_PRIVATE_INPUT_MUST_NOT_LEAK'), false);
  const request = f.make('leader-accept'); assert.equal((await f.invoke(request)).status, 'accepted');
  p = f.store.get('project', 'synthetic-project'); assert.equal(p.paused, true); assert.deepEqual(f.store.get('task', 'B'), old);
  assert.deepEqual(readFileSync(inputPath), originalInput);
  const receipt = f.make('leader-receipt', { operation_id: request.operation_id });
  f.registration.revoked_grant_ids.push(JSON.parse(Buffer.from(receipt.grant.payload_b64url, 'base64url')).grant_id);
  const after = f.state(); assert.equal((await f.invoke(receipt)).code, 'revoked'); assert.deepEqual(f.state(), after);
});
