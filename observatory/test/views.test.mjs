import test from 'node:test';
import assert from 'node:assert/strict';
import { readSelection, selectionURL } from '../web/shell.mjs';
import { createClient } from '../web/client.mjs';
import { fixture, call, result } from './helpers.mjs';

test('matrix drill evidence matches counts and done remains only a round status', () => {
  const f = fixture([call('a', 'bash', { command: 'hc send t2 "same"' }), result('a', { turn: 1, started: true })]);
  try {
    f.collector.scan();
    f.store.commit('local', [{ id: 'state1', source: 'local', team: 'isolation', session: 'session-1', role: 'developer', terminal: 't1', at: 2000, observedAt: 2001, kind: 'state', data: { status: 'done' }, evidence: { source: 'local' } }]);
    const s = f.store.snapshot();
    assert.equal(s.matrix[0].attempts, s.matrix[0].evidenceIds.length);
    assert.ok(s.matrix[0].evidenceIds.every(id => f.store.evidence(id).some(e => e.kind === 'send')));
    assert.equal(s.members[0].fields.status.value, 'done'); assert.equal(s.members[0].fields.task, undefined);
    assert.ok(s.members[0].fields.action.source); assert.ok(s.members[0].fields.result.at);
    assert.equal(f.store.snapshot({ team: 'missing' }).members.length, 0);
  } finally { f.close(); }
});
test('shell serializes team/time/session/role and historical selection without touching host route', () => {
  const selection = { team: 'team', session: 's1', role: 'developer', from: 1000, to: 2000, live: false };
  const input = 'http://127.0.0.1:4318/host/path?unrelated=1#section';
  const url = selectionURL(input, selection);
  assert.deepEqual(readSelection(url), selection); assert.equal(url.pathname, '/host/path'); assert.equal(url.hash, '#section');
  assert.equal(readSelection(input).live, true);
});
test('data client preserves failures, receives durable cursors and cleans all subscription listeners', async () => {
  let stream, requested;
  class Stream {
    listeners = new Map(); closed = false;
    constructor(url) { stream = this; this.url = url; }
    addEventListener(kind, fn) { this.listeners.set(kind, fn); }
    removeEventListener(kind, fn) { if (this.listeners.get(kind) === fn) this.listeners.delete(kind); }
    close() { this.closed = true; }
  }
  const client = createClient('http://127.0.0.1:4318/', { EventSourceImpl: Stream, fetchImpl: async (url, options) => { requested = { url, options }; return { ok: false, status: 403 }; } });
  await assert.rejects(() => client.read({ team: 'isolation' }), /HTTP 403/);
  assert.equal(requested.url.searchParams.get('team'), 'isolation'); assert.equal(requested.options.credentials, 'omit');
  const states = [], stop = client.subscribe(42, () => assert.fail('closed subscription must not notify'), state => states.push(state));
  assert.equal(stream.url.searchParams.get('after'), '42');
  stream.listeners.get('error')(); assert.deepEqual(states, ['disconnected']);
  stream.listeners.get('change')({ data: '{"sequence":43}' }); stop();
  assert.equal(stream.listeners.size, 0); assert.equal(stream.closed, true);
});

test('task progress requires confirmed successful mutations and never exposes task titles', () => {
  const f = fixture([
    call('init', 'todo', { op: 'init', items: [], list: [{ phase: 'private-phase', items: ['private-task-one', 'private-task-two'] }] }, 1000), result('init', {}, 1001),
    call('failed', 'todo', { op: 'done', task: 'private-task-one' }, 2000), result('failed', { error: 'failure' }, 2001, true),
    call('done', 'todo', { op: 'done', task: 'private-task-two' }, 3000), result('done', {}, 3001),
  ]);
  try {
    f.collector.scan(); const s = f.store.snapshot();
    assert.match(s.members[0].fields.task.value, /登记 2 项，已标记完成 1/);
    assert.ok(!JSON.stringify(s).includes('private-task'));
    const e = f.store.evidence(s.members[0].fields.task.evidenceId); assert.ok(!JSON.stringify(e).includes('private-task'));
    assert.match(f.store.snapshot({ from: 2500 }).members[0].fields.task.value, /初始清单缺失/);
  } finally { f.close(); }
});
