import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { canonicalJSON, controlDigest, strictJSON, verifyLeaderGrant } from '../leader-grant.mjs';

// 全为合成身份/授权。私钥只存在于独立的一次性签名子进程，候选只拿到公钥与票据。
const signer = `
  import {generateKeyPairSync,sign} from 'node:crypto'; import {readFileSync} from 'node:fs';
  const {raw}=JSON.parse(readFileSync(0,'utf8')); const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const bytes=Buffer.from(raw,'utf8');
  console.log(JSON.stringify({public_key:publicKey.export({type:'spki',format:'pem'}),grant:{key_id:'synthetic-key',payload_b64url:bytes.toString('base64url'),signature_b64url:sign(null,Buffer.concat([Buffer.from('herdr-lr-v1\\0','ascii'),bytes]),privateKey).toString('base64url')}}));
`;
const member = { machine: 'local', core_id: 'synthetic-core', address: 'synthetic-parent', created_ms: 1, harness: 'omp', session_id: 'synthetic-parent-session' };
const successor = { ...member, address: 'synthetic-successor', created_ms: 2, session_id: 'synthetic-new-session' };
const database_identity = { realpath: '/synthetic-only/tasks.sqlite', dev: 1, ino: 2 };
function fixture(scope = 'inspect', patch = {}, raw) {
  const write = ['offer', 'transfer'].includes(scope);
  const member_plan = [{ old: member, target: successor, action: 'hold', topology_ref: 'synthetic:topology', task_ids: [], delivery_ids: [] }];
  const payload = { v: 1, grant_id: 'synthetic-grant', scope, project_id: 'synthetic-project', core_id: member.core_id,
    database_identity, authority_generation: 3, subject: scope === 'transfer' ? successor : member, issued_at: 1000, expires_at: 2000,
    ...(write ? { operation_id: 'synthetic-operation', mode: 'online', old_parent: member, new_parent: successor,
      expected_revision: 7, expected_epoch: 2, member_plan_sha256: controlDigest(member_plan) } : {}), ...patch };
  const signed = spawnSync(process.execPath, ['--input-type=module', '-e', signer], {
    input: JSON.stringify({ raw: raw ?? JSON.stringify(payload) }), encoding: 'utf8', timeout: 2000,
  });
  assert.equal(signed.status, 0, signed.stderr);
  const { grant, public_key } = JSON.parse(signed.stdout);
  const registration = { key_id: 'synthetic-key', project_id: payload.project_id, core_id: member.core_id, database_identity,
    authority_generation: 3, valid_from: 500, valid_until: 2500, allowed_scopes: ['inspect', 'receipt', 'offer', 'transfer'], revoked_grant_ids: [], public_key };
  const command = { inspect: 'leader-inspect', receipt: 'leader-receipt', offer: 'leader-offer', transfer: 'leader-accept' }[scope];
  const request = { v: 1, command, project_id: payload.project_id, grant,
    ...(write ? { operation_id: payload.operation_id, mode: payload.mode, old_parent: member, new_parent: successor,
      expected_revision: payload.expected_revision, expected_epoch: payload.expected_epoch, member_plan } : {}) };
  let observed = 0;
  const adapters = { authority: { lookup: async key => key === registration.key_id ? registration : null },
    host: { subject: async () => { observed++; return payload.subject; } }, now: () => 1500 };
  return { request, payload, registration, adapters, observed: () => observed };
}

test('严格 JSON 与 RFC8785 规范化拒绝重复键、歧义和非 I-JSON，键排序及数字序列化稳定', () => {
  assert.equal(canonicalJSON(strictJSON('{"z":1e-7,"a":[true,null,"😀"],"x":-0}')), '{"a":[true,null,"😀"],"x":0,"z":1e-7}');
  assert.equal(controlDigest({ z: 2, a: 1 }), controlDigest({ a: 1, z: 2 }));
  for (const raw of ['{"x":1,"x":2}', '{"x":1,"\\u0078":2}', '{"nested":{"a":1,"a":2}}', '[1,]', '{"x":1,}', '01', '1e400', 'true false', '"\\ud800"', '"\\udc00"', '{"\\ud800":1}', '{"x":NaN}']) {
    assert.throws(() => strictJSON(raw), { code: 'denied' }, raw);
  }
  assert.equal(Object.getPrototypeOf(strictJSON('{"__proto__":{"a":1}}')), null);
  assert.throws(() => canonicalJSON(Number.NaN), { code: 'denied' });
  assert.throws(() => canonicalJSON({ x: undefined }), { code: 'denied' });
});

test('独立子进程签发的真实 Ed25519 读票经候选验签、主体/对象精确匹配', async () => {
  for (const scope of ['inspect', 'receipt']) {
    const f = fixture(scope), verified = await verifyLeaderGrant(f.request, f.adapters);
    assert.equal(canonicalJSON(verified.payload), canonicalJSON(f.payload));
    assert.equal(verified.subject.session_id, member.session_id); assert.equal(f.observed(), 1);
  }
});

test('未知授权提供方先拒绝，不读取请求或宿主；缺适配不能自授权限', async () => {
  const request = new Proxy({}, { get() { assert.fail('No provider must not inspect request'); } });
  await assert.rejects(verifyLeaderGrant(request), { code: 'authority_unavailable' });
  const f = fixture(); delete f.adapters.host;
  await assert.rejects(verifyLeaderGrant(f.request, f.adapters), { code: 'host_unsupported' });
});

test('签名、域分隔、编码和原始 payload 严格性错误在宿主观察前拒绝', async t => {
  const f = fixture();
  const variants = [
    ['坏签名', grant => { const bytes = Buffer.from(grant.signature_b64url, 'base64url'); bytes[0] ^= 1; grant.signature_b64url = bytes.toString('base64url'); }],
    ['base64 padding', grant => { grant.payload_b64url += '='; }],
    ['未知外层字段', grant => { grant.public_key = f.registration.public_key; }],
    ['错key', grant => { grant.key_id = 'caller-selected-key'; }],
    ['改payload', grant => { grant.payload_b64url = Buffer.from(JSON.stringify({ ...f.payload, scope: 'transfer' })).toString('base64url'); }],
  ];
  for (const [name, change] of variants) await t.test(name, async () => {
    const request = structuredClone(f.request); change(request.grant);
    await assert.rejects(verifyLeaderGrant(request, f.adapters), { code: 'denied' });
  });
  assert.equal(f.observed(), 0);
  for (const [name, raw] of [
    ['签名正确但含 UTF-8 BOM', `﻿${JSON.stringify(f.payload)}`],
    ['签名正确但重复键', JSON.stringify(f.payload).replace('"v":1', '"v":1,"v":1')],
    ['签名正确但歧义Unicode', JSON.stringify(f.payload).replace('"synthetic-grant"', '"\\ud800"')],
  ]) await t.test(name, async () => {
    const malformed = fixture('inspect', {}, raw);
    await assert.rejects(verifyLeaderGrant(malformed.request, malformed.adapters), { code: 'denied' });
    assert.equal(malformed.observed(), 0);
  });
});

test('已签名的未知字段/范围/对象、撤销、轮换、过期均拒绝，票据不能扩大登记', async t => {
  for (const [name, patch, modify, code] of [
    ['未知payload字段', { caller_verified: true }, null, 'denied'],
    ['错scope', { scope: 'receipt' }, null, 'denied'],
    ['错Core', { core_id: 'another-core' }, null, 'denied'],
    ['错库', { database_identity: { ...database_identity, ino: 9 } }, null, 'denied'],
    ['轮换', { authority_generation: 2 }, null, 'revoked'],
    ['撤销', {}, f => f.registration.revoked_grant_ids.push(f.payload.grant_id), 'revoked'],
    ['过期', { expires_at: 1499 }, null, 'expired'],
    ['未来签发', { issued_at: 1501 }, null, 'denied'],
    ['超登记时效', { expires_at: 2501 }, null, 'denied'],
    ['范围未登记', {}, f => { f.registration.allowed_scopes = ['receipt']; }, 'denied'],
    ['跨项目请求', {}, f => { f.request.project_id = 'another-project'; }, 'denied'],
  ]) await t.test(name, async () => {
    const f = fixture('inspect', patch); modify?.(f);
    await assert.rejects(verifyLeaderGrant(f.request, f.adapters), { code }); assert.equal(f.observed(), 0);
  });
});

test('真实主体必须同 Core、创建代次、session、harness 和本机', async t => {
  for (const [field, value] of [['session_id', 'other-session'], ['created_ms', 99], ['address', 'other'], ['harness', 'claude-code'], ['core_id', 'other'], ['machine', 'remote']]) {
    await t.test(field, async () => {
      const f = fixture(); f.adapters.host.subject = async () => ({ ...member, [field]: value });
      await assert.rejects(verifyLeaderGrant(f.request, f.adapters), { code: 'identity_mismatch' });
    });
  }
});

test('写票精确绑定本人、CAS、成员计划、操作和在线/退出模式；验票不等于取得fence或提交', async t => {
  for (const scope of ['offer', 'transfer']) {
    const f = fixture(scope); assert.equal((await verifyLeaderGrant(f.request, f.adapters)).payload.scope, scope);
    for (const [field, value] of [['operation_id', 'other-operation'], ['mode', 'exited'], ['expected_revision', 6], ['expected_epoch', 1], ['member_plan', []], ['new_parent', member]]) {
      await t.test(`${scope}/${field}`, async () => {
        await assert.rejects(verifyLeaderGrant({ ...f.request, [field]: value }, f.adapters), { code: 'denied' });
      });
    }
  }
  const exited = fixture('transfer', { mode: 'exited' });
  assert.equal((await verifyLeaderGrant(exited.request, exited.adapters)).payload.mode, 'exited');
  const claude = fixture('transfer', { subject: { ...successor, harness: 'claude-code' }, new_parent: { ...successor, harness: 'claude-code' } });
  claude.request.new_parent = claude.payload.new_parent;
  await assert.rejects(verifyLeaderGrant(claude.request, claude.adapters), { code: 'host_unsupported' });
});
