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
const { fixedSeats, seatKey, TaskStore } = await import(join(root, 'task-runtime/store.mjs'));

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
  return run('node', [join(dir, 'task-runtime/cli.mjs'), command, '--db', db], {
    input: JSON.stringify({ project_id, operation_id: randomUUID(), ...fields }),
  });
}

function registry(args, beforeBinding = false) {
  const env = { ...process.env };
  if (beforeBinding) delete env.HERDR_TASK_DB;
  return run('python3', [join(dir, 'scripts/team_registry.py'), ...args], { env });
}

async function seat(session_id, role, terminal, pid, parent, request) {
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
  const ticket = registry(['prepare', '--role', key, '--harness', 'omp', '--retention', 'keep',
    ...(partial && old ? ['--resume', old.address] : [])], !partial);
  check(ticket.action === 'create', '已有成员或待核回执，保留原单。');
  const result = registry(['launch', '--launch', ticket.launch, '--role', key, '--cwd', repo, '--', ...args], !partial);
  check(result.action === 'launched' && result.launch === ticket.launch, '启动回执不匹配。');
  return { ...result, session, slot, key, old };
}

async function provision(parent, request, sessionFile) {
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
    project = runtime('restore-parent', { native_session_id: parent.session_id, native_pid: process.pid, session_file: sessionFile,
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
  const children = slots.filter(slot => request.change ? slot.role === 'designer' : !partial || request.files[seatKey(slot)])
    .map(slot => startMember(slot, project?.members.find(m => seatKey(m) === seatKey(slot)), request.files[seatKey(slot)], partial, request.change?.session));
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
  check(children.length && new Set((project?.members ?? [parent, ...members]).map(m => m.session_id)).size === slots.length + 1, '成员会话重复。');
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
  for (const child of children) for (const suffix of ['start', 'admitted', 'bound']) unlinkSync(join(state, `${child.session}.${suffix}`));
  unlinkSync(launch);
  save(join(state, `${request.operation_id}.result`), { ok: true });
}

export default function nativeTeam(pi) {
  check(address && ['pm', 'developer', 'tester', 'designer'].includes(role) && process.env.HERDR_TASK_PROJECT === project_id
    && process.cwd() === repo && realpathSync(state) === state, '不在指定项目内。');
  const request = JSON.parse(readFileSync(launch, 'utf8'));
  check(fixedSeats(request.lines, request.designer).some(s => s.role === role && s.line === line), '席位不在本次编制内。');
  check(/^[a-f0-9-]{36}$/.test(request.operation_id) && request.repo === repo && !!request.revision === existsSync(db), '项目启动阶段不匹配。');
  process.env.HERDR_TASK_DB = db;
  let admitted = false, session, children;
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
        save(join(state, `${session}.start`), { address, session, key: seatKey({role, line}), pid: process.pid, file });
        check(await receive(join(state, `${session}.admitted`)) === address, '未收到本人登记回执。');
      }
      admitted = true;
    } catch (error) {
      if (role === 'pm') save(join(state, `${request.operation_id}.result`), { ok: false });
      throw error;
    }
  });
  if (role === 'pm') for (const name of ['agentteam-recover', 'agentteam-admin']) pi.registerCommand(name, {
    description: name === 'agentteam-admin' ? '执行用户入口登记的一次专业席位或额度授权' : '按原会话接续已退出的成员',
    async handler(id, host) {
      const next = JSON.parse(readFileSync(launch, 'utf8'));
      check(admitted && host.isIdle() && host.sessionManager.getSessionId() === session && next.partial
        && (name === 'agentteam-admin') === !!next.change
        && next.repo === repo && next.core === request.core && next.operation_id === id && /^[a-f0-9-]{36}$/.test(id), '接续请求与本机主控不符。');
      try {
        const parent = await seat(session, role, address, process.pid, null, request);
        await finish(next, await provision(parent, next));
      } catch (error) {
        if (next.change?.kind === 'research-budget' && ['research_budget','research_busy','research_scope','research_revision'].includes(error.code)) {
          unlinkSync(launch);
          return save(join(state, `${id}.result`), { refused: error.code });
        }
        save(join(state, `${id}.result`), { ok: false });
        throw error;
      }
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
