import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fixture } from './tasks.test.mjs';
import { RpcReceiptHost } from '../rpc-receipts.mjs';
import { ManagedRpcHost } from '../managed-rpc.mjs';

function setup(t) {
  const f = fixture(t); f.create();
  const task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const child = new EventEmitter(); child.pid = 123;
  child.stdout = new PassThrough(); child.stdin = new PassThrough();
  const sent = []; child.stdin.on('data', b => sent.push(JSON.parse(b.toString())));
  const host = new RpcReceiptHost(f.s, child, 'project', f.dev);
  t.after(() => host.close());
  const request = { task_id: 'task', expected_revision: task.revision, control_epoch: 0, run_id: task.current_run_id };
  const emit = frame => child.stdout.write(JSON.stringify(frame) + '\n');
  const admit = () => {
    emit({ type: 'response', command: 'get_state', id: sent.at(-1).id, success: true,
      data: { sessionId: f.dev.session_id, sessionFile: '/private/session.jsonl', isSettled: true, queuedMessageCount: 0 } });
    const id = sent.at(-1).id;
    emit({ type: 'response', command: 'prompt', id, success: true });
    return id;
  };
  return { ...f, host, child, request, sent, emit, admit };
}

test('RPC receipt uses exact native id; markers, unrelated results and done never consume it', async t => {
  const f = setup(t), before = f.s.get('task', 'task');
  const done = f.host.run(f.request, 'Continue approved work');
  const id = f.admit();
  f.emit({ type: 'agent_start' }); f.emit({ type: 'agent_end', isTerminal: true });
  f.emit({ type: 'message_update', content: `continuation_id=${id}` });
  f.emit({ type: 'prompt_result', id: 'unrelated', agentInvoked: true, status: 'completed', sessionSettled: true });
  assert.equal(f.s.get('rpc-receipt', id).state, 'accepted');
  f.emit({ type: 'prompt_result', id, agentInvoked: true, status: 'completed', sessionSettled: true });
  const result = await done;
  assert.equal(result.state, 'consumed'); assert.equal(result.consumed, true); assert.equal(result.attempt, 1);
  assert.equal(result.run_id, f.request.run_id); assert.equal(result.pid, 123);
  assert.deepEqual(f.s.get('task', 'task'), before);
  assert.deepEqual(await f.host.run(f.request, 'Continue approved work'), result);
  assert.equal(f.sent.filter(x => x.type === 'prompt').length, 1);
  assert.throws(() => f.host.run(f.request, 'Changed work'), /operation_conflict/);
});

test('RPC stop before dispatch cancels without sending; post-dispatch abort needs matching terminal receipt', async t => {
  const f = setup(t), signal = new AbortController(); signal.abort();
  const cancelled = await f.host.run(f.request, 'Never submit', { signal: signal.signal });
  assert.equal(cancelled.state, 'cancelled'); assert.equal(cancelled.attempt, 0); assert.equal(cancelled.consumed, false);
  assert.equal(f.sent.length, 0);
  const g = setup(t), pending = g.host.run(g.request, 'Do work'), id = g.admit();
  g.host.stop('explicit stop');
  g.emit({ type: 'response', id: `${id}:abort`, command: 'abort', success: true });
  assert.equal(g.s.get('rpc-receipt', id).state, 'accepted');
  g.emit({ type: 'prompt_result', id, agentInvoked: true, status: 'aborted', sessionSettled: true });
  const stopped = await pending;
  assert.equal(stopped.state, 'cancelled'); assert.equal(stopped.consumed, null);
  assert(g.sent.some(x => x.type === 'abort'));
});

test('pause or a late successful result after stop cannot promote a cancelled request to consumed', async t => {
  for (const change of ['pause', 'stop']) {
    const f = setup(t), pending = f.host.run(f.request, 'Work'), id = f.admit();
    if (change === 'pause') f.call('pause', { expected_revision: 1, source: 'user:pause' }, f.pm);
    else f.host.stop('user stop');
    f.emit({ type: 'prompt_result', id, agentInvoked: true, status: 'completed', sessionSettled: true });
    const result = await pending;
    assert.equal(result.state, 'unknown'); assert.equal(result.consumed, null);
    assert.equal(f.sent.filter(x => x.type === 'prompt').length, 1);
    assert.deepEqual(await f.host.run(f.request, 'Work'), result);
  }
});

test('lost receipt and restart retain unknown, never resend and block another request in the episode', async t => {
  const f = setup(t), pending = f.host.run(f.request, 'Work'), id = f.admit();
  f.child.emit('exit', 73);
  assert.equal((await pending).state, 'unknown');
  f.host.close();
  const child = new EventEmitter(); child.pid = 456; child.stdout = new PassThrough(); child.stdin = new PassThrough();
  const next = new RpcReceiptHost(f.s, child, 'project', f.dev); t.after(() => next.close());
  assert.equal((await next.run(f.request, 'Work')).state, 'unknown');
  assert.equal(f.sent.filter(x => x.type === 'prompt').length, 1);
  const task = f.call('coverage', { task_id: 'task', expected_revision: f.request.expected_revision, coverage: 'complete', source: 'manual:inputs' }, f.pm);
  assert.throws(() => next.run({ ...f.request, expected_revision: task.revision }, 'Work'), /receipt_unresolved/);
  assert.equal(f.s.get('rpc-receipt', id).attempt, 1);
});

test('wrong session, pending work, background settlement and missing acceptance keep consumption unknown', async t => {
  for (const kind of ['session', 'pending', 'background', 'no-ack']) {
    const f = setup(t), pending = f.host.run(f.request, 'Work');
    if (kind === 'session' || kind === 'pending') {
      f.emit({ type: 'response', command: 'get_state', id: f.sent.at(-1).id, success: true,
        data: { sessionId: kind === 'session' ? 'another' : f.dev.session_id, sessionFile: '/private/session.jsonl', isSettled: true, queuedMessageCount: kind === 'pending' ? 1 : 0 } });
      assert.equal((await pending).state, 'unknown');
      assert.equal(f.sent.filter(x => x.type === 'prompt').length, 0);
    } else {
      const id = kind === 'background' ? f.admit() : (() => {
        f.emit({ type: 'response', command: 'get_state', id: f.sent.at(-1).id, success: true,
          data: { sessionId: f.dev.session_id, sessionFile: '/private/session.jsonl', isSettled: true, queuedMessageCount: 0 } });
        return f.sent.at(-1).id;
      })();
      f.emit({ type: 'prompt_result', id, agentInvoked: true, status: 'completed', sessionSettled: kind !== 'background' });
      assert.equal((await pending).state, 'unknown');
    }
  }
});

for (const terminal of [true, false]) test(`task cancel consumes the private RPC request; terminal evidence=${terminal}`, async t => {
  const f = setup(t), pending = f.host.run(f.request, 'Owned work'), id = f.admit();
  const abort = new Promise(resolve => f.child.stdin.once('data', bytes => resolve(JSON.parse(bytes))));
  f.call('cancel', { task_id: 'task', expected_revision: f.request.expected_revision, source: 'test:parent' }, f.pm);
  assert.deepEqual(await abort, { id: `${id}:abort`, type: 'abort' });
  assert.equal(f.s.get('task', 'task').runs.at(-1).cancel_request.settled, false);
  if (terminal) f.emit({ type: 'prompt_result', id, status: 'aborted', sessionSettled: true });
  else f.child.emit('exit', 1);
  const receipt = await pending;
  new ManagedRpcHost(f.s).settle({ project_id: 'project', task_id: 'task', run_id: f.request.run_id }, receipt);
  const run = f.s.get('task', 'task').runs.at(-1);
  assert.equal(run.cancel_request.settled, terminal);
  assert.equal(run.end_reason.reason, terminal ? 'interrupted' : 'unknown');
  assert.equal(run.end_reason.source, `rpc:${id}`);
  assert.equal(f.sent.filter(frame => frame.type === 'abort').length, 1);
});
