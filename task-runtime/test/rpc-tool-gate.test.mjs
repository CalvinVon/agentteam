import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync, linkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TaskStore, digest } from '../store.mjs';
import { checkExecution } from '../hosts.mjs';
import rpcToolGate from '../rpc-tool-gate.mjs';

function setup(t, tool = 'read') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-rpc-tool-'))), path = join(dir, 'tasks.sqlite'), s = new TaskStore(path);
  const read_file = join(dir, 'allowed.txt'); writeFileSync(read_file, 'approved fixture');
  const [pm, dev, qa] = ['pm', 'developer', 'tester'].map((role, n) => ({ role, address: `a${n}`, created_ms: n + 1,
    core_id: 'test-core', machine: 'local', harness: 'omp', session_id: `session${n}` }));
  let n = 0;
  const call = (command, fields = {}, actor = dev) => s.execute(command, { project_id: 'p', actor, operation_id: `op${n++}`, control_epoch: 0, ...fields });
  call('init', { mode: 'live', repo: dir, team_id: 't', parent: pm, members: [pm, dev, qa], source: 'qa:fixture' }, pm);
  const tool_gate_hash = createHash('sha256').update(readFileSync(new URL('../rpc-tool-gate.mjs', import.meta.url))).digest('hex');
  call('rpc-bind', { source: 'qa:manual scoped RPC', session_id: dev.session_id, session_file: join(dir, 'session.jsonl'),
    relay_pid: 100, rpc_pid: process.pid, terminal: { address: dev.address, created_ms: dev.created_ms },
    restricted_tools: [tool], ...(tool === 'read' ? { read_file } : { write_file: read_file }), tool_gate_hash });
  let task = call('create', { task_id: 'task', expected_revision: 0, goal: 'Read explicit fixture', source: 'qa:request',
    acceptance: ['read'], owner: dev.address, reviewer: qa.address, next_action: 'Read the fixture' });
  task = call('coverage', { task_id: task.task_id, expected_revision: task.revision, coverage: 'complete', source: 'qa:exclusive input' }, pm);
  task = call('claim', { task_id: task.task_id, expected_revision: task.revision });
  const message = 'Read the approved fixture';
  const receipt = { receipt_id: 'r', actor: dev, pid: process.pid, project_id: 'p', task_id: task.task_id,
    run_id: task.current_run_id, session_id: dev.session_id, control_epoch: 0, revision: task.revision, state: 'accepted', message_hash: digest(message) };
  s.put('rpc-receipt', 'r', receipt);
  const previous = Object.fromEntries(['HERDR_TASK_DB', 'HERDR_TASK_PROJECT', 'HC_TERMINAL_ID', 'HERDR_TASK_QUALIFICATION_TOOL'].map(key => [key, process.env[key]]));
  process.env.HERDR_TASK_DB = path; process.env.HERDR_TASK_PROJECT = 'p'; process.env.HC_TERMINAL_ID = dev.address;
  process.env.HERDR_TASK_QUALIFICATION_TOOL = tool;
  const original = childProcess.spawnSync;
  // CLI/host transport is the boundary; gate and every transaction are the actual product code.
  childProcess.spawnSync = (_command, args, options) => {
    const input = JSON.parse(options.input), command = args[1];
    try {
      const result = command === 'show' ? { actor: dev, session_id: dev.session_id, project: s.get('project', 'p'), binding: s.rpcBinding(s.get('project', 'p'), dev), receipt: s.get('rpc-receipt', 'r') }
        : command === 'gate' ? checkExecution(s, 'p', input.actor, input.tool) : s.execute(command, input);
      return { status: 0, stdout: JSON.stringify(result) };
    } catch (error) { return { status: 1, stderr: error.message }; }
  };
  syncBuiltinESMExports();
  const handlers = {}; rpcToolGate({ on: (kind, handler) => { handlers[kind] = handler; } });
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => dev.session_id } };
  t.after(() => { childProcess.spawnSync = original; syncBuiltinESMExports(); for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { s, call, task, handlers, ctx, message, read_file, pm, dev, tool_gate_hash };
}

test('manual RPC read uses the original gate, exact prompt and exact file; outside tool routes once before execution', t => {
  const f = setup(t);
  f.handlers.before_agent_start({ prompt: f.message }, f.ctx);
  assert.equal(f.handlers.tool_call({ toolName: 'read', toolCallId: 'allowed', input: { path: f.read_file } }, f.ctx), undefined);
  assert.equal(f.s.all('rpc-tool')[0].allowed, true);
  assert.equal(f.s.get('rpc-input', 'r').attribution, 'unknown');
  const denied = { toolName: 'grep', toolCallId: 'excluded', input: { pattern: 'x', path: f.read_file } };
  assert.equal(f.handlers.tool_call(denied, f.ctx).block, true);
  assert.equal(f.handlers.tool_call(denied, f.ctx).block, true);
  const task = f.s.get('task', 'task');
  assert.equal(task.state, 'needs_coordination'); assert.equal(task.reconciliation.owner, f.pm.address);
  assert.equal(f.s.all('delivery').filter(d => d.action === 'reconcile').length, 1);
  assert.equal(f.s.get('project', 'p').enabled, false);
});

test('admission freezes the original file and pipe generation; terminal results cannot be replaced', t => {
  const f = setup(t, 'write');
  f.handlers.before_agent_start({ prompt: f.message }, f.ctx);
  assert.equal(f.handlers.tool_call({ toolName: 'write', toolCallId: 'frozen', input: { path: f.read_file } }, f.ctx), undefined);
  const [admitted] = f.s.all('rpc-tool');
  assert(admitted.execution_scope, '准入记录须固定原始执行范围');
  assert.equal(admitted.execution_scope.path, f.read_file);
  assert.equal(admitted.execution_scope.tool_gate_hash, f.tool_gate_hash);
  assert.equal(admitted.execution_scope.rpc_pid, process.pid);
  assert.match(admitted.execution_scope.generation_id, /^[0-9a-f-]{36}$/);
  assert(Number.isSafeInteger(admitted.execution_scope.file_identity.ino));
  f.handlers.tool_result({ toolName: 'write', toolCallId: 'frozen', isError: false }, f.ctx);
  const [confirmed] = f.s.all('rpc-tool');
  assert.equal(confirmed.outcome, 'confirmed');
  assert.throws(() => f.call('rpc-observe', { kind: 'tool_result', tool: 'write', tool_call_id: 'frozen', is_error: true,
    receipt_id: 'r', session_id: f.dev.session_id, rpc_pid: process.pid, tool_gate_hash: f.tool_gate_hash,
    source: 'synthetic:conflicting-terminal' }), /tool_terminal_conflict/);
  assert.deepEqual(f.s.all('rpc-tool'), [confirmed]);
  assert.throws(() => f.call('rpc-observe', { kind: 'gate', tool: 'write', tool_call_id: 'frozen',
    receipt_id: 'r', session_id: f.dev.session_id, rpc_pid: process.pid, tool_gate_hash: f.tool_gate_hash,
    source: 'synthetic:reused-call' }), /tool_association/);
  assert.deepEqual(f.s.all('rpc-tool'), [confirmed]);
});

test('unmatched RPC prompt expires input coverage and cannot admit the scoped read', t => {
  const f = setup(t);
  assert.throws(() => f.handlers.before_agent_start({ prompt: 'unrelated input' }, f.ctx), /differs from the bound receipt/);
  assert.equal(f.s.get('task', 'task').input_coverage, 'unknown');
  assert.equal(f.handlers.tool_call({ toolName: 'read', toolCallId: 'late-read', input: { path: f.read_file } }, f.ctx).block, true);
  assert.equal(f.s.all('rpc-tool').some(e => e.allowed), false);
});

test('manual write admission binds the exact file, input, receipt and run; excluded tools hand off once', t => {
  const f = setup(t, 'write');
  f.handlers.before_agent_start({ prompt: f.message }, f.ctx);
  const event = { toolName: 'write', toolCallId: 'write-allowed', input: { path: f.read_file, content: 'isolated replacement' } };
  assert.equal(f.handlers.tool_call(event, f.ctx), undefined);
  writeFileSync(event.input.path, event.input.content);
  assert.equal(readFileSync(f.read_file, 'utf8'), 'isolated replacement');
  const allowed = f.s.all('rpc-tool')[0];
  assert.equal(allowed.allowed, true); assert.equal(allowed.run_id, f.task.current_run_id); assert.equal(allowed.receipt_id, 'r');
  const denied = { toolName: 'grep', toolCallId: 'write-excluded', input: { path: f.read_file } };
  assert.equal(f.handlers.tool_call(denied, f.ctx).block, true);
  assert.equal(f.handlers.tool_call(denied, f.ctx).block, true);
  assert.equal(f.s.get('task', 'task').reconciliation.owner, f.pm.address);
  assert.equal(f.s.all('delivery').filter(d => d.action === 'reconcile').length, 1);
});

for (const control of ['pause', 'epoch', 'prompt', 'receipt', 'path', 'missing', 'symlink', 'hardlink']) {
  test(`write qualification refuses ${control} before any file effect`, t => {
    const f = setup(t, 'write');
    f.handlers.before_agent_start({ prompt: f.message }, f.ctx);
    let path = f.read_file;
    if (control === 'pause') f.call('pause', { expected_revision: f.s.get('project', 'p').revision, source: 'qa:pause' }, f.pm);
    if (control === 'epoch') f.call('disable', { expected_revision: f.s.get('project', 'p').revision, source: 'qa:epoch' }, f.pm);
    if (control === 'prompt') assert.throws(() => f.handlers.before_agent_start({ prompt: 'unmatched' }, f.ctx), /differs/);
    if (control === 'receipt') { const receipt = f.s.get('rpc-receipt', 'r'); receipt.revision--; f.s.put('rpc-receipt', 'r', receipt); }
    if (control === 'path') { path = join(f.ctx.cwd, 'outside.txt'); writeFileSync(path, 'outside'); }
    if (control === 'missing') path = join(f.ctx.cwd, 'not-created.txt');
    if (control === 'symlink') { path = join(f.ctx.cwd, 'alias.txt'); symlinkSync(f.read_file, path); }
    if (control === 'hardlink') linkSync(f.read_file, join(f.ctx.cwd, 'alias.txt'));
    const before = readFileSync(f.read_file, 'utf8');
    const denied = f.handlers.tool_call({ toolName: 'write', toolCallId: `denied-${control}`, input: { path, content: 'must not write' } }, f.ctx);
    assert.equal(denied.block, true); assert.equal(readFileSync(f.read_file, 'utf8'), before);
    assert.equal(f.s.all('rpc-tool').some(e => e.allowed), false);
    if (control === 'path') assert.equal(readFileSync(path, 'utf8'), 'outside');
  });
}

test('write binding rejects files outside project, directories, links and mixed tool sets', t => {
  const f = setup(t, 'write');
  const key = `p:${f.dev.address}`, original = f.s.get('rpc-binding', key);
  original.connected = false; f.s.put('rpc-binding', key, original);
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-outside-')));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  const outside = join(other, 'target'); writeFileSync(outside, 'outside');
  const alias = join(f.ctx.cwd, 'alias'); symlinkSync(f.read_file, alias);
  const request = { source: 'qa:write boundary', session_id: f.dev.session_id, session_file: join(f.ctx.cwd, 'session.jsonl'),
    relay_pid: 100, rpc_pid: process.pid, terminal: { address: f.dev.address, created_ms: f.dev.created_ms },
    restricted_tools: ['write'], write_file: f.read_file, tool_gate_hash: f.tool_gate_hash };
  for (const write_file of [outside, f.ctx.cwd, alias]) assert.throws(() => f.call('rpc-bind', { ...request, write_file }), /tool_scope/);
  assert.throws(() => f.call('rpc-bind', { ...request, restricted_tools: ['read', 'write'] }), /tool_scope/);
  linkSync(f.read_file, join(f.ctx.cwd, 'hardlink'));
  assert.throws(() => f.call('rpc-bind', request), /tool_scope/);
  assert.equal(f.s.get('rpc-binding', key).connected, false);
});
