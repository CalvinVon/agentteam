import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, fork, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TaskStore } from '../task-runtime/store.mjs';
import { readTask } from '../task-runtime/task-read.mjs';
import taskRuntime from '../task-runtime/omp-extension.mjs';

const entry = fileURLToPath(new URL('../agentteam/lead/agentteam.mjs', import.meta.url));
function workspace(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-install-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'demo'), cwd = join(repo, 'sub dir'), skill = join(base, 'skill');
  mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '--quiet', repo]);
  const env = { HOME: base, PATH: process.env.PATH, XDG_STATE_HOME: join(base, 'state'), XDG_DATA_HOME: join(base, 'data') };
  env.PATH = `${base}:${env.PATH}`;
  writeFileSync(join(base, 'herdr-app'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const state = join(env.XDG_STATE_HOME, 'herdr-agent-orchestration/projects/demo');
  const local = join(env.XDG_DATA_HOME, 'herdr-agent-orchestration/agentteam-lead');
  function invoke(file, ...args) {
    return spawnSync(process.execPath, [file, ...args], { cwd, env, encoding: 'utf8', timeout: 8000 });
  }
  function run(...args) {
    const r = invoke(entry, ...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  return { base, cwd, repo, state, local, skill, env, invoke, run };
}

test('a distributed Skill installs without the source checkout, verifies dependencies and leaves the repo alone', t => {
  const f = workspace(t);
  const { version } = f.run('--pack', f.skill);
  const offline = join(f.skill, 'agentteam.mjs');
  assert.equal(f.invoke(entry, '--pack', f.skill).status, 1);
  const install = f.invoke(offline, '--install');
  assert.equal(install.status, 0, install.stderr);
  assert.equal(JSON.parse(install.stdout).version, version);
  assert.equal(f.run('--upgrade').version, version);
  assert.equal(realpathSync(join(f.local, 'current')), join(f.local, version));
  assert.equal(f.invoke(offline, '--demo').status, 0);
  assert.match(f.invoke(offline, '按阶段交付并独立验收').stdout, /Project/);
  assert.equal(JSON.parse(f.invoke(offline, '--status').stdout).state, 'uninitialized');
  assert.equal(JSON.parse(f.invoke(offline, '--members').stdout).state, 'uninitialized');
  assert.equal(existsSync(f.state), false);
  assert.deepEqual(readdirSync(f.repo).sort(), ['.git', 'sub dir']);
  writeFileSync(join(f.skill, 'task-runtime/cli.mjs'), 'changed');
  assert.match(f.invoke(offline, '--upgrade').stderr, /校验失败/);
  assert.equal(f.run('--install').version, version);
  writeFileSync(join(f.local, version, 'unrelated'), 'user');
  assert.equal(f.invoke(entry, '--uninstall').status, 1);
  assert.equal(readFileSync(join(f.local, version, 'unrelated'), 'utf8'), 'user');
});

test('unknown startup, unrelated repositories and symlinks do not create another project', t => {
  const f = workspace(t);
  mkdirSync(f.state, { recursive: true, mode: 0o700 });
  const path = join(f.state, 'launch.json');
  writeFileSync(path, 'unconfirmed receipt');
  const result = f.invoke(entry, '--connect');
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).state, 'reconciliation_required');
  assert.deepEqual(readdirSync(f.state), ['launch.json']);
  assert.equal(readFileSync(path, 'utf8'), 'unconfirmed receipt');
  assert.equal(f.invoke(entry, '--recover').status, 2);
  assert.equal(f.invoke(entry, '--archive-empty').status, 1);
  assert.equal(f.invoke(entry, '--connect', f.base).status, 1);
  symlinkSync(path, join(f.state, 'tasks.sqlite'));
  assert.equal(f.invoke(entry, '--status').status, 1);
  assert.equal(existsSync(f.local), false);
});

test('an old three-seat installation with even one unassigned input cannot be archived as unused', t => {
  const f = workspace(t), db = join(f.state, 'tasks.sqlite');
  const members = ['pm', 'developer', 'tester'].map((role, i) => ({ role, address: role, machine: 'local',
    created_ms: i + 1, core_id: 'fixture', harness: 'omp', session_id: randomUUID() }));
  const store = new TaskStore(db);
  const call = (command, actor, fields) => store.execute(command, { actor, project_id: 'demo', operation_id: randomUUID(),
    control_epoch: 0, source: 'herdr:verified-omp-team', ...fields });
  call('init', members[0], { parent: members[0], members, repo: f.repo, team_id: 'demo', mode: 'live' });
  for (const member of members) {
    call('native', member, { native_pid: 1, kind: 'session_start', session_file: join(f.base, member.session_id) });
    const event = member.role === 'pm' ? { kind: 'input', text: '保留项目' } : { kind: 'session_shutdown' };
    call('native', member, { native_pid: 1, ...event });
  }
  store.close();
  assert.match(f.invoke(entry, '--archive-empty').stderr, /仅允许封存/);
  const reopened = TaskStore.openExisting(db);
  try { assert.equal(reopened.all('native-event').find(e => e.kind === 'input').text, '保留项目'); }
  finally { reopened.close(); }
});

test('status cannot adopt a same-name project or report a disconnected seat as online, uninstall preserves the store', t => {
  const f = workspace(t);
  const db = join(f.state, 'tasks.sqlite');
  const store = new TaskStore(db);
  const parent = { address: 'old', role: 'pm', machine: 'local', created_ms: 1, core_id: 'old-core', harness: 'omp', session_id: 'private-session' };
  store.execute('init', { project_id: 'demo', team_id: 'test', repo: f.repo, operation_id: 'first', expected_revision: 0,
    control_epoch: 0, parent, actor: parent, members: [parent], mode: 'live', source: 'test' });
  store.close();
  const first = readFileSync(db);
  const other = join(f.base, 'another', 'demo');
  execFileSync('git', ['init', '--quiet', other]);
  assert.match(f.invoke(entry, '--connect', other).stderr, /同名项目/);
  const view = f.invoke(entry, '--status');
  assert.equal(view.status, 2);
  assert.deepEqual(JSON.parse(view.stdout).roles, [{ role: 'pm', registered: false, connected: false }]);
  assert.doesNotMatch(view.stdout, /private-session|old-core|tasks.sqlite/);
  const roster = f.invoke(entry, '--members');
  assert.equal(roster.status, 2);
  assert.equal(JSON.parse(roster.stdout).roles[0].name, '技术总监兼 PM');
  assert.doesNotMatch(roster.stdout, /private-session|old-core|tasks.sqlite|hc:old/);
  assert.equal(f.invoke(entry, '--status', f.repo, 'claim').status, 1);
  assert.equal(f.invoke(entry, '--claim').status, 1);
  f.run('--install');
  assert.equal(f.run('--uninstall').removed, 1);
  assert.equal(f.run('--uninstall').removed, 0);
  assert.equal(existsSync(join(f.local, 'current')), false);
  assert.deepEqual(readFileSync(db), first);
});

test('an offline global install runs outside the distribution and removes only its own command and versions', t => {
  const f = workspace(t), prefix = join(f.base, 'npm');
  const { version } = f.run('--pack', f.skill);
  const npm = (cwd, ...args) => execFileSync('npm', [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd, env: f.env, encoding: 'utf8', timeout: 10000 });
  const [{ filename }] = JSON.parse(npm(f.skill, 'pack', '--json', '--pack-destination', f.base));
  npm(f.cwd, 'install', '--global', '--prefix', prefix, join(f.base, filename));
  rmSync(f.skill, { recursive: true });
  rmSync(join(f.base, filename));
  f.env.PATH = `${join(prefix, 'bin')}:${f.env.PATH}`;
  const agentteam = (...args) => JSON.parse(execFileSync('agentteam', args, { cwd: f.cwd, env: f.env, encoding: 'utf8' }));
  assert.equal(agentteam('--status').state, 'uninitialized');
  assert.equal(agentteam('--install').version, version);
  assert.equal(agentteam('--upgrade').version, version);
  assert.equal(existsSync(f.state), false);
  assert.equal(agentteam('--uninstall').removed, 1);
  npm(f.cwd, 'uninstall', '--global', '--prefix', prefix, 'agentteam-lead');
  assert.equal(existsSync(join(prefix, 'bin', 'agentteam')), false);
  assert.deepEqual(readdirSync(f.repo).sort(), ['.git', 'sub dir']);
});

// The host boundary is synthetic. The Lead CLI, project, approval checks and handoffs run in separate processes against one private store.
function localTeam(t, confirmation = false, lines = 1, design = false) {
  const f = workspace(t), store = new TaskStore(join(f.state, 'tasks.sqlite'));
  t.after(() => store.close());
  const members = Array.from({ length: 1 + lines * 2 }, (_, i) => {
    const role = !i ? 'pm' : i % 2 ? 'developer' : 'tester', line = Math.ceil(i / 2);
    return { role, address: lines > 1 && i ? `${role}-${line}` : role, ...(lines > 1 && i ? { line } : {}),
      machine: 'local', created_ms: i + 1, core_id: 'fixture', harness: 'omp', session_id: randomUUID() };
  });
  const pm = members[0], dev = members.at(-2), qa = members.at(-1);
  const designer = design && { ...pm, role: 'designer', address: 'designer', session_id: randomUUID(), created_ms: members.length + 1 };
  if (designer) members.push(designer);
  const call = (actor, command, fields) => store.execute(command, { project_id: 'demo', actor, operation_id: randomUUID(),
    native_pid: process.pid, native_session_id: actor.session_id, control_epoch: 0, source: 'synthetic:host', ...fields });
  const project = call(pm, 'init', { team_id: 'demo', repo: f.repo, members, parent: pm, mode: 'live', lines, designer: design, source: 'herdr:verified-omp-team' });
  const hosts = {};
  for (const m of members) {
    call(m, 'native', { kind: 'session_start', session_file: join(f.state, m.session_id) });
    hosts[m.address] = { ...m, state: 'live', parent: pm.address, labels: { 'herdr.space': 'team-space' },
      foreground: { cwd: f.repo, pid: process.pid }, status: { app: 'omp', state: 'done' } };
  }
  const resumed = { ...qa, address: 'tester-resumed', created_ms: members.length + 1 };
  hosts[resumed.address] = { ...hosts[qa.address], ...resumed };
  f.env.PATH = `${f.base}:${f.env.PATH}`;
  writeFileSync(join(f.base, 'hc'), `#!${process.execPath}\nconst [cmd, addr] = process.argv.slice(2);
const hosts = ${JSON.stringify(hosts)}, fs = require('node:fs'), busy = ${JSON.stringify(join(f.base, 'busy'))};
if (fs.existsSync(busy)) hosts[fs.readFileSync(busy, 'utf8')].status.state = 'working';
if (process.env.HC_CALL_LOG) fs.appendFileSync(process.env.HC_CALL_LOG, cmd + ' ' + (addr ?? '') + '\\n');
if (cmd === 'events') {
  if (!process.argv.includes(fs.readFileSync(busy, 'utf8'))) process.exit(2);
  fs.unlinkSync(busy); console.log(JSON.stringify({type:'status'}));
}
else if (cmd === 'server') console.log(JSON.stringify({core:{id:'fixture'}}));
else if (cmd === 'get') console.log(JSON.stringify(hosts[addr]));
else if (cmd === 'send' && hosts[addr]) console.log(JSON.stringify({address:addr,started:true}));
else process.exit(1);`, { mode: 0o700 });
  const launch = (...args) => promisify(execFile)(process.execPath, [entry, ...args], { cwd: f.cwd, env: f.env, timeout: 18000 })
    .then(r => JSON.parse(r.stdout));
  const task = () => store.get('task', 'job');
  const create = () => call(pm, 'create', { task_id: 'job', expected_revision: 0, goal: 'sum', owner: (designer || dev).address, line: dev.line, ...(design ? { design } : {}),
    reviewer: qa.address, acceptance: ['correct total'], resources: ['v1.txt', 'v2.txt'], notify_parent_result: confirmation, next_action: 'compute' });
  return { ...f, store, pm, dev, qa, designer, resumed, call, project, launch, task, create };
}

test('members joins changing Alma titles by verified pane without using titles as roles', t => {
  const f = localTeam(t, false, 2, true);
  const model = { provider: 'local', id: 'model-one', extra: 'not-for-display' };
  f.call(f.dev, 'native', { kind: 'session_start', model });
  const alma = join(f.base, 'alma');
  writeFileSync(alma, `#!/bin/sh
[ "$*" = 'herdr chats hc:team-space' ] || exit 1
cat "$HOME/chats"
`, { mode: 0o700 });
  const chats = join(f.base, 'chats');
  writeFileSync(chats, '    hc:developer-2    omp   working    Tab 5 — 复验 QA\n    hc:tester-2  codex  done   错误宿主\n    hc:extra  omp  done  无关会话\n');
  const roster = f.run('--members', f.repo);
  assert.deepEqual(roster.roles.map(r => r.name), ['技术总监兼 PM', 'A 线 · 研发', 'A 线 · 独立 QA', 'B 线 · 研发', 'B 线 · 独立 QA', '共享设计师']);
  const dev = roster.roles[3];
  assert.equal(dev.pane, 'hc:developer-2');
  assert.equal(dev.alma_chat, 'Tab 5 — 复验 QA');
  assert.deepEqual(dev.registered_model, { provider: 'local', id: 'model-one' });
  assert.doesNotMatch(JSON.stringify(roster), /错误宿主|无关会话|not-for-display|team-space/);
  writeFileSync(chats, '    hc:developer-2  omp  done  Tab 5 — 新工作\n');
  assert.equal(f.run('--members').roles[3].alma_chat, 'Tab 5 — 新工作');
  writeFileSync(alma, '#!/bin/sh\nexit 1\n');
  const offline = f.run('--members').roles[3];
  assert.equal(offline.pane, dev.pane);
  assert.equal(offline.alma_chat, undefined);
  assert.deepEqual(f.store.get('project', 'demo'), f.project);
});

function sidebar(f, space, tabs) {
  const layout = join(f.base, `${space}.json`);
  writeFileSync(layout, JSON.stringify({ spaces: [{ id: space, tabs: tabs.map(([id, name, ...addresses]) => ({
    id, name, terminals: addresses.map(terminal => ({ terminal, app: 'omp' })),
  })) }] }));
  writeFileSync(join(f.base, 'herdr-app'), `#!${process.execPath}
const fs = require('node:fs'), file = ${JSON.stringify(layout)}, view = JSON.parse(fs.readFileSync(file));
const [action, command, flag, id, option, name] = process.argv.slice(2);
if (action === 'ls') console.log(JSON.stringify(view));
else if (action === 'do' && command === 'tab.rename' && flag === '--id' && option === '--name') {
  view.spaces[0].tabs.find(tab => tab.id === id).name = name;
  fs.writeFileSync(file, JSON.stringify(view));
  fs.appendFileSync(file + '.changes', id + '\\n');
  console.log(JSON.stringify({ok:true}));
} else process.exit(1);`);
  return () => ({ names: JSON.parse(readFileSync(layout)).spaces[0].tabs.map(tab => tab.name),
    changes: existsSync(layout + '.changes') ? readFileSync(layout + '.changes', 'utf8').trim().split('\n').sort() : [] });
}

test('sidebar names only verified exclusive default tabs and preserves user titles on repeat', t => {
  const f = localTeam(t, false, 2, true);
  writeFileSync(join(f.base, 'alma'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const view = sidebar(f, 'team-space', [['a', '1', 'pm'], ['b', '手动名称', 'developer-1'], ['c', '3', 'tester-1', 'extra'],
    ['d', '4', 'developer-2'], ['e', '5', 'tester-2'], ['f', '6', 'designer'], ['g', '7', 'unrelated']]);
  f.run('--members');
  f.run('--status');
  assert.deepEqual(view().changes, []);
  f.call(f.qa, 'native', { kind: 'session_shutdown' });
  for (let n = 0; n < 2; n++) {
    const result = f.invoke(entry, '--sync-names', f.repo);
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).roles.map(m => m.sidebar), ['named', 'custom', 'unavailable', 'named', 'disconnected', 'named']);
    assert.deepEqual(view(), { names: ['技术总监兼 PM · OMP', '手动名称', '3', 'B 线 · 研发 · OMP', '5', '共享设计师 · OMP', '7'], changes: ['a', 'd', 'f'] });
  }
  const wrong = sidebar(f, 'another-space', [['a', '1', 'pm']]);
  const result = f.invoke(entry, '--sync-names');
  assert.equal(JSON.parse(result.stdout).roles[0].sidebar, 'unavailable');
  assert.deepEqual(wrong().changes, []);
  assert.deepEqual(f.store.get('project', 'demo'), f.project);
});

test('external threads cannot join, replace a seat, claim work or alter dispatch in a fixed team', t => {
  const f = localTeam(t), { project, pm, dev, qa, call, store } = f;
  const extra = { ...dev, session_id: randomUUID(), address: 'alma-extra' };
  for (const members of [[pm, dev, qa, extra], [pm, dev, extra], [pm, dev, { ...qa, session_id: dev.session_id }]]) {
    assert.throws(() => call(pm, 'init', { project_id: 'other', repo: f.repo, team_id: 'other', parent: pm, members,
      mode: 'live', source: project.source }), { code: 'fixed_team' });
    assert.equal(store.get('project', 'other'), null);
  }
  const control = { expected_revision: project.revision, parent: pm };
  for (const members of [[pm, dev, qa, extra], [pm, extra, qa]]) {
    assert.throws(() => call(pm, 'rebind', { ...control, members, replacements: [{ from: dev.address, to: extra.address }] }), { code: 'fixed_team' });
    assert.throws(() => call(pm, 'rebind', { ...control, members, scope: 'member', replacements: [{ from: dev.address, to: extra.address }] }), { code: 'member_recovery' });
  }
  assert.throws(() => call(pm, 'enable', control), { code: 'fixed_team' });
  assert.throws(() => call(dev, 'native', { kind: 'session_start', restricted_tools: ['bash'] }), { code: 'tool_scope' });
  const work = { expected_revision: 0, goal: 'sum', acceptance: ['correct'], owner: dev.address, reviewer: qa.address, next_action: 'compute' };
  assert.throws(() => call(dev, 'create', { ...work, task_id: 'nested' }), { code: 'fixed_team' });
  for (let n = 0; n < 100; n++) call(pm, 'create', { ...work, task_id: `job-${n}` });
  assert.throws(() => call(extra, 'claim', { task_id: 'job-0', expected_revision: 1 }), { code: 'identity' });
  assert.throws(() => call(pm, 'assign', { task_id: 'job-0', expected_revision: 1, executor: pm.address }), { code: 'fixed_team' });
  assert.deepEqual(store.get('project', 'demo'), project);
  assert.equal(store.all('task').length, 100);
  assert.ok(store.all('task').every(task => task.owner === dev.address && task.reviewer === qa.address && task.state === 'ready'));
  assert.equal(store.all('native').length, 3);
});

test('Alma autonomous mode and unknown status permit progress but never dispatch or attach external threads', t => {
  const f = localTeam(t);
  f.create();
  f.env.ALMA_THREAD_ID = 'fixture';
  const log = join(f.base, 'alma-calls');
  writeFileSync(join(f.base, 'alma'), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ')+'\\n');
console.log(process.env.LEAD_STATUS);`, { mode: 0o700 });
  const status = active => JSON.stringify({ lead: { active, ref: 'alma:fixture' }, children: [{ ref: 'herdr:outsider' }] });
  for (const response of [status(true), status(undefined), 'unavailable', '{"lead":{"ref":"alma:other","active":false}}']) {
    f.env.LEAD_STATUS = response;
    assert.match(f.invoke(entry, '--step', 'job').stderr, /Alma/);
  }
  assert.equal(f.run('--progress', 'job').state, 'ready');
  assert.equal(f.run('--status').roles.length, 3);
  assert.equal(readdirSync(f.state).some(name => name.endsWith('.manual')), false);
  f.env.LEAD_STATUS = status(false);
  assert.equal(f.run('--step', 'job').notice, 'requested');
  assert.deepEqual(new Set(readFileSync(log, 'utf8').trim().split('\n')), new Set(['lead status --lead alma:fixture --json']));
  assert.deepEqual(f.store.get('project', 'demo').members, f.project.members);
});

test('progress and single-task dispatch avoid unrelated host inspection', t => {
  const f = localTeam(t);
  f.create();
  const log = join(f.base, 'hc-calls');
  f.env.HC_CALL_LOG = log;

  assert.equal(f.run('--progress', 'job').state, 'ready');
  assert.equal(existsSync(log), false);

  assert.equal(f.run('--step', 'job').notice, 'requested');
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.some(call => call === 'get tester'), false);
  assert.equal(calls.filter(call => call === 'get developer').length, 2);
});

test('single-task dispatch refuses a held recipient or a mismatched native seat before sending', t => {
  const f = localTeam(t), { store, dev } = f;
  f.create();
  const log = join(f.base, 'hc-calls');
  f.env.HC_CALL_LOG = log;
  const project = store.get('project', 'demo'), binding = store.get('native', 'demo:developer');
  store.put('project', 'demo', { ...project, member_holds: [{ member: dev }] });
  assert.match(f.invoke(entry, '--step', 'job').stderr, /收件人或任务已变化/);
  store.put('project', 'demo', project);
  for (const change of [{ role: 'tester' }, { address: 'another' }]) {
    store.put('native', 'demo:developer', { ...binding, member: { ...dev, ...change } });
    assert.match(f.invoke(entry, '--step', 'job').stderr, /收件人或任务已变化/);
  }
  assert.doesNotMatch(readFileSync(log, 'utf8'), /^send /m);
  store.put('native', 'demo:developer', binding);
  assert.equal(f.run('--step', 'job').notice, 'requested');
});
test('seats cannot create a nested team even in a fresh repository', t => {
  const f = workspace(t);
  for (const role of ['pm', 'developer', 'tester']) {
    f.env.AGENTTEAM_SEAT = role;
    for (const command of ['--connect', '--recover']) assert.match(f.invoke(entry, command).stderr, /递归组队/);
  }
  assert.equal(existsSync(f.state), false);
});

test('developer can self-check locally but cannot launch an external host client from a nested script',
  { skip: process.platform !== 'darwin' }, async t => {
    const f = localTeam(t), { dev, pm, call, store } = f;
    const env = { ...f.env, HERDR_TASK_DB: join(f.state, 'tasks.sqlite'), HERDR_TASK_PROJECT: 'demo',
      HC_TERMINAL_ID: dev.address, HERDR_TASK_TOOLS: 'read,glob,grep,edit,write,task_shell' };
    const before = { ...process.env };
    Object.assign(process.env, env);
    t.after(() => { for (const key of Object.keys(env)) if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; });
    const handlers = {}, tools = {};
    const ctx = { sessionManager: { getSessionId: () => dev.session_id, getSessionFile: () => join(f.state, dev.session_id) }, ui: { notify: assert.fail } };
    taskRuntime({ on: (key, handler) => { handlers[key] = handler; }, registerTool: tool => { tools[tool.name] = tool; }, setActiveTools() {},
      zod: { object: () => ({ strict() {} }), enum: x => x, string: () => ({ describe: x => x }) } });
    await handlers.session_start({}, ctx);
    const shell = command => tools.task_shell.execute('selfcheck', { command }, null, null, ctx);
    assert.match((await shell('echo no')).content[0].text, /active_run/);
    f.create();
    call(dev, 'native', { kind: 'prompt', text: 'compute', input_source: 'synthetic:host' });
    call(dev, 'input-await', { task_id: 'job', expected_revision: 1, timeout_ms: 15000 });
    const [{ approval_id }] = store.all('input-approval');
    const audit = scope => {
      const operation_id = randomUUID();
      readTask(store, f.project, 'show', { actor: pm, audit: scope, operation_id, purpose: 'Verify current input' });
      return operation_id;
    };
    const approved = call(pm, 'input-approve', { task_id: 'job', expected_revision: f.task().revision, approval_id,
      input_audit_id: audit('inputs'), pending_audit_id: audit('pending') });
    call(dev, 'claim', { task_id: 'job', expected_revision: approved.revision, approval_id });
    const ok = await shell(`node -e 'console.log(4 + 7)' > v1.txt && python3 -c 'print(int(open("v1.txt").read()) + 2)'`);
    assert.match(ok.content[0].text, /^exit=0\n13/);
    copyFileSync('/usr/bin/true', join(f.base, 'client'));
    writeFileSync(join(f.repo, 'nested.sh'), `exec '${f.base}/client'`);
    const denied = await shell('/bin/bash nested.sh');
    assert.match(denied.content[0].text, /[Oo]peration not permitted|[Pp]ermission denied/);
    assert.equal(handlers.tool_call({ toolName: 'task', toolCallId: 'nested' }, ctx).block, true);
    assert.equal(f.task().state, 'needs_coordination');
  });

test('connect cannot resize an existing project and a multi-line goal pins its line', t => {
  const blank = workspace(t);
  for (const value of ['0', '-1', '2.5', '6', '100', '01', '']) assert.match(blank.invoke(entry, '--connect', '--lines', value).stderr, /1 到 5/);
  assert.equal(existsSync(blank.state), false);
  const f = localTeam(t, false, 5);
  assert.equal(f.run('--connect', '--lines', '5').roles.length, 11);
  assert.equal(f.run('--connect').lines, 5);
  assert.match(f.invoke(entry, '--connect', '--lines', '3').stderr, /编制固定/);
  const goal = (...args) => spawnSync(process.execPath, [entry, '--goal', 'job', ...args], {
    env: f.env, cwd: f.cwd, encoding: 'utf8', input: 'approved line five', timeout: 6000 });
  assert.match(goal().stderr, /--line/);
  assert.equal(goal('--line', '5').status, 0);
  assert.match(goal('--line', '2').stderr, /业务线不一致/);
  const files = readdirSync(f.state).filter(file => file.endsWith('.manual'));
  assert.equal(files.length, 1);
  const notice = JSON.parse(readFileSync(join(f.state, files[0])));
  assert.equal(notice.line, 5);
  assert.equal(notice.member.address, f.pm.address);
  assert.match(notice.message, /line:5/);
  f.call(f.pm, 'create', { task_id: 'job', line: 2, expected_revision: 0, goal: 'wrong line', owner: 'developer-2',
    reviewer: 'tester-2', acceptance: ['sum'], next_action: 'compute' });
  assert.equal(f.run('--run', 'job').next, 'reconcile');
  assert.equal(f.store.all('native').length, 11);
});

function lineWork(t, design = false, f = localTeam(t, false, 2, design)) {
  const { pm, store, call, project } = f;
  const create = (id, line, path = `${id}.txt`, fields = {}) => call(pm, 'create', { task_id: id, line, expected_revision: 0,
    goal: 'sum', owner: `developer-${line}`, reviewer: `tester-${line}`, acceptance: ['correct'], resources: [path], next_action: 'compute', ...fields });
  const task = id => store.get('task', id);
  function claim(id, actor, d) {
    const pull = d ? { pull: true, delivery_id: d.delivery_id } : {};
    call(actor, 'native', { kind: 'prompt', text: `Work on ${id}`, input_source: 'synthetic:host' });
    const { approval_id } = call(actor, 'input-await', { task_id: id, expected_revision: task(id).revision, timeout_ms: 15000, ...pull });
    const audit = scope => {
      const operation_id = randomUUID();
      readTask(store, project, 'show', { actor: pm, audit: scope, operation_id, purpose: 'Check current input' });
      return operation_id;
    };
    const approval = call(pm, 'input-approve', { task_id: id, expected_revision: task(id).revision, approval_id,
      input_audit_id: audit('inputs'), pending_audit_id: audit('pending') });
    return call(actor, 'claim', { task_id: id, expected_revision: approval.revision, approval_id, ...pull });
  }
  const deliver = (id, actor) => {
    const artifact = `${id}.txt`;
    writeFileSync(join(f.repo, artifact), '11');
    return call(actor, 'deliver', { task_id: id, run_id: task(id).current_run_id, expected_revision: task(id).revision,
      artifact, version: 'v1', check: 'sum is eleven', remaining: [] });
  };
  const inbox = actor => readTask(store, store.get('project', 'demo'), 'show', { actor, own_deliveries: true,
    native_session_id: actor.session_id, native_pid: process.pid });
  return { ...f, create, task, claim, deliver, inbox };
}

test('expand-lines requires explicit size, a compatible controller and a settled project before sending', t => {
  const f = localTeam(t);
  const expand = (...args) => f.invoke(entry, '--expand-lines', ...args);
  for (const args of [[], ['1'], ['02'], ['2', '3'], ['6'], ['--lines', '2']]) assert.match(expand(...args).stderr, /目标总线数/);
  f.env.AGENTTEAM_SEAT = 'developer';
  assert.match(expand('2').stderr, /递归/);
  delete f.env.AGENTTEAM_SEAT;
  f.env.HC_CALL_LOG = join(f.base, 'calls');
  writeFileSync(join(f.base, 'omp'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.match(expand('2').stderr, /旧版|升级/);
  assert.match(f.invoke(entry, '--connect', '--lines', '2').stderr, /编制固定/);
  for (const flag of ['enabled', 'paused']) {
    f.store.put('project', 'demo', { ...f.project, [flag]: true });
    assert.match(expand('2').stderr, /人工派发/);
  }
  f.store.put('project', 'demo', f.project);
  f.create();
  assert.match(expand('2').stderr, /在途/);
  assert.equal(existsSync(join(f.state, 'launch.json')), false);
  assert.doesNotMatch(readFileSync(f.env.HC_CALL_LOG, 'utf8'), /send|run/);
  const multiple = localTeam(t, false, 3);
  assert.match(multiple.invoke(entry, '--expand-lines', '2').stderr, /不能缩编/);
  assert.equal(multiple.run('--expand-lines', '3').roles.length, 7);
});

test('expand-lines resumes interrupted launch and binding on the original controller without duplicating either seat', async t => {
  const f = workspace(t), { base, env, repo, state } = f;
  const host = fileURLToPath(new URL('./fixtures/expansion-host.mjs', import.meta.url));
  env.PATH = `${base}:${env.PATH}`;
  env.TEST_STATE = state;
  writeFileSync(join(base, 'hc'), `#!/bin/sh\nexec "${process.execPath}" "${host}" "$@"\n`, { mode: 0o700 });
  writeFileSync(join(base, 'omp'), '#!/bin/sh\n[ "$1" = --version ]\n', { mode: 0o700 });
  const request = { repo, session: randomUUID(), operation_id: randomUUID(), lines: 1, designer: false, files: {},
    revision: 0, epoch: 0, core: 'fixture' };
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const save = (file, data) => writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  const read = file => JSON.parse(readFileSync(file));
  const launch = join(state, 'launch.json');
  save(launch, request);
  save(join(state, `${request.operation_id}.receipt`), { address: 'pm' });
  const controller = fork(host, ['seat', request.session], { cwd: repo, env: { ...env,
    HERDR_TASK_PROJECT: 'demo', AGENTTEAM_SEAT: 'pm', HC_TERMINAL_ID: 'pm', HERDR_TASK_TOOLS: 'read,glob,grep' } });
  t.after(() => controller.kill());
  const errors = () => existsSync(join(base, 'errors')) ? readFileSync(join(base, 'errors'), 'utf8') : '';
  assert.equal(await Promise.race([once(controller, 'message').then(([msg]) => msg), once(controller, 'exit').then(errors)]), 'ready');
  const project = () => {
    const s = TaskStore.openExisting(join(state, 'tasks.sqlite'));
    try { return s.get('project', 'demo'); } finally { s.close(); }
  };
  const before = project();
  writeFileSync(join(base, 'alma'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const tabs = sidebar(f, 'isolated', [['pm', '1', 'pm'], ['dev', '2', 'developer-2'], ['qa', '3', 'tester-2']]);
  const firstLine = f.run('--members').roles.slice(1).map(row => [row.name, row.pane]);
  assert.deepEqual(firstLine, [['A 线 · 研发', 'hc:developer-1'], ['A 线 · 独立 QA', 'hc:tester-1']]);
  const run = (...args) => promisify(execFile)(process.execPath, [entry, ...args], { cwd: repo, env, timeout: 20000 })
    .then(({stdout}) => JSON.parse(stdout), e => { throw new Error(e.stderr + errors()); });
  const expand = () => run('--expand-lines', '2');
  writeFileSync(join(base, 'interrupt-launch'), '');
  const competing = await Promise.allSettled([expand(), expand()]);
  assert.ok(competing.every(r => r.status === 'rejected'), JSON.stringify(competing));
  assert.ok(competing.some(r => /扩线中断/.test(r.reason.message)), String(competing[0].reason));
  assert.deepEqual(project(), before);
  const pending = read(launch);
  const status = f.invoke(entry, '--status');
  assert.equal(status.status, 2);
  assert.equal(JSON.parse(status.stdout).target_lines, 2);
  await assert.rejects(run('--expand-lines', '3'), /其他启动或扩线/);
  writeFileSync(join(base, 'interrupt-bind'), '');
  await assert.rejects(expand(), /扩线中断/);
  assert.equal(project().members.length, 5);
  assert.deepEqual(read(launch), pending);
  const ready = await expand();
  assert.equal(ready.state, 'ready', errors());
  assert.deepEqual(ready.roles.map(m => [m.role, m.line]), [['pm', undefined], ['developer', 1], ['tester', 1], ['developer', 2], ['tester', 2]]);
  assert.deepEqual(await expand(), ready);
  assert.deepEqual(tabs(), { names: ['技术总监兼 PM · OMP', 'B 线 · 研发 · OMP', 'B 线 · 独立 QA · OMP'], changes: ['dev', 'pm', 'qa'] });
  assert.deepEqual(f.run('--members').roles.slice(1, 3).map(row => [row.name, row.pane]), firstLine);
  assert.equal(ready.revision, before.revision + 1);
  assert.equal(ready.control_epoch, before.control_epoch);
  assert.equal(ready.enabled, false);
  assert.deepEqual(project().members.slice(0, 3), before.members.map((m, i) => i ? { ...m, line: 1 } : m));
  assert.deepEqual(readFileSync(join(base, 'runs'), 'utf8').trim().split('\n'), ['developer-1', 'tester-1', 'developer-2', 'tester-2']);
  assert.equal(existsSync(launch), false);
  const registry = fileURLToPath(new URL('../scripts/team_registry.py', import.meta.url));
  const registered = JSON.parse(execFileSync('python3', [registry, 'list'], { cwd: repo, env: { ...env, HERDR_TASK_PROJECT: 'demo',
    HERDR_TASK_DB: join(state, 'tasks.sqlite'), HC_TERMINAL_ID: 'pm', AGENTTEAM_SEAT: 'pm' } }));
  assert.deepEqual(registered.filter(r => r.available).map(r => r.address).sort(), ['developer-1', 'developer-2', 'tester-1', 'tester-2']);
  for (const n of [1, 2]) {
    const goal = spawnSync(process.execPath, [entry, '--goal', `line${n}`, '--line', String(n)], { cwd: repo, env, input: 'sum', encoding: 'utf8' });
    assert.equal(goal.status, 0, goal.stderr);
    assert.match(readFileSync(join(base, 'goals'), 'utf8'), new RegExp(`line${n}.*line:${n}`));
  }
  const prior = project();
  for (const address of ['developer-1', 'tester-2']) {
    const path = join(base, address);
    save(path, { ...read(path), state: 'finished' });
  }
  assert.equal((await run('--recover')).state, 'ready');
  assert.deepEqual(project().members.map(m => m.session_id), prior.members.map(m => m.session_id));
  assert.deepEqual(project().members.map(m => m.address), ['pm', 'developer-1-resumed', 'tester-1', 'developer-2', 'tester-2-resumed']);
  const survivors = project().members.slice(1);
  save(join(base, 'pm'), { ...read(join(base, 'pm')), state: 'finished', exit_code: 0 });
  for (const member of survivors.slice(0, 3)) {
    const file = join(base, member.address);
    save(file, { ...read(file), parent: null });
  }
  const detached = join(base, 'tester-1'), valid = read(detached);
  save(detached, { ...valid, labels: { ...valid.labels, 'agentteam.launch': 'wrong' } });
  await assert.rejects(run('--recover'), /退出证明缺失/);
  assert.equal(existsSync(launch), false);
  save(detached, valid);
  const legacyPath = join(base, 'tester-1'), original = read(legacyPath);
  save(legacyPath, { ...original, labels: { ...original.labels, 'agentteam.retain': undefined } });
  await assert.rejects(run('--recover'), /旧版/);
  assert.equal(existsSync(launch), false);
  save(legacyPath, original);
  const disconnected = f.invoke(entry, '--members');
  assert.equal(disconnected.status, 2);
  assert.ok(JSON.parse(disconnected.stdout).roles.slice(1).every(r => !r.connected && r.host_state === 'waiting_for_pm'));
  const runs = readFileSync(join(base, 'runs'), 'utf8');
  assert.equal((await run('--recover')).state, 'ready');
  assert.deepEqual(project().members.slice(1), survivors);
  assert.equal(project().parent.session_id, prior.parent.session_id);
  assert.equal(readFileSync(join(base, 'runs'), 'utf8'), runs + 'pm-1-resumed\n');
  const path = join(base, 'tester-1'), seat = read(path);
  save(path, { ...seat, parent: 'foreign' });
  assert.equal(f.invoke(entry, '--status').status, 2);
  save(path, { ...seat, foreground: { ...seat.foreground, pid: seat.foreground.pid + 1 } });
  assert.equal(f.invoke(entry, '--status').status, 2);
});

function expansion(f, line) {
  return { expected_revision: f.store.get('project', 'demo').revision, operation_id: randomUUID(), lines: line,
    source: 'herdr:verified-expansion', additions: ['developer', 'tester'].map(role => ({ launch: randomUUID(),
      member: { ...f.pm, role, line, address: `${role}-${line}`, session_id: randomUUID(), created_ms: 100 + line * 2 + Number(role === 'tester') } })) };
}

test('line expansion retains a shared designer and rejects held, unknown and stale changes', t => {
  const f = localTeam(t, false, 2, true), { store, pm, project } = f;
  const request = expansion(f, 5);
  request.additions.unshift(...expansion(f, 3).additions, ...expansion(f, 4).additions);
  const expand = () => f.call(pm, 'expand-lines', request);
  store.put('project', 'demo', { ...project, member_holds: [{ member: f.dev }] });
  assert.throws(expand, { code: 'fixed_team' });
  store.put('project', 'demo', project);
  const delivery = { project_id: 'demo', task_id: 'prior', delivery_id: 'original', recipient: f.qa };
  store.put('delivery', 'original', { ...delivery, state: 'unknown' });
  assert.throws(expand, { code: 'expansion_busy' });
  store.put('delivery', 'original', { ...delivery, state: 'superseded' });
  assert.equal(expand().lines, 5);
  const grown = store.get('project', 'demo');
  assert.equal(grown.members.length, 12);
  assert.deepEqual(grown.members.slice(0, project.members.length), project.members);
  assert.equal(grown.designer, true);
  assert.throws(() => f.call(pm, 'expand-lines', { ...request, operation_id: randomUUID() }), { code: 'fixed_team' });
});

test('line expansion is atomic, protects active work and lets each original or new pair review only its own version', t => {
  const f = lineWork(t, false, localTeam(t)), { store, call, pm, dev, qa } = f;
  const request = expansion(f, 2), expand = fields => call(pm, 'expand-lines', { ...request, ...fields });
  assert.throws(() => call(dev, 'expand-lines', request), { code: 'fixed_team' });
  assert.throws(() => expand({ additions: request.additions.slice(0, 1) }), { code: 'fixed_team' });
  assert.throws(() => expand({ expected_revision: 0 }), { code: 'fixed_team' });
  assert.throws(() => expand({ control_epoch: 1 }), { code: 'epoch_conflict' });
  const duplicate = structuredClone(request.additions);
  duplicate[1].member.session_id = qa.session_id;
  assert.throws(() => expand({ additions: duplicate }), { code: 'fixed_team' });
  assert.deepEqual(store.get('project', 'demo'), f.project);
  call(pm, 'create', { task_id: 'old', expected_revision: 0, owner: dev.address, reviewer: qa.address,
    goal: 'sum', acceptance: ['correct'], resources: ['old.txt'], next_action: 'compute' });
  f.claim('old', dev);
  const active = f.task('old');
  assert.throws(() => expand(), { code: 'expansion_busy' });
  assert.deepEqual(f.task('old'), active);
  f.deliver('old', dev);
  const review = (id, tester) => {
    const [delivery] = f.inbox(tester);
    assert.equal(delivery.task_id, id);
    const run = f.claim(id, tester, delivery);
    return call(tester, 'review', { task_id: id, expected_revision: run.revision, run_id: run.current_run_id,
      version: 'v1', result: 'pass', covered: ['correct'], evidence: 'checked 4+7' });
  };
  review('old', qa);
  const old = f.task('old'), deliveries = store.all('delivery');
  const result = expand();
  assert.deepEqual(expand(), result);
  const project = store.get('project', 'demo');
  assert.deepEqual(project.members, [pm, { ...dev, line: 1 }, { ...qa, line: 1 }, ...request.additions.map(a => a.member)]);
  assert.equal(project.revision, 2);
  assert.equal(project.control_epoch, 0);
  assert.equal(project.enabled, false);
  assert.deepEqual(f.task('old'), old);
  assert.deepEqual(store.all('delivery'), deliveries);
  assert.equal(f.run('--progress', 'old').line, 1);
  assert.equal(readTask(store, project, 'show', { actor: pm, include_tasks: true }).tasks[0].line, 1);
  const [, a, qa1, b, qa2] = project.members;
  for (const m of [b, qa2]) call(m, 'native', { kind: 'session_start', session_file: join(f.state, m.session_id) });
  assert.throws(() => f.create('wrong', 2, 'wrong.txt', { reviewer: qa1.address }), { code: 'fixed_team' });
  f.create('a', 1, 'a.txt', { owner: a.address, reviewer: qa1.address }); f.create('b', 2);
  f.claim('a', a); f.claim('b', b);
  f.deliver('a', a); f.deliver('b', b);
  assert.throws(() => readTask(store, project, 'show', { actor: qa1, task_id: 'b' }), { code: 'task_read_scope' });
  for (const [id, tester] of [['a', qa1], ['b', qa2]]) {
    const done = review(id, tester);
    assert.equal(done.state, 'done');
    assert.equal(done.reviews[0].reviewer.session_id, tester.session_id);
    assert.equal(done.reviews[0].version, done.artifacts[0].version);
  }
});

test('a held review from the prior controller reports its epoch without sending a second handoff', t => {
  const f = lineWork(t), [, dev, qa] = f.project.members;
  f.create('job', 1);
  f.claim('job', dev);
  f.deliver('job', dev);
  const d = f.store.get('delivery', f.inbox(qa)[0].delivery_id);
  f.store.put('delivery', d.delivery_id, { ...d, state: 'held' });
  f.store.put('project', 'demo', { ...f.project, control_epoch: 1 });
  assert.match(f.invoke(entry, '--step', 'job').stderr, /控制代次 0 已变为 1/);
  assert.equal(f.store.get('delivery', d.delivery_id).state, 'held');
  assert.ok(!readdirSync(f.state).some(s => s.endsWith('.manual')));
});
test('parallel lines keep disjoint work, reservations, summary and private QA inboxes separate', t => {
  const f = lineWork(t), { project, store, call, pm } = f;
  const [, a, qa, b, qb] = project.members;
  for (const fields of [{ line: undefined }, { line: 3 }, { reviewer: qb.address }, { owner: b.address }]) {
    assert.throws(() => f.create('bad', 1, 'bad', fields), { code: 'fixed_team' });
  }
  f.create('a', 1); f.create('b', 2); f.create('conflict', 2, 'a.txt');
  const summary = readTask(store, project, 'show', { actor: pm, include_tasks: true });
  assert.deepEqual(summary.tasks.map(row => row.line), [1, 2, 2]);
  assert.deepEqual(summary.members.filter(m => m.line === 2).map(m => m.address), [b.address, qb.address]);
  assert.throws(() => call(pm, 'assign', { task_id: 'a', expected_revision: 1, executor: b.address }), { code: 'fixed_team' });
  assert.throws(() => call(pm, 'assign', { task_id: 'a', expected_revision: 1, responsible: b.address }), { code: 'fixed_team' });
  assert.throws(() => call(b, 'input-await', { task_id: 'a', expected_revision: 1, timeout_ms: 15000 }), { code: 'input_scope' });
  assert.throws(() => readTask(store, project, 'show', { actor: qb, task_id: 'a' }), { code: 'task_read_scope' });
  f.claim('a', a);
  assert.equal(f.run('--run', 'conflict').next, 'wait_resource');
  f.claim('b', b);
  assert.deepEqual(store.all('reservation').filter(r => r.active).map(r => r.task_id), ['a', 'b']);
  assert.equal(f.run('--progress', 'b').line, 2);
  assert.deepEqual(f.run('--status').work.filter(r => r.state === 'active').map(r => r.line), [1, 2]);
  f.deliver('a', a); f.deliver('b', b);
  assert.deepEqual(f.inbox(qa).map(d => d.task_id), ['a']);
  assert.deepEqual(f.inbox(qb).map(d => d.task_id), ['b']);
  call(qa, 'native', { kind: 'session_shutdown' });
  assert.match(f.invoke(entry, '--step', 'a').stderr, /本人原生通道不可用/);
  assert.equal(f.run('--step', 'b').role, 'tester');
  const notice = readdirSync(f.state).find(s => s.endsWith('.manual'));
  assert.deepEqual(JSON.parse(readFileSync(join(f.state, notice))).member, qb);
});

test('concurrent line requests share one director and reserve a given goal once', async t => {
  const f = localTeam(t, false, 2);
  const start = (id, line) => {
    const child = promisify(execFile)(process.execPath, [entry, '--goal', id, '--line', line], { cwd: f.cwd, env: f.env, timeout: 10000 });
    child.child.stdin.end(`Compute ${id}`);
    return child.then(r => JSON.parse(r.stdout));
  };
  const results = await Promise.all([start('one', '1'), start('two', '2'), start('one', '1')]);
  assert.deepEqual(results.filter(r => r.notice === 'requested').map(r => r.line).sort(), [1, 2]);
  assert.equal(readdirSync(f.state).filter(s => s.endsWith('.manual.receipt')).length, 2);
  assert.equal(f.store.all('native').length, 5);
});

test('an accepted cross-line input reaches only the downstream owner with the verified version and original handoff', t => {
  const f = lineWork(t), { project, pm, call, store } = f;
  const [, a, qa, b, qb] = project.members;
  f.create('source', 1); f.create('consumer', 2);
  call(pm, 'graph-set', { expected_revision: 1, nodes: ['source', 'consumer'],
    edges: [{ from: 'source', to: 'consumer', input: 'result', required_stage: 'accepted' }] });
  f.claim('source', a);
  f.deliver('source', a);
  assert.equal(f.run('--run', 'consumer').next, 'wait_dependency');
  assert.deepEqual(f.inbox(b), []);
  const review = f.claim('source', qa, f.inbox(qa)[0]);
  call(qa, 'review', { task_id: 'source', expected_revision: review.revision, run_id: review.current_run_id, version: 'v1',
    result: 'pass', covered: ['correct'], evidence: 'checked 4+7' });
  const [d] = f.inbox(b);
  assert.equal(d.action, 'graph_input');
  writeFileSync(join(f.repo, 'source.txt'), '12');
  assert.deepEqual(f.inbox(b), []);
  writeFileSync(join(f.repo, 'source.txt'), '11');
  assert.equal(f.run('--step', 'consumer').notice, 'requested');
  assert.throws(() => call(b, 'claim', { task_id: 'consumer', expected_revision: f.task('consumer').revision }), { code: 'delivery_required' });
  const run = f.claim('consumer', b, d).runs.at(-1);
  assert.equal(run.delivery_id, d.delivery_id);
  assert.deepEqual(run.resolved_inputs.map(x => [x.from, x.version, x.stage]), [['source', 'v1', 'accepted']]);
  f.deliver('consumer', b);
  assert.equal(store.get('delivery', d.delivery_id).state, 'fulfilled');
  assert.deepEqual(f.inbox(qb).map(row => row.task_id), ['consumer']);
});

test('designer receives only design work, cannot overwrite or escape scope, and shares accepted bytes across lines', async t => {
  const f = lineWork(t, true), { pm, store, call, project, designer } = f;
  const [, a, qa, b, qb] = project.members;
  const opts = { design: true, owner: designer.address };
  for (const fields of [{ owner: designer.address }, { design: true }, { ...opts, reviewer: qb.address }])
    assert.throws(() => f.create('wrong', 1, 'wrong.txt', fields), { code: 'fixed_team' });
  assert.throws(() => call(designer, 'native', { kind: 'session_start', restricted_tools: ['write'] }), { code: 'tool_scope' });
  assert.equal(f.run('--add-member', 'designer').roles.length, 6);
  const env = { ...f.env, HERDR_TASK_DB: store.path, HERDR_TASK_PROJECT: 'demo', HC_TERMINAL_ID: designer.address, HERDR_TASK_TOOLS: 'task_design' };
  const before = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => { for (const k of Object.keys(env)) if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; });
  const handlers = {}, tools = {}, ctx = { sessionManager: { getSessionId: () => designer.session_id,
    getSessionFile: () => join(f.state, designer.session_id) }, ui: { notify: assert.fail } };
  taskRuntime({ on: (key, fn) => { handlers[key] = fn; }, registerTool: x => { tools[x.name] = x; }, setActiveTools() {},
    zod: { object: () => ({ strict() {} }), enum: x => x, string: () => ({ optional() {}, describe() {} }) } });
  await handlers.session_start({}, ctx);
  const file = (path, content) => tools.task_design.execute('design', { path, content }, null, null, ctx);
  assert.equal((await file('spec.txt', 'early')).isError, true);
  f.create('spec', 1, 'spec.txt', opts); f.create('a', 1); f.create('b', 2);
  const edges = ['a', 'b'].map(to => ({ from: 'spec', to, input: 'style', required_stage: 'accepted' }));
  const graph = { expected_revision: 1, nodes: ['spec', 'a', 'b'], edges };
  assert.throws(() => call(pm, 'graph-set', { ...graph, edges: [{ ...edges[0], required_stage: 'delivered' }] }), { code: 'design_review' });
  call(pm, 'graph-set', graph);
  const work = f.claim('spec', designer);
  for (const path of ['../escape.txt', 'a.txt', '/etc/hosts']) assert.equal((await file(path, 'denied')).isError, true);
  assert.equal((await file('spec.txt', 'blue')).content[0].text, 'spec.txt');
  assert.equal((await file('spec.txt', 'red')).isError, true);
  assert.equal((await file('spec.txt')).content[0].text, 'blue');
  const deliver = { task_id: 'spec', expected_revision: work.revision, run_id: work.current_run_id, version: 'v1', check: 'blue', remaining: [] };
  assert.throws(() => call(designer, 'deliver', { ...deliver, artifact: 'virtual:missing' }), { code: 'artifact_unverified' });
  call(designer, 'deliver', { ...deliver, artifact: 'spec.txt' });
  for (const dev of [a, b]) assert.deepEqual(f.inbox(dev), []);
  const review = f.claim('spec', qa, f.inbox(qa)[0]);
  call(qa, 'review', { task_id: 'spec', expected_revision: review.revision, run_id: review.current_run_id, version: 'v1',
    result: 'pass', covered: ['correct'], evidence: 'checked blue' });
  for (const dev of [a, b]) {
    const [delivery] = f.inbox(dev);
    assert.equal(delivery.action, 'graph_input');
    const [ref] = f.claim(delivery.task_id, dev, delivery).runs.at(-1).resolved_inputs;
    assert.deepEqual([ref.from, ref.version, ref.stage], ['spec', 'v1', 'accepted']);
  }
});

for (const [confirmation, lines, design = false] of [[false, 1], [true, 1], [false, 3], [false, 2, true]]) test(`one bounded Lead invocation follows audited rework and explicit defect closure on line ${lines}, ${confirmation ? 'stops for signoff' : 'resumes an unanswered review'}`, async t => {
  const f = localTeam(t, confirmation, lines, design), { pm, qa, call, store, task } = f;
  const dev = f.designer || f.dev;
  assert.equal(f.run('--run', 'job').next, 'goal_required');
  writeFileSync(join(f.base, 'busy'), dev.address);
  const notices = new Set();
  let failure;
  const watcher = watch(f.state, (_, file) => {
    if (!file?.endsWith('.manual.receipt') || notices.has(file)) return;
    notices.add(file);
    try {
      const { member, message, phase } = JSON.parse(readFileSync(join(f.state, file.slice(0, -8))));
      assert.equal(JSON.parse(readFileSync(join(f.state, file))).address, member.address);
      call(member, 'native', { kind: 'prompt', text: message, input_source: 'synthetic:host' });
      const current = task();
      if (phase === 'goal') {
        assert.deepEqual(member, pm);
        f.create();
      } else if (current.state === 'done') {
        assert.deepEqual(member, qa);
        const [issue] = store.all('issue').filter(i => i.observation_kind === 'review_failure');
        call(qa, 'issue-update', { issue_id: issue.issue_id, expected_revision: issue.revision, entry_id: 'closed',
          entry_type: 'resolution', action: 'resolve', result: 'fixed', body: 'independent sum 11',
          verifications: [{ task_id: 'job', version: 'v2', review_run_id: current.current_run_id }] });
      } else if (member.role !== 'pm') {
        const [d] = readTask(store, f.project, 'show', { actor: member, own_deliveries: true,
          native_pid: process.pid, native_session_id: member.session_id });
        call(member, 'input-await', { task_id: 'job', expected_revision: current.revision, timeout_ms: 15000,
          ...(d ? { delivery_id: d.delivery_id, pull: true } : {}) });
      } else {
        const [a] = store.all('input-approval').filter(row => row.state === 'pending');
        const audit = scope => {
          const operation_id = randomUUID();
          readTask(store, f.project, 'show', { actor: pm, audit: scope, purpose: 'Check the current input', operation_id });
          return operation_id;
        };
        const approved = call(pm, 'input-approve', { task_id: 'job', expected_revision: current.revision,
          approval_id: a.approval_id, input_audit_id: audit('inputs'), pending_audit_id: audit('pending') });
        const claimed = call(a.member, 'claim', { task_id: 'job', expected_revision: approved.revision, approval_id: a.approval_id,
          ...(a.delivery_id ? { delivery_id: a.delivery_id, pull: true } : {}) });
        const fields = { task_id: 'job', expected_revision: claimed.revision, run_id: claimed.current_run_id };
        if (a.member.address === dev.address) {
          const version = current.artifacts.length ? 'v2' : 'v1', artifact = version + '.txt';
          writeFileSync(join(f.repo, artifact), version === 'v1' ? '12' : '11', { flag: 'wx' });
          call(dev, 'deliver', { ...fields, version, artifact, check: 'numeric output', remaining: [] });
        } else if (!confirmation && claimed.runs.length === 2) {
          for (const kind of ['agent_end', 'session_stop']) call(qa, 'native', { kind, settlement_id: 'qa-pause', stop_reason: 'stop' });
          return;
        } else {
          const { artifact, version } = current.artifacts.at(-1), actual = Number(readFileSync(join(f.repo, artifact)));
          call(qa, 'review', { ...fields, version, result: actual === 4 + 7 ? 'pass' : 'fail', covered: ['correct total'],
            evidence: `4 + 7 = 11, got ${actual}` });
        }
        call(a.member, 'native', { kind: 'agent_end', stop_reason: 'stop' });
      }
    } catch (error) { failure = error; watcher.close(); }
  });
  t.after(() => watcher.close());
  let invocation;
  if (confirmation) {
    const goal = spawnSync(process.execPath, [entry, '--goal', 'job'], { env: f.env, cwd: f.cwd, input: 'Compute 4 + 7', encoding: 'utf8' });
    assert.equal(goal.status, 0, goal.stderr);
    assert.equal(JSON.parse(goal.stdout).notice, 'requested');
    invocation = f.launch('--run', 'job');
  } else {
    const processResult = promisify(execFile)(process.execPath, [entry, '--goal', 'job', ...(lines > 1 ? ['--line', String(lines)] : []), ...(design ? ['--design'] : []), '--run'], { cwd: f.cwd, env: f.env, timeout: 18000 });
    processResult.child.stdin.end('Compute 4 + 7');
    invocation = processResult.then(r => JSON.parse(r.stdout));
  }
  const result = await invocation.catch(e => { throw failure ?? e; });
  assert.ifError(failure);
  assert.equal(result.next, confirmation ? 'confirmation_required' : 'complete');
  assert.equal(result.open_review_defects, 0);
  assert.deepEqual(task().reviews.map(r => [r.result, r.version]), [['fail', 'v1'], ['pass', 'v2']]);
  const runs = task().runs;
  if (!confirmation) {
    assert.equal(runs[2].recovery_from, runs[1].run_id);
    assert.equal(runs[2].delivery_id, runs[1].delivery_id);
  }
  assert.deepEqual(runs.filter(r => !r.recovery_from).map(r => r.member.address), [dev.address, qa.address, dev.address, qa.address]);
  assert.equal(store.all('input-approval').filter(a => a.state === 'approved').length, runs.length);
  assert.equal(store.get('project', 'demo').enabled, false);
  assert.equal(store.all('reservation').some(r => r.active), false);
  assert.equal(f.run('--run', 'job').next, result.next);
  const { resumed } = f, session_file = join(f.state, qa.session_id);
  call(pm, 'rebind', { expected_revision: f.project.revision, parent: pm, scope: 'member', members: f.project.members.with(f.project.members.indexOf(qa), resumed),
    replacements: [{ from: qa.address, to: resumed.address }], replacement_proof: { kind: 'same-session-member-exit',
      previous: qa, member: resumed, old_state: 'finished', native_pid: process.pid, session_file } });
  call(resumed, 'native', { kind: 'session_start', session_file });
  assert.equal(task().reviewer, resumed.address);
  assert.equal(task().reviews.at(-1).reviewer.address, qa.address);
  assert.equal(f.run('--run', 'job').next, result.next);
  assert.equal(f.run('--stalls').state, confirmation ? 'waiting' : 'clear');
  if (lines === 1 && !confirmation) {
    const before = [task(), store.all('delivery'), store.all('issue')];
    call(pm, 'expand-lines', expansion(f, 2));
    assert.deepEqual([task(), store.all('delivery'), store.all('issue')], before);
    assert.equal(f.run('--run', 'job').next, 'complete');
    assert.equal(f.run('--stalls').state, 'clear');
  }
  const changed = task();
  changed.reviews.at(-1).reviewer.session_id = randomUUID();
  store.put('task', 'job', changed);
  assert.equal(f.run('--stalls').state, 'unknown');
  assert.equal(readdirSync(f.state).filter(path => path.endsWith('.manual')).length, 2 * runs.length + 2);
  assert.equal(notices.size, 2 * runs.length + 2);
});

function researchTeam(t) {
  const f = lineWork(t, true), { pm, call, store } = f;
  const sources = { a: { text: 'Alpha evidence' }, b: { text: 'Beta evidence' }, private: { url: 'https://127.0.0.1/report' } };
  const grant = (options = {}) => call(pm, 'research-budget', { expected_revision: 1, source: 'herdr:user-budget',
    budget_revision: store.get('research-budget', 'demo')?.revision ?? 0,
    budget: { tokens: 50000, seconds: 200, tools: 20, cost_minor: 100, sources, ...options } });
  const request = (topic, actor = pm, fields = {}) => call(actor, 'research-request', { topic, expected_revision: 0, question: topic, ...fields });
  const show = (actor, fields = {}) => readTask(store, f.project, 'show', { research: true, actor, ...fields });
  const input = (topic, extra = {}) => ({ topic, expected_revision: 1, budget_revision: 1, control_epoch: 0,
    sources: ['a'], seconds: 15, tokens: 5000, cost_minor: 10, operation_id: randomUUID(), ...extra });
  const cli = fileURLToPath(new URL('../task-runtime/cli.mjs', import.meta.url));
  const execute = async (fields, actor = pm, command = 'research-run') => {
    const args = { ...fields, project_id: 'demo', native_session_id: actor.session_id, native_pid: process.pid };
    const result = promisify(execFile)(process.execPath, [cli, command, '--db', store.path],
      { cwd: f.repo, env: { ...f.env, HC_TERMINAL_ID: actor.address }, timeout: 20000 });
    result.child.stdin.end(JSON.stringify(args));
    return JSON.parse((await result).stdout);
  };
  // The isolated child speaks the OMP JSON event protocol. No provider or project process is used.
  writeFileSync(join(f.base, 'omp'), `#!${process.execPath}
const fs = require('node:fs'), assert = require('node:assert/strict'), args = process.argv.slice(2);
if (args[0] === 'toks') {
  const text = fs.readFileSync(args[1], 'utf8');
  console.log(JSON.stringify({encodings:[{name:'o200k_base', tokens:text.includes('oversize-result') ? 2001 : 250}]}));
} else {
  for (const k of ['--no-tools','--no-extensions','--no-rules','--no-skills','--no-context-files','--no-session','--untrusted-project']) assert.ok(args.includes(k));
  assert.equal(process.env.HC_TERMINAL_ID, undefined); assert.equal(process.env.HERDR_TASK_DB, undefined);
  assert.equal(process.env.AGENTTEAM_SEAT, undefined); assert.equal(process.cwd().split('/').at(-1), args[args.indexOf('--prompt-cache-key')+1]);
  const {question:q, materials} = JSON.parse(fs.readFileSync(0, 'utf8'));
  assert.equal(materials.length, 1); const id = materials[0].id;
  assert.equal(materials[0].body, id === 'a' ? 'Alpha evidence' : 'Beta evidence');
  const report = { conclusion: q === 'long' ? 'oversize-result' : 'select '+id, comparison:'offline vs online', risks:'staleness', open_items:'latency', recommendation:'measure', evidence:[q==='other'?'b':id] };
  const usage = { totalTokens: q==='over' ? 5001 : 450, cost:{total:q==='expensive' ? 0.12 : 0.02} };
  if (q === 'timeout') setTimeout(() => process.exit(2), 12000);
  else if (q === 'broken') process.exit(3);
  else { console.log(JSON.stringify({type:'message_end', message:{role:'assistant', stopReason:'stop', usage, content:[{type:'text',text:JSON.stringify(report)}]}})); if (q==='exit') process.exitCode=3; }
}`, { mode: 0o700 });
  return { ...f, sources, grant, request, show, input, execute };
}

test('only the controller can allocate a user grant and adopt verified reports, with no duplicate worker', async t => {
  const f = researchTeam(t), { store, pm, designer, dev, qa, call, request, show, input, execute } = f;
  assert.deepEqual(f.run('--research-status'), { enabled: false });
  f.create('spec', 2, 'spec.txt', { design: true, owner: designer.address });
  f.create('dev', 2);
  const design = f.claim('spec', designer), work = f.claim('dev', dev);
  const fields = { task_id: 'spec', run_id: design.current_run_id };
  assert.throws(() => request('bad', qa, fields), { code: 'research_scope' });
  assert.throws(() => request('bad', dev, fields), { code: 'research_scope' });
  request('design', designer, fields);
  request('code', dev, { task_id: 'dev', run_id: work.current_run_id });
  await assert.rejects(execute(input('design')), /research_busy/);
  for (const command of ['research-budget','research-start','research-settle','add-designer','expand-lines'])
    await assert.rejects(execute({ source: 'herdr:user-budget' }, pm, command), /host_only/);
  assert.ok(!existsSync(join(f.state, 'research')));
  assert.equal(f.grant().max_parallel, 2);
  const submit = () => spawnSync(process.execPath, [entry, '--research', 'compare'], { env: f.env, cwd: f.cwd, input: 'Compare a and b', encoding: 'utf8' });
  const submitted = submit();
  assert.equal(submitted.status, 0, submitted.stderr);
  assert.deepEqual(JSON.parse(submitted.stdout), { topic: 'compare', notice: 'requested', role: 'pm' });
  assert.equal(JSON.parse(submit().stdout).notice, 'already_requested');
  assert.equal(readdirSync(f.state).filter(n => n.endsWith('.manual.receipt')).length, 1);
  assert.equal(existsSync(join(f.state, 'research')), false);
  assert.equal(f.run('--status').research.active, 0);
  assert.throws(() => f.grant({ sources: { wrong: { url: 'file:///private' } } }), { code: 'research_budget' });
  assert.throws(() => f.grant({ max_parallel: 6 }), { code: 'research_budget' });
  await assert.rejects(execute(input('design'), designer), /research_scope/);
  await assert.rejects(execute(input('design', { sources: ['unlisted'] })), /research_scope/);
  await assert.rejects(execute(input('design', { budget_revision: 0 })), /research_revision/);
  const one = input('design'), two = input('code', { sources: ['b'] });
  const [a, b] = await Promise.all([execute(one), execute(two)]);
  assert.equal(a.state, 'submitted'); assert.equal(b.state, 'submitted');
  assert.notEqual(a.run_id, b.run_id);
  assert.equal((await execute(one)).run_id, a.run_id);
  assert.equal(readdirSync(join(f.state, 'research')).length, 2);
  for (const [row, id, hidden] of [[a,'a','Beta'],[b,'b','Alpha']]) {
    const dir = join(f.state, 'research', row.run_id);
    assert.ok(!readFileSync(join(dir, 'input.txt'), 'utf8').includes(hidden));
    assert.equal(row.report.conclusion, `select ${id}`);
    const receipt = JSON.parse(readFileSync(join(dir, 'receipt.json')));
    assert.equal(receipt.exit_code, 0); assert.equal(receipt.run_id, row.run_id);
    assert.throws(() => process.kill(receipt.worker_pid, 0), { code: 'ESRCH' });
  }
  assert.equal(show(pm).active, 0); assert.equal(show(pm).spent.tokens, 900); assert.equal(show(pm).spent.cost_minor, 4);
  assert.equal(show(designer, { topic: 'design' }).report, undefined);
  assert.throws(() => show(dev, { topic: 'design' }), { code: 'research_scope' });
  assert.deepEqual(show(dev, { keyword: 'select' }), []);
  const review = { topic: 'design', run_id: a.run_id, expected_revision: a.revision, evidence: 'verified source a', result: 'accept' };
  assert.equal(existsSync(join(f.state, 'research', a.run_id, 'tmp')), false);
  assert.throws(() => call(designer, 'research-review', review), { code: 'research_scope' });
  assert.throws(() => call(pm, 'research-review', { ...review, run_id: b.run_id }), { code: 'research_review' });
  const source = join(f.state, 'research', a.run_id, 'source-a.txt');
  writeFileSync(source, 'changed');
  assert.throws(() => call(pm, 'research-review', review), { code: 'research_evidence' });
  assert.deepEqual(show(dev, { keyword: 'select' }), []);
  writeFileSync(source, f.sources.a.text);
  call(pm, 'research-review', review);
  call(pm, 'research-review', { ...review, topic: 'code', run_id: b.run_id, result: 'reject', evidence: 'incomplete' });
  assert.equal(f.run('--research-status', 'code').state, 'rejected');
  assert.deepEqual(show(dev, { keyword: 'select' }).map(r => r.topic), ['design']);
  assert.deepEqual(show(qa, { topic: 'design' }).report.evidence, ['a']);
  assert.equal(f.task('spec').state, 'active');
  assert.equal(store.all('native').length, 6);
  const closed = f.grant({ tokens: 0, seconds: 0, tools: 0, cost_minor: 0, sources: {} });
  assert.equal(closed.enabled, false); assert.equal(closed.spent.tokens, 900);
});

test('concurrent controller calls cannot spend the same reservation and unresolved exits survive reopen', async t => {
  const f = researchTeam(t), { pm, show, request, input, store, execute } = f;
  f.grant({ max_parallel: 1 });
  for (const topic of ['timeout','other']) request(topic);
  const run = input('timeout', { seconds: 1 });
  const result = execute(run);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { watcher.close(); reject(new Error('no reservation')); }, 3500);
    const watcher = watch(f.state, check);
    function check() { if (show(pm).active) { clearTimeout(timer); watcher.close(); resolve(); } }
    check();
  });
  assert.throws(() => f.grant(), { code: 'research_busy' });
  await assert.rejects(execute(input('other')), /research_busy/);
  const timed = await result;
  assert.equal(timed.reason, 'timeout_or_cancelled'); assert.equal(timed.state, 'unknown');
  const receipt = JSON.parse(readFileSync(join(f.state, 'research', timed.run_id, 'receipt.json')));
  assert.throws(() => process.kill(receipt.worker_pid, 0), { code: 'ESRCH' });
  const reopened = TaskStore.openExisting(store.path);
  try {
    const b = reopened.get('research-budget', 'demo');
    assert.equal(b.active, 1); assert.equal(b.reserved.cost_minor, 10); assert.equal(b.unknown_cost, 1);
    assert.equal((await execute(run)).state, 'unknown');
    assert.equal(readdirSync(join(f.state, 'research')).length, 1);
  } finally { reopened.close(); }
});

test('invalid evidence, unreachable scope and budget overruns never publish, failed attempts stay charged', async t => {
  const f = researchTeam(t), { pm, show, request, input, execute } = f;
  f.grant();
  for (const [topic, reason, opts] of [['blocked','source_scope',{ sources: ['private'] }], ['small','context_limit',{tokens: 10}],
    ['other','research_report'], ['long','summary_limit'], ['exit','worker_exit'], ['over','budget_exceeded'], ['expensive','budget_exceeded']]) {
    request(topic);
    const row = await execute(input(topic, opts));
    assert.equal(row.reason, reason); assert.equal(row.state, 'failed'); assert.equal(row.report, undefined);
  }
  assert.equal(show(pm).spent.cost_minor, 20); assert.equal(show(pm).spent.tokens, 6801);
  request('broken');
  for (const [key, value] of [['tokens', 50000], ['seconds', 200], ['cost_minor', 100]])
    await assert.rejects(execute(input('broken', { [key]: value })), /research_budget/);
  f.grant({ tools: 7 });
  await assert.rejects(execute(input('broken', { budget_revision: 2 })), /research_budget/);
  f.grant();
  assert.equal((await execute(input('broken', { budget_revision: 3 }))).state, 'unknown');
  assert.equal(show(pm).active, 1);
});

test('a combined goal cannot start a different existing job or replay an unconfirmed send', t => {
  const f = localTeam(t);
  const start = (id, input) => spawnSync(process.execPath, [entry, '--goal', id, '--run'],
    { env: f.env, cwd: f.cwd, input, encoding: 'utf8', timeout: 5000 });
  f.create();
  assert.equal(JSON.parse(start('job', 'Different goal').stdout).next, 'inspect');
  assert.equal(start('other', '').status, 1);
  assert.equal(readdirSync(f.state).some(path => path.endsWith('.manual')), false);
  const request = spawnSync(process.execPath, [entry, '--goal', 'other'], { env: f.env, cwd: f.cwd, input: 'New work', encoding: 'utf8' });
  assert.equal(JSON.parse(request.stdout).notice, 'requested');
  assert.equal(JSON.parse(start('other', 'New work').stdout).notice, 'already_requested');
  const receipt = readdirSync(f.state).find(path => path.endsWith('.manual.receipt'));
  rmSync(join(f.state, receipt));
  assert.equal(JSON.parse(start('other', 'New work').stdout).next, 'reconcile');
  assert.equal(existsSync(join(f.state, receipt)), false);
  assert.equal(f.task().runs.length, 0);
});

test('wake targets only the requesting Alma thread once and preserves an unknown result', async t => {
  const f = localTeam(t);
  f.create();
  assert.notEqual(f.invoke(entry, '--run', 'job', '--wake').status, 0);
  const log = join(f.base, 'wake-log');
  f.env.ALMA_THREAD_ID = 'origin';
  writeFileSync(join(f.base, 'alma'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'lead') console.log(JSON.stringify({lead:{ref:'alma:origin', active:false}}));
else if (args[0] === 'thread' && args[1] === 'info') console.log(JSON.stringify({id:args[2]}));
else { require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+'\\n'); process.exit(1); }
`, { mode: 0o700 });
  const watcher = watch(f.state, (_, file) => {
    if (!file?.endsWith('.manual.receipt')) return;
    watcher.close();
    f.call(f.pm, 'cancel', { task_id: 'job', expected_revision: f.task().revision });
  });
  t.after(() => watcher.close());
  const result = await f.launch('--run', 'job', '--wake');
  assert.equal(result.next, 'cancelled');
  assert.equal(result.wake, 'unknown');
  assert.equal(f.run('--run', 'job', '--wake').wake, 'unknown');
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.deepEqual(calls.map(c => c.slice(0, 3)), [['thread','send','origin']]);
  assert.match(calls[0][3], /job.*cancelled/);
  assert.doesNotMatch(calls[0][3], /compute|sum|correct total/);
});

test('failed final origin check preserves the cancellation result and never sends', t => {
  const f = localTeam(t);
  f.create();
  f.call(f.pm, 'cancel', { task_id: 'job', expected_revision: 1 });
  f.env.ALMA_THREAD_ID = 'origin';
  const log = join(f.base, 'final-check');
  writeFileSync(join(f.base, 'alma'), `#!${process.execPath}
const fs = require('node:fs'), log = ${JSON.stringify(log)};
if (process.argv[2] === 'lead') console.log(JSON.stringify({lead:{ref:'alma:origin',active:fs.existsSync(log)}}));
else { fs.appendFileSync(log,process.argv[3]+'\\n'); console.log(JSON.stringify({id:'origin'})); }
`, { mode: 0o700 });
  const result = f.run('--run', 'job', '--wake');
  assert.equal(result.next, 'cancelled');
  assert.equal(result.wake, 'unknown');
  assert.doesNotMatch(readFileSync(log,'utf8'), /send/);
});

test('swarm retains the other line result on host failure and exits nonzero', t => {
  const f = lineWork(t);
  f.create('a', 1); f.create('b', 2);
  f.call(f.pm, 'cancel', { task_id: 'b', expected_revision: 1 });
  writeFileSync(join(f.base, 'hc'), `#!${process.execPath}\nprocess.exit(1);`);
  const result = f.invoke(entry, '--swarm', 'a', 'b');
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout).tasks.map(t => t.next), ['error', 'cancelled']);
});

test('swarm rejects colliding paths and same-line tasks before sending any notice', t => {
  const f = lineWork(t);
  f.create('a', 1); f.create('b', 2, 'a.txt'); f.create('c', 1);
  for (const other of ['a','b','c','absent']) {
    assert.notEqual(f.invoke(entry, '--swarm', 'a', other).status, 0);
  }
  assert.equal(readdirSync(f.state).filter(name => name.endsWith('.manual')).length, 0);
});

test('one swarm follows independent lines, reports each outcome and does not redispatch', async t => {
  const f = lineWork(t);
  f.create('a', 1); f.create('b', 2);
  const notices = new Set();
  const watcher = watch(f.state, (_, file) => {
    if (!file?.endsWith('.manual.receipt') || notices.has(file)) return;
    notices.add(file);
    if (notices.size === 2) for (const task_id of ['a','b']) f.call(f.pm, 'cancel', { task_id, expected_revision: 1 });
  });
  t.after(() => watcher.close());
  f.env.ALMA_THREAD_ID = 'origin';
  const log = join(f.base, 'wake');
  writeFileSync(join(f.base, 'alma'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'lead') console.log(JSON.stringify({lead:null}));
else if (args[1] === 'info') console.log(JSON.stringify({id:'origin'}));
else if (args[1] === 'send' && args[2] === 'origin') require('node:fs').appendFileSync(${JSON.stringify(log)},args[3]+'\\n');
else process.exit(1);
`, { mode: 0o700 });
  const result = await f.launch('--swarm', 'a', 'b', '--wake');
  assert.deepEqual(result.tasks.map(r => [r.task_id, r.next]), [['a','cancelled'],['b','cancelled']]);
  assert.equal(result.wake, 'sent');
  assert.equal(f.run('--swarm', 'b', 'a', '--wake').wake, 'already_sent');
  assert.match(readFileSync(log, 'utf8').trim(), /^AgentTeam .*a r2 cancelled.*b r2 cancelled.*$/);
  assert.equal(notices.size, 2);
  assert.equal(f.run('--stalls').state, 'clear');
});

test('stall detection distinguishes a quiet team from a busy member or an active run', t => {
  const f = lineWork(t);
  f.create('a', 1); f.create('b', 2);
  assert.equal(f.run('--stalls').state, 'recent');
  const old = Date.now() - 240000;
  f.store.db.prepare(`UPDATE events SET body=json_set(body,'$.occurred_at',?)`).run(old);
  f.store.db.prepare(`UPDATE records SET body=json_set(body,'$.occurred_at',?) WHERE kind='native-event'`).run(old);
  const report = f.run('--stalls');
  assert.equal(report.state, 'stalled');
  assert.deepEqual(report.tasks.map(r => [r.task_id,r.next_owner]), [['a','developer-1'],['b','developer-2']]);
  writeFileSync(join(f.base,'busy'), 'tester-2');
  assert.equal(f.run('--stalls').state, 'busy');
  rmSync(join(f.base,'busy'));
  const project = f.store.get('project', 'demo');
  f.store.put('project', 'demo', { ...project, member_holds: [{ member: f.qa }] });
  assert.equal(f.run('--stalls').state, 'unknown');
  f.store.put('project', 'demo', project);
  const binding = f.store.get('native', 'demo:tester-2');
  f.store.put('native', 'demo:tester-2', { ...binding, member: { ...binding.member, role: 'developer' } });
  assert.equal(f.run('--stalls').state, 'unknown');
  f.store.put('native', 'demo:tester-2', binding);
  const approval = { project_id: 'demo', task_id: 'b', state: 'pending', control_epoch: 0, parent: f.pm };
  f.store.put('input-approval', 'batch', { ...approval, expires_at: Date.now() + 60000 });
  assert.equal(f.run('--stalls').state, 'waiting');
  f.store.put('input-approval', 'batch', { ...approval, expires_at: old });
  assert.equal(f.run('--stalls').state, 'stalled');
  const delivery = { project_id: 'demo', task_id: 'b', category: 'necessary', delivery_id: 'unknown',
    recipient: f.dev, action: 'coordinate_work', revision: f.task('b').revision };
  f.store.put('delivery', delivery.delivery_id, { ...delivery, state: 'unknown' });
  assert.equal(f.run('--stalls').state, 'unknown');
  f.store.put('delivery', delivery.delivery_id, { ...delivery, state: 'superseded' });
  f.claim('a', f.project.members[1]);
  assert.notEqual(f.run('--stalls').state, 'stalled');
});
test('a control change while waiting ends this run without claiming or sending another notice', async t => {
  const f = localTeam(t);
  f.create();
  const watcher = watch(f.state, (_, file) => {
    if (!file?.endsWith('.manual.receipt')) return;
    watcher.close();
    f.call(f.pm, 'pause', { expected_revision: 1 });
  });
  t.after(() => watcher.close());
  const result = await f.launch('--run', 'job');
  assert.equal(result.next, 'control_changed');
  assert.equal(f.task().runs.length, 0);
  assert.equal(readdirSync(f.state).filter(path => path.endsWith('.manual')).length, 1);
});

test('a missing receipt stops the flow without repeating a send or guessing a successful outcome', async t => {
  const f = localTeam(t);
  f.create();
  const first = await f.launch('--step', 'job');
  assert.equal(first.notice, 'requested');
  const receipt = readdirSync(f.state).find(name => name.endsWith('.manual.receipt'));
  rmSync(join(f.state, receipt));
  const result = f.run('--run', 'job');
  assert.equal(result.next, 'reconcile');
  assert.equal(result.notice, 'unknown');
  assert.equal(existsSync(join(f.state, receipt)), false);
  for (const body of ['{', '{"started":false}', '{"started":true,"outcome":"not_sent"}']) {
    writeFileSync(join(f.state, receipt), body);
    assert.equal(f.run('--run', 'job').next, 'reconcile');
    assert.equal(readFileSync(join(f.state, receipt), 'utf8'), body);
  }
  assert.equal(f.task().runs.length, 0);
});

test('a missing native tool is diagnosed before reserving the project or dispatching', t => {
  const f = workspace(t);
  const bin = join(f.base, 'bin');
  mkdirSync(bin);
  symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(bin, 'git'));
  f.env.PATH = bin;
  const result = f.invoke(entry, '--connect');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /python3.*omp.*Herdr Core/);
  assert.equal(existsSync(f.state), false);
  assert.equal(existsSync(f.local), false);
});
