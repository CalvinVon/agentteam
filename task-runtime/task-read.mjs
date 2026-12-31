import { digest, requireThat, sameIdentity } from './store.mjs';
import { recoveryContext } from './context.mjs';
import { readBoard } from './board.mjs';
import { readDiscussion } from './discussion.mjs';
import { readSwarm } from './swarm.mjs';
import { readLead } from './lead.mjs';
import { completeContract } from './contracts.mjs';
import { readResearch } from './research.mjs';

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

function inbox(store, project, actor, input, taskId) {
  store.approvalBinding(project, actor, input);
  requireThat(!project.member_holds?.some(row => sameIdentity(row.member, actor)), 'topology_mismatch');
  const rows = [];
  const deliveries = store.db.prepare(`SELECT body FROM records WHERE kind='delivery'
    AND json_extract(body,'$.project_id')=? AND json_extract(body,'$.state') IN ('queued','claimed')
    AND (? IS NULL OR json_extract(body,'$.task_id')=?) ORDER BY id`);
  for (const { body } of deliveries.iterate(project.project_id, taskId ?? null, taskId ?? null)) {
    const d = JSON.parse(body);
    const retry = d.action === 'review' && d.state === 'claimed';
    if (!retry && d.state !== 'queued' || !['review', 'repair', 'dependency_resolved', 'coordinate_work', 'graph_input'].includes(d.action)
      || !sameIdentity(d.rebound_recipient ?? d.recipient, actor)) continue;
    const task = store.get('task', d.task_id);
    try {
      if (!store.pullCurrent(project, task, d, actor)) continue;
    } catch (error) {
      if (['artifact_changed', 'artifact_unverified', 'artifact_scope', 'artifact_binding', 'question_material', 'graph_dependency'].includes(error.code)
        || d.review_read_grant && ['review_read_scope', 'issue_scope', 'issue_conflict', 'restricted', 'stale_delivery'].includes(error.code)) continue;
      throw error;
    }
    rows.push({ task_id: d.task_id, delivery_id: d.delivery_id, action: d.action, version: d.version, state: d.state,
      revision: task.revision, control_epoch: project.control_epoch, ...(task.line ? { line: task.line } : {}),
      ...(retry ? { resume_run_id: d.run_id } : {}) });
  }
  return rows;
}
function projectSummary({ project_id, team_id, revision, control_epoch, paused, enabled, mode, members, lines, designer }) {
  return { project_id, team_id, revision, control_epoch, paused, enabled, mode, ...(lines ? { lines } : {}),
    ...(designer ? { designer } : {}), members: members.map(({address,role,line}) => ({address,role,...(line ? { line } : {})})) };
}

export function readTask(store, project, command, input) {
  if (Object.hasOwn(input, 'handoff')) {
    const { handoff, task_id, ...identity } = input;
    const allowed = ['project_id', 'actor', 'operation_id', 'control_epoch', 'native_session_id', 'native_pid'];
    requireThat(command === 'show' && handoff === true && typeof task_id === 'string' && task_id.trim()
      && Object.keys(identity).every(key => allowed.includes(key)), 'delivery_scope');
    store.db.exec('BEGIN');
    try {
      const current = store.get('project', project.project_id);
      requireThat(current.control_epoch === project.control_epoch && (input.control_epoch === undefined
        || input.control_epoch === current.control_epoch), 'epoch_conflict');
      const actor = store.member(current, input.actor);
      const own_deliveries = inbox(store, current, actor, input, task_id);
      const task = readTask(store, current, 'show', { ...identity, task_id });
      return { task, own_deliveries };
    } finally { store.db.exec('ROLLBACK'); }
  }
  if (['discussion', 'relations', 'swarm', 'lead'].some(k => Object.hasOwn(input, k))) {
    requireThat(command === 'show' && input.project_id === project.project_id, 'collaboration_scope');
    if (Object.hasOwn(input, 'discussion') || Object.hasOwn(input, 'relations')) return readDiscussion(store, input);
    const allowed = ['project_id', 'task_id', 'actor', 'operation_id', 'control_epoch', 'native_session_id', 'native_pid',
      ...(Object.hasOwn(input, 'swarm') ? ['swarm', 'swarm_id'] : ['lead', 'goal', 'continuity', 'directions'])];
    requireThat(Object.keys(input).every(k => allowed.includes(k)), 'collaboration_scope');
    return Object.hasOwn(input, 'swarm') ? readSwarm(store, input) : readLead(store, input);
  }
  if (Object.hasOwn(input, 'board')) {
    requireThat(command === 'show' && input.project_id === project.project_id, 'board_scope');
    return readBoard(store, input);
  }
  const actor = store.member(project, input.actor), parent = sameIdentity(actor, project.parent);
  if (Object.hasOwn(input, 'research')) {
    requireThat(command === 'show', 'research_scope');
    return readResearch(store, project, actor, input);
  }
  if (Object.hasOwn(input, 'include_tasks')) {
    const allowed = ['include_tasks', 'project_id', 'actor', 'operation_id', 'control_epoch', 'native_session_id', 'native_pid'];
    requireThat(command === 'show' && input.include_tasks === true && (!input.project_id || input.project_id === project.project_id)
      && Object.keys(input).every(key => allowed.includes(key)), 'task_list_scope', 'Use show {"include_tasks":true} alone');
    const tasks = store.db.prepare(`SELECT id AS task_id, json_extract(body,'$.goal') AS goal,
      json_extract(body,'$.state') AS state, json_extract(body,'$.revision') AS revision,
      json_extract(body,'$.owner') AS owner, json_extract(body,'$.reviewer') AS reviewer,
      ${project.lines ? "coalesce(json_extract(body,'$.line'),1) AS line," : ''}
      ${project.designer ? "json_extract(body,'$.design') AS design," : ''}
      json_extract(body,'$.runs[#-1].member.address') AS executor FROM records
      WHERE kind='task' AND json_extract(body,'$.project_id')=? AND (? OR ? IN
        (json_extract(body,'$.owner'),json_extract(body,'$.reviewer'),json_extract(body,'$.responsible'))) ORDER BY id`)
      .all(project.project_id, Number(parent), actor.address);
    return { ...projectSummary(project), tasks };
  }
  if (Object.hasOwn(input, 'own_deliveries')) {
    const allowed = ['own_deliveries', 'project_id', 'actor', 'operation_id', 'native_session_id', 'native_pid', 'control_epoch'];
    requireThat(command === 'show' && input.own_deliveries === true && Object.keys(input).every(key => allowed.includes(key)), 'delivery_scope');
    return inbox(store, project, actor, input);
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
  if (id === undefined && command === 'show' && !input.native_inputs) return projectSummary(project);
  requireThat(typeof id === 'string' && id.trim(), 'task_id_required', 'Provide task_id or list visible tasks with show {"include_tasks":true}');
  const t = store.get('task', id);
  requireThat(t?.project_id === project.project_id, 'unknown_task');
  const owner = actor.address === t.owner, business = owner || parent || [t.reviewer,t.responsible].includes(actor.address);
  const deps = t.dependencies.filter(d => d.provider === actor.address);
  requireThat(business || deps.length, 'task_read_scope');
  if (command === 'show' && (input.run_id || input.output_key !== undefined || input.version !== undefined)) {
    if (!business) {
      const run = t.runs.find(r => r.run_id === input.run_id && r.purpose === 'dependency' && sameIdentity(r.member, actor));
      const late = run && store.lateStop(project, run);
      requireThat(late && input.output_key === undefined && input.version === undefined, 'task_read_scope');
      return { task_id: id, run_id: run.run_id, revision: t.revision, late_stop: late.receipt };
    }
    if (input.run_id) {
      const run = t.runs.find(r => r.run_id === input.run_id);
      requireThat(run, 'run_scope');
      const { run_id, task_id, member, purpose, state, baseline, source_task_revision, control_epoch, constraint_version,
        delivery_id, previous_run_id, dependency_id, dependency_version, contract_snapshot, contract_digest, contract_version, resolved_inputs, graph_input } = run;
      const late = (parent || sameIdentity(actor, member)) && store.lateStop(project, run);
      return { run_id, task_id, member, purpose, state, baseline, source_task_revision, control_epoch, constraint_version,
        ...(late ? { late_stop: late.receipt } : {}),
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
      ...(actor.address === reviewer && t.review_read_delivery_id ? { review_read_delivery_id: t.review_read_delivery_id } : {}),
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
      ...(parent && t.review_read_delivery_id ? { review_read_delivery_id: t.review_read_delivery_id } : {}),
      ...(project.lines ? { line: t.line ?? 1 } : {}),
      ...(t.design ? { design: true } : {}),
      ...(!completeContract(contract) || artifacts.some(a => !a.sha256) ? { legacy_incomplete: true } : {}),
      runs: t.runs.map(({run_id, member, purpose, state, baseline, control_epoch, constraint_version, delivery_id, previous_run_id, dependency_id, dependency_version, last_operation, recovery_from}) => ({run_id, member, purpose, state, baseline, control_epoch, constraint_version, delivery_id, previous_run_id, dependency_id, dependency_version, last_operation, recovery_from})) };
  }
  else value = recoveryContext(store, project.project_id, id, input.max_bytes, owner);
  if (business && command === 'show') {
    if (project.lines) value.line = t.line ?? 1;
    if (t.design) value.design = true;
    if (t.delegation) value.delegation = t.delegation;
    if (t.active_swarm) value.active_swarm = t.active_swarm;
    if (t.swarm_history) value.swarm_history = t.swarm_history;
  }
  if (!value.fingerprint) value.fingerprint = digest(value);
  return input.packet ? { stale: input.packet.fingerprint !== value.fingerprint, context: value } : value;
}
