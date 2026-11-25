import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync, renameSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { fixture, call, result } from './helpers.mjs';
import { createObservatory } from '../server.mjs';
import { diagnostic } from '../normalize.mjs';
import { Collector } from '../collector.mjs';

test('partial UTF-8 line waits, corrupt line is diagnosed, restart resumes exactly once', () => {
  const f = fixture();
  try {
    const line = Buffer.from(JSON.stringify(call('one', 'bash', { command: 'hc send t2 "秘密"' })) + '\n');
    const cut = line.indexOf(Buffer.from('秘密')) + 1;
    appendFileSync(f.source.path, line.subarray(0, cut)); f.collector.scan();
    assert.equal(f.store.cursor('local').offset, 0); assert.equal(f.store.snapshot().matrix.length, 0);
    f.restart(); appendFileSync(f.source.path, line.subarray(cut)); appendFileSync(f.source.path, '{broken}\n'); f.collector.scan();
    assert.equal(f.store.snapshot().matrix[0].attempts, 1);
    assert.ok(f.store.snapshot().coverage.some(e => e.data.code === 'malformed-json-line'));
    f.restart(); f.collector.scan(); assert.equal(f.store.snapshot().matrix[0].attempts, 1);
  } finally { f.close(); }
});
test('truncate and replace retain native deduplication and explicit generation gaps', () => {
  const a = call('a', 'bash', { command: 'hc send t2 "a"' });
  const f = fixture([a, result('a', { turn: 1, started: true })]);
  try {
    f.collector.scan(); writeFileSync(f.source.path, JSON.stringify(a) + '\n'); f.collector.scan();
    assert.equal(f.store.snapshot().matrix[0].attempts, 1); assert.equal(f.store.cursor('local').generation, 1);
    const next = join(f.root, 'replacement'); writeFileSync(next, JSON.stringify(a) + '\n' + JSON.stringify(call('b', 'bash', { command: 'hc send t2 "a"' })) + '\n'); renameSync(next, f.source.path); f.collector.scan();
    assert.equal(f.store.snapshot().matrix[0].attempts, 2); assert.equal(f.store.cursor('local').generation, 2);
    const codes = f.store.snapshot().coverage.map(e => e.data.code);
    assert.ok(codes.includes('file-truncated-history-gap')); assert.ok(codes.includes('file-replaced-history-gap'));
  } finally { f.close(); }
});
test('failed event insertion rolls back the whole batch and file cursor', () => {
  const f = fixture([call('a', 'bash', { command: 'hc send t2 "private"' })]);
  try {
    f.store.db.exec("CREATE TRIGGER interrupt BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'isolated crash'); END");
    assert.throws(() => f.collector.scan(), /isolated crash/); assert.equal(f.store.cursor('local'), null); assert.equal(f.store.sequence(), 0);
    f.store.db.exec('DROP TRIGGER interrupt'); f.restart(); f.collector.scan();
    assert.equal(f.store.snapshot().matrix[0].attempts, 1);
    assert.ok(!readFileSync(f.db).includes(Buffer.from('private')));
  } finally { f.close(); }
});
test('HTTP denies foreign hosts/origins/paths and SSE resumes persisted ledger sequence', async () => {
  const f = fixture([call('a', 'bash', { command: 'hc send t2 "private"' })]);
  const app = createObservatory({ store: f.store, config: { sources: [f.source] } });
  let reader;
  try {
    const url = await app.start();
    assert.equal((await fetch(`${url}/api/snapshot`, { headers: { Origin: 'https://outside.invalid' } })).status, 403);
    const foreignHost = await new Promise((ok, fail) => { const req = request(`${url}/api/snapshot`, { headers: { Host: 'outside.invalid' } }, res => { res.resume(); ok(res.statusCode); }); req.on('error', fail); req.end(); });
    assert.equal(foreignHost, 403);
    assert.equal((await fetch(`${url}/api/snapshot?path=/etc/passwd`)).status, 400);
    assert.equal((await fetch(`${url}/api/snapshot`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${url}/../store.mjs`)).status, 404);
    const before = f.store.sequence();
    const response = await fetch(`${url}/api/events?after=${before}`); reader = response.body.getReader(); await reader.read();
    const gap = diagnostic(f.source, 'herdr-missed-history-gap', { generation: 7 });
    f.store.commit('local', [gap], f.store.cursor('local'));
    app.collector.onCommit(f.store.sequence());
    const next = new TextDecoder().decode((await reader.read()).value);
    assert.match(next, new RegExp(`id: ${before + 1}`)); assert.ok(!next.includes('private'));
    await reader.cancel(); reader = undefined;
    const response2 = await fetch(`${url}/api/events`, { headers: { 'Last-Event-ID': String(before) } }); reader = response2.body.getReader();
    let replay = ''; while (!replay.includes('event: change')) replay += new TextDecoder().decode((await reader.read()).value);
    assert.match(replay, new RegExp(`id: ${before + 1}`));
    const snapshot = await (await fetch(`${url}/api/snapshot`)).json();
    assert.ok(snapshot.coverage.some(e => e.data.code === 'herdr-missed-history-gap'));
    const evidence = await (await fetch(`${url}/api/evidence?id=${snapshot.communications[0].id}`)).json();
    assert.equal(evidence.redacted, true); assert.ok(!JSON.stringify(evidence).includes('private'));
  } finally { await reader?.cancel(); await app.close(); f.close(); }
});

test('missing source recovery publishes a durable state change even without new file content', () => {
  const f = fixture();
  try {
    f.collector.scan(); const parked = join(f.root, 'parked'); renameSync(f.source.path, parked); f.collector.scan();
    const missing = f.store.sequence(); assert.equal(f.store.cursor('local').status, 'source-enoent');
    renameSync(parked, f.source.path); f.collector.scan();
    assert.equal(f.store.cursor('local').status, 'available'); assert.ok(f.store.sequence() > missing);
    assert.ok(f.store.changes(missing).length); assert.equal(f.store.snapshot().matrix.length, 0);
  } finally { f.close(); }
});
test('Herdr missed triggers a fresh snapshot without fabricating intermediate communication', () => {
  const f = fixture();
  const binding = { address: 't1', created_ms: 100 };
  f.source.identity = 'isolated-core:t1:100';
  const collector = new Collector(f.store, { sources: [f.source], herdr: { core: 'isolated-core', team: 'isolation', terminals: [binding] } });
  try {
    const terminal = { ...binding, state: 'live', status: { state: 'working' }, status_ms: 1000, turn: 1 };
    collector.observeHerdr({ seq: 1, terminals: [terminal] }, binding);
    let refreshed = 0;
    collector.observeHerdr({ seq: 5, event: 'missed' }, binding, () => { refreshed++; collector.observeHerdr({ seq: 6, terminals: [{ ...terminal, status: { state: 'done' }, status_ms: 2000 }] }, binding); });
    assert.equal(refreshed, 1); assert.equal(f.store.snapshot().matrix.length, 0);
    assert.equal(f.store.snapshot().members[0].fields.status.value, 'done');
    assert.equal(f.store.snapshot({ role: 'developer', session: 'session-1' }).members[0].fields.status.value, 'done');
    assert.ok(f.store.snapshot({ session: 'not-this-session' }).coverage.some(e => e.data.code === 'herdr-missed-history-gap'));
    collector.observeHerdr({ seq: 7, terminal: { ...terminal, created_ms: 999, status: { state: 'error' } } }, binding);
    assert.equal(f.store.snapshot().members[0].fields.status.value, 'done');
    assert.ok(f.store.snapshot().coverage.some(e => e.data.code === 'terminal-identity-mismatch'));
  } finally { collector.close(); f.close(); }
});

test('malformed external call metadata does not block following complete records', () => {
  const f = fixture([
    { id: 'bad', timestamp: { toString: 5 }, type: 'message', message: { role: 'assistant', content: [null, { type: 'toolCall', id: { toString: 5 }, name: 'bash', arguments: {} }] } },
    call('good', 'bash', { command: 'hc send t2 "private"' }),
  ]);
  try { f.collector.scan(); const s = f.store.snapshot(); assert.equal(s.matrix[0].attempts, 1); assert.ok(s.coverage.some(e => e.data.code === 'call-without-native-id')); assert.equal(f.store.cursor('local').pending, false); }
  finally { f.close(); }
});
