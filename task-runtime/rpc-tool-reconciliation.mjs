import { createHash } from 'node:crypto';
import { digest, requireThat, sameIdentity } from './store.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const fields = ['project_id', 'actor', 'operation_id', 'task_id', 'expected_revision', 'control_epoch',
  'receipt_id', 'tool_call_id', 'evidence_ref'];
const admission = call => {
  const { outcome, result_source, result_evidence, ...original } = call;
  return original;
};

function originalCall(store, input) {
  const project = store.get('project', input.project_id);
  requireThat(project && sameIdentity(store.member(project, input.actor), project.parent)
    && !project.member_holds?.some(row => sameIdentity(row.member, input.actor)), 'role');
  requireThat(input.control_epoch === project.control_epoch, 'epoch_conflict');
  const key = digest([input.receipt_id, input.tool_call_id]), call = store.get('rpc-tool', key);
  const receipt = store.get('rpc-receipt', input.receipt_id), task = store.get('task', input.task_id);
  const run = task?.runs.find(row => row.run_id === call?.run_id), scope = call?.execution_scope;
  requireThat(call?.allowed && task?.project_id === project.project_id && call.project_id === project.project_id
    && call.task_id === task.task_id && receipt?.project_id === project.project_id
    && receipt.task_id === task.task_id && receipt.run_id === run?.run_id
    && receipt.pid === call.pid && receipt.session_id === call.session_id
    && sameIdentity(receipt.actor, call.member) && sameIdentity(run?.member, call.member)
    && receipt.state === 'unknown', 'tool_association');
  requireThat(scope && text(scope.generation_id) && text(scope.path) && scope.file_identity
    && text(scope.tool_gate_hash) && scope.rpc_pid === call.pid
    && scope.delivery_id === (receipt.delivery_id ?? null), 'tool_original_scope');
  if (receipt.delivery_id) {
    const delivery = store.get('delivery', receipt.delivery_id);
    requireThat(delivery?.task_id === task.task_id && delivery.project_id === project.project_id
      && delivery.run_id === run.run_id && delivery.receipt_id === receipt.receipt_id
      && sameIdentity(delivery.recipient, call.member), 'tool_association');
  }
  return { key, call, receipt, task, project, scope };
}

// provider 是受保护运行时的程序接口；CLI 不从请求、路径或环境注册提供方。
// withTerminalEvidence 必须同步原样返回一次回调结果；代次隔离在返回前已永久成立。
// 证据须在回调内稳定可读，外层验证提供方协议后才提交事务。
export function reconcileRpcTool(store, input, provider = null) {
  requireThat(input && Object.keys(input).every(key => fields.includes(key))
    && ['project_id', 'task_id', 'receipt_id', 'tool_call_id', 'operation_id', 'evidence_ref'].every(key => text(input[key]))
    && Number.isSafeInteger(input.expected_revision) && Number.isSafeInteger(input.control_epoch), 'invalid');
  const before = originalCall(store, input);
  requireThat(typeof provider?.withTerminalEvidence === 'function', 'tool_evidence_unavailable', '尚无受保护的生产工具终态提供方');
  let open = true, calls = 0, callbackResult, callbackError;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const result = provider.withTerminalEvidence(input.evidence_ref, verified => {
      try {
        requireThat(open && ++calls === 1, 'tool_evidence_unavailable');
        requireThat(['rpc-tool-runtime', 'exclusive-relay'].includes(verified?.source_kind)
          && Buffer.isBuffer(verified.bytes) && verified.bytes.length <= 65536
          && verified.generation_id === before.scope.generation_id && verified.generation_closed === true
          && verified.descendants_closed === true, 'tool_generation_unsettled');
        const terminal = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(verified.bytes));
        requireThat(terminal?.v === 1 && ['confirmed', 'failed'].includes(terminal.outcome)
          && digest(terminal.admission) === digest(admission(before.call)), 'tool_evidence_association');
        const sha256 = createHash('sha256').update(verified.bytes).digest('hex');
        const fingerprint = digest(['rpc-tool-reconcile', input]);
        const current = originalCall(store, input), { key, call, task, project, scope } = current;
        requireThat(digest(admission(call)) === digest(terminal.admission), 'tool_evidence_association');
        const operation = store.db.prepare('SELECT fingerprint,result FROM operations WHERE id=?').get(input.operation_id);
        if (operation) {
          requireThat(operation.fingerprint === fingerprint, 'operation_conflict');
          const previous = JSON.parse(operation.result);
          requireThat(previous.sha256 === sha256 && previous.outcome === terminal.outcome
            && previous.evidence_ref === input.evidence_ref, 'tool_terminal_conflict');
          return callbackResult = previous;
        }
        const prior = store.get('rpc-tool-reconciliation', key);
        if (prior) {
          requireThat(prior.evidence_ref === input.evidence_ref && prior.sha256 === sha256
            && prior.outcome === terminal.outcome, 'tool_terminal_conflict');
          store.db.prepare('INSERT INTO operations VALUES(?,?,?)').run(input.operation_id, fingerprint, JSON.stringify(prior));
          return callbackResult = prior;
        }
        requireThat(task.revision === input.expected_revision, 'revision_conflict');
        requireThat(!call.outcome || call.outcome === terminal.outcome, 'tool_terminal_conflict');
        if (!call.outcome) {
          call.outcome = terminal.outcome; call.result_source = input.evidence_ref;
        }
        call.result_evidence = { sha256, source_kind: verified.source_kind,
          admission_log_complete: verified.admission_log_complete === true };
        store.put('rpc-tool', key, call);
        const releasable = store.rpcToolReleaseAllowed(call);
        if (releasable) store.releaseForTask(task.task_id, project.project_id, scope.delivery_id);
        const result = { status: 'reconciled', receipt_id: input.receipt_id, tool_call_id: input.tool_call_id,
          project_id: project.project_id, task_id: task.task_id, run_id: call.run_id,
          evidence_ref: input.evidence_ref, sha256, outcome: terminal.outcome, actor: input.actor,
          original_executor: call.member, verified_at: Date.now(),
          resource_released: !!releasable && store.get('reservation', `${project.project_id}:${task.task_id}`)?.active === false };
        store.put('rpc-tool-reconciliation', key, result);
        store.event('rpc-tool-reconcile', { ...input, source: input.evidence_ref }, task, project);
        store.db.prepare('INSERT INTO operations VALUES(?,?,?)').run(input.operation_id, fingerprint, JSON.stringify(result));
        return callbackResult = result;
      } catch (error) { callbackError = error; throw error; }
    });
    requireThat(calls === 1 && !callbackError && result && result === callbackResult
      && typeof result.then !== 'function', 'tool_evidence_unavailable');
    store.db.exec('COMMIT');
    return result;
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  finally { open = false; }
}

// 完整性来源独立于请求及任务库；只追加闭合证明，不改原终态或原完整性 false。
export function reconcileRpcToolCompleteness(store, input, provider = null) {
  requireThat(input && Object.keys(input).every(key => [...fields, 'reconciliation_sha256'].includes(key))
    && ['project_id', 'task_id', 'receipt_id', 'tool_call_id', 'operation_id', 'evidence_ref'].every(key => text(input[key]))
    && /^[a-f0-9]{64}$/.test(input.reconciliation_sha256)
    && Number.isSafeInteger(input.expected_revision) && Number.isSafeInteger(input.control_epoch), 'invalid');
  const before = originalCall(store, input);
  requireThat(typeof provider?.withAdmissionEvidence === 'function', 'tool_evidence_unavailable', '尚无受保护的生产准入闭合提供方');
  let open = true, calls = 0, callbackResult, callbackError;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const result = provider.withAdmissionEvidence(input.evidence_ref, verified => {
      try {
        requireThat(open && ++calls === 1, 'tool_evidence_unavailable');
        requireThat(['rpc-tool-runtime', 'exclusive-relay'].includes(verified?.source_kind)
          && Buffer.isBuffer(verified.bytes) && verified.bytes.length <= 65536
          && verified.generation_id === before.scope.generation_id && verified.generation_closed === true
          && verified.descendants_closed === true, 'tool_generation_unsettled');
        const proof = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(verified.bytes));
        const { key, call, task, project, scope } = originalCall(store, input);
        const original = store.get('rpc-tool-reconciliation', key);
        requireThat(original?.sha256 === input.reconciliation_sha256 && call.outcome === original.outcome
          && call.result_evidence?.sha256 === original.sha256
          && call.result_evidence.admission_log_complete === false, 'tool_completeness_original');
        requireThat(proof?.v === 1 && proof.project_id === project.project_id && proof.task_id === task.task_id
          && proof.receipt_id === input.receipt_id && digest(proof.execution_scope) === digest(scope)
          && text(proof.gate_activation_ref) && text(proof.writer_stop_ref) && Array.isArray(proof.admissions)
          && proof.admissions.length > 0 && proof.admissions.every(row => row && text(row.tool_call_id)
            && /^[a-f0-9]{64}$/.test(row.sha256) && Object.keys(row).length === 2)
          && new Set(proof.admissions.map(row => row.tool_call_id)).size === proof.admissions.length,
        'tool_admission_incomplete');
        const admissions = [...proof.admissions].sort((a, b) => a.tool_call_id.localeCompare(b.tool_call_id));
        requireThat(digest(admissions) === digest(store.rpcAdmissionSet(input.receipt_id))
          && store.all('rpc-tool').filter(row => row.allowed && row.receipt_id === input.receipt_id).every(row =>
            row.project_id === project.project_id && row.task_id === task.task_id && row.run_id === call.run_id
            && digest(row.execution_scope) === digest(scope)), 'tool_admission_incomplete');
        const sha256 = createHash('sha256').update(verified.bytes).digest('hex');
        const fingerprint = digest(['rpc-tool-reconcile-completeness', input]);
        const operation = store.db.prepare('SELECT fingerprint,result FROM operations WHERE id=?').get(input.operation_id);
        if (operation) {
          requireThat(operation.fingerprint === fingerprint, 'operation_conflict');
          const prior = JSON.parse(operation.result);
          requireThat(prior.sha256 === sha256 && prior.evidence_ref === input.evidence_ref, 'tool_completeness_conflict');
          return callbackResult = prior;
        }
        const prior = store.get('rpc-tool-completeness', key);
        if (prior) {
          requireThat(prior.sha256 === sha256 && prior.evidence_ref === input.evidence_ref
            && prior.reconciliation_sha256 === original.sha256, 'tool_completeness_conflict');
          store.db.prepare('INSERT INTO operations VALUES(?,?,?)').run(input.operation_id, fingerprint, JSON.stringify(prior));
          return callbackResult = prior;
        }
        requireThat(task.revision === input.expected_revision, 'revision_conflict');
        const result = { status: 'supplemented', project_id: project.project_id, task_id: task.task_id,
          receipt_id: input.receipt_id, tool_call_id: input.tool_call_id, run_id: call.run_id,
          reconciliation_sha256: original.sha256, evidence_ref: input.evidence_ref, sha256,
          source_kind: verified.source_kind, execution_scope: scope, admissions,
          gate_activation_ref: proof.gate_activation_ref, writer_stop_ref: proof.writer_stop_ref,
          actor: input.actor, verified_at: Date.now(), resource_released: false };
        store.put('rpc-tool-completeness', key, result);
        if (store.rpcToolReleaseAllowed(call)) {
          store.releaseForTask(task.task_id, project.project_id, scope.delivery_id);
          result.resource_released = store.get('reservation', `${project.project_id}:${task.task_id}`)?.active === false;
          store.put('rpc-tool-completeness', key, result);
        }
        store.event('rpc-tool-reconcile-completeness', { ...input, source: input.evidence_ref }, task, project);
        store.db.prepare('INSERT INTO operations VALUES(?,?,?)').run(input.operation_id, fingerprint, JSON.stringify(result));
        return callbackResult = result;
      } catch (error) { callbackError = error; throw error; }
    });
    requireThat(calls === 1 && !callbackError && result && result === callbackResult
      && typeof result.then !== 'function', 'tool_evidence_unavailable');
    store.db.exec('COMMIT');
    return result;
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  finally { open = false; }
}
