import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, call, result } from './helpers.mjs';

test('form requests, unique questions, cancelled and unresolved results stay separate', () => {
  const f = fixture([
    call('q1', 'ask', { html: '<form><label><input name="one" type="radio"><input name="one" type="radio"></label><label><textarea name="two"></textarea></label></form>' }),
    result('q1', { one: 'sensitive-answer', two: 'sensitive-answer' }),
    call('q2', 'ask', { questions: [{}, {}] }), result('q2', { cancelled: true }),
    call('q3', 'request_user_input', { questions: [{}] }),
    call('approval1', 'approval', {}), result('approval1', { status: 'unknown' }),
  ]);
  try {
    f.collector.scan(); const s = f.store.snapshot();
    assert.deepEqual(s.questionCounts, { requests: 3, items: 5, approvals: 1, answered: 1, cancelled: 1, unknown: 2 });
    assert.ok(!JSON.stringify(s).includes('sensitive-answer'));
    assert.equal(s.questions.find(q => q.data.approval).status, 'unknown');
  } finally { f.close(); }
});
test('OMP primary/auxiliary usage stay separate; cache subcounts never inflate total', () => {
  const f = fixture([
    { id: 'u1', timestamp: 1000, type: 'message', message: { role: 'assistant', content: [], usage: { totalTokens: 110, input: 80, output: 30, cacheRead: 40, cost: { total: .03 } } } },
    { id: 'u2', timestamp: 1001, type: 'model_usage', purpose: 'summary', usage: { totalTokens: 20, cost: { total: .01 } } },
  ]);
  try {
    f.collector.scan(); const s = f.store.snapshot();
    assert.equal(s.usage.find(u => u.stream === 'primary').tokens, 110);
    assert.equal(s.usage.find(u => u.stream.startsWith('auxiliary:')).tokens, 20);
    assert.ok(s.usage.every(u => u.task === null)); assert.match(s.usage[0].costLabel, /非账单/);
  } finally { f.close(); }
});
test('Codex cumulative fallback creates a fresh nonnegative segment and respects historical baseline', () => {
  const usage = (at, total) => ({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total, cached_input_tokens: 500, reasoning_output_tokens: 50 }, last_token_usage: { total_tokens: 999 } } } });
  const f = fixture([usage(1000, 100), usage(2000, 160), usage(3000, 30), usage(4000, 45)], 'codex');
  try {
    f.collector.scan(); assert.equal(f.store.snapshot().usage[0].tokens, 205); assert.equal(f.store.snapshot({ from: 2000, to: 2000 }).usage[0].tokens, 60);
    assert.equal(f.store.snapshot().usage[0].cost, null);
    f.restart(); f.collector.scan(); assert.equal(f.store.snapshot().usage[0].tokens, 205);
  } finally { f.close(); }
});

test('task delegation and approval-list reads are not user question or approval requests', () => {
  const f = fixture([call('delegation', 'task', { tasks: [] }), call('list', 'mcp__magpie_coopermcp_listpendingapprovals', {})]);
  try { f.collector.scan(); const s = f.store.snapshot(); assert.equal(s.questionCounts.requests, 0); assert.equal(s.questionCounts.approvals, 0); }
  finally { f.close(); }
});
