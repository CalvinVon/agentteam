import { basename } from 'node:path';
import { inboxMaterial } from './inbox-material.mjs';
import { digest, requireThat, sameIdentity } from './store.mjs';
import { recoveryContext } from './context.mjs';
import { completeContract } from './contracts.mjs';

export function readIssues(store, project, command, input) {
  const actor = store.member(project, input.actor), detail = command === 'issue-show';
  if (sameIdentity(actor, project.parent)) return store.issueQuery(input, detail);
  const issue = detail && store.get('issue', input.issue_id);
  const task = store.get('task', input.task_id ?? issue?.task_ids?.[0] ?? '');
  requireThat(task?.project_id === project.project_id && [task.owner, task.reviewer, task.responsible].includes(actor.address), 'issue_scope');
  if (detail) requireThat(issue?.project_id === project.project_id && issue.task_ids.length === 1 && issue.task_ids[0] === task.task_id, 'issue_scope');
  if (actor.address === task.owner) return store.issueQuery({ ...input, task_id: task.task_id }, detail);
  const summary = ({issue_id, revision, title, type, state, summary, next_action}) => ({issue_id, revision, title, type, state, summary, next_action});
  if (detail) return { issue: summary(issue), entries: [], next_cursor: null };
  requireThat(input.source == null, 'issue_scope');
  const page = store.issueQuery({ ...input, task_id: task.task_id, summary_only: true });
  return { ...page, issues: page.issues.map(row => ({cursor: row.cursor, ...summary(row)})) };
}

// 本人收件和旧 own_deliveries 共用收件人、类型、候选筛选和原始字段。
function addressedTo(d, project, actor) {
  return d.project_id === project.project_id && ['review', 'repair', 'dependency_resolved'].includes(d.action)
    && sameIdentity(d.recipient, actor);
}

function candidate(store, project, task, d, actor) {
  try { return store.inboxCurrent(project, task, d, actor); }
  catch (error) {
    if (['artifact_changed', 'artifact_unverified', 'artifact_scope', 'artifact_binding', 'question_material'].includes(error.code)) return false;
    throw error;
  }
}

function deliveryRow({ task_id, delivery_id, action, version, revision, control_epoch, state }) {
  return { task_id, delivery_id, action, version, revision, control_epoch, state };
}

export function ownDeliveries(store, project, actor) {
  return store.all('delivery').filter(d => d.state === 'queued' && addressedTo(d, project, actor)
    && candidate(store, project, store.get('task', d.task_id), d, actor)).map(deliveryRow);
}

// 仅解释修订差异。批准记录不能替代领取时的绑定、时限、输入和材料重验。
function approvedRevision(store, project, task, d, actor) {
  if (!task.input_approval_id || task.revision !== d.revision + 1) return false;
  const a = store.get('input-approval', task.input_approval_id);
  return a?.state === 'approved' && a.pull === true && a.approval_id === task.input_approval_id
    && a.project_id === project.project_id && a.task_id === task.task_id && a.control_epoch === d.control_epoch
    && sameIdentity(a.member, actor) && sameIdentity(a.parent, project.parent)
    && a.delivery_id === d.delivery_id && a.revision === d.revision && a.delivery_hash === digest(d)
    && a.approved_revision === task.revision && a.approved_task_hash === digest(task);
}

function exclusion(store, project, task, d, actor, material) {
  if (d.state !== 'queued') return 'not_queued';
  if (store.reservationConflict(task, project.project_id)) return 'resource_busy';
  if (store.all('task').some(t => t.project_id === project.project_id
    && t.runs.some(r => r.state === 'running' && sameIdentity(r.member, actor)))) return 'member_busy';
  if (d.action === 'dependency_resolved' && task.dependencies.length > 1) return 'multiple_dependencies';
  if (d.action === 'review') {
    const last = task.runs.at(-1);
    if (last?.purpose === 'work' && last.member.harness !== 'omp') return 'author_not_omp';
  } else if (material === 'changed') return 'material_changed';
  return 'unknown';
}

// 两种入口先分别核实调用方。只投影当前仍有相应任务职责的本人未结交接。
export function inboxView(store, project, actor) {
  const candidates = [], obligations = [];
  for (const d of store.all('delivery')) {
    if (!addressedTo(d, project, actor) || d.recipient.role !== actor.role || d.control_epoch !== project.control_epoch
      || d.fulfillment || !['queued', 'held', 'failed', 'dispatching', 'unknown', 'host_accepted', 'claimed'].includes(d.state)) continue;
    const task = store.get('task', d.task_id);
    if (task?.project_id !== project.project_id || task.task_id !== d.task_id || ['done', 'cancelled'].includes(task.state)
      || actor.address !== (d.action === 'review' ? task.reviewer : task.owner)) continue;
    const row = { ...deliveryRow(d), candidate: false, material: 'unverified', reason: null };
    obligations.push(row);
    if (!completeContract(task.contract) || !d.contract_digest || !d.contract_version || !Number.isSafeInteger(d.revision)) {
      row.reason = 'unknown';
      continue;
    }
    if (task.contract.task_id !== task.task_id || d.contract_digest !== task.contract.digest || d.contract_version !== task.contract.version) {
      row.reason = 'contract_mismatch';
      continue;
    }
    if (d.version !== (task.artifacts.at(-1)?.version ?? null)) {
      row.reason = d.version && task.artifacts.at(-1)?.version ? 'version_mismatch' : 'unknown';
      continue;
    }
    if (task.revision !== d.revision) {
      if (!approvedRevision(store, project, task, d, actor)) {
        row.reason = d.state === 'claimed' ? 'not_queued' : 'revision_mismatch';
        continue;
      }
      row.reason = 'approved_revision';
    }
    Object.assign(row, inboxMaterial(store, project, task, d));
    // 原返修与接续筛选本身会读文件。未证明有权且匹配时，不能借筛选绕过收件任务读域。
    const needsBytes = d.action === 'repair' || d.action === 'dependency_resolved'
      && (task.questions?.length || task.dependencies.some(dep => dep.result));
    if (!row.reason && d.state === 'queued' && (!needsBytes || row.material === 'verified')
      && candidate(store, project, task, d, actor)) {
      row.candidate = true;
      candidates.push(deliveryRow(d));
    } else row.reason ??= exclusion(store, project, task, d, actor, row.material);
  }
  return { candidates: inboxDetails(store, project, actor, candidates), obligations, executable: false };
}

export function inboxDetails(store, project, actor, rows) {
  for (const row of rows) {
    const task = readTask(store, project, 'show', { actor, task_id: row.task_id });
    // 退修默认文案可能拼入失败依据，接续文案也可含材料位置。保留候选，隐藏带路径的文案。
    const references = [...task.artifacts.map(a => a.reference?.path), ...task.dependencies.map(d => d.evidence)];
    const privatePath = /[\\/]/.test(task.next_action)
      || references.some(ref => ref && task.next_action?.includes(basename(ref)));
    row.next_action = privatePath ? null : task.next_action;
    if (row.action === 'dependency_resolved') row.dependency_version = task.dependencies[0].version;
  }
  return rows;
}

export function readTask(store, project, command, input) {
  const actor = store.member(project, input.actor), parent = sameIdentity(actor, project.parent);
  if (Object.hasOwn(input, 'own_deliveries')) {
    const allowed = ['own_deliveries', 'project_id', 'actor', 'operation_id', 'native_session_id', 'native_pid', 'control_epoch'];
    requireThat(command === 'show' && input.own_deliveries === true && Object.keys(input).every(key => allowed.includes(key)), 'delivery_scope');
    store.approvalBinding(project, actor, input);
    requireThat(!project.member_holds?.some(row => sameIdentity(row.member, actor)), 'topology_mismatch');
    return ownDeliveries(store, project, actor);
  }
  const id = input.task_id ?? input.packet?.task_id;
  if (input.packet) requireThat(input.packet.project_id === project.project_id && id === input.packet.task_id, 'packet_scope');
  if (input.audit) {
    requireThat(command === 'show' && parent && typeof input.purpose === 'string' && input.purpose.trim() && input.operation_id, 'private_audit');
    requireThat(['inputs','pending','graph','native-binding'].includes(input.audit), 'audit_scope');
    if (input.audit === 'native-binding') {
      requireThat(typeof input.operation_id === 'string' && input.operation_id.trim()
        && !store.get('read-audit', input.operation_id), 'operation_conflict', 'Use a new binding audit operation ID');
      const member = project.members.find(m => m.address === input.member_address);
      requireThat(typeof input.member_address === 'string' && member, 'member_scope');
      const native = store.get('native', `${project.project_id}:${member.address}`);
      const matches = native && sameIdentity(native.member, member);
      const start = matches && store.all('native-event').find(e => e.project_id === project.project_id
        && e.kind === 'session_start' && sameIdentity(e.member, member) && e.source === native.source);
      const fields = ['pid','connected','adapter_hash','restricted_tools','observed_at'];
      const result = {
        project_id: project.project_id,
        member: { core_id: member.core_id, address: member.address, created_ms: member.created_ms, session_id: member.session_id },
        status: !native ? 'missing' : !matches ? 'identity_mismatch' : native.connected === false ? 'disconnected' : 'recorded',
        binding: matches ? Object.fromEntries(fields.map(key => [key, native[key] ?? null])) : null,
        session_start: start ? { source: start.source, sequence: start.sequence ?? null, occurred_at: start.occurred_at ?? null } : null,
        missing: [...fields.filter(key => !matches || native[key] == null), ...(!start ? ['session_start'] : [])],
        sampled_at: Date.now(),
      };
      store.put('read-audit', input.operation_id, { project_id: project.project_id, actor, purpose: input.purpose,
        scope: input.audit, member_address: member.address, control_epoch: project.control_epoch,
        content_hash: digest(result), at: result.sampled_at });
      return result;
    }
    const result = input.audit === 'graph' ? project.graph ?? null : input.audit === 'pending' ? store.pendingInputs(project.project_id)
      : store.projectInputs(project.project_id).filter(e => !id || e.task_id === id);
    store.put('read-audit', input.operation_id, { project_id: project.project_id, actor, purpose: input.purpose, scope: input.audit,
      control_epoch: project.control_epoch, content_hash: id ? null : digest(result), at: Date.now() });
    return result;
  }
  if (input.pending_input_approvals) {
    requireThat(command === 'show' && parent, 'private_audit');
    if (project.paused) return [];
    return store.all('input-approval').filter(a => a.project_id === project.project_id && (!id || a.task_id === id)
      && a.state === 'pending' && a.control_epoch === project.control_epoch && Date.now() < a.expires_at && sameIdentity(a.parent, actor))
      .map(({ approval_id, task_id, revision, control_epoch, member, inputs, expires_at, pull, delivery_id, resume_check }) =>
        ({ approval_id, task_id, revision, control_epoch, member, inputs, expires_at, ...(pull ? { pull, delivery_id } : {}),
          ...(resume_check ? { resume_check } : {}) }));
  }
  if (input.pending_inputs) return { count: store.pendingInputs(project.project_id).snapshot.events.length, owner: project.parent.address };
  if (input.delivery_id) {
    const d = store.get('delivery', input.delivery_id);
    const task = id && store.get('task', id);
    requireThat(!id || task?.project_id === project.project_id && d?.task_id === id, 'delivery_scope');
    const reviewer = task && actor.address === task.reviewer;
    requireThat(d?.project_id === project.project_id && (parent || sameIdentity(d.recipient, actor) || reviewer), 'delivery_scope');
    return { ...d, ...(!d.contract_digest || !d.contract_version || !d.resolved_inputs ? { legacy_incomplete: true } : {}) };
  }
  if (!id && command === 'show' && !input.native_inputs) {
    const { project_id, team_id, revision, control_epoch, paused, enabled, mode } = project;
    return { project_id, team_id, revision, control_epoch, paused, enabled, mode, members: project.members.map(({address,role}) => ({address,role})) };
  }
  const t = store.get('task', id);
  requireThat(t?.project_id === project.project_id, 'unknown_task');
  const owner = actor.address === t.owner, business = owner || parent || [t.reviewer,t.responsible].includes(actor.address);
  const deps = t.dependencies.filter(d => d.provider === actor.address);
  requireThat(business || deps.length, 'task_read_scope');
  if (command === 'show' && (input.run_id || input.output_key !== undefined || input.version !== undefined)) {
    requireThat(business, 'task_read_scope');
    if (input.run_id) {
      const run = t.runs.find(r => r.run_id === input.run_id);
      requireThat(run, 'run_scope');
      const { run_id, task_id, member, purpose, state, baseline, source_task_revision, control_epoch, constraint_version,
        delivery_id, previous_run_id, dependency_id, dependency_version, contract_snapshot, contract_digest, contract_version, resolved_inputs, graph_input } = run;
      return { run_id, task_id, member, purpose, state, baseline, source_task_revision, control_epoch, constraint_version,
        delivery_id, previous_run_id, dependency_id, dependency_version, contract_snapshot, contract_digest, contract_version, resolved_inputs, graph_input,
        ...(!completeContract(contract_snapshot && { ...contract_snapshot, digest: contract_digest }) ? { legacy_incomplete: true } : {}) };
    }
    const artifact = t.artifacts.find(a => a.output_key === input.output_key && a.version === input.version);
    requireThat(artifact, 'artifact_scope');
    return { ...artifact, ...(!artifact.sha256 || !artifact.contract_digest ? { legacy_incomplete: true } : {}) };
  }
  if (input.native_inputs) {
    requireThat(owner, 'task_input_scope');
    return store.nativeInputs(project.project_id, id);
  }
  let value;
  if (!business) value = { project_id: project.project_id, task_id: id, revision: t.revision, control_epoch: project.control_epoch, dependencies: deps.map(({id,provider,request,version,state,delivery_id}) => ({id,provider,request,version,state,delivery_id})) };
  else if (!parent && !owner) {
    const { project_id, task_id, revision, state, owner, responsible, reviewer, goal, acceptance, contract, current_run_id, next_action } = t;
    value = { project_id, task_id, revision, control_epoch: project.control_epoch, state, owner, responsible, reviewer, goal, acceptance, contract, current_run_id, next_action,
      constraints: t.constraints.filter(c => c.active).map(({id, text, source, version, denied_actions}) => ({id, text, source, version, denied_actions})),
      artifacts: t.artifacts.map(a => ({ ...a, ...(!a.sha256 ? { legacy_incomplete: true } : {}) })),
      reviews: t.reviews.map(({version, result, covered, evidence}) => ({version, result, covered, evidence})),
      dependencies: t.dependencies.map(({id, provider, version, state}) => ({id, provider, version, state})) };
    if (command === 'context') value.native_inputs = [];
    if (actor.address === reviewer) value.questions = (t.questions ?? []).filter(q => q.state === 'answered')
      .map(q => ({ question_id: q.question_id, answer: q.answer, ...(q.brief?.choices ? {
        brief_digest: q.brief_digest, scope: q.brief.scope, choice_id: q.choice_id, choice_applicable: q.choice_applicable,
      } : {}) }));
  } else if (command === 'show') {
    const { project_id, task_id, revision, goal, acceptance, source, constraints, constraint_version, contract, resources, resource_scope, owner, responsible, reviewer, state, next_action, dependencies, artifacts, reviews, current_run_id, questions, input_coverage, coverage_source, stall, reconciliation, coordination } = t;
    return { project_id, task_id, revision, goal, acceptance, source, constraints, constraint_version, contract, resources, resource_scope, owner, responsible, reviewer, state, next_action, dependencies, artifacts, reviews, current_run_id, questions, input_coverage, coverage_source, stall, reconciliation, coordination,
      ...(!completeContract(contract) || artifacts.some(a => !a.sha256) ? { legacy_incomplete: true } : {}),
      runs: t.runs.map(({run_id, member, purpose, state, baseline, control_epoch, constraint_version, delivery_id, previous_run_id, dependency_id, dependency_version, last_operation, recovery_from}) => ({run_id, member, purpose, state, baseline, control_epoch, constraint_version, delivery_id, previous_run_id, dependency_id, dependency_version, last_operation, recovery_from})) };
  }
  else value = recoveryContext(store, project.project_id, id, input.max_bytes, owner);
  if (!value.fingerprint) value.fingerprint = digest(value);
  return input.packet ? { stale: input.packet.fingerprint !== value.fingerprint, context: value } : value;
}
