import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';
import { readTask } from '../task-read.mjs';
import { spawnSync } from 'node:child_process';

// 私有合成身份、原生事件与 SQLite；不查询真实 Core 或会话。
test('parent audits one native binding with matching session_start and no other member inputs', t => {
  const f = fixture(t); f.create();
  for (const [n, member] of [f.dev, f.qa].entries()) {
    f.call('native', { kind: 'session_start', native_pid: 100 + n, session_file: `/synthetic/${n}.jsonl`,
      native_session_id: member.session_id, source: `synthetic:start:${n}`, adapter_hash: String(n).repeat(64),
      restricted_tools: [n ? 'write' : 'read'] }, member);
    f.s.put('native-event', `private:${n}`, { project_id: 'project', member, kind: 'input', text: 'secret input' });
  }
  const project = f.s.get('project', 'project'), before = f.s.get('task', 'task');
  const query = (member, operation_id, actor = f.pm) => readTask(f.s, project, 'show', {
    actor, audit: 'native-binding', member_address: member.address, purpose: 'verify isolated load', operation_id });
  const a = query(f.dev, 'audit:dev'), b = query(f.qa, 'audit:qa');
  assert.equal(a.binding.adapter_hash, '0'.repeat(64));
  assert.equal(b.binding.adapter_hash, '1'.repeat(64));
  assert.equal(a.member.session_id, f.dev.session_id);
  assert.equal(a.binding.pid, 100); assert.equal(a.binding.connected, true);
  assert.deepEqual(a.binding.restricted_tools, ['read']);
  assert.equal(a.session_start.source, 'synthetic:start:0');
  assert.equal(a.session_start.sequence, 1);
  assert.equal(a.status, 'recorded'); assert(Number.isSafeInteger(a.sampled_at));
  assert(!JSON.stringify(a).includes('secret input'));
  assert(!JSON.stringify(a).includes(f.qa.session_id));
  assert.deepEqual(f.s.get('task', 'task'), before);
  assert.equal(f.s.get('read-audit', 'audit:dev').member_address, f.dev.address);
  assert.throws(() => query(f.qa, 'audit:dev'), /operation_conflict/);
  assert.throws(() => query(f.dev, 'audit:denied', f.qa), /private_audit/);
  assert.throws(() => query({ address: 'other-project-member' }, 'audit:cross'), /member_scope/);
  const binding = f.s.get('native', `project:${f.dev.address}`);
  binding.member.created_ms++; binding.adapter_hash = 'do not expose';
  f.s.put('native', `project:${f.dev.address}`, binding);
  const mismatch = query(f.dev, 'audit:replaced');
  assert.equal(mismatch.status, 'identity_mismatch'); assert.equal(mismatch.binding, null);
  assert(!JSON.stringify(mismatch).includes('do not expose'));
  const partial = f.s.get('native', `project:${f.qa.address}`);
  partial.connected = false; delete partial.adapter_hash;
  f.s.put('native', `project:${f.qa.address}`, partial);
  const disconnected = query(f.qa, 'audit:disconnected');
  assert.equal(disconnected.status, 'disconnected');
  assert.equal(disconnected.binding.adapter_hash, null);
  assert(disconnected.missing.includes('adapter_hash'));
  assert.equal(query(f.pm, 'audit:missing').status, 'missing');
});

test('public CLI native-binding selector persists only a parent audit; disconnected history stays partial', t => {
  const f = fixture(t);
  f.call('native', { kind:'session_start',native_pid:101,native_session_id:f.dev.session_id,
    source:'synthetic:cli-start',adapter_hash:'a'.repeat(64),restricted_tools:['read'] });
  const request = { project_id:'project',actor:f.pm,audit:'native-binding',member_address:f.dev.address,
    purpose:'synthetic load audit',operation_id:'cli:audit' };
  const cli = fields => spawnSync(process.execPath,['task-runtime/cli.mjs','show','--db',f.path],{
    input:JSON.stringify({ ...request,...fields }),encoding:'utf8' });
  const answer = cli({}); assert.equal(answer.status,0,answer.stderr);
  assert.equal(JSON.parse(answer.stdout).binding.adapter_hash,'a'.repeat(64));
  assert.equal(f.s.get('read-audit','cli:audit').scope,'native-binding');
  assert.notEqual(cli({ actor:f.dev,operation_id:'cli:denied' }).status,0);
  assert.equal(f.s.get('read-audit','cli:denied'),null);
  const b = f.s.get('native',`project:${f.dev.address}`); b.source='synthetic:unmatched';
  f.s.put('native',`project:${f.dev.address}`,b);
  const missing = JSON.parse(cli({ operation_id:'cli:missing-event' }).stdout);
  assert.equal(missing.session_start,null); assert(missing.missing.includes('session_start'));
});

