// Read the same project and obligations as the shipped Runtime. No host actions here.
import { readFileSync } from 'node:fs';
import { TaskStore, sameIdentity, requireThat, seatKey } from '../task-runtime/store.mjs';

function boundMember(store, project, terminal, core) {
  const member = project.members.find(m => m.address === terminal.address);
  const native = store.get('native', `${project.project_id}:${terminal.address}`);
  requireThat(member && member.core_id === core && member.machine === 'local' && member.created_ms === terminal.created_ms
    && terminal.state === 'live' && terminal.status?.app === member.harness
    && terminal.foreground?.cwd === (member.cwd ?? project.repo) && native?.connected
    && native.pid === terminal.foreground.pid && sameIdentity(native.member, member)
    && !project.member_holds?.some(h => sameIdentity(h.member, member)), 'binding_mismatch');
  return member;
}

function availability(store, project, member) {
  const id = project.project_id, address = member.address;
  const rows = kind => store.all(kind).filter(row => row.project_id === id);
  const tasks = rows('task').filter(t => [t.owner, t.reviewer, t.responsible, t.reconciliation?.owner].includes(address)
    || t.runs.some(run => sameIdentity(run.member, member)) || t.dependencies.some(d => d.provider === address));
  const ids = new Set(tasks.map(t => t.task_id));
  const deliveries = rows('delivery').filter(d => ids.has(d.task_id) || d.sender === address || d.recipient.address === address);
  if (deliveries.some(d => ['dispatching', 'unknown'].includes(d.state))
    || tasks.some(t => t.runs.some(r => r.state === 'unknown' || store.unsettledReason(r))
      || store.rpcResourceHold(t.task_id) || store.hasPendingRpcTool(t.task_id))) return 'reconcile';
  if (rows('swarm').some(s => s.state !== 'integrated' && (sameIdentity(s.responsible, member)
      || s.branches.some(b => sameIdentity(b.member, member))))) return 'wait';
  if (store.get('native', `${id}:${address}`)?.pending_settlement
    || store.pendingInputs(id).snapshot.events.some(e => e.session === member.session_id || ids.has(e.fields.captured?.task_id))
    || deliveries.some(d => !['fulfilled', 'superseded'].includes(d.state))
    || rows('reservation').some(r => ids.has(r.task_id) && r.active)
    || rows('exception').some(e => ids.has(e.task_id) && e.state === 'open')
    || rows('issue').some(i => i.state !== 'closed' && (i.owner === address || i.wait?.provider === address))
    || rows('input-approval').some(a => a.state === 'pending' && (ids.has(a.task_id) || sameIdentity(a.member, member)))) return 'wait';
  let returned = false;
  for (const t of tasks) {
    const artifact = t.artifacts.at(-1), review = t.reviews.at(-1);
    if (t.state !== 'done' || !artifact || review?.result !== 'pass' || review.version !== artifact.version
      || review.reviewer?.address !== t.reviewer || t.owner === t.reviewer || artifact.remaining.length
      || t.runs.some(r => ['running', 'waiting', 'cancel_requested'].includes(r.state))
      || t.dependencies.some(d => d.state !== 'satisfied')
      || t.questions?.some(q => !['answered', 'superseded'].includes(q.state))) return 'wait';
    if (t.notify_parent_result && !deliveries.some(d => store.resultNoticeCurrent(d, t, project)
      && d.state === 'fulfilled' && d.consumption?.version === artifact.version
      && d.consumption.review_event_id === review.event_id && sameIdentity(d.consumption.actor, project.parent))) return 'wait';
    if (t.runs.some(r => sameIdentity(r.member, member) && r.state === 'completed'
      && (r.run_id === artifact.run_id || r.run_id === review.run_id))) returned = true;
  }
  return returned ? 'returned' : 'free';
}

function foreignObligation(store, project, member) {
  for (const other of store.all('project')) {
    if (other.project_id === project.project_id || !sameIdentity(other.parent, project.parent)) continue;
    const otherMember = other.members.find(candidate => sameIdentity(candidate, member));
    if (otherMember && availability(store, other, otherMember) !== 'free') return true;
  }
  return false;
}

function inspect(store, { project_id, core, parent, child }) {
  const project = store.get('project', project_id);
  requireThat(project?.mode === 'live' && !project.paused && project.project_id === project_id, 'project_unavailable');
  const controller = boundMember(store, project, parent, core);
  requireThat(sameIdentity(controller, project.parent), 'parent_mismatch');
  const result = { control_epoch: project.control_epoch, parent_session: controller.session_id };
  if (!child) return result;
  if (child.state === 'finished') {
    const old = project.members.find(m => m.address === child.address);
    const binding = old && store.get('native', `${project_id}:${old.address}`);
    requireThat(!project.enabled && old && old.core_id === core && old.machine === 'local' && old.harness === 'omp'
      && old.created_ms === child.created_ms && child.parent === parent.address && old.address !== parent.address
      && sameIdentity(binding?.member, old) && !store.rpcBinding(project, old) && !foreignObligation(store, project, old)
      && !store.all('task').some(t => t.project_id === project_id && t.runs.some(r => r.state === 'running' && sameIdentity(r.member, old))), 'member_recovery');
    return { ...result, role: seatKey(old), session_id: old.session_id };
  }
  const member = boundMember(store, project, child, core);
  requireThat(child.parent === parent.address && child.address !== parent.address, 'parent_mismatch');
  const current = availability(store, project, member);
  return { ...result, session_id: member.session_id, ...(project.lines || project.designer ? { role: seatKey(member) } : {}),
    availability: foreignObligation(store, project, member) ? 'reconcile' : current };
}

try {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  const store = TaskStore.openExisting(process.env.HERDR_TASK_DB);
  try {
    store.db.exec('PRAGMA query_only=ON; BEGIN');
    console.log(JSON.stringify(inspect(store, request)));
  } finally { store.close(); }
} catch (error) {
  console.error(error.code ?? 'runtime_unavailable');
  process.exitCode = 1;
}
