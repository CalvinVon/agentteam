import { createInterface } from 'node:readline';
import { digest, qualifiedRpc, requireAuthority, requireThat, sameIdentity } from './store.mjs';

export function rpcToolsMatch(tools, tool) {
  return Array.isArray(tools) && (tool ? tools.length === 1 && (tools[0]?.name ?? tools[0]) === tool : tools.length === 0);
}
// Own a private RPC process: no other writer, steering, hidden queue or session switching.
export class RpcReceiptHost {
  constructor(store, child, project_id, actor, { noTools = false, managedTool } = {}) {
    const project = store.get('project', project_id);
    requireThat(['offline', 'live'].includes(project?.mode), 'receipt_scope', 'isolated or managed live project only');
    store.member(project, actor);
    requireThat(Number.isSafeInteger(child.pid) && child.pid > 0, 'native_identity');
    this.store = store; this.child = child; this.project_id = project_id; this.actor = actor;
    this.closed = false; this.active = null;
    this.noTools = noTools;
    this.managedTool = managedTool;
    this.probe = null; this.probeSequence = 0;
    this.reader = createInterface({ input: child.stdout });
    this.reader.on('line', line => {
      try { this.observe(JSON.parse(line)); }
      catch (error) { if (this.active) this.finish('unknown', error.message); }
    });
    this.onExit = () => {
      this.closed = true;
      this.probe?.reject(new Error('RPC process exited during state observation'));
      if (this.active) this.finish('unknown', 'RPC process exited without its terminal receipt');
    };
    child.once('exit', this.onExit); child.once('error', this.onExit);
    child.stdin.on('error', this.onExit);
  }
  guard(request) {
    const p = this.store.get('project', this.project_id), t = this.store.get('task', request.task_id);
    const binding = this.store.rpcBinding?.(p, this.actor);
    requireThat((p.mode === 'offline' ? true : binding && binding.rpc_pid === this.child.pid && binding.relay_pid > 0)
      && !p.paused && (!this.noTools || p.enabled) && p.control_epoch === request.control_epoch, 'receipt_control');
    if (this.managedTool) requireThat(p.enabled && qualifiedRpc(p, binding) && binding.restricted_tools[0] === this.managedTool, 'receipt_control');
    if (request.action === 'dependency_resolved') {
      requireThat(binding?.relay_pid === process.pid && binding.rpc_pid === this.child.pid
        && binding.session_id === this.actor.session_id && this.managedTool && !this.closed
        && (!request.pipe_fingerprint || request.pipe_fingerprint === digest([binding.relay_pid, binding.rpc_pid,
          binding.session_id, binding.session_file, binding.tool_gate_hash, binding.endpoint ?? null]))
        && !this.store.waitingOn(t) && !t.constraints.some(c => c.active
          && c.denied_actions?.some(a => ['work',this.managedTool].includes(a))),
      'receipt_control', 'Exclusive dependency pipe binding or task scope changed');
      this.store.managedDependencyScope(p, t, binding);
    }
    if (this.noTools || this.managedTool) requireThat(t?.input_coverage === 'complete'
      && !this.store.pendingInputs(this.project_id).snapshot.events.length, 'receipt_control', 'Current complete inputs required');
    this.store.member(p, this.actor);
    const run = t?.runs.find(r => r.run_id === request.run_id);
    if (t?.state === 'cancelled' && t.current_run_id === request.run_id && run?.cancel_request?.settled === false
      && sameIdentity(run.member, this.actor) && run.ownership?.kind === 'managed' && !run.ownership.shared_service)
      requireThat(false, 'cancel_requested', `Task cancellation requested for ${run.run_id}`);
    requireThat(t?.project_id === p.project_id && t.revision === request.expected_revision
      && (t.state === 'active' || t.state === 'needs_coordination' && run?.purpose === 'coordination')
      && t.current_run_id === run?.run_id && run.state === 'running' && sameIdentity(run.member, this.actor)
      && run.session_id === this.actor.session_id && (run.delivery_id ?? null) === (request.delivery_id ?? null), 'receipt_binding');
    requireThat(run.control_epoch === p.control_epoch && run.constraint_version === t.constraint_version
      && !t.constraints.some(c => c.active && c.denied_actions?.includes('automatic'))
      && !t.runs.some(r => r.last_operation?.outcome === 'unknown'), 'receipt_control');
    requireAuthority(t, p);
    return t.stall?.episode ?? run.run_id;
  }
  save() {
    const a = this.active;
    this.store.put('rpc-receipt', a.record.receipt_id, a.record);
  }
  readState(timeoutMs = 5000) {
    requireThat(!this.closed && !this.active && !this.probe, 'receipt_busy');
    return new Promise((resolve, reject) => {
      const id = `inspect:${process.pid}:${++this.probeSequence}`;
      const finish = (fn, value) => { clearTimeout(timer); this.probe = null; fn(value); };
      const timer = setTimeout(() => finish(reject, new Error('RPC state observation deadline')), timeoutMs);
      this.probe = { id, resolve: frame => finish(resolve, frame), reject: error => finish(reject, error) };
      this.send({ id, type: 'get_state' });
    });
  }
  send(frame) {
    this.child.stdin.write(JSON.stringify(frame) + '\n');
  }
  prepare(request, message) {
    const seam = { project_id: this.project_id, task_id: request.task_id, revision: request.expected_revision,
      control_epoch: request.control_epoch, run_id: request.run_id, delivery_id: request.delivery_id ?? null,
      ...(request.action ? { action: request.action } : {}) };
    const receipt_id = request.action === 'dependency_resolved' ? digest([this.project_id, request.action, request.delivery_id]) : digest(seam);
    const fingerprint = digest({ seam, actor: this.actor, message });
    const prior = this.store.get('rpc-receipt', receipt_id);
    if (prior) { requireThat(prior.fingerprint === fingerprint, 'operation_conflict'); return prior; }
    const transaction = !this.store.db.isTransaction;
    if (transaction) this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const episode = this.guard(request);
      requireThat(!this.store.all('rpc-receipt').some(r => r.project_id === this.project_id
        && (r.task_id === request.task_id && r.episode === episode && !r.settled_at
          || r.session_id === this.actor.session_id && ['prepared', 'dispatched', 'accepted', 'unknown'].includes(r.state))),
      'receipt_unresolved', 'existing episode or unresolved session receipt requires manual reconciliation');
      const record = { ...seam, receipt_id, fingerprint, message_hash: digest(message), episode, actor: this.actor, session_id: this.actor.session_id,
        pid: this.child.pid, state: 'prepared', accepted: false, consumed: null, attempt: 0,
        created_at: Date.now(), stop_requested: null, host_frames: [] };
      if (request.action === 'dependency_resolved') {
        const binding = this.store.rpcBinding(this.store.get('project', this.project_id), this.actor);
        record.pipe_fingerprint = digest([binding.relay_pid, binding.rpc_pid, binding.session_id,
          binding.session_file, binding.tool_gate_hash, binding.endpoint ?? null]);
      }
      this.store.put('rpc-receipt', receipt_id, record);
      if (transaction) this.store.db.exec('COMMIT');
      this.#prepared.add(receipt_id);
      return record;
    } catch (error) { if (transaction) this.store.db.exec('ROLLBACK'); throw error; }
  }
  #prepared = new Set();
  run(request, message, { signal, timeoutMs = 30000, onAccepted } = {}) {
    requireThat(!this.closed && !this.active, 'receipt_busy');
    requireThat(typeof message === 'string' && message.trim() && Number.isSafeInteger(timeoutMs) && timeoutMs > 0, 'invalid');
    const record = this.prepare(request, message);
    const receipt_id = record.receipt_id;
    if (!this.#prepared.delete(receipt_id)) {
      if (['prepared', 'dispatched', 'accepted'].includes(record.state)) {
        record.state = 'unknown'; record.reason = 'Unresolved prior invocation; never resubmit';
        this.store.put('rpc-receipt', receipt_id, record);
      }
      return Promise.resolve(record);
    }
    if (record.pipe_fingerprint) request = { ...request, pipe_fingerprint: record.pipe_fingerprint };
    return new Promise(resolve => {
      this.active = { record, request, message, resolve, signal, onAccepted };
      this.active.abort = () => this.stop('caller stop');
      signal?.addEventListener('abort', this.active.abort, { once: true });
      this.active.timer = setTimeout(() => this.finish('unknown', 'RPC receipt deadline expired'), timeoutMs);
      this.active.controls = setInterval(() => {
        try { this.guard(request); } catch (error) { this.stop(error.message); }
      }, 25);
      if (signal?.aborted) this.stop('caller stop before submission');
      else {
        try { this.send({ id: `${receipt_id}:state`, type: 'get_state' }); }
        catch (error) { this.finish('unknown', error.message); }
      }
    });
  }
  observe(frame) {
    if (this.probe && frame.type === 'response' && frame.id === this.probe.id) { this.probe.resolve(frame); return; }
    const a = this.active;
    if (!a) return;
    const r = a.record;
    if (a.cancelling && r.state === 'prepared') return;
    if (frame.type === 'response' && frame.id === `${r.receipt_id}:state` && r.state === 'prepared') {
      if (r.stop_requested || a.signal?.aborted) return this.stop('stop before prompt');
      const s = frame.data;
      if (frame.command !== 'get_state' || frame.success !== true || s?.sessionId !== r.session_id
        || !s.sessionFile || a.request.action === 'dependency_resolved'
          && s.sessionFile !== this.store.rpcBinding(this.store.get('project', this.project_id), this.actor)?.session_file
        || s.isSettled !== true || s.isStreaming || s.isCompacting
        || s.hasPendingAsyncWork || s.queuedMessageCount !== 0
        || (this.noTools || this.managedTool) && !rpcToolsMatch(s.dumpTools, this.managedTool)) return this.finish('unknown', 'RPC session identity, tools or exclusive idle input state is unproven');
      if (a.stopTimer) return;
      try { this.guard(a.request); } catch (error) { return this.stop(error.message); }
      if (r.stop_requested || a.signal?.aborted) return this.stop('stop before prompt');
      r.session_file = s.sessionFile; r.state = 'dispatched'; r.attempt = 1;
      this.save();
      this.send({ id: r.receipt_id, type: 'prompt', message: a.message });
      return;
    }
    if (frame.id !== r.receipt_id) return;
    if (frame.type === 'response' && frame.command === 'prompt') {
      if (r.stop_requested || a.signal?.aborted) return this.stop('stop resolved acceptance');
      r.host_frames.push(frame);
      if (frame.success !== true) return this.finish('unknown', 'RPC rejected prompt; admission/consumption not established');
      r.accepted = true; r.accepted_at = Date.now();
      if (frame.data?.agentInvoked === false) { r.consumed = false; return this.finish('cancelled', 'RPC completed locally without invoking the agent'); }
      r.state = 'accepted'; this.save();
      a.onAccepted?.(r);
    } else if (frame.type === 'prompt_result') {
      r.host_frames.push(frame);
      if (frame.status === 'aborted' && frame.sessionSettled === true) return this.finish('cancelled', 'Host reports this exact request aborted; consumption remains unproven');
      let valid = true;
      try { this.guard(a.request); } catch { valid = false; }
      if (valid && !r.stop_requested && !a.signal?.aborted && r.accepted && frame.agentInvoked === true
        && frame.status === 'completed' && frame.sessionSettled === true) {
        r.consumed = true;
        return this.finish('consumed', 'Correlated host prompt_result; not business acceptance');
      }
      this.finish('unknown', 'Terminal receipt does not establish an uncancelled, settled invocation');
    }
  }
  stop(reason) {
    const a = this.active;
    if (!a) return;
    const r = a.record;
    if (r.stop_requested) return;
    r.stop_requested = { reason, at: Date.now() }; this.save();
    if (r.attempt === 0) { r.consumed = false; return this.finish('cancelled', reason); }
    if (r.state === 'prepared' && r.accepted === false) { r.consumed = false; return this.finish('cancelled', reason); }
    a.cancelling = true;
    this.send({ id: `${r.receipt_id}:abort`, type: 'abort' });
    a.stopTimer = setTimeout(() => this.finish('unknown', 'Abort sent but no matching terminal receipt arrived'), 5000);
  }
  finish(state, reason) {
    const a = this.active;
    if (!a) return;
    a.record.state = state; a.record.reason = reason; a.record.ended_at = Date.now(); this.save();
    clearTimeout(a.stopTimer);
    clearTimeout(a.timer); clearInterval(a.controls);
    a.signal?.removeEventListener('abort', a.abort);
    this.active = null;
    if (state === 'unknown' && !this.closed && a.record.attempt && !a.record.stop_requested) this.send({ id: `${a.record.receipt_id}:abort`, type: 'abort' });
    a.resolve(a.record);
  }
  close() {
    this.probe?.reject(new Error('RPC owner closed during state observation'));
    if (this.active) this.finish('unknown', 'Receipt owner closed before terminal evidence');
    this.closed = true; this.reader.close();
    this.child.removeListener('exit', this.onExit); this.child.removeListener('error', this.onExit);
    this.child.stdin.removeListener('error', this.onExit);
  }
}
