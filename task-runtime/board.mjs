import { digest, requireThat, sameIdentity, sameSessionLineage } from './store.mjs';

const validText = (s, max) => typeof s === 'string' && s.trim() && s.length <= max && !/[\u0000-\u001f]/u.test(s);
const stepKey = (p, run) => digest([p.project_id, p.control_epoch, run.run_id]);
const summary = text => text.replace(/(?:[A-Za-z]:[\\/]|~?\/|\\\\)\S*/gu, '[…]').slice(0, 120);
const coordinationReasons = new Set(['complete', 'deadline', 'unavailable', 'unowned', 'reconcile', 'review_missing', 'stale_run', 'handoff_held', 'coordinate', 'cycle']);
const busyKinds = new Set(['input', 'prompt', 'tool_call', 'tool_result', 'gate', 'compact']);
function coordinatorState(store, project, grant) {
  const target = grant?.alerts ? grant.member : project.parent;
  const member = project.members.find(m => sameIdentity(m, target));
  if (!member || project.paused || grant?.alerts && grant.control_epoch !== project.control_epoch
    || project.member_holds?.some(h => sameIdentity(h.member, member))) return { status: 'unknown', recipient: null };
  const recipient = member.address, binding = store.get('native', `${project.project_id}:${recipient}`);
  if (!sameIdentity(binding?.member, member) || !binding.connected || !binding.last_event) return { status: 'unknown', recipient };
  const event = binding.last_event;
  const idle = event.kind === 'session_stop' && !binding.pending_settlement && !store.all('task').some(task =>
    task.project_id === project.project_id && task.runs.some(run => sameIdentity(run.member, member)
      && (['running', 'unknown'].includes(run.state) || store.unsettledReason(run))));
  return { recipient, status: idle ? 'idle' : busyKinds.has(event.kind) ? 'busy' : 'unknown', observed_at: event.observed_at };
}

function access(store, project, input) {
  requireThat(project?.mode === 'offline' && project.project_id === input.project_id, 'board_scope');
  const actor = store.member(project, input.actor);
  requireThat(!project.member_holds?.some(row => sameIdentity(row.member, actor)), 'topology_mismatch');
  requireThat(input.control_epoch === undefined || input.control_epoch === project.control_epoch, 'epoch_conflict');
  const parent = sameIdentity(actor, project.parent);
  const grant = store.get('board-grant', project.project_id);
  const delegated = grant?.control_epoch === project.control_epoch && sameIdentity(actor, grant.member);
  return { actor, parent, overview: parent || delegated && grant.summary, alerts: parent || delegated && grant.alerts };
}

// Called inside the business operation transaction, without touching the task revision or its input material.
export function updateBoard(store, project, command, input) {
  const { actor, parent, alerts } = access(store, project, input);
  const { project_id, control_epoch } = project;
  if (command === 'board-grant') {
    requireThat(parent, 'board_parent');
    const version = store.get('board-grant', project_id)?.version ?? 0;
    requireThat(input.expected_revision === project.revision && input.expected_grant_version === version, 'grant_conflict');
    requireThat(typeof input.summary === 'boolean' && typeof input.alerts === 'boolean', 'board_scope');
    const member = input.summary || input.alerts ? store.member(project, input.member) : null;
    const grant = { project_id, control_epoch, version: version + 1, member, summary: input.summary, alerts: input.alerts, by: actor };
    store.put('board-grant-history', digest([project_id, grant.version]), grant);
    store.put('board-grant', project_id, grant);
    return grant;
  }
  if (command === 'board-ack') {
    const notice = store.get('board-notice', input.notice_id);
    requireThat(alerts && notice?.project_id === project_id && notice.control_epoch === control_epoch && notice.state === 'open', 'board_scope');
    if (!notice.seen_at) store.put('board-notice', input.notice_id, { ...notice, seen_at: Date.now(), seen_by: actor.address });
    return { notice_id: input.notice_id, seen: true };
  }
  const task = store.get('task', input.task_id);
  requireThat(task?.project_id === project_id && task.revision === input.expected_revision, 'conflict');
  const run = task.runs.find(r => r.run_id === task.current_run_id);
  requireThat(!project.paused && run?.state === 'running' && run.control_epoch === control_epoch
    && input.run_id === run.run_id && sameIdentity(actor, run.member), 'board_owner');
  const key = stepKey(project, run), prior = store.get('board-steps', key), version = prior?.step_version ?? 0;
  requireThat(input.expected_step_version === version, 'step_conflict', `current=${version}`);
  requireThat(Array.isArray(input.steps) && input.steps.length <= 100, 'board_steps');
  const ids = new Set();
  const steps = input.steps.map(item => {
    requireThat(item && typeof item === 'object', 'board_steps');
    const { id, title, state, blocker, resume, evidence_ref } = item;
    requireThat(validText(id, 64) && !/[\\/]/u.test(id) && !ids.has(id) && validText(title, 100) && ['pending', 'active', 'done', 'blocked'].includes(state)
      && (state !== 'blocked' || validText(blocker, 120) && validText(resume, 120))
      && (evidence_ref === undefined || validText(evidence_ref, 128)), 'board_steps');
    ids.add(id);
    return { id, title: summary(title), state, ...(state === 'blocked' ? { blocker: summary(blocker), resume: summary(resume) } : {}),
      ...(evidence_ref ? { evidence_ref: digest(evidence_ref) } : {}) };
  });
  if (prior && digest(prior.steps) === digest(steps)) return prior;
  const record = { project_id, control_epoch, run_id: run.run_id, task_id: task.task_id, by: actor.address,
    step_version: version + 1, updated_at: Date.now(), source: 'self_report', steps };
  store.put('board-steps', key, record);
  return record;
}

function changeTimes(store, id, prior) {
  const latest = new Map(prior?.change_times);
  const changes = store.db.prepare(`SELECT json_extract(body,'$.task_id') AS task_id,
    json_extract(body,'$.occurred_at') AS at FROM events
    WHERE seq > ? AND json_extract(body,'$.project_id')=? ORDER BY seq`);
  for (const row of changes.iterate(prior?.cursor ?? 0, id)) if (row.task_id) latest.set(row.task_id, row.at);
  return latest;
}

export function snapshot(store, project, now, latest = new Map()) {
  const id = project.project_id;
  const tasks = store.all('task').filter(t => t.project_id === id);
  const available = new Set(project.members.filter(m => {
    const native = store.get('native', `${id}:${m.address}`);
    return !project.member_holds?.some(h => sameIdentity(h.member, m))
      && (!native || sameIdentity(native.member, m) && native.connected);
  }).map(m => m.address));
  const deliveries = Map.groupBy(store.all('delivery').filter(d => d.project_id === id && d.category === 'necessary'), d => d.task_id);
  const approvals = new Set(store.all('input-approval').filter(a => a.project_id === id && a.state === 'pending'
    && a.control_epoch === project.control_epoch && a.expires_at > now && sameIdentity(a.parent, project.parent)).map(a => a.task_id));
  const rows = tasks.map(task => {
    const { task_id, owner, reviewer, responsible, revision } = task;
    const run = task.runs.find(r => r.run_id === task.current_run_id);
    const pending = task.dependencies.filter(d => d.state !== 'satisfied');
    const waiting = pending.map(d => ({ provider: d.provider, condition: summary(d.condition), dependency_id: d.id, version: d.version, deadline: d.deadline }));
    const outbox = deliveries.get(task_id) ?? [];
    const version = task.artifacts.at(-1)?.version ?? null;
    let state = task.state, next = owner, reason = null;
    if (task.runs.some(r => {
      const hold = store.unsettledReason(r);
      return r.state === 'unknown' || hold && !(r.state === 'running' && hold === 'tool_pending');
    }) || outbox.some(d => d.state === 'unknown')) {
      state = 'unknown'; reason = 'reconcile'; next = project.parent.address;
    } else if (state === 'done') {
      const review = task.reviews.at(-1);
      const currentReviewer = project.members.find(member => member.address === reviewer);
      if (!version || review?.result !== 'pass' || review.version !== version || reviewer === owner
        || !sameSessionLineage(review.reviewer, currentReviewer, project)
        || run?.purpose !== 'review' || run.state !== 'completed' || review.run_id !== run.run_id || !sameIdentity(review.reviewer, run.member)) {
        state = 'unknown'; reason = 'review_missing';
      } else if (task.notify_parent_result && !outbox.some(d => store.resultNoticeCurrent(d, task, project) && d.state === 'fulfilled'
        && d.consumption?.version === version && d.consumption.review_event_id === review.event_id && sameIdentity(d.consumption.actor, project.parent))) state = 'awaiting_receipt';
      next = state === 'done' ? null : project.parent.address;
    } else if (task.active_swarm) {
      const swarm = store.get('swarm', task.active_swarm);
      const finished = swarm.branches.every(b => ['done', 'cancelled'].includes(store.get('task', b.task_id)?.state));
      state = finished ? 'awaiting_integration' : 'delegated';
      next = task.responsible;
      if (swarm.control_epoch !== project.control_epoch || swarm.baseline.revision !== revision) reason = 'coordinate';
    } else if (state === 'cancelled') next = null;
    else if (approvals.has(task_id)) { state = 'awaiting_approval'; next = project.parent.address; }
    else if (run?.state === 'running') {
      next = run.member.address;
      if (run.control_epoch !== project.control_epoch || !project.members.some(m => sameIdentity(m, run.member))) {
        state = 'unknown'; reason = 'stale_run';
      } else state = 'executing';
    } else if (state === 'review') next = reviewer;
    else if (state === 'waiting') {
      const question = task.questions?.find(q => !['answered', 'superseded'].includes(q.state));
      if (question) waiting.push({ provider: project.parent.address, condition: 'question_answer', question_ref: digest(question.question_id) });
      next = waiting[0]?.provider;
      if (!next || pending.some(d => !d.condition || !d.provider)) reason = 'unowned';
      else if (pending.some(d => d.deadline && d.deadline <= now)) {
        reason = 'deadline';
        next = pending.filter(d => d.deadline && d.deadline <= now).sort((a, b) => a.deadline - b.deadline)[0].provider;
      }
      else {
        const missing = pending.find(d => d.provider_health || !available.has(d.provider));
        if (missing) { reason = 'unavailable'; next = missing.provider; }
      }
    } else if (state === 'needs_coordination') { next = project.parent.address; reason = 'coordinate'; }
    else if (state !== 'ready') { state = 'stopped'; reason = 'unowned'; }
    if (!reason && !['done', 'cancelled'].includes(state) && !available.has(next)) reason = 'unavailable';
    if (!reason && outbox.some(d => ['held', 'failed'].includes(d.state) && d.revision === revision)) reason = 'handoff_held';
    if (project.paused && state === 'executing') state = 'stopped';
    const shared = run && store.get('board-steps', stepKey(project, run));
    return { task_id, stage_id: task.stage_id ?? null, goal: summary(task.goal), owner, responsible, reviewer, revision, state,
      executor: state === 'executing' ? run.member.address : null, next_owner: next ?? null, waiting, reason, version,
      steps: shared ? { ...shared, done: shared.steps.filter(s => s.state === 'done').length, total: shared.steps.length } : null,
      changed_at: latest.get(task_id) ?? null, evidence_ref: digest([id, task_id, revision, run?.run_id, version]), source: 'runtime' };
  });
  markCycles(rows);
  return rows;
}

// Prune open wait routes individually. An independent external wait must not erase a sibling cycle.
function markCycles(rows) {
  const routes = Map.groupBy(rows.filter(r => r.state === 'waiting' && !r.reason), r => r.owner);
  let previous;
  do {
    previous = routes.size;
    for (const [owner, tasks] of routes) {
      const closed = tasks.filter(t => t.waiting.every(d => routes.has(d.provider)));
      if (!closed.length) routes.delete(owner);
      else if (closed.length !== tasks.length) routes.set(owner, closed);
    }
  } while (routes.size !== previous);

  // Tarjan visits each cycle before its upstream dependants. Only the core determines the incident ID.
  const nodes = new Map(), stack = [];
  function visit(owner) {
    const node = { owner, index: nodes.size, low: nodes.size, active: true };
    nodes.set(owner, node); stack.push(node);
    for (const row of routes.get(owner)) for (const { provider } of row.waiting) {
      const target = nodes.get(provider);
      if (!target) node.low = Math.min(node.low, visit(provider).low);
      else if (target.active) node.low = Math.min(node.low, target.index);
    }
    if (node.low !== node.index) return node;
    const component = new Set();
    let current;
    do {
      current = stack.pop(); current.active = false; component.add(current.owner);
    } while (current !== node);
    const core = [], upstream = [];
    for (const member of component) for (const row of routes.get(member)) for (const dep of row.waiting) {
      if (component.has(dep.provider)) core.push(digest([member, row.task_id, dep.provider, dep.dependency_id, dep.version]));
      else upstream.push(nodes.get(dep.provider).cause);
    }
    const cause = core.length ? digest(core.sort()) : upstream.sort()[0];
    for (const member of component) {
      nodes.get(member).cause = cause;
      for (const row of routes.get(member)) { row.reason = 'cycle'; row.cause = cause; }
    }
    return node;
  }
  for (const member of routes.keys()) if (!nodes.has(member)) visit(member);
}

function nextCheck(rows, now) {
  let next = null;
  for (const row of rows) if (row.state === 'waiting') for (const wait of row.waiting) {
    if (wait.deadline > now && (!next || wait.deadline < next)) next = wait.deadline;
  }
  return next;
}

function eventCursor(store) {
  return store.db.prepare('SELECT coalesce(max(seq),0) AS seq FROM events').get().seq;
}

export function readBoard(store, input) {
  const allowed = ['board','project_id','actor','operation_id','control_epoch','native_pid','native_session_id','owner','task_id','stage_id','offset'];
  const offset = input.offset ?? 0;
  requireThat(input.board === true && Number.isSafeInteger(offset) && offset >= 0 && Object.keys(input).every(k => allowed.includes(k)), 'board_scope');
  store.db.exec('BEGIN');
  try {
    const project = store.get('project', input.project_id);
    const { actor, overview, alerts } = access(store, project, input);
    const now = Date.now(), rows = [];
    const monitor = store.get('board-monitor', project.project_id);
    const latest = changeTimes(store, project.project_id, monitor);
    for (const r of snapshot(store, project, now, latest)) {
      if (input.owner && r.owner !== input.owner || input.task_id && r.task_id !== input.task_id || input.stage_id && r.stage_id !== input.stage_id) continue;
      if (overview || [r.owner, r.responsible, r.reviewer, r.executor].includes(actor.address)) rows.push(r);
      else {
        const waiting = r.waiting.filter(d => d.provider === actor.address);
        if (waiting.length) rows.push({ task_id: r.task_id, state: 'waiting', waiting, next_owner: actor.address });
      }
    }
    const mine = r => r.next_owner === actor.address || r.waiting.some(d => d.provider === actor.address);
    const rank = row => row.reason ? 0 : mine(row) ? 1 : 2;
    rows.sort((a,b) => rank(a) - rank(b) || a.task_id.localeCompare(b.task_id));
    const monitorCurrent = monitor?.control_epoch === project.control_epoch && monitor.cursor === eventCursor(store)
      && monitor.grant_version === (store.get('board-grant', project.project_id)?.version ?? 0)
      && (!monitor.next_check_at || monitor.next_check_at > now);
    const visibleTasks = new Set(rows.map(row => row.task_id));
    const notices = alerts && monitor?.control_epoch === project.control_epoch
      ? Object.values(monitor.open).map(key => store.get('board-notice', key))
        .filter(notice => overview || notice?.tasks?.some(task_id => visibleTasks.has(task_id)))
        .map(notice => {
          if (overview && monitorCurrent) return notice;
          if (overview) return { ...notice, prompt_intent: undefined, freshness: 'stale' };
          const tasks = notice.tasks.filter(task_id => visibleTasks.has(task_id));
          const basis = notice.basis && { ...notice.basis, ...(Array.isArray(notice.basis.tasks) ? { tasks: notice.basis.tasks.filter(task_id => visibleTasks.has(task_id)) } : {}) };
          return { ...notice, tasks, basis, prompt_intent: undefined, ...(monitorCurrent ? {} : { freshness: 'stale' }) };
        }) : [];
    const stages = [...Map.groupBy(rows, row => row.stage_id ?? null)].map(([stage_id, items]) =>
      ({ stage_id, total: items.length, done: items.filter(r => r.state === 'done' && !r.reason).length }));
    return { mode: 'snapshot', paused: project.paused, control_epoch: project.control_epoch, observed_at: now,
      last_check_at: overview && monitorCurrent ? monitor.checked_at : null,
      stages, total: rows.length, pending: rows.filter(mine).length, risks: rows.filter(r => r.reason).length,
      next_check_at: nextCheck(rows, now), rows: rows.slice(offset, offset + 20), next_offset: offset + 20 < rows.length ? offset + 20 : null, notices };
  } finally { store.db.exec('ROLLBACK'); }
}

// One writer per database. The event cursor and local notices commit together, never send a message.
export function checkBoard(store, input) {
  const { project_id, control_epoch } = input;
  requireThat(input.busy === undefined && input.idle === undefined && input.online === undefined
    && input.delivered === undefined && input.sent === undefined, 'board_scope');
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const project = store.get('project', project_id);
    requireThat(access(store, project, input).parent && project.control_epoch === control_epoch, 'board_parent');
    const grant = store.get('board-grant', project_id), grant_version = grant?.version ?? 0;
    const now = Date.now(), prior = store.get('board-monitor', project_id), coordinator = coordinatorState(store, project, grant);
    const cursor = eventCursor(store), coordinatorStatus = coordinator.status;
    if (prior?.cursor === cursor && prior.control_epoch === control_epoch && prior.grant_version === grant_version && prior.coordinator_status === coordinatorStatus
      && (!prior.next_check_at || prior.next_check_at > now)) {
      store.db.exec('COMMIT'); return { notices: [], prompt_intents: [], next_check_at: prior.next_check_at };
    }
    const latest = changeTimes(store, project_id, prior);
    const rows = snapshot(store, project, now, latest), next_check_at = nextCheck(rows, now);
    const groups = new Map(), notices = [], prompt_intents = [];
    for (const row of rows) if (row.reason) {
      if (row.reason === 'deadline') {
        for (const { dependency_id, version, deadline, provider } of row.waiting) if (deadline && deadline <= now) {
          const cause = { task_id: row.task_id, dependency_id, version, deadline, provider };
          groups.set(digest([project_id, control_epoch, 'deadline', cause]), { reason: 'deadline', cause, tasks: [row.task_id] });
        }
        continue;
      }
      const cause = row.cause ?? (row.reason === 'unavailable' ? row.next_owner : row.task_id);
      const key = digest([project_id, control_epoch, row.reason, cause]);
      if (!groups.has(key)) groups.set(key, { reason: row.reason, cause, tasks: [] });
      groups.get(key).tasks.push(row.task_id);
    }
    const settled = rows.length && rows.every(r => r.state === 'done' && !r.reason && !r.waiting.length);
    if (settled
      && !store.all('reservation').some(r => r.project_id === project_id && r.active)
      && !store.all('exception').some(r => r.project_id === project_id && r.state === 'open')
      && !store.all('issue').some(r => r.project_id === project_id && r.state !== 'closed')
      && !store.all('delivery').some(d => d.project_id === project_id && d.category === 'necessary'
        && !['fulfilled', 'superseded'].includes(d.state)) && !store.pendingInputs(project_id).snapshot.events.length) {
      groups.set(digest([project_id, control_epoch, 'complete']), { reason: 'complete', cause: 'project', tasks: rows.map(r => r.task_id) });
    }
    const open = {}, batches = new Map();
    const stalled = rows.every(row => ['done', 'cancelled'].includes(row.state) || row.reason === 'cycle');
    for (const [key, group] of groups) {
      const priorId = prior?.open[key];
      const notice_id = priorId ?? digest([key, cursor, now]);
      open[key] = notice_id;
      const tier = group.reason === 'cycle' && stalled ? 'P0' : coordinationReasons.has(group.reason) ? 'P1' : 'P2';
      const tasks = group.tasks.sort();
      const notice = priorId ? store.get('board-notice', priorId) : { project_id, control_epoch, notice_id,
        state: 'open', reason: group.reason, tier, opened_at: now,
        basis: { reason: group.reason, cause: group.cause, tasks: [...tasks], observed_at: now }, prompt_state: tier === 'P2' ? 'suppressed' : 'pending' };
      const updated = { ...notice, tier, tasks, basis: { ...notice.basis, tasks } };
      const handover = notice.prompt_intent && notice.prompt_intent.recipient !== coordinator.recipient;
      if (handover || notice.tier !== tier) {
        const escalate = tier === 'P0' && notice.tier !== tier;
        updated.prompt_state = escalate || !notice.seen_at && (handover || notice.prompt_state !== 'prompted') ? 'pending' : 'prompted';
        delete updated.prompt_intent;
        delete updated.prompted_at;
      }
      if (!priorId && tier !== 'P2') notices.push(updated);
      // Keep previously issued batches distinct. A changed impact list must refresh every surviving copy.
      const batch = tier === 'P0' ? notice_id : updated.prompt_intent?.intent_id ?? updated.prompt_state;
      if (!batches.has(batch)) batches.set(batch, []);
      batches.get(batch).push({ prior: priorId && notice, updated });
    }
    for (const [key, id] of Object.entries(prior?.open ?? {})) if (!open[key]) {
      const notice = store.get('board-notice', id);
      if (notice) store.put('board-notice', id, { ...notice, state: 'closed', closed_at: now, prompt_intent: undefined });
    }
    const idle = coordinator.status === 'idle';
    for (const batch of batches.values()) {
      const first = batch[0].updated, { tier, prompt_state } = first;
      const urgent = tier === 'P0';
      const issue = prompt_state === 'pending' && (urgent || idle) || prompt_state === 'deferred' && idle;
      let intent;
      if (issue || first.prompt_intent) {
        const items = batch.map(row => row.updated), ids = items.map(n => n.notice_id).sort();
        const intent_id = first.prompt_intent?.intent_id ?? digest(urgent ? ['board-intent', first.notice_id]
          : ['board-intent', project_id, control_epoch, ids]);
        intent = { intent_id, kind: 'coordination', tier, recipient: coordinator.recipient, grant_version,
          state: idle ? 'ready' : 'pending', wake: idle, interrupt: false, delivery: 'local',
          ...(urgent ? { notice_id: first.notice_id, tasks: first.tasks, basis: first.basis }
            : { notice_ids: ids, tasks: [...new Set(items.flatMap(n => n.tasks))].sort(), basis: items.map(n => n.basis) }) };
        if (issue) prompt_intents.push(intent);
      }
      for (const { prior, updated } of batch) {
        const current = intent ? { ...updated, prompt_intent: intent } : updated;
        if (issue) {
          current.prompt_state = idle ? 'prompted' : 'deferred';
          if (idle) current.prompted_at = now;
        }
        if (!prior || digest(prior) !== digest(current)) store.put('board-notice', current.notice_id, current);
      }
    }
    store.put('board-monitor', project_id, { control_epoch, open, cursor, change_times: [...latest], checked_at: now,
      next_check_at, grant_version, coordinator_status: coordinatorStatus, coordinator_observed_at: coordinator.observed_at });
    store.db.exec('COMMIT'); return { notices, prompt_intents, next_check_at };
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
}
