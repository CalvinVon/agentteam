// Loaded explicitly by the packaged launcher, with no initial user prompt.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { check, root } from './install.mjs';
import { hc, projectFor, receive, save, seatCommand } from './project.mjs';
const { default: registerRuntime } = await import(join(root, 'task-runtime/omp-extension.mjs'));
const { fixedSeats, seatKey, sameIdentity, TaskStore } = await import(join(root, 'task-runtime/store.mjs'));
const { CoreHost } = await import(join(root, 'task-runtime/hosts.mjs'));

const dir = dirname(fileURLToPath(import.meta.url));
const ctx = projectFor(process.cwd());
const { repo, project_id, db, state } = ctx;
const address = process.env.HC_TERMINAL_ID, role = process.env.AGENTTEAM_SEAT;
const line = process.env.AGENTTEAM_LINE ? Number(process.env.AGENTTEAM_LINE) : undefined;
const launch = join(state, 'launch.json');

function run(cmd, args, options) {
  const output = execFileSync(cmd, args, { encoding: 'utf8', timeout: 20000, ...options });
  return output.trim() ? JSON.parse(output) : null;
}

function runtime(command, fields) {
  return run('node', [join(root, 'task-runtime/cli.mjs'), command, '--db', db], {
    input: JSON.stringify({ project_id, operation_id: randomUUID(), ...fields }),
  });
}

function registry(args, beforeBinding = false) {
  const env = { ...process.env };
  if (beforeBinding) delete env.HERDR_TASK_DB;
  return run('python3', [join(root, 'scripts/team_registry.py'), ...args], { env });
}

async function seat(session_id, role, terminal, pid, parent, request, launchId) {
  const core_id = hc('server', 'status').core.id;
  let current = hc('get', terminal);
  const pending = () => current.state === 'live' && (!current.foreground || !current.status?.app)
    && (!current.foreground || current.foreground.pid === pid) && (!current.status?.app || current.status.app === 'omp');
  if (pending()) {
    const created = current.created_ms;
    const feed = spawn('hc', ['events', '--terminal', terminal, '--json'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    try {
      // Recheck on the subscription acknowledgement too, in case readiness raced the subscription.
      for await (const _ of createInterface({ input: feed.stdout })) {
        current = hc('get', terminal);
        check(current.created_ms === created, '启动期间终端实例已更换。');
        if (!pending()) break;
      }
    } finally { feed.kill(); }
  }
  check(current.state === 'live' && current.address === terminal && current.status?.app === 'omp'
    && current.foreground?.pid === pid && current.foreground.cwd === repo && (current.parent ?? null) === parent
    && request.repo === repo && core_id === request.core, '前台进程、仓库或父级不一致。');
  if (launchId) check(current.labels?.['agentteam.launch'] === launchId, '子成员与原启动凭据不一致。');
  const args = current.foreground.argv, index = args.indexOf(request.revision && !request.change ? '--resume' : '--session-id');
  check(index >= 0 && session_id && args[index + 1] === session_id, '原生会话与启动记录不一致。');
  if (role === 'pm') check(request.session === session_id && current.labels['agentteam.controller'] === request.operation_id
    && current.labels['agentteam.runtime'] === basename(dir) && current.labels['agentteam.lines'] === String(request.lines)
    && current.labels['agentteam.designer'] === String(Number(request.designer)), '主控启动记录不一致。');
  return { core_id, machine: 'local', address: terminal, created_ms: current.created_ms, harness: 'omp', session_id, role };
}

function startMember(slot, old, file, partial, newSession) {
  const session = old?.session_id ?? newSession ?? randomUUID(), key = seatKey(slot);
  const args = seatCommand(ctx, dir, slot, session, address, file);
  const expanding = newSession && slot.line;
  const ticket = registry(['prepare', '--role', key, '--harness', 'omp', '--retention', 'keep',
    ...(expanding ? ['--expansion', session] : []), ...(partial && old ? ['--resume', old.address] : [])], !partial);
  if (expanding && ticket.action === 'launched') return { ...ticket, session, slot, key };
  check(ticket.action === 'create', '已有成员或待核回执，保留原单。');
  const result = registry(['launch', '--launch', ticket.launch, '--role', key, '--cwd', repo, '--', ...args], !partial);
  check(result.action === 'launched' && result.launch === ticket.launch, '启动回执不匹配。');
  return { ...result, session, slot, key, old };
}

async function expandLines(parent, request) {
  const { change, lines, partial, operation_id } = request;
  const slots = fixedSeats(lines).filter(slot => slot.line > change.from);
  const sessions = slots.map(slot => change.sessions[seatKey(slot)]);
  check(partial?.pid === process.pid && sameIdentity(parent, partial.parent) && request.session === parent.session_id
    && Number.isInteger(change.from) && change.from >= 1 && slots.length && sessions.every(s => /^[a-f0-9-]{36}$/.test(s))
    && new Set(sessions).size === slots.length, '扩线席位或主控授权不匹配。');
  const store = TaskStore.openExisting(db), host = new CoreHost(store);
  try {
    const project = store.get('project', project_id);
    const committed = project.lines === lines && project.revision === request.revision + 1;
    check(project.repo === repo && sameIdentity(project.parent, parent) && project.control_epoch === request.epoch
      && !project.enabled && !project.paused && !!project.designer === request.designer
      && (committed || project.revision === request.revision && (project.lines ?? 1) === change.from)
      && partial.members.length === project.members.length - (committed ? slots.length : 0)
      && partial.members.every(old => project.members.some(m => sameIdentity(old, m) && m.role === old.role && (m.line ?? 1) === (old.line ?? 1))),
      '扩线期间原项目、成员或控制权已变化。');
    store.approvalBinding(project, parent, { native_pid: process.pid, native_session_id: parent.session_id });
    const verifyOriginals = () => Promise.all(partial.members.map(async member => {
      const observed = await host.inspect(member, project);
      check(observed.valid && observed.terminal_valid && observed.transport === 'native' && observed.source.address === member.address,
        '原成员在线身份已变化。');
    }));
    if (!committed) store.checkExpansion(project, lines);
    await verifyOriginals();
    // After commit, only complete the original admissions. Never reserve another terminal.
    const saved = committed && store.db.prepare('SELECT result FROM operations WHERE id=?').get(operation_id);
    const launches = saved && JSON.parse(saved.result).launches;
    const children = slots.map((slot, index) => {
      const session = sessions[index];
      if (!committed) return startMember(slot, null, null, partial, session);
      const key = seatKey(slot), member = project.members.find(m => seatKey(m) === key);
      check(launches?.[index] && member?.session_id === session, '原扩线登记凭据不完整。');
      return { key, slot, session, launch: launches[index], address: member.address, created_ms: member.created_ms };
    });
    const starts = await Promise.all(children.map(child => receive(join(state, `${child.session}.start`))));
    const additions = [];
    for (const [index, child] of children.entries()) {
      const hello = starts[index];
      check(hello.key === child.key && hello.session === child.session && hello.address === child.address,
        '扩线成员启动回执不匹配。');
      const member = await seat(child.session, child.slot.role, child.address, hello.pid, parent.address, request, child.launch);
      member.line = child.slot.line;
      check(member.created_ms === child.created_ms, '扩线成员实例已更换。');
      additions.push({ member, launch: child.launch });
    }
    await verifyOriginals();
    store.execute('expand-lines', { project_id, actor: parent, control_epoch: request.epoch, expected_revision: request.revision,
      operation_id, source: 'herdr:verified-expansion', lines, additions, native_pid: process.pid, native_session_id: parent.session_id });
    for (const child of children) save(join(state, `${child.session}.admitted`), child.address);
    return children;
  } finally { store.close(); }
}

async function provision(parent, request, sessionFile) {
  if (request.change?.kind === 'expand-lines') return expandLines(parent, request);
  const receipt = await receive(join(state, `${request.operation_id}.receipt`));
  const { partial } = request;
  if (!partial) check(receipt.address === address && (receipt.created_ms == null || receipt.created_ms === parent.created_ms)
    && !receipt.parent && registry(['list'], true).length === 0, '主控回执冲突，请核对原单。');
  let project;
  if (partial) {
    const current = runtime('show', { native_session_id: parent.session_id, native_pid: process.pid });
    check(current.revision === request.revision && current.control_epoch === request.epoch && !current.enabled && !current.paused
      && partial.pid === process.pid && partial.parent.address === address && request.session === parent.session_id
      && request.lines === (current.lines ?? 1) && partial.members.length === current.members.length
      && current.members.every(m => partial.members.some(old => seatKey(old) === seatKey(m) && old.address === m.address)),
      '原主控或成员已变更。');
    project = { ...current, members: partial.members, parent: partial.parent };
  } else if (request.revision) {
    check(sessionFile === request.files.pm, '原生主控文件不匹配。');
    project = runtime('restore-parent', { native_session_id: parent.session_id, native_pid: process.pid, session_file: sessionFile, retain: request.retain,
      operation_id: request.operation_id, expected_revision: request.revision, control_epoch: request.epoch, source: 'herdr:verified-omp-resume' });
  } else check(!existsSync(db), '项目库已存在，拒绝覆盖。');
  if (request.change) {
    check(partial && project && !request.files.pm, '仅原主控可处理成员或额度授权。');
    if (request.change.kind === 'research-budget') {
      const store = TaskStore.openExisting(db);
      try {
        store.execute('research-budget', { project_id, actor: parent, control_epoch: request.epoch, expected_revision: request.revision,
          operation_id: request.operation_id, source: 'herdr:user-budget', budget: request.change.budget, budget_revision: request.change.budget_revision,
          native_pid: process.pid, native_session_id: parent.session_id });
      } finally { store.close(); }
      return [];
    }
    check(request.change.kind === 'add-designer' && !project.designer && request.designer && request.change.session,
      '项目已含设计师或缺少增席授权。');
  }
  const slots = fixedSeats(request.lines, request.designer).slice(1);
  if (project) check((project.lines ?? 1) === request.lines && slots.every(slot => request.change && slot.role === 'designer'
    || project.members.some(m => seatKey(m) === seatKey(slot))), '恢复编制与原项目不一致。');
  const children = slots.filter(slot => request.change ? slot.role === 'designer' : !project || request.files[seatKey(slot)])
    .map(slot => {
      const old = project?.members.find(m => seatKey(m) === seatKey(slot));
      // Retained seats have no launch ticket in the new controller's registry.
      const inherited = partial && old && request.inherited?.includes(old.address);
      return startMember(slot, old, request.files[seatKey(slot)], partial && !inherited, request.change?.session);
    });
  const members = [];
  for (const child of children) {
    const hello = await receive(join(state, `${child.session}.start`));
    const member = await seat(hello.session, child.slot.role, child.address, hello.pid, parent.address, request);
    if (child.slot.line) member.line = child.slot.line;
    check(hello.key === child.key && hello.session === child.session && hello.address === member.address && member.created_ms === child.created_ms,
      '子成员与原生启动回执不匹配。');
    if (request.change) {
      const store = TaskStore.openExisting(db);
      try {
        store.execute('add-designer', { project_id, actor: parent, control_epoch: request.epoch, expected_revision: request.revision,
          operation_id: request.operation_id, source: 'herdr:verified-designer', member, launch: child.launch,
          session_id: request.change.session, native_pid: process.pid, native_session_id: parent.session_id });
        project = store.get('project', project_id);
      } finally { store.close(); }
    } else if (project) {
      check(hello.file === request.files[child.key], '原生成员文件不匹配。');
      const next = { ...child.old, address: member.address, created_ms: member.created_ms };
      project = runtime('rebind', { scope: 'member', native_session_id: parent.session_id, native_pid: process.pid,
        member_pid: hello.pid, member_session_file: hello.file, parent: project.parent, expected_revision: project.revision,
        control_epoch: project.control_epoch, source: 'herdr:verified-omp-resume', replacements: [{ from: child.old.address, to: next.address }],
        members: project.members.map(m => m.address === child.old.address ? next : m) });
    }
    members.push(member);
  }
  check((children.length || request.retain?.length) && new Set((project?.members ?? [parent, ...members]).map(m => m.session_id)).size === slots.length + 1, '成员会话重复。');
  if (!project) runtime('init', { actor: parent, parent, repo, team_id: project_id, lines: request.lines, designer: request.designer, members: [parent, ...members],
    mode: 'live', operation_id: request.operation_id, source: 'herdr:verified-omp-team', expected_revision: 0, control_epoch: 0 });
  for (const child of children) save(join(state, `${child.session}.admitted`), child.address);
  return children;
}

async function finish(request, children) {
  for (const child of children) {
    check(await receive(join(state, `${child.session}.bound`)) === child.address, '成员未登记。');
    registry(['upsert', child.address, '--role', child.key, '--launch', child.launch]);
  }
  unlinkSync(launch);
  save(join(state, `${request.operation_id}.result`), { ok: true });
  for (const child of children) for (const suffix of ['start', 'admitted', 'bound']) unlinkSync(join(state, `${child.session}.${suffix}`));
}

export default function nativeTeam(pi) {
  check(address && ['pm', 'developer', 'tester', 'designer'].includes(role) && process.env.HERDR_TASK_PROJECT === project_id
    && process.cwd() === repo && realpathSync(state) === state, '不在指定项目内。');
  const request = JSON.parse(readFileSync(launch, 'utf8'));
  check(fixedSeats(request.lines, request.designer).some(s => s.role === role && s.line === line), '席位不在本次编制内。');
  check(/^[a-f0-9-]{36}$/.test(request.operation_id) && request.repo === repo && !!request.revision === existsSync(db), '项目启动阶段不匹配。');
  process.env.HERDR_TASK_DB = db;
  let admitted = false, administering = false, session, children;
  // Guard every lifecycle hook. A failed bootstrap must not let the normal CLI create an empty database.
  pi.on('session_start', async (_event, host) => {
    await pi.setActiveTools([]);
    const current = host.sessionManager.getSessionId();
    check(!session || current === session, '原生会话已切换。');
    if (admitted) return;
    session = current;
    try {
      const member = await seat(session, role, address, process.pid, role === 'pm' ? null : process.env.AGENTTEAM_PARENT, request);
      // OMP normally defers creating an empty session until the first turn.
      const manager = host.sessionManager;
      if (!request.revision || request.change) await manager.ensureOnDisk();
      const file = manager.getSessionFile();
      check(file && manager.isSessionConfirmedOnDisk() && manager.getSessionId() === session && realpathSync(file) === file,
        'OMP 未保存当前原生会话，已停止登记。');
      if (role === 'pm') children = await provision(member, request, file);
      else {
        // A verified expansion child remains tool-less while its original controller reconciles the other ticket.
        const expanding = request.change?.kind === 'expand-lines';
        if (expanding) check(request.change.sessions[seatKey({role, line})] === session, '扩线会话不匹配。');
        save(join(state, `${session}.start`), { address, session, key: seatKey({role, line}), pid: process.pid, file });
        check(await receive(join(state, `${session}.admitted`), expanding ? 0 : undefined) === address, '未收到本人登记回执。');
      }
      admitted = true;
    } catch (error) {
      if (role === 'pm') save(join(state, `${request.operation_id}.result`), { ok: false });
      throw error;
    }
  });
  if (role === 'pm') for (const name of ['agentteam-recover', 'agentteam-admin']) pi.registerCommand(name, {
    description: name === 'agentteam-admin' ? '执行用户入口登记的扩线、专业席位或额度授权' : '按原会话接续已退出的成员',
    async handler(id, host) {
      const next = JSON.parse(readFileSync(launch, 'utf8'));
      check(admitted && !administering && host.isIdle() && host.sessionManager.getSessionId() === session && next.partial
        && (name === 'agentteam-admin') === !!next.change
        && next.repo === repo && next.core === request.core && next.operation_id === id && /^[a-f0-9-]{36}$/.test(id), '接续请求与本机主控不符。');
      try {
        administering = true;
        const parent = await seat(session, role, address, process.pid, null, request);
        await finish(next, await provision(parent, next));
      } catch (error) {
        if (next.change?.kind === 'research-budget' && ['research_budget','research_busy','research_scope','research_revision'].includes(error.code)) {
          unlinkSync(launch);
          return save(join(state, `${id}.result`), { refused: error.code });
        }
        save(join(state, `${id}.result`), { ok: false });
        throw error;
      } finally { administering = false; }
    },
  });
  const guarded = Object.create(pi);
  Object.defineProperty(guarded, 'on', { value: (event, handler) => pi.on(event, (value, host) => {
    if (admitted && session === host.sessionManager.getSessionId()) return handler(value, host);
    if (event === 'tool_call') return { block: true, reason: 'AgentTeam 尚未完成本人的身份核验。' };
  }) });
  registerRuntime(guarded);
  pi.on('session_start', async (_event, host) => {
    if (!admitted || session !== host.sessionManager.getSessionId() || !existsSync(launch)) return;
    const project = runtime('show', { native_session_id: session, native_pid: process.pid });
    check(project.mode === 'live' && project.members.some(m => m.address === address && m.role === role && m.line === line), '登记身份不匹配。');
    if (role !== 'pm') return save(join(state, `${session}.bound`), address);
    await finish(request, children);
  });
}
