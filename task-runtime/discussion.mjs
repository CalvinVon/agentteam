import { digest, requireThat, sameIdentity } from './store.mjs';
import { snapshot } from './board.mjs';

const binding = m => digest([m.core_id, m.machine, m.address, m.created_ms, m.harness, m.session_id]);
const number = id => Number.isSafeInteger(id) && id > 0;
const common = ['project_id', 'task_id', 'actor', 'operation_id', 'control_epoch', 'native_session_id', 'native_pid'];
function fields(input, extra) {
  requireThat(Object.keys(input).every(k => common.includes(k) || extra.includes(k)), 'discussion_scope');
}

function scope(store, project, actor, input) {
  requireThat(project.mode === 'offline' && input.project_id === project.project_id, 'discussion_scope');
  requireThat(input.native_session_id === undefined || input.native_session_id === actor.session_id, 'identity');
  const task = input.task_id === undefined ? null : typeof input.task_id === 'string' && store.get('task', input.task_id);
  if (input.task_id !== undefined) requireThat(task?.project_id === project.project_id
    && !task.constraints.some(c => c.active && c.denied_actions?.includes('read')), 'discussion_scope');
  const members = project.members.filter(m => !project.member_holds?.some(h => sameIdentity(h.member, m))
    && (!task || sameIdentity(m, project.parent) || [task.owner, task.reviewer, task.responsible].includes(m.address)));
  requireThat(members.some(m => sameIdentity(m, actor)), 'discussion_scope');
  const project_id = project.project_id, task_id = task?.task_id ?? null, reader = binding(actor);
  return { store, project_id, task_id, task, members, actor, reader, parent: sameIdentity(actor, project.parent),
    subscription: digest([project_id, task_id, reader]) };
}

function visible(ctx, id) {
  const m = ctx.store.get('discussion', String(id));
  return m?.project_id === ctx.project_id && m.task_id === ctx.task_id && m.audience.includes(ctx.reader) ? m : null;
}

// Resolve the original row against today's permissions. Never copy evidence into a reply or the graph.
function resolve(ctx, ref) {
  if (!ref || Object.keys(ref).length !== 2) return null;
  const { kind, id } = ref;
  if (kind === 'discussion') return number(id) && visible(ctx, id);
  const { task, store, project_id, parent, actor } = ctx;
  if (!task || typeof id !== 'string' || !id.trim() || /[\\/\u0000-\u001f]/u.test(id)) return null;
  if (kind === 'artifact') return task.artifacts.find(a => a.run_id === id);
  if (kind === 'review') return task.reviews.find(r => r.run_id === id);
  if (kind === 'delivery') {
    const d = store.get('delivery', id);
    return d?.project_id === project_id && d.task_id === task.task_id
      && (parent || sameIdentity(d.recipient, actor) || actor.address === task.reviewer) && d;
  }
  if (kind === 'decision') {
    const constraint = task.constraints.find(c => c.decision_id === id && (c.active || parent || task.owner === actor.address));
    if (!constraint) return null;
    const rows = store.db.prepare(`SELECT body FROM records WHERE kind='decision' AND json_extract(body,'$.project_id')=?
      AND json_extract(body,'$.decision_id')=? LIMIT 2`).all(project_id, id);
    if (rows.length !== 1) return null;
    const d = JSON.parse(rows[0].body);
    return d.attribution === 'verified_by_parent' && d.applied_tasks?.includes(task.task_id) && d.text === constraint.text
      && { text: constraint.text, active: constraint.active, status: d.status };
  }
  return null;
}

function detail(ctx, message, ref) {
  const row = message.refs.some(r => r.kind === ref?.kind && r.id === ref.id) && resolve(ctx, ref);
  requireThat(row, 'discussion_reference');
  switch (ref.kind) {
    case 'discussion': return { text: row.text };
    case 'decision': return row;
    case 'artifact': return { version: row.version, check: row.check };
    case 'review': return { version: row.version, result: row.result, evidence: row.evidence };
    case 'delivery': return { version: row.version, action: row.action, state: row.state };
  }
}

// A private communication event has no public task projection or business revision.
function append(store, project, kind, input) {
  const event = { event_id: input.operation_id, project_id: project.project_id, control_epoch: project.control_epoch,
    kind, occurred_at: Date.now(), public: [] };
  const { lastInsertRowid } = store.db.prepare('INSERT INTO events(id,body) VALUES(?,?)').run(event.event_id, JSON.stringify(event));
  return { seq: lastInsertRowid, occurred_at: event.occurred_at };
}

// TaskStore.apply has already bound the writer and checked holds and epoch in this transaction.
export function updateDiscussion(store, project, actor, command, input) {
  const ctx = scope(store, project, actor, input);
  const { project_id, task_id, members, subscription } = ctx;
  if (command === 'subscribe') {
    fields(input, ['events']);
    const allowed = task_id ? ['discussion', 'mention', 'deliver', 'review'] : ['discussion', 'mention'];
    const { events } = input;
    requireThat(Array.isArray(events) && events.every(k => allowed.includes(k)) && new Set(events).size === events.length, 'discussion_scope');
    const prior = store.get('discussion-subscription', subscription) ?? {};
    const { seq } = append(store, project, command, input);
    store.put('discussion-subscription', subscription, Object.fromEntries(events.map(k => [k, prior[k] ?? seq])));
    return { subscribed: events.length > 0 };
  }
  fields(input, ['channel', 'text', 'mentions', 'refs']);
  const { channel, text, mentions = [], refs = [] } = input;
  requireThat(command === 'discuss' && (task_id ? ['task', 'direct'].includes(channel) : channel === 'announcement' && ctx.parent)
    && typeof text === 'string' && text.trim() && text.length <= 4096 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)
    && Array.isArray(mentions) && (channel !== 'direct' || mentions.some(a => a !== actor.address))
    && new Set(mentions).size === mentions.length && mentions.every(a => members.some(m => m.address === a)), 'discussion_scope');
  requireThat(Array.isArray(refs) && refs.length <= 32 && refs.every(r => resolve(ctx, r)), 'discussion_reference');
  const audience = members.filter(m => channel !== 'direct' || m.address === actor.address || mentions.includes(m.address)).map(binding);
  const { seq, occurred_at } = append(store, project, command, input);
  store.put('discussion', String(seq), { project_id, task_id, channel, text, author: actor.address, mentions, refs, audience, occurred_at });
  return { discussion_id: seq };
}

function projectMessage(ctx, discussion_id, m, relations) {
  const { channel, author, occurred_at, text } = m;
  const current = address => ctx.members.some(member => member.address === address && m.audience.includes(binding(member)));
  return { discussion_id, channel, author: current(author) ? author : null, occurred_at,
    mentions: m.mentions.filter(current), refs: m.refs.filter(ref => resolve(ctx, ref)), ...(relations ? {} : { text }) };
}

function timeline(ctx, input, subscriptions) {
  const { store, project_id, task_id } = ctx;
  const messages = [], reminders = [];
  let cursor = input.after ?? 0, count = 0;
  const events = store.db.prepare(`SELECT seq, json_extract(body,'$.kind') AS kind FROM events WHERE seq>?
    AND json_extract(body,'$.project_id')=? AND (json_extract(body,'$.kind')='discuss'
      OR (json_extract(body,'$.task_id')=? AND json_extract(body,'$.kind') IN ('deliver','review'))) ORDER BY seq`);
  for (const { seq, kind } of events.iterate(cursor, project_id, task_id)) {
    const m = kind === 'discuss' && visible(ctx, seq);
    if (kind === 'discuss' ? !m : !subscriptions[kind] || seq <= subscriptions[kind]) continue;
    if (++count > 20) return { messages, reminders, cursor, has_more: true };
    cursor = seq;
    if (m) messages.push(projectMessage(ctx, seq, m, input.relations));
    const reason = !m ? kind : m.mentions.includes(ctx.actor.address) && seq > subscriptions.mention ? 'mention' : 'discussion';
    if (seq > subscriptions[reason]) reminders.push({ seq, kind: reason });
  }
  return { messages, reminders, cursor, has_more: false };
}

export function readDiscussion(store, input) {
  const { discussion_id, relations } = input;
  fields(input, relations === true ? ['relations', 'after'] : ['discussion', 'after', 'discussion_id', 'reference']);
  requireThat((relations === true || input.discussion === true) && (input.after === undefined || input.after === 0 || number(input.after))
    && (discussion_id === undefined ? input.reference === undefined : number(discussion_id) && input.after === undefined), 'discussion_scope');
  store.db.exec('BEGIN');
  try {
    const project = store.get('project', input.project_id);
    requireThat(project, 'discussion_scope');
    const actor = store.member(project, input.actor);
    requireThat(!project.member_holds?.some(h => sameIdentity(h.member, actor)), 'topology_mismatch');
    requireThat(input.control_epoch === undefined || input.control_epoch === project.control_epoch, 'epoch_conflict');
    const ctx = scope(store, project, actor, input);
    const base = { project_id: ctx.project_id, task_id: ctx.task_id, control_epoch: project.control_epoch };
    const subscriptions = relations ? {} : store.get('discussion-subscription', ctx.subscription) ?? {};
    if (discussion_id !== undefined) {
      const m = visible(ctx, discussion_id);
      requireThat(m, 'discussion_scope');
      return { ...base, cursor: discussion_id, has_more: false, subscriptions: Object.keys(subscriptions), reminders: [],
        messages: [projectMessage(ctx, discussion_id, m, false)],
        ...(input.reference === undefined ? {} : { detail: detail(ctx, m, input.reference) }) };
    }
    const page = timeline(ctx, input, subscriptions);
    if (!relations) return { ...base, ...page, subscriptions: Object.keys(subscriptions) };
    const { messages, cursor, has_more } = page, edges = [];
    for (const { discussion_id: from, mentions, refs } of messages) {
      for (const id of mentions) edges.push({ kind: 'mention', from, to: { kind: 'member', id } });
      for (const to of refs) edges.push({ kind: 'reference', from, to });
    }
    const next = ctx.task && snapshot(store, project, Date.now()).find(r => r.task_id === ctx.task_id).next_owner;
    return { ...base, cursor, has_more, messages, edges, next_owner: next,
      members: ctx.members.map(({ address, role }) => ({ address, role })) };
  } finally { store.db.exec('ROLLBACK'); }
}
