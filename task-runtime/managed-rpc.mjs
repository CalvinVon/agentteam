import { spawn } from 'node:child_process';
import { CoreHost } from './hosts.mjs';
import { RpcReceiptHost, rpcToolsMatch } from './rpc-receipts.mjs';
import { readTask } from './task-read.mjs';
import { digest, qualifiedRpc, requireThat, sameIdentity } from './store.mjs';
import { connect } from 'node:net';
import { writeFileSync, renameSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function relayRequest(binding, request) {
  requireThat(binding?.endpoint?.path && binding.endpoint.token, 'pre_send_hold', 'RPC relay endpoint required');
  return new Promise((resolve, reject) => {
    const socket = connect(binding.endpoint.path);
    let body = '', finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true; clearTimeout(timer); socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('RPC relay outcome unknown; never resend')), 40000);
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(JSON.stringify({ ...request, token: binding.endpoint.token }) + '\n'));
    socket.on('data', chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > 262144) return finish(new Error('RPC relay response too large'));
      const newline = body.indexOf('\n');
      if (newline < 0) return;
      try {
        const response = JSON.parse(body.slice(0, newline));
        if (response.error) finish(Object.assign(new Error(response.error.message), { code: response.error.code }));
        else finish(null, response.result);
      } catch (error) { finish(error); }
    });
    socket.once('error', error => finish(error));
    socket.once('end', () => finish(new Error('RPC relay disconnected without an outcome; never resend')));
  });
}

// Pipe owners admit exact outbox IDs; only the original dispatcher schedules deliveries.
export class ManagedRpcHost extends CoreHost {
  constructor(store, receipts = new Map()) { super(store); this.receipts = receipts; }
  executionGate(member, project) {
    const rpc = this.receipts.get(member.address), binding = this.store.rpcBinding(project, member);
    const restricted = qualifiedRpc(project, binding);
    return !!((binding?.no_tools || restricted) && (rpc ? (restricted ? rpc.managedTool === binding.restricted_tools[0] : rpc.noTools)
      && !rpc.closed && binding.rpc_pid === rpc.child.pid : binding.endpoint?.path)
      && !this.store.pendingInputs(project.project_id).snapshot.events.length);
  }
  async inspect(member, project) {
    const observed = await super.inspect(member, project);
    if (observed.transport !== 'rpc' || !observed.valid) return observed;
    const rpc = this.receipts.get(member.address), binding = this.store.rpcBinding(project, member);
    if (!this.executionGate(member, project)) return { ...observed, valid: false, reason: 'Exclusive no-tools RPC pipe owner required' };
    if (['blocked', 'error'].includes(observed.state)) return observed;
    if (rpc?.active) return { ...observed, state: 'working' };
    const frame = rpc ? await rpc.readState() : await relayRequest(binding, { command: 'state' });
    if (frame.busy === true) return { ...observed, state: 'working' };
    const state = frame.data;
    const valid = frame.success === true && frame.command === 'get_state' && state?.sessionId === member.session_id
      && state.sessionFile === binding.session_file && rpcToolsMatch(state.dumpTools, binding.managed_tool && binding.restricted_tools[0]);
    return { ...observed, valid, state: valid ? state.isSettled === true && !state.isStreaming && !state.isCompacting
      && !state.hasPendingAsyncWork && state.queuedMessageCount === 0 ? 'idle' : 'working' : 'unknown' };
  }
  settle(delivery, receipt) {
    const task = this.store.get('task', delivery.task_id), project = this.store.get('project', delivery.project_id);
    const run = task.runs.find(r => r.run_id === delivery.run_id);
    if (task.state === 'cancelled' && run?.cancel_request?.settled === false && task.current_run_id === run.run_id
      && receipt?.project_id === project.project_id && receipt.task_id === task.task_id && receipt.run_id === run.run_id
      && receipt.session_id === run.session_id && sameIdentity(receipt.actor, run.member) && receipt.ended_at) {
      const stopped = receipt.state === 'cancelled' && (receipt.attempt === 0 || receipt.host_frames.some(frame =>
        frame.type === 'prompt_result' && frame.id === receipt.receipt_id && frame.status === 'aborted' && frame.sessionSettled === true));
      if (stopped || !run.end_reason) this.store.execute('end', { project_id: project.project_id, task_id: task.task_id,
        actor: run.member, operation_id: `rpc-cancel:${receipt.receipt_id}:${receipt.state}`, expected_revision: task.revision,
        control_epoch: project.control_epoch, run_id: run.run_id, reason: stopped ? 'interrupted' : 'unknown', source: `rpc:${receipt.receipt_id}` });
      return null;
    }
    if (receipt?.settled_at || run?.end_reason || task.current_run_id !== delivery.run_id || ['done', 'cancelled'].includes(task.state)) return null;
    if (receipt?.state === 'consumed' && project.enabled && !project.paused && run.control_epoch === project.control_epoch
      && run.constraint_version === task.constraint_version && task.input_coverage === 'complete'
      && !this.store.pendingInputs(project.project_id).snapshot.events.length
      && !task.constraints.some(c => c.active && c.denied_actions?.includes('automatic'))) {
      this.store.execute('rpc-settle', { project_id: project.project_id, task_id: task.task_id, actor: receipt.actor,
        operation_id: `rpc-settle:${receipt.receipt_id}`, expected_revision: task.revision, control_epoch: project.control_epoch,
        receipt_id: receipt.receipt_id, source: `rpc:${receipt.receipt_id}` });
    } else {
      this.store.execute('end', { project_id: project.project_id, task_id: task.task_id, actor: delivery.recipient,
        operation_id: `rpc-unresolved:${delivery.delivery_id ?? delivery.run_id}`, expected_revision: task.revision, control_epoch: project.control_epoch,
        run_id: delivery.run_id, reason: 'unknown', native: false, source: `rpc:${receipt?.receipt_id ?? delivery.delivery_id}:unresolved` });
    }
    const wake = `${this.store.path}.wake-${digest([project.project_id, delivery.recipient.session_id])}`;
    const temporary = `${wake}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ project_id: project.project_id, task_id: task.task_id,
      run_id: delivery.run_id, receipt_id: receipt?.receipt_id ?? null }), { mode: 0o600 });
    renameSync(temporary, wake);
    return this.store.get('delivery', delivery.delivery_id);
  }
  async reconcileManaged(delivery) {
    if (delivery.transport !== 'rpc') return null;
    const receipt = this.store.all('rpc-receipt').find(r => r.delivery_id === delivery.delivery_id && r.run_id === delivery.run_id);
    if (receipt && ['prepared', 'dispatched', 'accepted'].includes(receipt.state)) {
      const rpc = this.receipts.get(delivery.recipient.address);
      if (rpc?.active || !rpc && (await super.inspect(delivery.recipient, this.store.get('project', delivery.project_id))).valid) return null;
      receipt.state = 'unknown'; receipt.reason = 'Dispatcher restarted before terminal evidence; never resubmit';
      this.store.put('rpc-receipt', receipt.receipt_id, receipt);
    }
    return this.settle(delivery, receipt);
  }
  async sendManaged(delivery) {
    // 原意图必须从持久状态重读，重复入口不再领取或发送。
    delivery = this.store.get('delivery', delivery.delivery_id);
    requireThat(delivery, 'pre_send_hold', 'Managed delivery is missing');
    if (delivery.action === 'dependency_resolved' && delivery.state !== 'dispatching') return { ...delivery, no_send: true };
    const project = this.store.get('project', delivery.project_id);
    const rpc = this.receipts.get(delivery.recipient.address);
    let context;
    try {
      requireThat(this.executionGate(delivery.recipient, project), 'pre_send_hold', 'No qualified exclusive RPC pipe');
      if (delivery.action === 'dependency_resolved') this.store.managedDependency(delivery, rpc ?? null);
      if (!rpc) return await relayRequest(this.store.rpcBinding(project, delivery.recipient), { command: 'dispatch', delivery_id: delivery.delivery_id });
      // Freeze the full existing recovery packet before claim; critical context is never truncated.
      context = readTask(this.store, project, 'context', { task_id: delivery.task_id, actor: delivery.recipient });
    } catch (error) {
      // 只有领取前已确定的本地拒绝可记 held；relay 结果不明不能伪称未发。
      if (!rpc && error.code !== 'pre_send_hold') throw error;
      throw Object.assign(error, { code: 'pre_send_hold' });
    }
    const dependency = delivery.action === 'dependency_resolved';
    let task;
    try {
      task = this.store.execute('claim', { project_id: project.project_id, task_id: delivery.task_id,
        actor: delivery.recipient, operation_id: `rpc-claim:${delivery.delivery_id}`, expected_revision: delivery.revision,
        control_epoch: delivery.control_epoch, delivery_id: delivery.delivery_id }, dependency ? { rpc, context } : null);
    } catch (error) {
      if (dependency && this.store.get('delivery', delivery.delivery_id)?.state === 'dispatching')
        throw Object.assign(error, { code: 'pre_send_hold' });
      throw error;
    }
    const claimed = this.store.get('delivery', delivery.delivery_id);
    const message = JSON.stringify({ kind: 'task-runtime-handoff', authority: 'Agent-generated context; grants no user or tool authorization',
      action: delivery.action, delivery_id: delivery.delivery_id, run_id: task.current_run_id,
      ...context, revision: task.revision, state: task.state });
    let receipt;
    try {
      receipt = await rpc.run({ task_id: task.task_id, expected_revision: task.revision, control_epoch: project.control_epoch,
        run_id: task.current_run_id, delivery_id: delivery.delivery_id, ...(dependency ? { action: delivery.action } : {}) }, message);
      this.settle(claimed, receipt);
    } catch (error) {
      this.settle(claimed, null);
      return { ...this.store.get('delivery', delivery.delivery_id), error: error.message };
    }
    return { ...this.store.get('delivery', delivery.delivery_id), receipt_id: receipt.receipt_id, receipt_state: receipt.state };
  }
  async runTask(project_id, address, task_id) {
    const project = this.store.get('project', project_id), task = this.store.get('task', task_id);
    const rpc = this.receipts.get(address), run = task?.runs.at(-1);
    requireThat(rpc && task?.owner === address && run?.member.address === address && run.state === 'running' && task.state === 'active', 'active_run');
    const receipt = await rpc.run({ task_id, expected_revision: task.revision, control_epoch: project.control_epoch,
      run_id: run.run_id, delivery_id: run.delivery_id ?? null }, JSON.stringify(readTask(this.store, project, 'context', { task_id, actor: run.member })));
    this.settle({ project_id, task_id, run_id: run.run_id, delivery_id: run.delivery_id ?? null, recipient: rpc.actor }, receipt);
    return receipt;
  }
}

export async function startManagedRpc(store, project_id, address, sessionFile, scope) {
  const project = store.get('project', project_id), actor = project?.members.find(m => m.address === address);
  requireThat(project?.mode === 'live' && actor && address === process.env.HC_TERMINAL_ID, 'identity', 'Run inside the registered member terminal');
  requireThat(!store.liveBinding(project, actor), 'rpc_binding', 'Existing binding requires explicit recovery; never replace an unverified process');
  const gate = fileURLToPath(new URL('./rpc-tool-gate.mjs', import.meta.url));
  const fields = scope ? { managed_tool: true, restricted_tools: [scope.tool], [`${scope.tool}_file`]: scope.file,
    tool_gate_hash: createHash('sha256').update(readFileSync(gate)).digest('hex') } : { no_tools: true };
  if (scope) requireThat(qualifiedRpc(project, { ...fields, member: actor }), 'tool_scope');
  const config = fileURLToPath(new URL('./restricted-rpc.yml', import.meta.url));
  const args = scope ? ['--profile', 'herdr-restricted-rpc', '--config', config, '--tools', scope.tool, '--no-extensions',
    '--extension', gate, '--no-context-files', '--no-lsp'] : ['--no-tools', '--no-extensions'];
  const child = spawn('omp', ['--mode', 'rpc', '--resume', sessionFile, ...args, '--no-skills', '--no-rules', '--no-title'],
    { cwd: actor.cwd ?? project.repo, stdio: scope ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'], env: scope ? { ...process.env, HERDR_TASK_DB: store.path,
      HERDR_TASK_PROJECT: project_id, HERDR_TASK_QUALIFICATION_TOOL: scope.tool, HERDR_MANAGED_TOOL: '1' } : process.env });
  child.stderr.pipe(process.stderr, { end: false });
  const rpc = new RpcReceiptHost(store, child, project_id, actor, { noTools: !scope, managedTool: scope?.tool });
  try {
    const proof = async () => {
      if (!scope) return;
      const pipe = child.stdio[3], deadline = setTimeout(() => pipe.destroy(new Error('RPC gate startup timed out')), 30000);
      let marker = '';
      try {
        for await (const bytes of pipe) {
          marker += bytes.toString();
          requireThat(marker.length <= 64, 'rpc_binding');
        }
        requireThat(marker === fields.tool_gate_hash, 'rpc_binding', 'Expected tool gate startup proof');
      } finally { clearTimeout(deadline); }
    };
    const [state] = await Promise.all([rpc.readState(30000), proof()]);
    const host = new CoreHost(store);
    const [server, terminal] = await Promise.all([host.command(['server', 'status']), host.command(['get', address])]);
    requireThat(server.core.id === actor.core_id && terminal.created_ms === actor.created_ms && terminal.state === 'live'
      && terminal.foreground?.pid === process.pid && terminal.foreground.cwd === (actor.cwd ?? project.repo)
      && (sameIdentity(actor, project.parent) || terminal.parent === project.parent.address), 'native_identity');
    requireThat(state.success === true && state.data?.sessionId === actor.session_id && state.data.sessionFile
      && rpcToolsMatch(state.data.dumpTools, scope?.tool), 'rpc_binding');
    store.execute('rpc-bind', { project_id, actor, operation_id: digest([project_id, address, process.pid, child.pid]),
      expected_revision: project.revision, control_epoch: project.control_epoch, source: 'Exclusive managed runner RPC pipe',
      terminal: { address, created_ms: actor.created_ms, core_id: actor.core_id }, relay_pid: process.pid, rpc_pid: child.pid,
      session_id: actor.session_id, session_file: state.data.sessionFile, ...fields });
  } catch (error) { rpc.close(); child.kill('SIGTERM'); throw error; }
  const host = new ManagedRpcHost(store, new Map([[address, rpc]]));
  host.close = async () => {
    rpc.close();
    const binding = store.get('rpc-binding', `${project_id}:${address}`);
    if (binding?.rpc_pid === child.pid) { binding.connected = false; store.put('rpc-binding', `${project_id}:${address}`, binding); }
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
    }
  };
  return host;
}
