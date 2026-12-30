import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';
import { TaskStore } from '../store.mjs';
import { readTask } from '../task-read.mjs';

function setup(t) {
  const f = fixture(t);
  f.create();
  const view = (actor, fields = {}, db = f.s) => readTask(db, db.get('project', 'project'), 'show',
    { project_id: 'project', task_id: 'task', actor, ...fields });
  const show = (actor, fields, db) => view(actor, { discussion: true, ...fields }, db);
  const post = (actor, fields) => f.call('discuss', { task_id: 'task', channel: 'task', text: 'Refund precision?', ...fields }, actor);
  const subscribe = (actor, events) => f.call('subscribe', { task_id: 'task', events }, actor);
  return { ...f, view, show, post, subscribe };
}

test('direct replies stay private even when cited in a task thread, replayed or read through a relation', t => {
  const f = setup(t), before = f.s.get('task', 'task');
  f.subscribe(f.pm, ['discussion', 'mention']);
  const input = { channel: 'direct', mentions: [f.qa.address], text: '[done] private /tmp/draft', operation_id: 'private-question' };
  const receipt = f.post(f.dev, input);
  assert.deepEqual(f.post(f.dev, input), receipt);
  const ref = { kind: 'discussion', id: receipt.discussion_id };
  assert.equal(f.show(f.qa, { discussion_id: ref.id }).messages[0].text, input.text);
  assert.throws(() => f.show(f.pm, { discussion_id: ref.id }), /discussion_scope/);
  assert.throws(() => f.post(f.pm, { refs: [ref] }), /discussion_reference/);
  assert.throws(() => f.post(f.dev, { refs: [{ ...ref, text: input.text }] }), /discussion_reference/);
  assert.deepEqual(f.show(f.pm).reminders, []);
  const { discussion_id } = f.post(f.qa, { refs: [ref], mentions: [f.dev.address], text: '[done] reply' });
  assert.equal(f.show(f.dev, { discussion_id, reference: ref }).detail.text, input.text);
  assert.throws(() => f.show(f.pm, { discussion_id, reference: ref }), /discussion_reference/);
  assert.deepEqual(f.show(f.pm).messages.map(m => m.refs), [[]]);
  const publicGraph = f.view(f.pm, { relations: true });
  assert.deepEqual(publicGraph.messages.map(m => m.discussion_id), [discussion_id]);
  assert.deepEqual(publicGraph.edges, [{ kind: 'mention', from: discussion_id, to: { kind: 'member', id: f.dev.address } }]);
  const graph = f.view(f.dev, { relations: true });
  assert.equal(graph.next_owner, f.dev.address);
  assert.deepEqual(graph.edges.at(-1), { kind: 'reference', from: discussion_id, to: ref });
  assert.deepEqual(graph.members.find(m => m.address === f.qa.address), { address: f.qa.address, role: f.qa.role });
  const operations = f.s.db.prepare('SELECT result FROM operations WHERE id=?').get(input.operation_id);
  assert.doesNotMatch(JSON.stringify([graph, publicGraph, operations, f.s.events(), receipt]), /\[done\]|\/tmp\/draft/);
  assert.deepEqual(f.s.all('delivery'), []);
  assert.deepEqual(f.s.get('task', 'task'), before);
});

test('subscriptions only filter personal reminders, survive restart, and resume by event sequence without dispatch', t => {
  const f = setup(t);
  f.post(f.dev, { text: 'before subscription' });
  f.subscribe(f.qa, ['mention', 'discussion']);
  const { discussion_id } = f.post(f.dev, { mentions: [f.qa.address] });
  for (let n = 0; n < 20; n++) f.post(f.dev, { text: `part ${n}` });
  const db = TaskStore.openExisting(f.path); t.after(() => db.close());
  const first = f.show(f.qa, {}, db);
  assert.equal(first.has_more, true);
  assert.deepEqual(first.reminders[0], { seq: discussion_id, kind: 'mention' });
  const second = f.show(f.qa, { after: first.cursor }, db);
  assert.equal(second.has_more, false);
  assert.deepEqual([...first.messages, ...second.messages].map(m => m.text), ['before subscription', 'Refund precision?',
    ...Array.from({ length: 20 }, (_, n) => `part ${n}`)]);
  assert.equal(first.reminders.length + second.reminders.length, 21);
  assert.deepEqual(f.show(f.qa, { after: second.cursor }).messages, []);
  assert.deepEqual(f.show(f.pm).reminders, []);
  f.subscribe(f.qa, []);
  assert.deepEqual(f.show(f.qa).reminders, []);
  f.subscribe(f.qa, ['discussion']);
  assert.deepEqual(f.show(f.qa).reminders, []);
  assert.equal(f.show(f.qa, { discussion_id }).messages[0].discussion_id, discussion_id);
  assert.deepEqual(f.s.all('delivery'), []);
});

test('evidence resolves only from the verified task record and only on explicit authorized lookup', t => {
  const f = setup(t);
  f.subscribe(f.dev, ['review']);
  const decision = { kind: 'decision', id: 'amount-unit' };
  f.call('decision-submit', { decision_id: decision.id, source: 'user', source_ref: '/private/original', source_kind: 'user',
    task_ids: ['task'], question_key: 'unit', text: 'Use cents' }, f.pm);
  assert.throws(() => f.post(f.dev, { refs: [decision] }), /discussion_reference/);
  f.call('decision-consume', { decision_id: decision.id, expected_revision: 1, source: 'confirmation', source_verified: true,
    source_evidence: 'private user material' }, f.pm);
  const work = f.call('claim', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision });
  const delivered = f.call('deliver', { task_id: 'task', run_id: work.current_run_id, expected_revision: work.revision,
    version: 'v3', artifact: '/private/output', check: 'cents check', remaining: [] });
  const artifact = { kind: 'artifact', id: work.current_run_id };
  const delivery = { kind: 'delivery', id: f.s.all('delivery')[0].delivery_id };
  assert.equal(f.view(f.dev, { relations: true }).next_owner, f.qa.address);
  assert.throws(() => f.post(f.dev, { refs: [delivery] }), /discussion_reference/);
  const qa = f.call('claim', { task_id: 'task', expected_revision: delivered.revision, delivery_id: delivery.id }, f.qa);
  const review = { kind: 'review', id: qa.current_run_id };
  assert.throws(() => f.post(f.qa, { refs: [review] }), /discussion_reference/);
  f.call('review', { task_id: 'task', expected_revision: qa.revision, run_id: review.id, version: 'v3', result: 'pass',
    covered: ['R1', 'R2'], evidence: 'checked exact cents' }, f.qa);
  const refs = [decision, artifact, delivery, review];
  const { discussion_id } = f.post(f.qa, { refs });
  const feed = f.show(f.dev);
  assert.deepEqual(feed.reminders.map(r => r.kind), ['review']);
  assert.deepEqual(feed.messages[0].refs, [decision, artifact, review]);
  assert.deepEqual(f.view(f.qa, { relations: true }).edges.map(e => e.to), refs);
  assert.doesNotMatch(JSON.stringify([feed, f.view(f.qa, { relations: true })]), /private|Use cents|cents check|checked exact cents/);
  const detail = reference => f.show(f.dev, { discussion_id, reference }).detail;
  assert.equal(detail(decision).text, 'Use cents');
  assert.equal(detail(artifact).check, 'cents check');
  assert.equal(detail(review).evidence, 'checked exact cents');
  assert.throws(() => detail(delivery), /discussion_reference/);
  assert.equal(f.show(f.qa, { discussion_id, reference: delivery }).detail.action, 'review');
  f.create('other');
  for (const ref of refs) assert.throws(() => f.post(f.qa, { task_id: 'other', refs: [ref] }), /discussion_reference/);
});

test('announcement, task and direct permissions are independent of role claims, board delegation and subscriptions', t => {
  const f = setup(t);
  const announce = { channel: 'announcement', text: 'Decision meeting' };
  assert.throws(() => f.call('discuss', announce, { ...f.dev, role: 'pm' }), /discussion_scope/);
  f.call('discuss', announce, f.pm);
  assert.equal(f.show(f.dev, { task_id: undefined }).messages[0].text, announce.text);
  assert.deepEqual(f.show(f.dev).messages, []);
  assert.throws(() => f.post(f.dev, { channel: 'direct' }), /discussion_scope/);
  assert.throws(() => f.post(f.dev, { mentions: ['missing'] }), /discussion_scope/);
  assert.throws(() => f.call('subscribe', { task_id: 'task', member: f.qa, events: ['discussion'] }), /discussion_scope/);
  assert.throws(() => f.subscribe(f.dev, ['claim']), /discussion_scope/);
  f.call('create', { task_id: 'restricted', expected_revision: 0, goal: 'private', source: 'user', acceptance: ['OK'],
    owner: f.pm.address, reviewer: f.qa.address, next_action: 'work' }, f.pm);
  f.call('board-grant', { expected_revision: 1, expected_grant_version: 0, member: f.dev, summary: true, alerts: true }, f.pm);
  assert.throws(() => f.post(f.pm, { task_id: 'restricted', mentions: [f.dev.address] }), /discussion_scope/);
  assert.throws(() => f.call('subscribe', { task_id: 'restricted', events: ['discussion'] }, f.dev), /discussion_scope/);
  assert.throws(() => f.view(f.dev, { relations: true, task_id: 'restricted' }), /discussion_scope/);
  for (const mix of [{ relations: true }, { audit: 'inputs' }, { board: true }, { after: -1 }, { discussion_id: 1, after: 0 }]) {
    assert.throws(() => f.show(f.pm, mix), /discussion_scope/);
  }
});

test('current project, holds and endpoint binding are checked again on each read, including a stale caller snapshot', t => {
  const f = setup(t), project = f.s.get('project', 'project');
  f.subscribe(f.qa, ['mention']);
  const { discussion_id } = f.post(f.dev, { channel: 'direct', mentions: [f.qa.address] });
  const read = actor => readTask(f.s, project, 'show', { project_id: 'project', task_id: 'task', actor, discussion: true });
  assert.throws(() => f.show(f.dev, { native_session_id: f.qa.session_id }), /identity/);
  f.s.put('project', 'project', { ...project, member_holds: [{ member: f.qa }] });
  assert.throws(() => read(f.qa), /topology_mismatch/);
  assert.throws(() => f.post(f.dev, { channel: 'direct', mentions: [f.qa.address] }), /discussion_scope/);
  const successor = { ...f.qa, session_id: 'replacement' };
  f.s.put('project', 'project', { ...project, members: [f.dev, f.pm, successor], control_epoch: 1 });
  assert.throws(() => read(f.qa), /identity/);
  assert.throws(() => f.show(successor, { control_epoch: 0 }), /epoch_conflict/);
  assert.deepEqual(read(successor).messages, []);
  assert.deepEqual(read(successor).subscriptions, []);
  assert.throws(() => f.post(successor, { refs: [{ kind: 'discussion', id: discussion_id }] }), /discussion_reference/);
  f.call('init', { project_id: 'elsewhere', team_id: 'other', repo: project.repo, members: project.members, parent: f.pm,
    control_epoch: 0, mode: 'offline' }, f.pm);
  const foreign = f.call('discuss', { project_id: 'elsewhere', control_epoch: 0, channel: 'announcement', text: 'unrelated' }, f.pm);
  assert.throws(() => f.call('discuss', { channel: 'announcement', text: 'reply', refs: [{ kind: 'discussion', id: foreign.discussion_id }] }, f.pm), /discussion_reference/);
  assert.throws(() => f.show(f.pm, { task_id: undefined, discussion_id: foreign.discussion_id }), /discussion_scope/);
  f.s.put('project', 'project', { ...project, mode: 'live' });
  assert.throws(() => read(f.dev), /discussion_scope/);
  assert.throws(() => f.post(f.dev, {}), /discussion_scope/);
});
