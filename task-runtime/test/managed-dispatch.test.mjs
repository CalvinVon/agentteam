import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../store.mjs';
import { RpcReceiptHost } from '../rpc-receipts.mjs';
import { ManagedRpcHost } from '../managed-rpc.mjs';
import { dispatch } from '../runner.mjs';
import { checkExecution } from '../hosts.mjs';
import { serveManagedRpc } from '../rpc-relay.mjs';
import { relayRequest } from '../managed-rpc.mjs';

function setup(t, lost = false) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-managed-dispatch-')), s = new TaskStore(join(dir, 'tasks.sqlite'));
  const [pm, dev, qa] = ['pm', 'developer', 'tester'].map((role, n) => ({ role, address: `m${n}`, created_ms: n + 1,
    core_id: 'isolated-core', machine: 'local', harness: 'omp', session_id: `session${n}` }));
  let sequence = 0;
  const call = (command, fields = {}, actor = dev) => s.execute(command, { project_id: 'p', operation_id: `op${sequence++}`,
    actor, control_epoch: s.get('project', 'p')?.control_epoch ?? 0, ...fields });
  call('init', { team_id: 't', repo: dir, members: [pm, dev, qa], parent: pm, mode: 'live', source: 'test:managed' }, pm);
  const receipts = new Map(), prompts = [], children = [];
  for (const [n, actor] of [pm, dev].entries()) {
    const child = new EventEmitter(); child.pid = 222 + n;
    child.stdout = new PassThrough(); child.stdin = new PassThrough(); children.push(child);
    const emit = frame => child.stdout.write(JSON.stringify(frame) + '\n');
    child.stdin.on('data', bytes => {
      const frame = JSON.parse(bytes.toString());
      queueMicrotask(() => {
        if (frame.type === 'get_state') emit({ id: frame.id, type: 'response', command: 'get_state', success: true,
          data: { sessionId: actor.session_id, sessionFile: `/isolated/${actor.address}.jsonl`, isSettled: true,
            isStreaming: false, isCompacting: false, hasPendingAsyncWork: false, queuedMessageCount: 0, dumpTools: [] } });
        if (frame.type === 'prompt') {
          prompts.push({ actor: actor.address, id: frame.id, body: JSON.parse(frame.message) });
          emit({ id: frame.id, type: 'response', command: 'prompt', success: true });
          if (lost && actor === dev) child.emit('exit', 1);
          else emit({ id: frame.id, type: 'prompt_result', status: 'completed', agentInvoked: true, sessionSettled: true });
        }
      });
    });
    call('rpc-bind', { expected_revision: s.get('project', 'p').revision, source: 'test:exclusive pipe',
      terminal: { address: actor.address, created_ms: actor.created_ms, core_id: actor.core_id }, relay_pid: process.pid, rpc_pid: child.pid,
      session_id: actor.session_id, session_file: `/isolated/${actor.address}.jsonl`, no_tools: true }, actor);
    receipts.set(actor.address, new RpcReceiptHost(s, child, 'p', actor, { noTools: true }));
  }
  call('enable', { expected_revision: s.get('project', 'p').revision, source: 'user:isolated verification' }, pm);
  let task = call('create', { task_id: 'task', expected_revision: 0, goal: 'Review the current evidence for TC14 and TC15',
    source: 'test:request', owner: dev.address, reviewer: qa.address, acceptance: ['TC14', 'TC15'],
    next_action: 'Inspect evidence:build-41 and report the remaining automatic-delivery gap' });
  task = call('coverage', { task_id: 'task', expected_revision: task.revision, coverage: 'complete', source: 'test:exclusive inputs' }, pm);
  task = call('claim', { task_id: 'task', expected_revision: task.revision });
  const receipt = { receipt_id: 'initial', actor: dev, project_id: 'p', task_id: task.task_id, run_id: task.current_run_id,
    delivery_id: null, session_id: dev.session_id, pid: children[1].pid, state: 'consumed' };
  s.put('rpc-receipt', receipt.receipt_id, receipt);
  task = call('rpc-settle', { task_id: 'task', expected_revision: task.revision, receipt_id: receipt.receipt_id, source: 'test:initial settlement' });
  const host = new ManagedRpcHost(s, receipts);
  host.command = async args => {
    if (args[0] === 'server') return { core: { id: pm.core_id }, version: 'test-core' };
    const member = [pm, dev].find(m => m.address === args[1]);
    return { address: member.address, created_ms: member.created_ms, state: 'live', parent: pm.address,
      foreground: { pid: process.pid, cwd: dir }, status: { state: 'unknown' } };
  };
  t.after(() => { for (const rpc of receipts.values()) rpc.close(); s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, pm, dev, qa, task, host, prompts, call, receipts };
}

test('original outbox automatically claims real context, continues once, then delivers a unique coordination run', async t => {
  const f = setup(t), delivery = f.s.all('delivery').find(d => d.action === 'continue');
  await dispatch(f.s, f.host, 'p');
  let task = f.s.get('task', 'task');
  assert.equal(task.state, 'needs_coordination'); assert.equal(task.stall.continuations, 1);
  assert.equal(f.s.get('continuation', delivery.continuation_id).state, 'claimed');
  assert.equal(f.s.get('delivery', delivery.delivery_id).state, 'fulfilled');
  assert.equal(f.prompts[0].body.goal, f.task.goal);
  assert.equal(f.prompts[0].body.next_action, f.task.next_action);
  assert.equal(f.prompts[0].body.delivery_id, delivery.delivery_id);
  assert.throws(() => checkExecution(f.s, 'p', f.dev, 'bash'), /tool_scope/);
  await dispatch(f.s, f.host, 'p');
  task = f.s.get('task', 'task');
  assert.equal(f.prompts.length, 2); assert.equal(f.prompts[1].actor, f.pm.address);
  assert.equal(f.prompts[1].body.action, 'reconcile');
  assert.match(f.prompts[1].body.next_action, /verifies lack of progress/);
  assert.equal(task.runs.at(-1).purpose, 'coordination'); assert.equal(task.runs.at(-1).state, 'completed');
  assert.equal(task.reconciliation.claimed_by, f.pm.address);
  assert.equal(f.s.all('delivery').filter(d => d.action === 'reconcile').length, 1);
  assert.equal(task.state, 'needs_coordination');
  const restarted = new TaskStore(f.s.path);
  try { assert.deepEqual(await dispatch(restarted, new ManagedRpcHost(restarted, new Map()), 'p'), []); }
  finally { restarted.close(); }
  await dispatch(f.s, f.host, 'p');
  assert.equal(f.prompts.length, 2);
  assert(f.s.all('delivery').every(d => d.attempt === 1 && d.state === 'fulfilled'));
});

test('lost terminal receipt survives dispatcher reconstruction as unknown with no second prompt', async t => {
  const f = setup(t, true), delivery = f.s.all('delivery').find(d => d.action === 'continue');
  await dispatch(f.s, f.host, 'p');
  const receipt = f.s.all('rpc-receipt').find(r => r.delivery_id === delivery.delivery_id);
  assert.equal(receipt.state, 'unknown'); assert.equal(receipt.attempt, 1); assert.equal(f.prompts.length, 1);
  assert.equal(f.s.get('task', 'task').runs.find(r => r.run_id === receipt.run_id).state, 'unknown');
  const restarted = new TaskStore(f.s.path);
  const host = new ManagedRpcHost(restarted, new Map()); host.command = async () => assert.fail('unresolved delivery was resubmitted');
  try { await dispatch(restarted, host, 'p'); await dispatch(restarted, host, 'p'); }
  finally { restarted.close(); }
  assert.equal(f.prompts.length, 1);
  assert.equal(f.s.get('rpc-receipt', receipt.receipt_id).state, 'unknown');
});

test('pause after automatic claim preserves the receipt without settling or replaying the continuation', async t => {
  const f = setup(t), child = f.receipts.get(f.dev.address).child;
  child.stdin.on('data', bytes => {
    if (JSON.parse(bytes.toString()).type === 'prompt') f.call('pause', {
      expected_revision: f.s.get('project', 'p').revision, source: 'user:pause during managed dispatch' }, f.pm);
  });
  await dispatch(f.s, f.host, 'p');
  const receipt = f.s.all('rpc-receipt').find(r => r.delivery_id);
  assert.equal(receipt.state, 'unknown'); assert.equal(receipt.attempt, 1);
  assert.equal(f.s.get('project', 'p').paused, true);
  assert.equal(f.s.all('delivery').filter(d => d.action === 'continue').length, 1);
  await dispatch(f.s, f.host, 'p');
  assert.equal(f.prompts.length, 1);
  assert.equal(f.s.get('rpc-receipt', receipt.receipt_id).settled_at, undefined);
});

test('distinct member socket relays accept only their persisted outbox ID and never resend a consumed delivery', async t => {
  const f = setup(t), relays = [];
  try {
    for (const actor of [f.pm, f.dev]) {
      relays.push(await serveManagedRpc(f.s, f.host, 'p', actor.address));
    }
    const remote = new ManagedRpcHost(f.s);
    remote.command = f.host.command;
    const binding = f.s.rpcBinding(f.s.get('project', 'p'), f.dev);
    await assert.rejects(relayRequest({ ...binding, endpoint: { ...binding.endpoint, token: 'wrong' } }, { command: 'state' }), /Invalid relay request/);
    await dispatch(f.s, remote, 'p'); await dispatch(f.s, remote, 'p');
    assert.deepEqual(f.prompts.map(p => p.actor), [f.dev.address, f.pm.address]);
    const delivery = f.s.all('delivery').find(d => d.action === 'continue');
    const repeated = await relayRequest(binding, { command: 'dispatch', delivery_id: delivery.delivery_id });
    assert.equal(repeated.no_send, true); assert.equal(repeated.state, 'fulfilled'); assert.equal(f.prompts.length, 2);
    assert(f.s.all('delivery').every(d => d.attempt === 1));
    assert.equal(f.s.get('task', 'task').reconciliation.claimed_by, f.pm.address);
  } finally { for (const relay of relays) await relay.close(); }
});
