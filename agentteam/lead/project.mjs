import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, watch, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { check, install, markInUse, privateDirectory, root } from './install.mjs';

const stateHome = resolve(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'));
const { fixedSeats, fixedSeatTools, validFixedRoster, seatKey, TaskStore } = await import(join(root, 'task-runtime/store.mjs'));
const { researchStatus } = await import(join(root, 'task-runtime/research.mjs'));
export function hc(...args) {
  args.splice(args.includes('--') ? args.indexOf('--') : args.length, 0, '--json');
  return JSON.parse(execFileSync('hc', args, { encoding: 'utf8', timeout: 12000, stdio: ['ignore', 'pipe', 'pipe'] }));
}

export function projectFor(folder) {
  const cwd = realpathSync(folder || process.cwd());
  const repo = realpathSync(execFileSync('git', ['--no-optional-locks', '-C', cwd, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
  }).trimEnd());
  check(cwd === repo || cwd.startsWith(repo + '/'), '当前目录与 Git 仓库不匹配。');
  const name = basename(repo);
  const project_id = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/.test(name) ? name : `repo-${createHash('sha256').update(repo).digest('hex').slice(0,24)}`;
  const state = join(stateHome, 'herdr-agent-orchestration', 'projects', project_id);
  const db = join(state, 'tasks.sqlite');
  check((!process.env.HERDR_TASK_PROJECT || process.env.HERDR_TASK_PROJECT === project_id)
    && (!process.env.HERDR_TASK_DB || process.env.HERDR_TASK_DB === db), '当前宿主已绑定其他项目，请从目标项目的独立会话操作。');
  return { repo, project_id, state, db };
}

function privatePath(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  check(realpathSync(path) === path && stat.uid === process.getuid() && !(stat.mode & 0o077)
    && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1), '任务目录或文件身份异常，已停止操作。');
  return true;
}

export function save(path, value) {
  const temp = `${path}.${randomUUID()}`;
  writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(temp, path);
}

// Watch only during a launch. Losing the response must never start another controller.
export function receive(path, timeout = 45000) {
  return new Promise((resolve, reject) => {
    const watcher = watch(dirname(path), inspect);
    const timer = timeout && setTimeout(() => inspect(true), timeout);
    function finish(error, value) {
      watcher.close(); clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    }
    function inspect(final) {
      try {
        if (privatePath(path)) finish(null, JSON.parse(readFileSync(path, 'utf8')));
        else if (final === true) finish(new Error('AgentTeam · 启动回执未到，保留原单。请查询状态，不要重复创建。'));
      } catch (error) { finish(error); }
    }
    watcher.once('error', finish);
    inspect();
  });
}

function inspectProject(ctx, store) {
  const project = store.get('project', ctx.project_id);
  check(project?.project_id === ctx.project_id && project.repo === ctx.repo && project.mode === 'live',
    '已有同名项目指向其他仓库，或库尚未完整初始化。请核对原项目，不覆盖、不另建。');
  return project;
}

export function researchView(topic) {
  const ctx = projectFor();
  check(privatePath(ctx.state, true) && privatePath(ctx.db), '未找到已接入项目。');
  const store = TaskStore.openExisting(ctx.db);
  try {
    store.db.exec('PRAGMA query_only=ON; BEGIN');
    return researchStatus(store, inspectProject(ctx, store), topic);
  } finally { store.close(); }
}

function interruptedExpansion(ctx) {
  const file = join(ctx.state, 'launch.json');
  if (!privatePath(file)) return;
  const request = JSON.parse(readFileSync(file, 'utf8'));
  if (request.repo !== ctx.repo || request.change?.kind !== 'expand-lines' || !/^[a-f0-9-]{36}$/.test(request.operation_id)) return;
  const result = join(ctx.state, `${request.operation_id}.result`);
  if (privatePath(result) && JSON.parse(readFileSync(result, 'utf8')).ok === false) return request;
}

function memberName({ role, line = 1 }) {
  if (role === 'pm') return '技术总监兼 PM';
  if (role === 'designer') return '共享设计师';
  if (role !== 'developer' && role !== 'tester') return role;
  return `${'ABCDE'[line - 1]} 线 · ${role === 'developer' ? '研发' : '独立 QA'}`;
}

// Only label an existing, dedicated tab. A missing desktop must not fail an admitted team.
function syncTabNames(targets) {
  if (!targets.length) return;
  const app = (...args) => JSON.parse(execFileSync('herdr-app', args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000,
  }));
  let spaces;
  try { spaces = app('ls').spaces; }
  catch { return; }
  for (const { member, space, row } of targets) {
    const tabs = spaces?.find(s => s.id === space)?.tabs ?? [];
    const matches = tabs.filter(tab => tab.terminals.some(t => t.terminal === member.address));
    if (matches.length !== 1) continue;
    const [tab] = matches;
    if (!tab.id || tab.terminals.length !== 1 || tab.terminals[0].app !== member.harness) continue;
    const name = `${memberName(member)} · ${member.harness.toUpperCase()}`;
    if (tab.name === name) row.sidebar = 'named';
    else if (tab.name && tab.name !== String(tabs.indexOf(tab) + 1)) row.sidebar = 'custom';
    else {
      try {
        if (app('do', 'tab.rename', '--id', tab.id, '--name', name).ok) row.sidebar = 'named';
      } catch { /* Keep the original tab and let --sync-names retry presentation only. */ }
    }
  }
}

async function snapshot(ctx, { resuming = false, directory = false, syncNames = false } = {}) {
  if (!privatePath(ctx.state, true)) return { state: 'uninitialized' };
  const initialized = privatePath(ctx.db);
  if (!initialized || !resuming && existsSync(join(ctx.state, 'launch.json'))) {
    const retry = initialized && interruptedExpansion(ctx);
    if (retry) return { state: 'reconciliation_required', target_lines: retry.lines,
      reason: `扩线中断，请核对原回执，用 --expand-lines ${retry.lines} 接续原单。` };
    return { state: 'reconciliation_required', reason: '启动尚未完成，请核对原回执，不要重复创建。' };
  }
  const { TaskStore, sameIdentity } = await import(join(root, 'task-runtime/store.mjs'));
  const { CoreHost } = await import(join(root, 'task-runtime/hosts.mjs'));
  const store = TaskStore.openExisting(ctx.db);
  try {
    store.db.exec('PRAGMA query_only=ON; BEGIN');
    const project = inspectProject(ctx, store), host = new CoreHost(store);
    const targets = [];
    const members = await Promise.all(project.members.map(async member => {
      const binding = store.get('native', `${ctx.project_id}:${member.address}`);
      const registered = sameIdentity(binding?.member, member) && seatKey(binding.member) === seatKey(member);
      const live = registered && binding.connected && await host.inspect(member, project).catch(() => null);
      const connected = !!(live?.valid && live.terminal_valid && live.transport === 'native' && live.source.address === member.address
        && !project.member_holds?.some(h => sameIdentity(h.member, member)));
      const row = { role: member.role, ...(member.line ? { line: member.line } : {}), registered, connected };
      if (live?.retained && !project.member_holds?.some(h => sameIdentity(h.member, member))) {
        row.host_state = live.retained.compatible ? 'waiting_for_pm' : 'upgrade_required';
        row.pane = `hc:${member.address}`;
      }
      if (syncNames && connected && live.space) targets.push({ member, space: live.space, row });
      if (!directory) return row;
      row.name = memberName(member);
      row.harness = member.harness;
      if (connected) {
        row.pane = `hc:${member.address}`;
        row.host_state = live.state;
        row.space = live.space;
        if (binding.model?.id) row.registered_model = { provider: binding.model.provider, id: binding.model.id };
      }
      return row;
    }));
    const fixed = validFixedRoster(project);
    const ready = fixed && members.every(m => m.connected);
    const { mode, revision, control_epoch, enabled, paused, lines = 1 } = project;
    const result = { state: ready ? 'ready' : 'reconciliation_required', mode, revision, control_epoch, enabled, paused, lines, roles: members };
    if (project.designer) result.designer = true;
    if (members.some(m => m.host_state === 'upgrade_required')) result.reason = '主控已退出，存活席位仍使用旧版。请在原席位安全退出后按原会话恢复，勿重复启动。';
    else if (members.some(m => m.host_state === 'waiting_for_pm')) result.reason = '主控已退出，存活席位等待原主控恢复。可用 --recover 接续。';
    if (store.get('research-budget', ctx.project_id)) {
      result.research = researchStatus(store, project);
    }
    if (lines > 1 || project.designer) result.work = store.db.prepare(`SELECT coalesce(json_extract(body,'$.line'),1) AS line,
      json_extract(body,'$.state') AS state, count(*) AS count FROM records
      WHERE kind='task' AND json_extract(body,'$.project_id')=? GROUP BY line,state ORDER BY line,state`).all(ctx.project_id);
    if (syncNames && fixed) {
      store.db.exec('COMMIT');
      syncTabNames(targets);
      if (!directory) for (const row of members) delete row.sidebar;
      else for (const row of members) row.sidebar ??= row.connected ? 'unavailable' : 'disconnected';
    }
    return result;
  } finally { store.close(); }
}

export function projectContext(ctx, existingTask = false) {
  if (!privatePath(ctx.state, true)) return { state: 'uninitialized' };
  const launching = existsSync(join(ctx.state, 'launch.json'));
  const retry = launching && existingTask && interruptedExpansion(ctx);
  if (!privatePath(ctx.db) || launching && !retry) {
    return { state: 'reconciliation_required', reason: '启动尚未完成，请核对原回执，不要重复创建。' };
  }
  const store = TaskStore.openExisting(ctx.db);
  try {
    store.db.exec('PRAGMA query_only=ON; BEGIN');
    const project = inspectProject(ctx, store);
    const { mode, revision, control_epoch, enabled, paused, lines = 1 } = project;
    // A task may have started between preflight and commit. Let the unchanged original roster settle it.
    if (retry) check(revision === retry.revision && control_epoch === retry.epoch && lines === retry.change.from,
      '扩线已登记或原控制权已变化，请先核对扩线回执。');
    const result = { mode, revision, control_epoch, enabled, paused, lines };
    if (project.designer) result.designer = true;
    if (store.get('research-budget', ctx.project_id)) result.research = researchStatus(store, project);
    return result;
  } finally { store.close(); }
}

export function seatCommand(ctx, dir, { role, line }, session, parent, file, lines) {
  const seat = role === 'pm' ? `你是全项目技术总监兼 PM，统一架构、接口、分线、跨线依赖和最终汇总。启动时共 ${lines} 条线，当前编制以 show 返回的成员和线号为准。`
    : role === 'designer' ? '你是全项目唯一共享设计师，按本次设计任务指定的验收线交付。'
    : `你是第 ${line ?? 1} 线的${role === 'developer' ? '研发' : '独立 QA'}，仅承接本线任务和获权的依赖。`;
  const brief = execFileSync('node', [join(dir, 'agentteam.mjs'), '--brief', { pm: 'Lead', developer: 'Developer', tester: 'QA', designer: 'Designer' }[role]], {
    encoding: 'utf8', input: seat + '接入时等待业务输入。收到获权目标后按上述职责使用原生 task_runtime，request 为 JSON 字符串。以 show 返回的 control_epoch 和任务 revision 为准。业务工具只在本人 claim 成功后使用。保持自动调度关闭。研发和设计师可就本人在途工作申请研究。仅总监在用户授权额度内按课题调度、核证和采纳，其他成员只召回已采纳摘要。',
  });
  const tools = fixedSeatTools[role].filter(tool => tool !== 'task_check' || existsSync('/usr/bin/sandbox-exec')).join(',');
  return ['/usr/bin/env', `XDG_STATE_HOME=${stateHome}`, `AGENTTEAM_SEAT=${role}`, `AGENTTEAM_LINE=${line ?? ''}`, `AGENTTEAM_PARENT=${parent ?? ''}`,
    `HERDR_TASK_PROJECT=${ctx.project_id}`, `HERDR_TASK_TOOLS=${tools}`, 'omp', '--session-dir', file ? dirname(file) : join(ctx.state, 'sessions'),
    file ? '--resume' : '--session-id', session,
    '--no-extensions', '--extension', join(dir, 'native-team.mjs'), '--no-title', '--offline', '--untrusted-project',
    '--only-mcp=agentteam-native-only', '--append-system-prompt', brief];
}

function preflight() {
  const missing = [];
  for (const [program, args] of [['python3', ['-c', 'import fcntl, sqlite3']], ['omp', ['--version']], ['hc', ['server', 'status', '--json']]]) {
    try { execFileSync(program, args, { stdio: 'ignore', timeout: 6000 }); }
    catch { missing.push(program === 'hc' ? 'Herdr Core' : program); }
  }
  if (!existsSync('/usr/bin/sandbox-exec')) missing.push('macOS sandbox-exec');
  return missing;
}

function exitedSeat(ctx, member, store, core, sameIdentity) {
  const binding = store.get('native', `${ctx.project_id}:${member.address}`);
  const old = hc('get', member.address);
  check(sameIdentity(binding?.member, member) && seatKey(binding.member) === seatKey(member) && member.core_id === core
    && member.machine === 'local' && member.harness === 'omp' && old.state === 'finished'
    && old.address === member.address && old.created_ms === member.created_ms,
    '原成员仍在线或退出证明缺失。保留原绑定，由原生主控核对。');
  return { binding, old };
}

async function archiveEmpty(ctx) {
  const reason = '仅允许封存全员正常退出、没有会话文件且从未开展工作的旧安装。已保留原项目。';
  check(privatePath(ctx.state, true) && privatePath(ctx.db), reason);
  const files = readdirSync(ctx.state);
  const extra = files.filter(name => !/^tasks\.sqlite(?:-shm|-wal)?$/.test(name));
  const receipt = extra.find(name => /^[a-f0-9-]{36}\.receipt$/.test(name));
  const result = receipt?.replace(/\.receipt$/, '.result');
  check((!extra.length || extra.length === 2 && receipt && extra.includes(result))
    && files.every(name => privatePath(join(ctx.state, name))), reason);
  const { TaskStore, sameIdentity } = await import(join(root, 'task-runtime/store.mjs'));
  const store = TaskStore.openExisting(ctx.db);
  let target;
  try {
    store.db.exec('BEGIN IMMEDIATE');
    const project = inspectProject(ctx, store);
    if (receipt) check(JSON.parse(readFileSync(join(ctx.state, receipt), 'utf8')).address === project.parent.address
      && JSON.parse(readFileSync(join(ctx.state, result), 'utf8')).ok === true, reason);
    check(project.source === 'herdr:verified-omp-team' && project.revision === 1 && project.control_epoch === 0
      && !project.enabled && !project.paused && validFixedRoster(project)
      && /^[a-f0-9-]{36}$/.test(project.parent.session_id), reason);
    // Only init and one start/shutdown pair per seat. Even an unassigned input disqualifies the project.
    const counts = store.db.prepare(`SELECT (SELECT count(*) FROM records) records,
      (SELECT count(*) FROM operations) ops, (SELECT count(*) FROM events) events`).get();
    const expected = 1 + project.members.length * 2;
    check(counts.records === expected + project.members.length && counts.ops === expected && counts.events === expected, reason);
    const events = store.all('native-event');
    check(events.length === expected - 1 && events.every(e => ['session_start', 'session_shutdown'].includes(e.kind)
      && !e.text && !e.task_id && !e.run_id), reason);
    const core = hc('server', 'status').core.id;
    for (const member of project.members) {
      const { binding, old } = exitedSeat(ctx, member, store, core, sameIdentity);
      check(old.exit_code === 0 && old.turn === 0 && !binding.connected && binding.session_file
        && !lstatSync(binding.session_file, { throwIfNoEntry: false }) && binding.sequence === 2
        && ['session_start', 'session_shutdown'].every((kind, i) => events.some(e => sameIdentity(e.member, member)
          && e.sequence === i + 1 && e.kind === kind)), reason);
    }
    target = join(dirname(dirname(ctx.state)), 'retired', `${ctx.project_id}-${project.parent.session_id}`);
  } finally { store.close(); }
  const refs = spawnSync('lsof', ['-nP', '+D', ctx.state], { encoding: 'utf8', timeout: 6000 });
  check(refs.status === 1 && !refs.stdout && !refs.stderr && !existsSync(target), reason);
  privateDirectory(dirname(target));
  renameSync(ctx.state, target);
  return { state: 'archived', projects: 'preserved' };
}

function resumeFile(member, binding) {
  check(binding.session_file && existsSync(binding.session_file) && realpathSync(binding.session_file) === binding.session_file
    && lstatSync(binding.session_file).isFile() && /^[a-f0-9-]{36}$/.test(member.session_id),
    '找不到原生会话文件，请保留原库并核实原会话，不能以新会话代替。');
  return binding.session_file;
}

async function launch(ctx, recover, lines = 1, designer = false, change, retry) {
  const expanding = change?.kind === 'expand-lines';
  const missing = preflight();
  check(!missing.length, `请先安装或启动 ${missing.join('、')}，再接入项目。尚未创建成员。`);
  const core = hc('server', 'status').core.id;
  let session = randomUUID(), revision = 0, epoch = 0, partial;
  const files = {}, retain = [], inherited = [];
  if (recover) {
    const { TaskStore, sameIdentity } = await import(join(root, 'task-runtime/store.mjs'));
    const store = TaskStore.openExisting(ctx.db);
    try {
      store.db.exec('PRAGMA query_only=ON; BEGIN');
      const project = inspectProject(ctx, store);
      check(!project.paused && !project.enabled && validFixedRoster(project) && project.revision === recover.revision
        && project.control_epoch === recover.control_epoch, '当前项目需要原生主控核对控制权和成员。');
      if (expanding) {
        check(recover.state === 'ready' || retry && recover.roles.every(r => r.connected || r.line > change.from),
          '扩线前请先核对所有原席位的在线身份。');
        if (retry) check(retry.core === core && retry.session === project.parent.session_id && retry.epoch === project.control_epoch
          && (project.revision === retry.revision && (project.lines ?? 1) === change.from
            || project.revision === retry.revision + 1 && project.lines === lines), '原扩线请求的项目或控制权已变更。');
        if (project.lines !== lines) store.checkExpansion(project, lines);
      } else lines = project.lines ?? 1;
      designer = !!project.designer || change?.kind === 'add-designer';
      const online = recover.roles.filter(row => row.connected).map(seatKey);
      const parent = project.parent;
      check(!online.length || online.includes('pm'), '主控已退出，仍在线的成员不能改挂到其他主控。请先核对原父级。');
      check(!recover.roles.some(row => row.host_state === 'upgrade_required'), recover.reason);
      const missing = change ? [] : project.members.filter(member => {
        const row = recover.roles.find(r => seatKey(r) === seatKey(member));
        if (row?.host_state === 'waiting_for_pm') retain.push(member.address);
        return !row?.connected && row?.host_state !== 'waiting_for_pm';
      });
      check(!change || online.includes('pm'), '需由已登记的在线总监处理，不能替换主控。');
      check((change || missing.length) && !store.all('task').some(t => t.project_id === ctx.project_id
        && t.runs.some(r => r.state === 'running' && missing.some(m => sameIdentity(m, r.member)))), '请先核清原成员未结束的执行。');
      for (const member of missing) {
        const { binding, old } = exitedSeat(ctx, member, store, core, sameIdentity);
        if (online.length && old.parent !== parent.address) {
          const proof = project.previous_bindings?.findLast(b => b.recovery?.kind === 'same-session-parent-exit')?.recovery;
          check(sameIdentity(proof?.member, parent) && proof.retained?.some(r => sameIdentity(r.member, member)
            && r.pid === binding.pid && r.parent === old.parent), '原席位父级与恢复回执不一致。');
          inherited.push(member.address);
        }
        files[seatKey(member)] = resumeFile(member, binding);
      }
      if (online.length) {
        const current = hc('get', parent.address), binding = store.get('native', `${ctx.project_id}:${parent.address}`);
        check(current.labels?.['agentteam.recover'] === '1', '当前主控使用旧版，需在无未结执行时按原会话升级主控。');
        if (expanding) check(current.labels['agentteam.expand'] === '1' && current.address === parent.address
          && (!retry || retry.partial.pid === binding.pid && sameIdentity(retry.partial.parent, parent)),
          '原主控不支持原地扩线或身份已变化。请先按原会话升级并核对，未发送请求。');
        else check(!change || current.labels['agentteam.specialists'] === '1', '原主控不支持专业席位，须先按原会话升级。未发送请求。');
        check(parent.core_id === core && current.state === 'live' && current.created_ms === parent.created_ms
          && current.foreground?.pid === binding.pid && ['idle','done'].includes(current.status?.state), '请等待原生主控空闲。');
        partial = { parent, members: project.members, pid: binding.pid, status: current.status.state };
      }
      session = project.parent.session_id;
      revision = project.revision; epoch = project.control_epoch;
    } finally { store.close(); }
  }
  const request = retry ?? { repo: ctx.repo, session, core, revision, epoch, lines, designer, change, files, retain, inherited, partial, operation_id: randomUUID() };
  const file = join(ctx.state, 'launch.json');
  const resultPath = join(ctx.state, `${request.operation_id}.result`);
  const start = partial ? ['send', ...(partial.status === 'idle' ? ['--if', 'idle'] : []), partial.parent.address,
    `/${change ? 'agentteam-admin' : 'agentteam-recover'} ${request.operation_id}`] : controllerCommand(ctx, request);
  if (!partial) {
    privateDirectory(dirname(ctx.state));
    if (!recover) {
      mkdirSync(ctx.state, { mode: 0o700 });
      privateDirectory(join(ctx.state, 'sessions'));
    }
  }
  // Only a recorded end of the prior admin attempt authorizes another attempt on the same tickets.
  if (retry) renameSync(resultPath, `${resultPath}.${randomUUID()}`);
  else writeFileSync(file, JSON.stringify(request), { flag: 'wx', mode: 0o600, flush: true });
  const receipt = hc(...start);
  save(join(ctx.state, `${request.operation_id}${retry ? '.' + randomUUID() : ''}.receipt`), receipt);
  const result = await receive(resultPath, 65000);
  if (expanding) check(result.ok, `扩线中断，已保留原单。核对后可用 --expand-lines ${lines} 接续；启动效果不明时不会补建。`);
  if (result.refused) throw new Error(`AgentTeam · 未变更研究授权（${result.refused}）。请核对额度、课题和控制代次。`);
  check(result.ok, '原生启动未完成，已保留原始回执。请核对原会话和注册表，勿重复启动。');
  return snapshot(ctx, { syncNames: change?.kind !== 'research-budget' });
}

function controllerCommand(ctx, request) {
  const { version, dir } = install();
  const caller = process.env.HC_TERMINAL_ID && hc('get', process.env.HC_TERMINAL_ID);
  const space = caller?.labels?.['herdr.space'] ?? `agentteam-${request.operation_id}`;
  const tab = caller?.labels?.['herdr.tab'];
  const args = seatCommand(ctx, dir, { role: 'pm' }, request.session, null, request.files.pm, request.lines);
  markInUse(dir, request.core);
  return ['run', '--bg', '--no-parent', '--no-notify', '--cwd', ctx.repo,
    '--label', `herdr.space=${space}`, ...(tab ? ['--label', `herdr.tab=${tab}`] : []), '--label', `agentteam.runtime=${version}`,
    '--label', `agentteam.lines=${request.lines}`, '--label', `agentteam.designer=${Number(request.designer)}`,
    '--label', 'agentteam.expand=1', '--label', 'agentteam.specialists=1', '--label', 'agentteam.recover=1', '--label', `agentteam.controller=${request.operation_id}`, '--', ...args];
}

export async function projectCommand(action, folder, lines, designer, budget) {
  const expand = action === '--expand-lines';
  check(expand ? Number.isInteger(lines) && lines >= 2 && lines <= 5
    : lines === undefined || action === '--connect' && Number.isInteger(lines) && lines >= 1 && lines <= 5, '请核对项目线数。');
  const ctx = projectFor(folder);
  if (action === '--archive-empty') return archiveEmpty(ctx);
  if (expand) {
    const file = join(ctx.state, 'launch.json');
    let retry;
    if (privatePath(ctx.state, true) && existsSync(file)) {
      retry = interruptedExpansion(ctx);
      check(retry, '启动仍在进行或回执不明，请先核对原请求，不重复发送。');
      check(retry.lines === lines, '有其他启动或扩线请求待核，请保留原单。');
    }
    const view = await snapshot(ctx, { resuming: !!retry });
    check(view.mode === 'live' && !view.enabled && !view.paused, '请先接入原项目并核对人工派发状态。');
    check(lines >= view.lines, '扩线不能缩编。');
    if (!retry && lines === view.lines) return view;
    const change = retry?.change ?? { kind: 'expand-lines', from: view.lines,
      sessions: Object.fromEntries(fixedSeats(lines).filter(slot => slot.line > view.lines).map(slot => [seatKey(slot), randomUUID()])) };
    return launch(ctx, view, lines, undefined, change, retry);
  }
  if (action === '--members' || action === '--sync-names') return snapshot(ctx, { directory: true, syncNames: action === '--sync-names' });
  const view = await snapshot(ctx);
  check(lines === undefined || view.lines === undefined || view.lines === lines, '已有项目编制固定，不能通过重复接入增减线数。');
  if (action === '--add-member' || action === '--research-budget') {
    check(view.mode === 'live' && !view.enabled && !view.paused, '请先接入原项目并核对人工派发状态。');
    if (action === '--add-member' && view.designer) return view;
    return launch(ctx, view, undefined, undefined, budget
      ? { kind: 'research-budget', budget, budget_revision: view.research?.revision ?? 0 }
      : { kind: 'add-designer', session: randomUUID() });
  }
  check(designer === undefined || view.mode !== 'live' || !!view.designer === designer,
    '原项目设计编制不一致。增加设计师仅用 --add-member designer，不自动减席。');
  if (action === '--doctor') return { ...view, missing: preflight() };
  if (action === '--status') return view;
  if (view.state === 'ready') {
    if (action === '--connect') install();
    return view;
  }
  if (action === '--connect' && view.state === 'uninitialized') return launch(ctx, false, lines, designer);
  if (action === '--recover' && view.mode === 'live') return launch(ctx, view);
  return { ...view, reason: view.reason ?? '原生绑定不完整，请核实原成员和会话退出证明。不会另建项目。' };
}
