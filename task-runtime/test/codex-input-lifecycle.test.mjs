import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join, dirname } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { TaskStore } from '../store.mjs';
import { lifecycleCommand } from '../codex-hook.mjs';

const cli = resolve('task-runtime/cli.mjs');

// Core、prompt 和通知均为合成；CLI、SQLite 与测试进程祖先链使用真实实现。
function setup(t, parentHarness = 'codex', memberHarness = 'codex') {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-codex-input-')), database = join(dir, 'tasks.sqlite');
  const store = new TaskStore(database);
  const members = ['pm', 'developer', 'tester'].map((role, n) => ({ role, address: `c${n}`, created_ms: n + 1,
    core_id: 'synthetic-core', machine: 'local', harness: n === 0 ? parentHarness : memberHarness, session_id: `synthetic:s${n}` }));
  const [parent, member] = members;
  const call = (command, fields = {}, actor = member) => store.execute(command, { project_id: 'project', actor,
    operation_id: randomUUID(), control_epoch: store.get('project', 'project')?.control_epoch ?? 0, ...fields });
  call('init', { mode: 'offline', team_id: 'synthetic-team', repo: dir, parent, members, source: 'synthetic:request' }, parent);
  call('create', { task_id: 'task', expected_revision: 0, goal: 'synthetic:goal', acceptance: ['R1'],
    owner: member.address, reviewer: members[2].address, source: 'synthetic:request', next_action: 'synthetic:work',
    notify_parent_result: true }, parent);
  for (const actor of members) call('native', { kind: 'session_start', native_pid: process.pid,
    source: `synthetic:binding:${actor.address}` }, actor);
  const terminals = Object.fromEntries(members.map(actor => [actor.address, { address: actor.address,
    created_ms: actor.created_ms, state: 'live', parent: parent.address, status: { app: actor.harness, state: 'idle' },
    foreground: { pid: process.pid, cwd: dir } }]));
  const core = { server: { core: { id: 'synthetic-core' }, version: 'synthetic' }, terminals };
  const saveCore = () => writeFileSync(join(dir, 'core.json'), JSON.stringify(core));
  saveCore();
  writeFileSync(join(dir, 'hc'), `#!${process.execPath}\nimport { readFileSync } from 'node:fs';\nconst core=JSON.parse(readFileSync(${JSON.stringify(join(dir, 'core.json'))},'utf8'));\nconst args=process.argv.slice(2);\nif(args[0]==='server'&&args[1]==='status') console.log(JSON.stringify(core.server));\nelse if(args[0]==='get'&&core.terminals[args[1]]) console.log(JSON.stringify(core.terminals[args[1]]));\nelse process.exit(1);\n`, { mode: 0o700 });
  const wrapper = join(dir, 'launch.mjs');
  writeFileSync(wrapper, `import {spawnSync} from 'node:child_process';\nconst result=spawnSync(process.execPath,[${JSON.stringify(cli)},...process.argv.slice(2)],{encoding:'utf8',input:process.env.SYNTHETIC_REQUEST});\nprocess.stdout.write(result.stdout??'');process.stderr.write(result.stderr??'');process.exit(result.status??1);\n`);
  store.put('project', 'project', { ...store.get('project', 'project'), mode: 'live' });
  const snapshot = () => JSON.stringify({ records: store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    events: store.db.prepare('SELECT * FROM events ORDER BY seq').all(), operations: store.db.prepare('SELECT * FROM operations ORDER BY id').all() });
  const run = (command, fields = {}, actor = member, wrapped = false) => {
    const request = JSON.stringify({ project_id: 'project', operation_id: randomUUID(), task_id: 'task', expected_revision: 1,
      control_epoch: 0, native_session_id: actor.session_id, native_pid: process.pid, ...fields });
    const args = [command, '--db', database];
    const result = spawnSync(process.execPath, [wrapped ? wrapper : cli, ...args], { encoding: 'utf8', timeout: 10000,
      input: request, env: { ...process.env, HC_TERMINAL_ID: actor.address,
        PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`, SYNTHETIC_REQUEST: request } });
    assert.equal(result.error, undefined, result.error?.message);
    return result;
  };
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, call, parent, member, members, core, saveCore, snapshot, run };
}

test('C2 同前台进程树的不同 CLI 来源仍缺调用级关联，三命令及批准 claim 均拒绝', t => {
  const f = setup(t), before = f.snapshot();
  for (const wrapped of [false, true]) for (const command of ['input-await', 'input-approve', 'result-confirm', 'claim']) {
    const actor = ['input-approve', 'result-confirm'].includes(command) ? f.parent : f.member;
    const result = f.run(command, { approval_id: 'synthetic:untrusted', verified: true,
      proof: { tool_use_id: 'synthetic:external-id', command: 'synthetic:claimed-canonical' }, timeout_ms: 1000 }, actor, wrapped);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(JSON.parse(result.stderr).error, 'input_source_unavailable', `${command}: ${result.stderr}`);
    assert.equal(f.snapshot(), before);
  }
});

test('C2 身份漂移或非真实祖先先拒绝，不以请求自报 PID 通过归属校验', t => {
  for (const change of ['core', 'created', 'parent', 'cwd', 'harness', 'session', 'pid', 'disconnected', 'binding-member', 'parent-exited', 'ancestry']) {
    const f = setup(t), target = f.core.terminals[f.member.address];
    const binding = f.store.get('native', `project:${f.member.address}`), fields = { timeout_ms: 1000 };
    if (change === 'core') f.core.server.core.id = 'other-core';
    if (change === 'created') target.created_ms++;
    if (change === 'parent') target.parent = 'other-parent';
    if (change === 'cwd') target.foreground.cwd += '/other';
    if (change === 'harness') target.status.app = 'other-harness';
    if (change === 'session') fields.native_session_id = 'other-session';
    if (change === 'pid') fields.native_pid = process.pid + 1;
    if (change === 'disconnected') binding.connected = false;
    if (change === 'binding-member') binding.member = { ...binding.member, session_id: 'other-session' };
    if (change === 'parent-exited') f.core.terminals[f.parent.address].state = 'finished';
    if (change === 'ancestry') target.foreground.pid = binding.pid = fields.native_pid = 2147483000;
    f.store.put('native', `project:${f.member.address}`, binding); f.saveCore();
    const before = f.snapshot(), result = f.run('input-await', fields, f.member, true);
    assert.equal(result.status, 1, change);
    assert.ok(['identity', 'native_identity', 'input_identity'].includes(JSON.parse(result.stderr).error), `${change}: ${result.stderr}`);
    assert.equal(f.snapshot(), before, change);
  }
});

test('C3 混合宿主分别核绑定，未开放的 Codex Store 批准保持拒绝', t => {
  for (const [parentHarness, memberHarness] of [['omp', 'codex'], ['codex', 'omp'], ['codex', 'codex']]) {
    const f = setup(t, parentHarness, memberHarness);
    f.call('native', { kind: 'prompt', native_pid: process.pid, source: 'synthetic:prompt',
      text: 'synthetic:private instruction', input_source: 'synthetic:unverified-source' });
    const identity = actor => ({ native_session_id: actor.session_id, native_pid: process.pid });
    const fields = { task_id: 'task', expected_revision: 1, timeout_ms: 1000, ...identity(f.member) };
    if (memberHarness === 'codex') {
      const before = f.snapshot();
      assert.throws(() => f.call('input-await', fields), { code: 'input_identity' });
      assert.equal(f.snapshot(), before);
    } else {
      const pending = f.call('input-await', fields);
      const before = f.snapshot();
      assert.throws(() => f.call('input-approve', { task_id: 'task', expected_revision: 1,
        approval_id: pending.approval_id, source: 'synthetic:untrusted-approval', ...identity(f.parent) }, f.parent), { code: 'input_identity' });
      assert.equal(f.snapshot(), before);
      const key = `project:${f.member.address}`, binding = f.store.get('native', key);
      f.store.put('native', key, { ...binding, connected: false });
      assert.throws(() => f.store.inputApprovalStatus({ project_id: 'project', actor: f.member,
        approval_id: pending.approval_id, ...identity(f.member) }), { code: 'input_identity' });
    }
  }
});

test('C5 合成独立 pass 和已接受通知仍不能替代 Codex 调用来源，拒绝后零新增 run', t => {
  const f = setup(t);
  f.store.put('project', 'project', { ...f.store.get('project', 'project'), mode: 'offline' });
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('deliver', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    version: 'synthetic:v1', artifact: 'synthetic:artifact', check: 'synthetic:check', remaining: [] });
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.members[2]);
  task = f.call('review', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    version: 'synthetic:v1', result: 'pass', covered: ['R1'], evidence: 'synthetic:independent-pass' }, f.members[2]);
  const notice = f.store.all('delivery').find(d => d.action === 'parent_result');
  f.store.put('delivery', notice.delivery_id, { ...notice, state: 'host_accepted', attempt: 1,
    host_evidence: { source: 'synthetic:accepted-not-actual-host' } });
  f.store.put('project', 'project', { ...f.store.get('project', 'project'), mode: 'live', enabled: true });
  const fields = { task_id: 'task', expected_revision: task.revision, delivery_id: notice.delivery_id,
    version: notice.version, review_event_id: notice.event_id, source: 'synthetic:parent-inspected-pass',
    native_session_id: f.parent.session_id, native_pid: process.pid };
  const before = f.snapshot(), result = f.run('result-confirm', fields, f.parent, true);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stderr).error, 'input_source_unavailable');
  assert.throws(() => f.call('result-confirm', fields, f.parent), { code: 'input_identity' });
  assert.equal(f.snapshot(), before);
  assert.equal(f.store.get('task', 'task').state, 'done');
  assert.equal(f.store.get('task', 'task').runs.length, 2);
  assert.equal(f.store.get('delivery', notice.delivery_id).consumption, undefined);
});

test('C6 文件缺源关闭与 OMP 原直接父进程规则保持，预存库业务记录不变', t => {
  const f = setup(t, 'omp', 'omp');
  const before = f.snapshot();
  const omp = f.run('input-await', { timeout_ms: 1000 }, f.member, true);
  assert.equal(omp.status, 1);
  assert.equal(JSON.parse(omp.stderr).error, 'input_identity');
  for (const command of ['file-read', 'file-write']) {
    const result = f.run(command, { file_key: 'synthetic:forbidden', content: 'synthetic:text' });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stderr).error, 'file_scope_unavailable');
  }
  const init = f.run('init', { file_access: {} });
  assert.equal(JSON.parse(init.stderr).error, 'file_scope_unavailable');
  assert.equal(f.snapshot(), before);
});

test('C6 离线 Codex 不触发 live 宿主观察，仍由原 Store 身份门禁关闭', t => {
  const f = setup(t);
  f.store.put('project', 'project', { ...f.store.get('project', 'project'), mode: 'offline' });
  const before = f.snapshot();
  const result = f.run('input-await', { timeout_ms: 1000 });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stderr).error, 'input_identity');
  assert.equal(f.snapshot(), before);
});

test('C1 精确解析保留命令、路径、请求身份及 shell 拼接拒绝', () => {
  const database = '/synthetic/not-opened/tasks.sqlite';
  const identity = { project_id: 'project', native_session_id: 'synthetic:session', native_pid: process.pid };
  const make = (name, fields = identity) => `node '${cli}' ${name} --db '${database}' --request ${Buffer.from(JSON.stringify(fields)).toString('base64url')}`;
  const matches = command => lifecycleCommand(command, cli, database, identity.native_session_id, process.pid, 'project');
  for (const name of ['show', 'input-await', 'input-approve', 'result-confirm']) {
    const command = make(name);
    assert.equal(matches(command), true, name);
    for (const invalid of [
      `${command} && true`, `${command}; true`, `${command}\ntrue`, `${command} | true`, `${command} > /tmp/synthetic`,
      `${command} $(true)`, `${command} --input other`, `${command} `, `env ${command}`, command.replace('node ', 'node -- '),
      command.replace(cli, `${cli}.other`), command.replace(database, `${database}.other`),
      make(name, { ...identity, project_id: 'other' }), make(name, { ...identity, native_session_id: 'other' }),
      make(name, { ...identity, native_pid: process.pid + 1 }), command.replace(/--request .+$/, '--request !!!'),
      command.replace(/--request .+$/, '--request bnVsbA'), command.replace(/--request .+$/, '--request e3s'),
    ]) assert.equal(matches(invalid), false, invalid);
  }
  assert.equal(matches(make('not-a-lifecycle-command')), false);
  assert.equal(matches(null), false);
});
