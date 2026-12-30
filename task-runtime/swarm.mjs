import { randomUUID } from 'node:crypto';
import { completeContract } from './contracts.mjs';
import { digest, requireAuthority, requireThat, sameIdentity } from './store.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const amount = value => Number.isSafeInteger(value) && value >= 0;
const contains = (scopes, path) => scopes.some(scope => scope === '.' || path === scope || path.startsWith(`${scope}/`));
const canonical = path => text(path) && !/[\\\x00-\x1f:]/u.test(path) && (path === '.' || path.split('/').every(part => part && part !== '.' && part !== '..'));
const denied = (task, actions) => task.constraints.some(c => c.active && c.denied_actions.some(action => actions.includes(action)));
const busy = (store, task) => task.runs.some(run => run.state === 'running' || store.unsettledReason(run)) || store.rpcResourceHold(task.task_id);
const allowed = (project, member) => member && !project.member_holds?.some(h => sameIdentity(h.member, member));
const isParticipant = (p, t, actor) => sameIdentity(actor, p.parent) || [t.owner, t.reviewer, t.responsible].includes(actor.address);

function open(store, p, root, actor, i) {
  requireThat(sameIdentity(actor, p.parent), 'swarm_parent');
  requireThat(!root.delegation && !root.active_swarm && root.state === 'ready' && !busy(store, root)
    && !store.waitingOn(root) && !store.currentContinuation(root) && completeContract(root.contract), 'swarm_state');
  requireThat(!denied(root, ['work', 'delegate', 'read', 'automatic']), 'restricted');
  requireAuthority(root, p);
  requireThat(!store.all('delivery').some(d => d.task_id === root.task_id && ['dispatching', 'unknown', 'host_accepted'].includes(d.state)), 'delivery_unknown');
  const { directions, max_parallel, max_depth, budget_minor } = i;
  requireThat(Array.isArray(directions) && directions.length >= 2 && max_depth === 1
    && Number.isSafeInteger(max_parallel) && max_parallel > 0 && max_parallel <= directions.length, 'swarm_limits');
  requireThat(amount(budget_minor), 'swarm_budget');
  const responsible = p.members.find(m => m.address === root.responsible);
  const qa = p.members.find(m => m.address === root.reviewer);
  requireThat(allowed(p, responsible) && allowed(p, qa) && qa.role === 'tester' && qa.session_id !== responsible.session_id, 'swarm_identity');
  const swarm_id = randomUUID(), members = new Set([p.parent.session_id, responsible.session_id, qa.session_id,
    p.members.find(m => m.address === root.owner).session_id]);
  const scope = root.contract.body, original = scope.resources.length ? scope.resources : ['.'];
  let reserved_minor = 0;
  const branches = [];
  for (const direction of directions) {
    const member = store.member(p, direction?.member);
    requireThat(allowed(p, member) && member.role === 'developer' && !members.has(member.session_id), 'swarm_identity');
    members.add(member.session_id);
    const { task_id, goal, limit_minor, resources = original, write_scope = [] } = direction;
    requireThat(amount(limit_minor) && limit_minor <= budget_minor - reserved_minor, 'swarm_budget');
    reserved_minor += limit_minor;
    requireThat(Array.isArray(resources) && resources.length && resources.every(path => canonical(path)
      && contains(original, path) && contains(scope.read_scope, path)), 'swarm_scope');
    requireThat(Array.isArray(write_scope) && write_scope.every(path => canonical(path) && contains(resources, path)
      && contains(scope.write_scope, path) && !denied(root, ['write', 'edit'])), 'swarm_scope');
    const child = store.apply('create', { operation_id: randomUUID(), actor, project_id: p.project_id, control_epoch: p.control_epoch,
      expected_revision: 0, task_id, related_task: root.task_id, goal, source: `swarm:${swarm_id}`,
      next_action: goal, acceptance: [goal], owner: member.address, responsible: root.responsible, reviewer: root.reviewer,
      resources, contract: { read_scope: resources, write_scope } });
    child.delegation = { swarm_id, limit_minor, spent_minor: 0 };
    store.put('task', task_id, child);
    branches.push({ task_id, member, contract_digest: child.contract.digest });
  }
  root.active_swarm = swarm_id;
  return { project_id: p.project_id, swarm_id, task_id: root.task_id, state: 'open', control_epoch: p.control_epoch,
    parent: actor, responsible, reviewer: qa, max_parallel, max_depth, budget_minor, reserved_minor, branches,
    baseline: { revision: root.revision, version: root.artifacts.at(-1)?.version ?? null, contract_digest: root.contract.digest,
      constraint_version: root.constraint_version, notify_parent_result: root.notify_parent_result === true }, source: i.source };
}

function tasks(store, swarm) {
  return swarm.branches.map(b => {
    const task = store.get('task', b.task_id);
    requireThat(task?.project_id === swarm.project_id && task.related_task === swarm.task_id
      && task.delegation?.swarm_id === swarm.swarm_id && task.contract.digest === b.contract_digest, 'swarm_binding');
    return task;
  });
}

// Called inside the existing transaction. Branches use normal claim, reservation, deliver and independent review.
export function guardDelegation(store, p, task, actor, command, i) {
  if (task.active_swarm) {
    requireThat(['constraint', 'cancel', 'operation', 'end'].includes(command), 'swarm_pending');
    if (command === 'cancel') cancelBranches(store, p, store.get('swarm', task.active_swarm), actor, i);
    return;
  }
  const swarm = store.get('swarm', task.delegation.swarm_id);
  requireThat(swarm?.project_id === p.project_id && swarm.state !== 'integrated', 'swarm_binding');
  if (['operation', 'end'].includes(command)) return;
  if (command === 'cancel') {
    requireThat(sameIdentity(actor, p.parent) && text(i.source), 'swarm_parent');
    return;
  }
  requireThat(['claim', 'deliver', 'review', 'redeliver', 'recover', 'coordinate', 'coverage'].includes(command), 'swarm_scope');
  const root = store.get('task', swarm.task_id), branch = swarm.branches.find(b => b.task_id === task.task_id);
  requireThat(p.mode === 'offline' && !p.paused && swarm.control_epoch === p.control_epoch && swarm.state === 'open'
    && root?.active_swarm === swarm.swarm_id && root.state === 'ready' && root.revision === swarm.baseline.revision
    && root.contract.digest === swarm.baseline.contract_digest && root.constraint_version === swarm.baseline.constraint_version
    && branch?.contract_digest === task.contract.digest && task.owner === branch.member.address
    && task.reviewer === swarm.reviewer.address && sameIdentity(p.parent, swarm.parent), 'swarm_stale');
  requireAuthority(root, p);
  if (command === 'recover') requireThat(!busy(store, task), 'swarm_pending');
  if (command === 'claim') {
    requireThat(tasks(store, swarm).filter(t => t.task_id !== task.task_id && busy(store, t)).length < swarm.max_parallel, 'swarm_parallel');
    if (task.state === 'ready') requireThat(sameIdentity(actor, branch.member), 'swarm_identity');
    if (task.state === 'review') requireThat(sameIdentity(actor, swarm.reviewer), 'swarm_identity');
    const handoff = store.all('delivery').find(d => d.task_id === task.task_id && ['review', 'repair'].includes(d.action)
      && d.revision === task.revision && !['fulfilled', 'superseded'].includes(d.state));
    if (handoff) requireThat(i.delivery_id === handoff.delivery_id, 'delivery_required');
  }
  if (command === 'deliver') {
    requireThat(sameIdentity(actor, branch.member) && !task.runs.some(r => store.unsettledReason(r)), 'swarm_identity');
    const { limit_minor, spent_minor } = task.delegation;
    requireThat(amount(i.cost_minor) && i.cost_minor <= limit_minor - spent_minor, 'swarm_budget');
    requireThat(text(i.conclusion) && Array.isArray(i.open_items) && i.open_items.every(text) && text(i.check), 'swarm_report');
    const changes = i.changes ?? [];
    requireThat(Array.isArray(changes) && changes.every(c => canonical(c?.path) && c.path !== '.'
      && contains(task.contract.body.write_scope, c.path) && typeof c.content === 'string')
      && new Set(changes.map(c => c.path)).size === changes.length, 'swarm_scope');
    // Only store proposals. No command, model invocation or direct repository write is delegated.
    const report = { conclusion: i.conclusion, open_items: i.open_items, evidence: i.check, cost_minor: i.cost_minor,
      changes: changes.map(({path, content}) => ({path, content})) };
    const reference = `report:${digest(report)}`;
    requireThat(i.artifact === undefined && i.sha256 === undefined, 'swarm_report');
    i.artifact = reference;
    task.delegation.spent_minor += i.cost_minor;
    (task.delegation.reports ??= []).push({ version: i.version, reference, ...report });
  }
}

function cancelBranches(store, p, swarm, actor, i) {
  requireThat(sameIdentity(actor, p.parent) && text(i.source), 'swarm_parent');
  for (const task of tasks(store, swarm)) {
    if (!['done', 'cancelled'].includes(task.state)) store.apply('cancel', { ...i, task_id: task.task_id,
      operation_id: randomUUID(), expected_revision: task.revision });
  }
  swarm.state = 'stopped';
  store.put('swarm', swarm.swarm_id, swarm);
}

export function updateSwarm(store, p, actor, command, i) {
  requireThat(p.mode === 'offline' && !p.file_access && text(i.source), 'swarm_scope');
  const root = store.get('task', i.task_id);
  requireThat(root?.project_id === p.project_id && i.expected_revision === root.revision, 'conflict');
  requireThat(!p.paused || command === 'swarm-cancel', 'paused');
  let swarm;
  if (command === 'swarm-open') swarm = open(store, p, root, actor, i);
  else {
    requireThat(root.active_swarm && root.active_swarm === i.swarm_id, 'swarm_binding');
    swarm = store.get('swarm', root.active_swarm);
    if (command === 'swarm-cancel') cancelBranches(store, p, swarm, actor, i);
    else {
      requireThat(command === 'swarm-integrate' && sameIdentity(actor, swarm.responsible) && actor.address === root.responsible
        && text(i.summary) && text(i.next_action), 'swarm_responsible');
      const children = tasks(store, swarm);
      const results = children.map(task => {
        requireThat(!busy(store, task) && !store.get('reservation', `${p.project_id}:${task.task_id}`)?.active, 'swarm_pending');
        if (task.state === 'cancelled') return { task_id: task.task_id, cancelled: true, open_items: [task.goal], source: task.cancel_source };
        const report = task.delegation.reports?.at(-1), review = task.reviews.at(-1);
        requireThat(task.state === 'done' && report && report.reference === task.artifacts.at(-1)?.artifact
          && review?.result === 'pass' && review.version === report.version && sameIdentity(review.reviewer, swarm.reviewer), 'swarm_pending');
        return { task_id: task.task_id, ...report, review_run_id: review.run_id };
      });
      const cancelled = new Set(children.filter(t => t.state === 'cancelled').map(t => t.task_id));
      for (const d of store.all('delivery')) {
        if (d.project_id !== p.project_id || !children.some(t => t.task_id === d.task_id) || ['fulfilled', 'superseded'].includes(d.state)) continue;
        requireThat(!['unknown', 'dispatching', 'host_accepted'].includes(d.state), 'delivery_unknown');
        requireThat(cancelled.has(d.task_id) && d.attempt === 0, 'swarm_pending');
        store.put('delivery', d.delivery_id, { ...d, state: 'superseded', reconciliation: i.source });
      }
      requireThat(Array.isArray(i.results) && digest(i.results) === digest(results.map(r => [r.task_id, r.reference ?? null])), 'swarm_results');
      swarm.state = 'integrated';
      swarm.integration = { by: actor.address, summary: i.summary, next_action: i.next_action, source: i.source, results,
        spent_minor: children.reduce((sum, task) => sum + task.delegation.spent_minor, 0) };
      delete root.active_swarm;
      (root.swarm_history ??= []).push(swarm.swarm_id);
    }
  }
  // The parent task's business revision and any existing repair receipt stay intact.
  store.put('swarm', swarm.swarm_id, swarm);
  store.put('task', root.task_id, root);
  store.event(command, i, root, p);
  return { task_id: root.task_id, swarm_id: swarm.swarm_id, state: swarm.state, revision: root.revision,
    branches: swarm.branches.map(b => b.task_id), reserved_minor: swarm.reserved_minor };
}

export function readSwarm(store, input) {
  store.db.exec('BEGIN');
  try {
    const p = store.get('project', input.project_id), root = store.get('task', input.task_id);
    requireThat(p?.mode === 'offline' && root?.project_id === p.project_id && input.swarm === true, 'swarm_scope');
    const actor = store.member(p, input.actor);
    requireThat(allowed(p, actor) && (input.control_epoch === undefined || input.control_epoch === p.control_epoch), 'swarm_identity');
    const id = input.swarm_id ?? root.active_swarm ?? root.swarm_history?.at(-1);
    const swarm = id && store.get('swarm', id);
    requireThat(swarm?.task_id === root.task_id && swarm.project_id === p.project_id, 'swarm_binding');
    requireThat(!denied(root, ['read']), 'restricted');
    const overview = isParticipant(p, root, actor);
    const branches = tasks(store, swarm).filter(t => overview || swarm.branches.some(b => b.task_id === t.task_id && sameIdentity(b.member, actor)))
      .map(t => ({ task_id: t.task_id, owner: t.owner, state: t.state, revision: t.revision, goal: t.goal,
        limit_minor: t.delegation.limit_minor, spent_minor: t.delegation.spent_minor, report: t.delegation.reports?.at(-1) }));
    requireThat(branches.length, 'swarm_identity');
    return { task_id: root.task_id, swarm_id: id, state: swarm.state, baseline: swarm.baseline, branches,
      ...(overview ? { max_parallel: swarm.max_parallel, max_depth: swarm.max_depth, budget_minor: swarm.budget_minor,
        reserved_minor: swarm.reserved_minor, results: branches.map(b => [b.task_id, b.state === 'done' ? b.report.reference : null]),
        integration: swarm.integration } : {}) };
  } finally { store.db.exec('ROLLBACK'); }
}
