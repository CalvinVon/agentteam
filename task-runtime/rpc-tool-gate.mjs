import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, existsSync, writeSync, closeSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Explicit isolated qualification only; the normal relay remains no-tools.
// shortcut: scratch paths require serial ownership; use an OS sandbox before allowing concurrent path replacement.
export default function rpcToolGate(pi) {
  const database = process.env.HERDR_TASK_DB, project_id = process.env.HERDR_TASK_PROJECT;
  if (!database || !project_id) throw new Error('Explicit HERDR_TASK_DB and HERDR_TASK_PROJECT required');
  const tool = process.env.HERDR_TASK_QUALIFICATION_TOOL ?? 'read';
  if (!['read', 'write'].includes(tool)) throw new Error('Manual qualification permits only read or write');
  // grep is visible solely for the excluded-tool veto; the binding admits one tool.
  pi.on('session_start', () => {
    const managed = process.env.HERDR_MANAGED_TOOL === '1';
    pi.setActiveTools(managed ? [tool] : [tool, 'grep']);
    if (managed) { writeSync(3, tool_gate_hash); closeSync(3); }
  });
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const tool_gate_hash = createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex');
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const invoke = (command, fields) => {
    const result = spawnSync('node', [cli, command, '--db', database], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
      input: JSON.stringify({ project_id, ...fields }) });
    if (result.error || result.status !== 0) throw new Error(result.error?.message ?? result.stderr.trim());
    return JSON.parse(result.stdout);
  };
  const load = ctx => invoke('show', { rpc_session: ctx.sessionManager.getSessionId(), rpc_pid: process.pid, tool_gate_hash });
  const record = (current, fields) => invoke('rpc-observe', { actor: current.actor, control_epoch: current.project.control_epoch,
    session_id: current.session_id, rpc_pid: process.pid, tool_gate_hash, receipt_id: current.receipt.receipt_id,
    operation_id: hash([current.receipt.receipt_id, fields.kind, fields.tool_call_id ?? fields.text]),
    source: `omp-rpc:${current.session_id}:${current.receipt.receipt_id}`, ...fields });
  pi.on('before_agent_start', (event, ctx) => {
    const current = load(ctx);
    const input = record(current, { kind: 'prompt', text: event.prompt });
    if (!input.matched) throw new Error('TASK_RUNTIME_GATE: RPC prompt differs from the bound receipt; parent must reconcile');
  });
  pi.on('tool_call', (event, ctx) => {
    let current, path;
    try {
      current = load(ctx);
      if (['read', 'write'].includes(event.toolName) && typeof event.input?.path === 'string') {
        const requested = resolve(ctx.cwd, event.input.path);
        path = existsSync(requested) ? realpathSync(requested) : undefined;
        if (event.toolName === 'write' && path) {
          const info = statSync(path);
          if (path !== requested || !info.isFile() || info.nlink !== 1) path = undefined;
        }
      }
      const fields = { tool: event.toolName, tool_call_id: event.toolCallId, path };
      if (!current.binding.restricted_tools.includes(event.toolName) || path !== (current.binding.write_file ?? current.binding.read_file)) {
        record(current, { ...fields, kind: 'gate', blocked_tool: event.toolName, reason: 'Outside explicit single-file qualification scope' });
        return { block: true, reason: `TASK_RUNTIME_GATE: ${event.toolName} requires manual handling by ${current.project.parent.address}` };
      }
      if (current.project.enabled !== !!current.binding.managed_tool) throw new Error('RPC scheduling mode changed');
      const admission = invoke('gate', { actor: current.actor, rpc_pid: process.pid, tool: event.toolName });
      record(current, { ...fields, kind: 'tool_call', admission });
    } catch (error) {
      if (current) {
        try { record(current, { kind: 'gate', tool: event.toolName, tool_call_id: event.toolCallId, reason: error.message }); }
        catch { /* The tool remains blocked when its audit cannot be committed. */ }
      }
      return { block: true, reason: `TASK_RUNTIME_GATE: ${error.message}` };
    }
  });
  pi.on('tool_result', (event, ctx) => {
    const current = load(ctx);
    record(current, { kind: 'tool_result', tool: event.toolName, tool_call_id: event.toolCallId, is_error: event.isError });
  });
}
