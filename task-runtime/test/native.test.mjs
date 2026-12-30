import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';
import { CoreHost, checkExecution } from '../hosts.mjs';
import { recoveryContext } from '../context.mjs';
import { readTask } from '../task-read.mjs';
import { lifecycleCommand } from '../codex-hook.mjs';
import ompExtension from '../omp-extension.mjs';

const native = (f, kind, fields = {}) => f.call('native', { kind, native_pid: 123, source: `native:${kind}`,
  ...(['session_stop', 'settlement_timeout'].includes(kind) ? { settlement_id: f.s.get('native', `project:${f.dev.address}`)?.pending_settlement?.event_id } : {}), ...fields });

test('a dependency provider can recover their own late stop without reading the owner contract', t => {
  const f = fixture(t), task_id = 'request'; native(f, 'session_start');
  f.call('create', { task_id, expected_revision: 0, goal: 'private', source: 'private', owner: f.pm.address,
    reviewer: f.qa.address, acceptance: ['private'], next_action: 'work' }, f.pm);
  const wait = f.call('wait', { task_id, expected_revision: 1, provider: f.dev.address, dependency_id: 'receipt',
    request: 'supply', condition: 'ready', version: 'v1' }, f.pm);
  const { current_run_id: run_id } = f.call('claim', { task_id, expected_revision: wait.revision, delivery_id: wait.dependencies[0].delivery_id });
  const show = fields => readTask(f.s, f.s.get('project', 'project'), 'show', { actor: f.dev, project_id: 'project', task_id, run_id, ...fields });
  assert.throws(() => show(), /task_read_scope/);
  native(f, 'agent_end', { stop_reason: 'stop', settlement_id: 'provider' });
  native(f, 'settlement_timeout'); native(f, 'session_stop', { settlement_id: 'provider' });
  const receipt = show();
  assert.deepEqual(Object.keys(receipt).sort(), ['late_stop','revision','run_id','task_id']);
  assert.throws(() => show({ run_id: 'other' }), /task_read_scope/);
  const settled = f.call('end', { task_id, run_id, expected_revision: receipt.revision, reason: 'natural', ...receipt.late_stop });
  assert.equal(settled.runs.at(-1).state, 'completed');
});

test('native session binding requires matching foreground PID and session, not terminal metadata alone', async t => {
  const f = fixture(t); native(f, 'session_start', { session_file: '/private/session.jsonl' });
  const host = new CoreHost(f.s), project = { ...f.s.get('project', 'project'), mode: 'live' };
  host.command = async args => args[0] === 'server' ? { core: { id: 'isolated' }, version: 'probe' } : {
    address: args[1], created_ms: args[1] === f.pm.address ? 1 : 2, state: 'live', parent: f.pm.address,
    status: { app: 'omp', state: 'idle' }, foreground: { cwd: project.repo, pid: 123 }, turn: 1,
  };
  assert.equal((await host.inspect(f.dev, project)).valid, true);
  assert.equal((await host.inspect({ ...f.dev, session_id: 'wrong-session' }, project)).valid, false);
  native(f, 'session_start', { native_pid: 456 });
  assert.equal((await host.inspect(f.dev, project)).valid, false);
  assert.equal(host.executionGate(f.dev, project), false);
  assert.equal(typeof ompExtension, 'function');
});

test('parent may use its explicitly bound directory while workers remain bound to the repository', async t => {
  const f = fixture(t);
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'native:parent' }, f.pm);
  native(f, 'session_start');
  const project = { ...f.s.get('project', 'project'), mode: 'live', parent: { ...f.pm, cwd: '/coordinator' } };
  const host = new CoreHost(f.s);
  let cwd = '/coordinator';
  host.command = async args => args[0] === 'server' ? { core: { id: 'isolated' } } : {
    address: args[1], created_ms: args[1] === f.pm.address ? 1 : 2, state: 'live', parent: f.pm.address,
    status: { app: 'omp', state: 'idle' }, foreground: { cwd, pid: 123 },
  };
  assert.equal((await host.inspect(f.pm, project)).valid, true);
  assert.equal((await host.inspect(f.dev, project)).valid, false);
  cwd = project.repo;
  assert.equal((await host.inspect(f.pm, project)).valid, false);
  assert.equal((await host.inspect(f.dev, project)).valid, true);
  delete project.parent.cwd;
  assert.equal((await host.inspect(f.pm, project)).valid, true);
});

test('native prompt preserves exact instruction and invalidates recovery without pretending human attribution', t => {
  const f = fixture(t); f.create(); const run = f.call('claim', { task_id: 'task', expected_revision: 1 }); native(f, 'session_start');
  const before = recoveryContext(f.s, 'project', 'task');
  native(f, 'prompt', { captured: { task_id: 'task', run_id: run.current_run_id }, text: '测试后置；保留原限制', input_source: 'before_agent_start' });
  const after = recoveryContext(f.s, 'project', 'task');
  assert.notEqual(after.fingerprint, before.fingerprint); assert.equal(after.revision, before.revision + 1);
  assert.equal(after.native_inputs[0].text, '测试后置；保留原限制');
  assert.equal(after.native_inputs[0].attribution, 'unknown'); assert.equal(after.input_coverage, 'unknown');
});

test('idle owner input invalidates coverage before claim, after end and while awaiting review', t => {
  for (const phase of ['ready', 'ended', 'review']) {
    const f = fixture(t); f.create(); native(f, 'session_start');
    if (phase !== 'ready') {
      const run = f.call('claim', { task_id: 'task', expected_revision: 1 });
      if (phase === 'ended') { native(f, 'agent_end', { stop_reason: 'stop' }); native(f, 'session_stop'); }
      else f.call('deliver', { task_id: 'task', expected_revision: run.revision, run_id: run.current_run_id, version: 'v1', artifact: 'artifact:v1', check: 'checked', remaining: [] });
    }
    const other = f.create('other');
    f.call('coverage', { task_id: 'other', expected_revision: other.revision, coverage: 'complete', source: 'old:other' }, f.pm);
    for (const kind of ['input', 'prompt']) {
      const old = f.s.get('task', 'task');
      assert.equal(old.runs.some(r => r.state === 'running'), false);
      const covered = f.call('coverage', { task_id: 'task', expected_revision: old.revision, coverage: 'complete', source: 'old:baseline' }, f.pm);
      const before = recoveryContext(f.s, 'project', 'task');
      native(f, kind, { text: '新限制：保持自动关闭', source: `new:${kind}`, input_source: 'qa' });
      const after = recoveryContext(f.s, 'project', 'task');
      assert.equal(after.input_coverage, 'unknown');
      assert.equal(after.revision, covered.revision);
      assert.notEqual(after.fingerprint, before.fingerprint);
      assert.deepEqual(after.native_inputs, []);
      const original = f.s.all('native-event').find(e => e.source === `new:${kind}`);
      assert.equal(original.text, '新限制：保持自动关闭');
      assert.equal(original.task_id, null);
      assert.equal(f.s.get('task', 'task').coverage_source, `new:${kind}`);
      assert.equal(f.s.get('task', 'other').input_coverage, 'unknown');
    }
    const current = f.s.get('task', 'task');
    const recovered = f.call('recover', { task_id: 'task', expected_revision: current.revision, source: 'qa:recover', next_action: '核对新限制' });
    assert.equal(recovered.state, 'needs_coordination');
    assert.equal(recovered.input_coverage, 'unknown');
  }
});

test('native abort ends the run as interrupted without inventing a real-user pause', t => {
  const f = fixture(t); f.create(); f.call('claim', { task_id: 'task', expected_revision: 1 }); native(f, 'session_start');
  native(f, 'agent_end', { stop_reason: 'aborted' });
  const task = f.s.get('task', 'task');
  assert.equal(task.runs[0].state, 'interrupted'); assert.equal(task.runs[0].end_reason.reason, 'interrupted');
  assert.equal(f.s.get('project', 'project').paused, false);
  assert.equal(task.state, 'needs_coordination'); assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
});

test('business gate rereads pause, epoch and changed constraints immediately before execution', t => {
  const f = fixture(t); f.create(); f.call('claim', { task_id: 'task', expected_revision: 1 });
  assert.equal(checkExecution(f.s, 'project', f.dev, 'bash').allowed, true);
  f.call('pause', { expected_revision: 1, source: 'user:pause' }, f.pm);
  assert.throws(() => checkExecution(f.s, 'project', f.dev, 'bash'), /paused/);
  f.call('resume', { expected_revision: 2, source: 'user:resume' }, f.pm);
  assert.throws(() => checkExecution(f.s, 'project', f.dev, 'bash'), /stale_execution/);
});

test('business gate rejects a late tool after an effective constraint update', t => {
  const f = fixture(t); f.create(); f.call('claim', { task_id: 'task', expected_revision: 1 });
  f.call('constraint', { task_id: 'task', expected_revision: 2, source: 'user:2', text: 'Pause testing', denied_actions: ['review'] }, f.pm);
  assert.throws(() => checkExecution(f.s, 'project', f.dev, 'bash'), /stale_execution/);
});

test('restricted tools reject excluded calls and persist one parent-owned manual handoff without enabling automation', t => {
  const f = fixture(t); f.create(); f.call('claim', { task_id: 'task', expected_revision: 1 });
  native(f, 'session_start', { restricted_tools: ['read', 'bash'] });
  assert.equal(checkExecution(f.s, 'project', f.dev, 'read').allowed, true);
  for (const tool of ['eval', 'mcp__unverified', 'task']) assert.throws(() => checkExecution(f.s, 'project', f.dev, tool), /tool_scope/);
  assert.throws(() => native(f, 'gate', { blocked_tool: 'read' }), /tool_scope/);
  native(f, 'gate', { blocked_tool: 'eval' });
  const task = f.s.get('task', 'task');
  assert.equal(task.state, 'needs_coordination'); assert.equal(task.reconciliation.owner, f.pm.address);
  assert.equal(task.reconciliation.tool, 'eval'); assert.equal(task.runs[0].state, 'interrupted');
  assert.match(task.next_action, /Manual handling/);
  native(f, 'gate', { blocked_tool: 'eval' });
  assert.equal(f.s.all('delivery').length, 1); assert.equal(f.s.all('delivery')[0].recipient.address, f.pm.address);
  assert.equal(f.s.get('native', `project:${f.dev.address}`).full_gate, false);
  assert.equal(new CoreHost(f.s).executionGate(f.dev, f.s.get('project', 'project')), false);
});

test('restricted manual handoff remains held during pause and retains unknown side effects', t => {
  const f = fixture(t); f.create(); const task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id, operation_ref: 'pending-effect', outcome: 'unknown', evidence: 'operation response missing' });
  native(f, 'session_start', { restricted_tools: ['read'] });
  f.call('pause', { expected_revision: 1, source: 'user:pause' }, f.pm);
  native(f, 'gate', { blocked_tool: 'eval' });
  assert.equal(f.s.get('project', 'project').paused, true);
  assert.equal(f.s.get('task', 'task').runs[0].last_operation.outcome, 'unknown');
  assert.equal(f.s.all('delivery')[0].state, 'held');
});

test('late nested gate uses its admitted parent run after agent end and preserves pause and unknown', t => {
  const f = fixture(t); f.create(); const claimed = f.call('claim', { task_id: 'task', expected_revision: 1 });
  native(f, 'session_start', { restricted_tools: ['bash'] });
  native(f, 'tool_call', { tool_call_id: 'background-bash', admission: checkExecution(f.s, 'project', f.dev, 'bash') });
  f.call('operation', { task_id: 'task', expected_revision: claimed.revision, run_id: claimed.current_run_id, operation_ref: 'pending-effect', outcome: 'unknown', evidence: 'response missing' });
  f.call('pause', { expected_revision: 1, source: 'user:pause' }, f.pm);
  native(f, 'agent_end', { stop_reason: 'stop' });
  native(f, 'session_stop');
  assert.equal(f.s.get('task', 'task').runs[0].state, 'completed');
  native(f, 'gate', { tool_call_id: 'background-bash:cmd:0', blocked_tool: 'mcp__late' });
  native(f, 'gate', { tool_call_id: 'background-bash:cmd:1', blocked_tool: 'mcp__late' });
  const task = f.s.get('task', 'task'), event = f.s.all('native-event').find(e => e.tool_call_id === 'background-bash:cmd:0');
  assert.equal(event.task_id, 'task'); assert.equal(event.run_id, claimed.current_run_id);
  assert.equal(event.parent_tool_call_id, null); assert.equal(event.association_parent_tool_call_id, 'background-bash');
  assert.equal(event.association_source, 'omp-bash-command-id');
  assert.equal(task.state, 'needs_coordination'); assert.equal(task.runs[0].state, 'interrupted');
  assert.equal(task.reconciliation.run_id, claimed.current_run_id); assert.equal(task.reconciliation.owner, f.pm.address);
  assert.equal(task.runs[0].last_operation.outcome, 'unknown'); assert.equal(f.s.get('project', 'project').paused, true);
  assert.equal(f.s.all('delivery').length, 1); assert.equal(f.s.all('delivery')[0].state, 'held');
});

test('nested gate never falls back to another active task or another native process', t => {
  const f = fixture(t);
  const create = task_id => f.call('create', { task_id, expected_revision: 0, goal: 'Isolated work', source: 'request:1',
    acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, resources: [task_id], next_action: 'Work' });
  create('task'); const claimed = f.call('claim', { task_id: 'task', expected_revision: 1 });
  native(f, 'session_start', { restricted_tools: ['bash'] });
  native(f, 'tool_call', { tool_call_id: 'background-bash', admission: checkExecution(f.s, 'project', f.dev, 'bash') });
  native(f, 'agent_end', { stop_reason: 'stop' });
  native(f, 'session_stop');
  create('other');
  f.call('claim', { task_id: 'other', expected_revision: 1 });
  assert.throws(() => native(f, 'gate', { parent_tool_call_id: 'missing', blocked_tool: 'mcp__late' }), /tool_association/);
  assert.throws(() => native(f, 'gate', { tool_call_id: 'missing:cmd:0', blocked_tool: 'mcp__late' }), /tool_association/);
  native(f, 'gate', { parent_tool_call_id: 'background-bash', blocked_tool: 'mcp__late' });
  assert.equal(f.s.get('task', 'task').reconciliation.run_id, claimed.current_run_id);
  assert.equal(f.s.get('task', 'other').state, 'active'); assert.equal(f.s.get('task', 'other').runs[0].state, 'running');
  native(f, 'session_start', { native_pid: 456, restricted_tools: ['bash'] });
  assert.throws(() => native(f, 'gate', { native_pid: 456, tool_call_id: 'background-bash:cmd:0', blocked_tool: 'mcp__late' }), /tool_association/);
});

test('Codex lifecycle exception accepts only the exact bound CLI invocation, not appended shell or native forgery', () => {
  const encoded = Buffer.from(JSON.stringify({ project_id: 'p', native_session_id: 's', native_pid: 123 })).toString('base64url');
  const command = `node '/repo/cli.mjs' claim --db '/private/tasks.sqlite' --request ${encoded}`;
  const check = value => lifecycleCommand(value, '/repo/cli.mjs', '/private/tasks.sqlite', 's', 123, 'p');
  assert.equal(check(command), true);
  assert.equal(check(command.replace(' claim ', ' activate ')), true);
  assert.equal(check(command.replace(' claim ', ' restore-parent ')), true);
  assert.equal(check(command + '; touch /tmp/marker'), false);
  assert.equal(check(command.replace(' claim ', ' native ')), false);
  assert.equal(lifecycleCommand(command, '/repo/cli.mjs', '/private/tasks.sqlite', 'different', 123, 'p'), false);
});

test('verified tools require independent complete evidence and exact bound adapter and scope', t => {
  const f = fixture(t), hash = 'a'.repeat(64);
  const facts = Object.fromEntries(['natural_end', 'user_stop', 'background_stop', 'instruction_stream', 'before_tool', 'session_identity', 'excluded_tools', 'tool:bash'].map(key => [key, { status: 'confirmed', evidence: `isolated:${key}` }]));
  const request = { expected_revision: 1, harness: 'omp', host_version: 'isolated', source: 'isolated:verified-scope', verified_tools: ['bash'], adapter_hash: hash, facts };
  assert.throws(() => f.call('capability', request), /role/);
  assert.throws(() => f.call('capability', { ...request, harness: 'codex' }, f.qa), /tool_scope/);
  assert.throws(() => f.call('capability', { ...request, facts: { ...facts, excluded_tools: { status: 'unknown', evidence: 'not tested' } } }, f.qa), /evidence/);
  const p = f.call('capability', request, f.qa), host = new CoreHost(f.s);
  assert.equal(p.enabled, false); assert.equal(p.control_epoch, 1);
  native(f, 'session_start', { restricted_tools: ['bash'], adapter_hash: hash });
  assert.equal(host.executionGate(f.dev, p), true);
  assert.equal(host.executionGate({ ...f.dev, session_id: 'other' }, p), false);
  native(f, 'session_start', { restricted_tools: ['bash', 'read'], adapter_hash: hash });
  assert.equal(host.executionGate(f.dev, p), false);
  native(f, 'session_start', { restricted_tools: ['bash'], adapter_hash: 'b'.repeat(64) });
  assert.equal(host.executionGate(f.dev, p), false);
  native(f, 'session_start', { restricted_tools: ['bash'], adapter_hash: hash });
  native(f, 'session_shutdown');
  assert.equal(host.executionGate(f.dev, p), false);
  f.call('enable', { expected_revision: p.revision, source: 'isolated:enable' }, f.pm);
  const revoked = f.call('capability', { expected_revision: p.revision + 1, harness: 'omp', host_version: 'isolated', source: 'isolated:revoke', facts: { before_tool: { status: 'unknown', evidence: 'scope changed' } } }, f.qa);
  assert.equal(revoked.enabled, false); assert.equal(revoked.control_epoch, 3);
  assert.equal(host.executionGate(f.dev, revoked), false);
});

test('offline activation requires parent and every unfinished task participant without enabling or unpausing', t => {
  const f = fixture(t); f.create();
  const request = { expected_revision: 1, source: 'isolated:live-bindings' };
  assert.throws(() => f.call('activate', request), /role/);
  assert.throws(() => f.call('activate', request, f.pm), /native_identity/);
  for (const actor of [f.pm, f.dev]) f.call('native', { kind: 'session_start', native_pid: actor.created_ms, source: 'isolated:binding' }, actor);
  assert.throws(() => f.call('activate', request, f.pm), /native_identity/);
  f.call('native', { kind: 'session_start', native_pid: 3, source: 'isolated:binding' }, f.qa);
  f.call('pause', { expected_revision: 1, source: 'user:pause' }, f.pm);
  const p = f.call('activate', { ...request, expected_revision: 2 }, f.pm);
  assert.equal(p.mode, 'live'); assert.equal(p.enabled, false); assert.equal(p.paused, true); assert.equal(p.control_epoch, 2);
  assert.equal(f.s.get('task', 'task').state, 'ready');
  assert.throws(() => f.call('activate', { ...request, expected_revision: 3 }, f.pm), /conflict/);
});
