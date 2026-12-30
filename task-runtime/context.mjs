import { digest, requireThat, requireAuthority } from './store.mjs';

export function recoveryContext(store, project_id, task_id, maxBytes = 65536, includeInputs = true) {
  const project = store.get('project', project_id), task = store.get('task', task_id);
  requireThat(project && task?.project_id === project_id, 'unknown_task');
  requireAuthority(task, project);
  const run = task.runs.at(-1);
  const constraints = task.constraints.filter(c => c.active);
  const pending = store.pendingInputs(project_id).snapshot;
  const allNative = includeInputs ? store.nativeInputs(project_id, task_id).events : [];
  const graph = project.graph && { graph_id: project.graph.graph_id, version: project.graph.version,
    nodes: project.graph.nodes.filter(n => n.task_id === task_id), edges: project.graph.edges.filter(e => e.from === task_id || e.to === task_id) };
  const recentNative = allNative.slice(-16);
  const context = {
    project_id, task_id, revision: task.revision, control_epoch: project.control_epoch,
    goal: task.goal, acceptance: task.acceptance, source: task.source,
    control: { paused: project.paused, enabled: project.enabled, source: project.control_source ?? null },
    constraints, constraint_version: task.constraint_version, contract: task.contract ?? null, graph: graph ?? null, input_coverage: pending.events.length ? 'unknown' : task.input_coverage ?? 'unknown',
    resources: task.resources ?? [], resource_scope: task.resource_scope ?? 'repo',
    owner: task.owner, state: task.state, results: task.artifacts, reviews: task.reviews,
    responsible: task.responsible ?? task.owner, executor: task.owner,
    dependencies: task.dependencies, last_operation: run?.last_operation ?? null,
    questions: task.questions ?? [],
    next_action: run?.last_operation?.outcome === 'unknown' ? `Verify effect of operation ${run.last_operation.id} before replay` : task.next_action,
    stall: task.stall ?? null, ownership: run?.ownership ?? null, cancel_request: run?.cancel_request ?? null,
    deadline_action: task.deadline_action ?? null, recovery: run?.recovery ?? null,
    previous_session: run?.member ?? null, history: task.runs.map(r => ({ run_id: r.run_id, member: r.member, state: r.state, recovery_from: r.recovery_from ?? null })),
    native_inputs: recentNative,
    rpc_input_refs: includeInputs ? store.all('rpc-input').filter(e => e.project_id === project_id && e.task_id === task_id && e.matched && e.member?.address === task.owner)
      .map(({receipt_id, run_id, revision, source}) => ({receipt_id, run_id, revision, source})) : [],
    coverage_evidence: { source: task.coverage_source ?? null, controller: task.coverage_controller ?? null },
    native_inputs_omitted: Math.max(0, allNative.length - recentNative.length),
    native_inputs_ref: allNative.length > recentNative.length ? { command: 'show', project_id, task_id, native_inputs: true } : null,
    open_issues: store.all('issue').filter(i => i.project_id === project_id && i.task_ids?.includes(task_id)
      && !['closed', 'cancelled'].includes(i.state)).map(i => i.task_ids.length > 1 ? { issue_id: i.issue_id, state: i.state, material_required: true } : ({
        issue_id: i.issue_id, revision: i.revision, title: i.title, type: i.type, state: i.state,
        summary: i.summary, next_action: i.next_action ?? null, capture_status: i.capture_status ?? 'reviewed',
        detail: { command: 'issue-show', project_id, issue_id: i.issue_id } })),
    pending_inputs: { count: pending.events.length, owner: project.parent.address, sha256: pending.sha256 },
    missing: [],
  };
  context.fingerprint = digest(context);
  requireThat(Buffer.byteLength(JSON.stringify(context)) <= maxBytes, 'context_too_large', 'critical material was not truncated');
  return context;
}

export function checkContext(store, packet) {
  const current = recoveryContext(store, packet.project_id, packet.task_id);
  return { stale: current.fingerprint !== packet.fingerprint, context: current };
}
