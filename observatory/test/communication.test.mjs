import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { fixture, call, result } from './helpers.mjs';
import { sends } from '../normalize.mjs';

const modulePath = new URL('../store.mjs', import.meta.url);
test('reimporting one native send preserves one attempt; a second call remains distinct', async () => {
  assert.ok(existsSync(modulePath), 'observatory store must implement the persistent evidence contract');
  const { Store } = await import(pathToFileURL(modulePath.pathname));
  const store = new Store(':memory:');
  try {
    const row = id => ({ id, source: 'omp', team: 'team', session: 's1', terminal: 't1', role: 'dev', at: 100, observedAt: 101, kind: 'send', link: id, data: { target: 't2', classification: 'unclassified' }, evidence: { source: 'omp', generation: 0, offset: 0 } });
    store.commit('omp', [row('c1')], { offset: 10 });
    store.commit('omp', [row('c1')], { offset: 10 });
    assert.equal(store.snapshot({ team: 'team' }).matrix[0].attempts, 1);
    store.commit('omp', [row('c2')], { offset: 20 });
    assert.equal(store.snapshot({ team: 'team' }).matrix[0].attempts, 2);
  } finally { store.close(); }
});

test('OMP calls and result observations join by native id, without storing sensitive text', () => {
  const f = fixture([call('a', 'bash', { command: 'hc send t2 "sensitive-body"' }), result('a', { turn: 4, started: false, status: 'idle' }), call('b', 'bash', { command: 'hc send t2 "sensitive-body"' }), result('b', { turn: 5, started: true, status: 'working' })]);
  try {
    f.collector.scan(); const s = f.store.snapshot();
    assert.equal(s.matrix[0].attempts, 2); assert.equal(s.matrix[0].accepted, 2); assert.equal(s.matrix[0].started, 1);
    assert.equal(s.communications[0].data.classification, 'unclassified');
    const evidence = f.store.evidence(s.communications[0].id);
    assert.ok(evidence.some(e => e.kind === 'result' && e.data.accepted === true));
    assert.ok(!JSON.stringify(evidence).includes('sensitive-body'));
    f.restart(); f.collector.scan(); assert.equal(f.store.snapshot().matrix[0].attempts, 2);
  } finally { f.close(); }
});
test('unlinked receiving and dynamic shell stay outside exact send count', () => {
  const f = fixture([
    call('dynamic', 'bash', { command: 'for n in 1 2; do hc send t2 "same"; done' }),
    { id: 'received1', timestamp: 1000, type: 'message', message: { role: 'user', content: [{ type: 'text', text: '<hc from="t2">sensitive-body</hc>' }] } },
    call('quoted', 'bash', { command: 'echo \'hc send t2 "not a send"\'' }),
    call('literal-eval', 'eval', { code: 'await tool.bash({command: "hc send t2 \\\"safe\\\""})' }),
  ]);
  try {
    f.collector.scan(); const s = f.store.snapshot(); assert.equal(s.matrix[0].attempts, 1);
    assert.equal(s.timeline.filter(e => e.kind === 'received').length, 1);
    assert.ok(s.timeline.filter(e => e.kind === 'candidate').length >= 1);
    assert.deepEqual(sends('hc send t2 "$(danger)"'), { targets: [], candidate: true });
  } finally { f.close(); }
});
test('Codex repeated native call representations count once, result is not a second send', () => {
  const record = { timestamp: 1000, type: 'response_item', payload: { type: 'function_call', call_id: 'call1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'hc send t2 "same"' }) } };
  const f = fixture([record, record, { timestamp: 1001, type: 'response_item', payload: { type: 'function_call_output', call_id: 'call1', output: JSON.stringify({ turn: 1, started: true }) } }], 'codex');
  try { f.collector.scan(); const s = f.store.snapshot(); assert.equal(s.matrix[0].attempts, 1); assert.equal(s.matrix[0].accepted, 1); }
  finally { f.close(); }
});

test('native emitted wall-time suffix preserves SendResult evidence, arbitrary trailing text stays unknown', () => {
  const timed = result('timed', { turn: 29, started: true, status: 'done' });
  timed.message.content[0].text += '\n\n\nWall time: 4.09 seconds';
  timed.message.details = { wallTimeNoticeEmitted: true, wallTimeMs: 4092 };
  const untrusted = result('untrusted', { turn: 30, started: true });
  untrusted.message.content[0].text += '\n\n\nWall time: 4.09 seconds';
  const f = fixture([call('timed', 'bash', { command: 'hc send t2 "private"' }), timed, call('untrusted', 'bash', { command: 'hc send t2 "private"' }), untrusted]);
  try { f.collector.scan(); const s = f.store.snapshot(); assert.equal(s.matrix[0].attempts, 2); assert.equal(s.matrix[0].accepted, 1); assert.equal(s.matrix[0].started, 1); assert.equal(s.matrix[0].unknown, 1); }
  finally { f.close(); }
});
