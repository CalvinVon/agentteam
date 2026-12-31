import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { coreContinuationHold, requireThat, sameIdentity, validFixedRoster } from './store.mjs';
import { createReadStream, realpathSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
const exec = promisify(execFile);

// Herdr clears parent on keep-children. Only the original bound launch can prove the missing link.
function detachedLaunch(store, project, member, target) {
  const { parent, project_id } = project;
  const launch = target.labels?.['agentteam.launch'];
  if (!launch || ![parent.core_id, parent.address].every(id => /^[\w-]+$/.test(id))) return false;
  const path = resolve(store.path, '../../..', parent.core_id, `${parent.address}.json`);
  const records = JSON.parse(readFileSync(path, 'utf8'));
  const matches = records.filter(r => r.phase === 'bound' && r.address === member.address);
  const [r] = matches, controller = store.get('native', `${project_id}:${parent.address}`);
  const db = statSync(store.path), identity = r?.child_identity;
  return matches.length === 1 && sameIdentity(controller?.member, parent) && controller.pid === r.parent_pid
    && r.project_id === project_id && r.db_identity?.[0] === db.dev && r.db_identity[1] === db.ino
    && r.creator === parent.address && r.parent_session === parent.session_id && r.parent_created_ms === parent.created_ms
    && r.session_id === member.session_id && r.created_ms === member.created_ms && r.retention === 'keep'
    && r.launch === launch && r.launch_state === 'returned' && r.launch_receipt?.address === member.address
    && identity?.core_id === parent.core_id && identity.project_id === project_id && identity.parent === parent.address
    && identity.parent_created_ms === parent.created_ms && identity.address === member.address && identity.created_ms === member.created_ms;
}

export class CoreHost {
  constructor(store) { this.store = store; }
  async command(args) {
    const { stdout } = await exec('hc', args, { timeout: 75000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  }
  async inspect(member, project) {
    requireThat(project.mode !== 'offline', 'unsupported', 'offline project cannot access live host');
    const [server, target, parent] = await Promise.all([this.command(['server', 'status']), this.command(['get', member.address]), this.command(['get', project.parent.address])]);
    const expectedCwd = member.address === project.parent.address ? project.parent.cwd ?? project.repo : project.repo;
    const native = this.store?.get('native', `${project.project_id}:${member.address}`);
    const rpc = this.store?.get('rpc-binding', `${project.project_id}:${member.address}`);
    const managed = rpc?.connected && sameIdentity(rpc.member, member) && rpc.terminal?.address === member.address
      && rpc.terminal?.core_id === server.core.id && rpc.terminal?.created_ms === member.created_ms
      && rpc.relay_pid === target.foreground?.pid && rpc.session_id === member.session_id;
    const child = member.address !== project.parent.address;
    const endpoint = member.machine === 'local' && server.core.id === member.core_id && target.created_ms === member.created_ms
      && target.state === 'live' && parent.created_ms === project.parent.created_ms && target.foreground?.cwd === expectedCwd;
    const nativeValid = native?.connected && native.member.session_id === member.session_id && native.pid === target.foreground?.pid
      && native.member.core_id === member.core_id && native.member.created_ms === member.created_ms;
    const rpcValid = managed && rpc.rpc_pid > 0 && rpc.session_file;
    const independent = child && endpoint && target.die_with_parent === false && member.harness === 'omp'
      && target.address === member.address && target.status?.app === 'omp' && nativeValid && !rpc?.connected
      && sameIdentity(native.member, member) && parent.address === project.parent.address && server.core.id === project.parent.core_id;
    // A retained process still belongs to its original terminal tree. Only a verified PM restore can bridge that tree.
    const prior = independent && target.parent !== project.parent.address && project.previous_bindings?.findLast(b => b.recovery?.kind === 'same-session-parent-exit');
    const controller = prior && this.store.get('native', `${project.project_id}:${project.parent.address}`);
    const inherited = prior && sameIdentity(prior.recovery.member, project.parent) && sameIdentity(controller?.member, project.parent)
      && (parent.state === 'finished' || controller.connected && controller.pid === parent.foreground?.pid)
      && prior.recovery.retained?.some(r => sameIdentity(r.member, member) && r.pid === native.pid && r.parent === target.parent);
    const linked = !child || target.parent === project.parent.address || inherited;
    const base = endpoint && linked && parent.state === 'live';
    const valid = base && (nativeValid || rpcValid);
    const waiting = independent && parent.state === 'finished' && (linked
      || target.parent === null && validFixedRoster(project) && detachedLaunch(this.store, project, member, target));
    return { valid: !!valid, terminal_valid: !!(base && (target.status?.app === member.harness || managed)),
      ...(waiting ? { retained: { member, pid: native.pid, parent: target.parent, compatible: target.labels?.['agentteam.retain'] === '1' } } : {}),
      session_identity: nativeValid || rpcValid ? 'confirmed' : 'unknown', transport: rpcValid ? 'rpc' : nativeValid ? 'native' : null,
      space: target.labels?.['herdr.space'],
      reason: valid ? null : 'matching live native or managed RPC session binding required',
      state: target.status?.state ?? 'unknown', source: { core_id: server.core.id, version: server.version, address: target.address, created_ms: target.created_ms, turn: target.turn, native_session: (nativeValid || rpcValid) ? member.session_id : null, observed_at: Date.now() } };
  }
  async verifyCodexInputProducer(member, project, input) {
    const observed = await this.inspect(member, project);
    const binding = this.store.get('native', `${project.project_id}:${member.address}`);
    requireThat(member.harness === 'codex' && observed.valid && observed.terminal_valid && observed.transport === 'native'
      && input.native_session_id === member.session_id && Number.isSafeInteger(input.native_pid) && input.native_pid > 0
      && binding?.connected && binding.pid === input.native_pid && sameIdentity(binding.member, member), 'input_identity');
    let ancestor = process.ppid;
    for (let depth = 0; ancestor > 1 && ancestor !== input.native_pid && depth < 8; depth++) {
      let result;
      try { result = await exec('ps', ['-o', 'ppid=', '-p', String(ancestor)], { timeout: 1000 }); }
      catch { requireThat(false, 'input_identity', 'unable to observe CLI ancestry'); }
      ancestor = Number(result.stdout.trim());
    }
    requireThat(ancestor === input.native_pid, 'input_identity', 'CLI is not descended from the foreground Codex');
    // 此观察只证明进程归属，不授予逐调用控制权。
  }
  async parentRecovery(project, request) {
    const old = project.parent, address = process.env.HC_TERMINAL_ID;
    requireThat(project.mode === 'live' && old.machine === 'local' && address && address !== old.address, 'parent_recovery', 'live local replacement parent required');
    requireThat(request.native_session_id === old.session_id && request.session_file && Number.isSafeInteger(request.native_pid), 'native_identity', 'original native session and current process required');
    const [server, previous, current] = await Promise.all([this.command(['server', 'status']), this.command(['get', old.address]), this.command(['get', address])]);
    requireThat(server.core.id === old.core_id && previous.address === old.address && previous.created_ms === old.created_ms && previous.state === 'finished', 'parent_recovery', 'old parent exit must be confirmed in the same Core');
    requireThat(current.address === address && current.state === 'live' && Number.isSafeInteger(current.created_ms)
      && current.status?.app === old.harness && current.foreground?.cwd === (old.cwd ?? project.repo)
      && current.foreground?.pid === request.native_pid, 'native_identity', 'replacement foreground identity/cwd/PID mismatch');
    const args = current.foreground.argv ?? [], option = old.harness === 'omp' ? '--resume' : old.harness === 'codex' ? 'resume' : null;
    const index = option ? args.indexOf(option) : -1;
    requireThat(index >= 0 && args[index + 1] === old.session_id, 'native_identity', 'foreground must explicitly resume the original UUID');
    let ancestor = process.ppid;
    for (let depth = 0; ancestor > 1 && ancestor !== request.native_pid && depth < 8; depth++) {
      const { stdout } = await exec('ps', ['-o', 'ppid=', '-p', String(ancestor)], { timeout: 1000 });
      ancestor = Number(stdout.trim());
    }
    requireThat(ancestor === request.native_pid, 'native_identity', 'recovery caller is not descended from the resumed parent');
    const session_file = realpathSync(request.session_file);
    let opened;
    try { opened = await exec('lsof', ['-a', '-p', String(request.native_pid), '-Fn', '--', session_file], { timeout: 2000 }); }
    catch { requireThat(false, 'native_identity', 'resumed parent does not hold the supplied native session file'); }
    requireThat(opened.stdout.split('\n').includes(`n${session_file}`), 'native_identity', 'native session file is not open in the resumed parent');
    const stream = createReadStream(session_file, { encoding: 'utf8' }), lines = createInterface({ input: stream, crlfDelay: Infinity });
    let header, scanned = 0;
    try {
      for await (const line of lines) {
        if (++scanned > 200) break;
        const record = JSON.parse(line);
        if (old.harness === 'omp' && record?.type === 'session') { header = record; break; }
        if (old.harness === 'codex' && record?.type === 'session_meta') { header = record; break; }
      }
    } catch { header = null; }
    finally { stream.destroy(); }
    // Native logs prefix the session header with metadata such as title; only that header proves the UUID.
    requireThat(old.harness === 'omp' ? header?.id === old.session_id : header?.payload?.id === old.session_id,
      'native_identity', 'native session header does not match the original UUID');
    const member = { ...old, address, created_ms: current.created_ms };
    const retained = [];
    if (request.retain?.length) requireThat(validFixedRoster(project) && !project.enabled && !project.paused, 'parent_recovery');
    for (const id of request.retain ?? []) {
      const child = project.members.find(m => m.address === id);
      const proof = child && (await this.inspect(child, project)).retained;
      requireThat(proof?.compatible && !project.member_holds?.some(h => sameIdentity(h.member, child)), 'parent_recovery');
      retained.push(proof);
    }
    return { kind: 'same-session-parent-exit', previous: old, member, native_pid: request.native_pid, session_file, old_state: previous.state, retained };
  }
  async memberReplacement(project, request) {
    requireThat(project?.mode === 'live' && sameIdentity(request.actor, project.parent)
      && request.replacements?.length === 1 && Number.isSafeInteger(request.member_pid) && request.member_pid > 0
      && typeof request.member_session_file === 'string' && request.member_session_file.length > 0,
      'member_recovery', 'Current parent, one local replacement and actual member PID/session file required');
    const link = request.replacements[0], old = project.members.find(m => m.address === link.from);
    const member = request.members?.find(m => m.address === link.to);
    requireThat(old && member && old.address !== project.parent.address && old.harness === 'omp'
      && old.machine === 'local' && member.address !== old.address
      && JSON.stringify(member) === JSON.stringify({ ...old, address: member.address, created_ms: member.created_ms }),
      'member_recovery', 'Only a non-parent OMP member in the same native session may move locally');
    if (project.member_holds?.some(row => sameIdentity(row.member, old))) {
      const parent = await this.inspect(project.parent, project);
      requireThat(parent.valid && parent.transport === 'native', 'native_identity', 'Member calibration requires the current native parent binding');
    }
    const [server, previous, current] = await Promise.all([this.command(['server', 'status']),
      this.command(['get', old.address]), this.command(['get', member.address])]);
    requireThat(server.core.id === old.core_id && previous.address === old.address
      && previous.created_ms === old.created_ms && previous.state === 'finished', 'member_recovery', 'Old endpoint must be finished in the same Core');
    requireThat(current.address === member.address && current.created_ms === member.created_ms && current.state === 'live'
      && current.parent === project.parent.address && current.status?.app === old.harness
      && current.foreground?.cwd === project.repo && current.foreground.pid === request.member_pid,
      'native_identity', 'Replacement member foreground/parent/cwd/creation identity mismatch');
    const args = current.foreground.argv ?? [], index = args.indexOf('--resume');
    requireThat(index >= 0 && args[index + 1] === old.session_id, 'native_identity', 'Replacement must explicitly resume the original UUID');
    const session_file = realpathSync(request.member_session_file);
    let opened;
    try { opened = await exec('lsof', ['-a', '-p', String(request.member_pid), '-Fn', '--', session_file], { timeout: 2000 }); }
    catch { requireThat(false, 'native_identity', 'Replacement process does not hold the original session file'); }
    requireThat(opened.stdout.split('\n').includes(`n${session_file}`), 'native_identity', 'Session file is not open in replacement process');
    const stream = createReadStream(session_file, { encoding: 'utf8' }), lines = createInterface({ input: stream, crlfDelay: Infinity });
    let header, scanned = 0;
    try {
      for await (const line of lines) { if (++scanned > 200) break; const record = JSON.parse(line);
        if (record?.type === 'session') { header = record; break; } }
    } catch { header = null; }
    finally { stream.destroy(); }
    requireThat(header?.id === old.session_id, 'native_identity', 'Replacement session header differs from original UUID');
    return { kind: 'same-session-member-exit', previous: old, member, old_state: previous.state,
      native_pid: request.member_pid, session_file, source: request.source };
  }
  canSendDone(member, project, observed) {
    const fact = project.capabilities?.[member.harness]?.facts?.done_send;
    return member.harness === 'omp' && fact?.status === 'confirmed' && typeof fact.core_version === 'string'
      && fact.core_version.length > 0 && fact.core_version === observed?.source?.version;
  }
  async send(delivery, message, observed) {
    requireThat(observed?.transport !== 'rpc', 'pre_send_hold', 'Managed RPC requires its exclusive pipe owner; never fall back to Core text');
    if (delivery.action === 'continue') throw Object.assign(new Error(coreContinuationHold), { code: 'pre_send_hold' });
    requireThat(delivery.recipient.machine === 'local', 'unsupported', 'remote dispatch');
    if (delivery.action === 'parent_result') {
      const project = this.store.get('project', delivery.project_id), task = this.store.get('task', delivery.task_id);
      const current = this.store.get('delivery', delivery.delivery_id);
      requireThat(project?.enabled && !project.paused && current?.state === 'dispatching'
        && this.store.resultNoticeCurrent(current, task, project), 'pre_send_hold', 'result notice no longer current');
    }
    if (delivery.action === 'coordinate_work') {
      const project = this.store.get('project', delivery.project_id), task = this.store.get('task', delivery.task_id);
      const current = this.store.get('delivery', delivery.delivery_id);
      requireThat(project?.enabled && !project.paused && current?.state === 'dispatching' && current.revision === task.revision
        && !this.store.rpcBinding(project, current.recipient) && this.store.coordinateWorkCurrent(current, task, project),
      'pre_send_hold', 'coordinate_work no longer current or managed RPC unsupported');
    }
    if (observed?.state !== 'done') return this.command(['send', '--if', 'idle', delivery.recipient.address, message]);
    try {
      const before = this.store.get('project', delivery.project_id);
      const fresh = await this.inspect(delivery.recipient, before);
      const project = this.store.get('project', delivery.project_id), task = this.store.get('task', delivery.task_id);
      const current = this.store.get('delivery', delivery.delivery_id);
      requireThat(fresh.valid && fresh.state === 'done' && this.canSendDone(delivery.recipient, project, fresh), 'done_send', 'done identity/state or matching Core send evidence changed');
      requireThat(project.enabled && !project.paused && project.control_epoch === delivery.control_epoch && task?.revision === delivery.revision
        && current?.state === 'dispatching' && sameIdentity(current.recipient, delivery.recipient)
        && project.members.some(member => sameIdentity(member, delivery.recipient)), 'stale_delivery', 'controls or delivery changed before done send');
    } catch (error) { throw Object.assign(new Error(error.message), { code: 'pre_send_hold' }); }
    // Core has no atomic done guard; default send still refuses blocked input. Claims fence late control changes.
    return this.command(['send', delivery.recipient.address, message]);
  }
  executionGate(member, project) {
    const binding = this.store?.get('native', `${project.project_id}:${member.address}`), capability = project.capabilities?.[member.harness];
    if (!binding?.connected || !sameIdentity(binding.member, member) || !hostSupport(project, member).automatic) return false;
    if (this.store.pendingInputs?.(project.project_id).snapshot.events.length) return false;
    if (!capability?.verified_tools) return binding.full_gate === true;
    return member.harness === 'omp' && binding.adapter_hash === capability.adapter_hash && Array.isArray(binding.restricted_tools)
      && binding.restricted_tools.length === capability.verified_tools.length && capability.verified_tools.every(tool => binding.restricted_tools.includes(tool));
  }
}

export function checkExecution(store, project_id, actor, tool) {
  const project = store.get('project', project_id);
  requireThat(project && !project.paused, 'paused');
  store.member(project, actor);
  requireThat(!project.member_holds?.some(row => sameIdentity(row.member, actor)), 'topology_mismatch');
  const live = store.liveBinding(project, actor);
  if (project.mode === 'live') requireThat(live, 'native_identity');
  const binding = live?.binding;
  requireThat(!binding?.restricted_tools || binding.restricted_tools.includes(tool), 'tool_scope', 'tool requires manual handling outside the restricted session');
  const task = store.all('task').find(t => t.project_id === project_id && t.runs.some(r => r.run_id === t.current_run_id && r.state === 'running' && sameIdentity(r.member, actor)));
  requireThat(task && !['cancelled', 'done'].includes(task.state), 'active_run', 'claim a current task before business tools');
  requireThat(!task.delegation, 'swarm_scope', 'Offline delegates submit scoped proposals through deliver only');
  const run = task.runs.find(r => r.run_id === task.current_run_id);
  if (task.state === 'waiting') requireThat(run.purpose === 'dependency' && binding?.restricted_tools?.includes(tool)
    && task.dependencies.some(d => d.delivery_id === run.delivery_id && d.provider === actor.address && d.state === 'waiting' && d.version === run.dependency_version), 'active_run');
  if (project.mode === 'live' && run.purpose !== 'coordination') requireThat(store.executionMaterial(task, project, actor) === run.material, 'stale_execution');
  requireThat(run.control_epoch === project.control_epoch && run.constraint_version === task.constraint_version, 'stale_execution', 'controls or constraints changed after claim');
  if (tool === 'task_check') requireThat(!project.enabled && actor.role === 'tester' && run.purpose === 'review'
    && task.contract?.body?.capabilities?.some(c => c.name === 'python-test' && c.version === '1'), 'test_scope');
  if (tool === 'task_shell') requireThat(actor.role === 'developer' && !project.enabled && run.purpose === 'work', 'tool_scope');
  if (tool === 'task_design') requireThat(actor.role === 'designer' && task.design && task.owner === actor.address
    && !project.enabled && run.purpose === 'work', 'design_scope');
  const action = tool === 'task_file_read' || tool === 'task_check' ? 'read' : tool === 'task_file_write' ? 'write'
    : tool === 'task_shell' ? 'bash' : tool;
  requireThat(!task.constraints.some(c => c.active && c.denied_actions?.some(denied => [tool, action, run.purpose === 'review' ? 'review' : 'work'].includes(denied))), 'restricted', tool);
  requireThat(run.last_operation?.outcome !== 'unknown', 'operation_unknown');
  const delivery = run.delivery_id && store.get('delivery', run.delivery_id);
  if (delivery?.action === 'continue' || run.continuation_id) {
    const reason = store.continuationHold(project, task);
    requireThat(!reason, 'continuation_hold', `${reason}; parent ${project.parent.address} must verify before manual continuation`);
    const delivery = run.delivery_id && store.get('delivery', run.delivery_id);
    const ticket = store.ticket(project, run.continuation_id);
    const bound = ticket?.kind === 'rpc' ? store.rpcTicket(project, delivery) : store.boundTicket(project, delivery);
    requireThat(ticket?.state === 'claimed' && ticket.run_id === run.run_id && ticket.task_id === task.task_id
      && ticket.delivery_id === run.delivery_id && ticket.revision === run.baseline && bound,
      'continuation_ticket', `parent ${project.parent.address} must verify the missing or stale host binding before manual continuation`);
  }
  const admission = { allowed: true, task_id: task.task_id, revision: task.revision, control_epoch: project.control_epoch, run_id: run.run_id, tool };
  if (tool === 'task_check' && task.review_read_delivery_id) {
    requireThat(run.pull && delivery?.state === 'claimed' && delivery.run_id === run.run_id
      && delivery.input_approval_ref === run.input_approval_ref, 'stale_delivery');
    admission.review_read_paths = store.reviewReadPaths(project, task, delivery, actor);
  }
  return admission;
}

export function deliveryMessage(d) {
  if (d.action === 'parent_result') {
    const { task_id, revision, control_epoch, delivery_id, version, event_id } = d;
    return `状态：独立评审通过，任务已关闭。\n证据：${JSON.stringify({ task_id, revision, control_epoch, delivery_id, version, review_event_id: event_id })}\n动作：parent 本人用 task_runtime show 核对同版独立评审，再用 result-confirm 登记消费。`;
  }
  return `状态：task=${d.task_id} revision=${d.revision} epoch=${d.control_epoch} delivery=${d.delivery_id}\n证据：version=${d.version ?? 'none'}；任务私有CLI可读取材料\n动作：${d.action}；先以同revision/epoch及delivery_id执行claim；不需要聊天回执。`;
}

export function hostSupport(project, member) {
  const capability = project.capabilities?.[member.harness];
  const required = ['natural_end', 'user_stop', 'background_stop', 'instruction_stream', 'before_tool', 'session_identity', ...(capability?.verified_tools ? ['excluded_tools', ...capability.verified_tools.map(name => `tool:${name}`)] : [])];
  const missing = required.filter(key => capability?.facts?.[key]?.status !== 'confirmed');
  return { harness: member.harness, version: capability?.version ?? null, automatic: project.mode === 'offline' && missing.length === 0,
    ...(project.mode !== 'offline' ? { automatic_hold: coreContinuationHold } : {}),
    missing, evidence: capability?.source ?? null, reconciliation_owner: project.parent.address };
}

export function resumeCommand(project, task, member) {
  requireThat(!project.paused && task.state !== 'cancelled', 'paused', 'native restore is forbidden');
  requireThat(member.session_id && member.session_id !== '--last', 'identity', 'explicit session required');
  const support = project.capabilities?.[member.harness];
  requireThat(support?.facts?.resume?.status === 'confirmed', 'unsupported', 'native resume has no matching probe');
  if (member.harness === 'omp') return ['omp', '--resume', member.session_id];
  if (member.harness === 'codex') return ['codex', '--no-daemon', 'resume', member.session_id];
  requireThat(false, 'unsupported', member.harness);
}
