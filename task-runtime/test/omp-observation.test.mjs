import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmdirSync, readdirSync, statSync, readFileSync, rmSync, existsSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { reviewMarkdown } from '../question-materials.mjs';
import { normalizeBrief } from '../question-brief.mjs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fixture } from './tasks.test.mjs';
import taskRuntime from '../omp-extension.mjs';
import { inputJournalPath } from '../input-journal.mjs';
import { TaskStore } from '../store.mjs';

function adapter(t, parent = false) {
  const f = fixture(t); f.create();
  const task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  f.call('coverage', { task_id: 'task', expected_revision: task.revision, coverage: 'complete', source: 'old-input' }, f.pm);
  const member = parent ? f.pm : f.dev;
  const names = ['HERDR_TASK_DB', 'HERDR_TASK_PROJECT', 'HERDR_TASK_TOOLS', 'HC_TERMINAL_ID'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.HERDR_TASK_DB = f.path; process.env.HERDR_TASK_PROJECT = 'project'; process.env.HC_TERMINAL_ID = member.address;
  delete process.env.HERDR_TASK_TOOLS;
  t.after(() => { for (const name of names) if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; });
  const handlers = {}, notifications = []; let lifecycle;
  // Host registration is the boundary; all commands below use the real CLI and SQLite store.
  const pi = { on: (name, handler) => { handlers[name] = handler; }, registerTool: tool => { lifecycle = tool; },
    zod: { object: value => value, enum: value => value, string: () => ({ describe: value => value }) } };
  const timers = new Map();
  const ctx = { sessionManager: { getSessionId: () => member.session_id, getSessionFile: () => `${f.path}.jsonl` },
    setTimeout: (callback, ms) => { const timer = { callback, ms }; timers.set(timer, timer); return timer; },
    clearTimer: timer => timers.delete(timer), ui: { notify: message => notifications.push(message) } };
  taskRuntime(pi);
  return { ...f, handlers, ctx, timers, notifications, lifecycle, reload: () => { taskRuntime(pi); return lifecycle; } };
}

test('QA can run a contracted Python test only during review, without writes or out-of-scope reads', { skip: process.platform !== 'darwin' }, async t => {
  const f = fixture(t), task_id = 'verify', root = dirname(f.path);
  const original = { ...process.env };
  const env = { HERDR_TASK_DB: f.path, HERDR_TASK_PROJECT: 'project', HERDR_TASK_TOOLS: 'read,task_check', HC_TERMINAL_ID: f.qa.address };
  Object.assign(process.env, env);
  t.after(() => { for (const name of Object.keys(env)) if (original[name] === undefined) delete process.env[name]; else process.env[name] = original[name]; });
  const ctx = { sessionManager: { getSessionId: () => f.qa.session_id, getSessionFile: () => f.path + '.jsonl' }, ui: { notify: assert.fail } };
  const handlers = {}, tools = {};
  taskRuntime({ on: (key, fn) => { handlers[key] = fn; }, registerTool: tool => { tools[tool.name] = tool; }, setActiveTools() {},
    zod: { object: () => ({ strict() {} }), enum: x => x, string: () => ({ describe: x => x }) } });
  await handlers.session_start({}, ctx);
  const check = path => tools.task_check.execute('test', { path }, null, null, ctx);
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'hidden.py'), 'raise AssertionError()');
  writeFileSync(join(root, 'tests/verify.py'), `from pathlib import Path
for name, mode in [('hidden.py','r'), ('tests/overwritten','w')]:
    try: open(name, mode)
    except PermissionError: continue
    raise AssertionError(name)
print('verified', Path(__file__).name)`);
  assert.match((await check('tests/verify.py')).content[0].text, /active_run/);
  f.call('create', { task_id, expected_revision: 0, goal: 'check', acceptance: ['verified'], source: 'user:tests', owner: f.dev.address,
    reviewer: f.qa.address, next_action: 'produce', resources: ['tests'], contract: { capabilities: [{ name: 'python-test', version: '1' }] } }, f.pm);
  const work = f.call('claim', { task_id, expected_revision: 1 });
  const delivery = f.call('deliver', { task_id, expected_revision: work.revision, run_id: work.current_run_id,
    version: 'one', artifact: 'tests/verify.py', check: 'sample', remaining: [] });
  f.call('claim', { task_id, expected_revision: delivery.revision, delivery_id: f.s.all('delivery')[0].delivery_id }, f.qa);
  const refusal = handlers.tool_call({ toolName: 'report_issue', toolCallId: 'diagnostic', input: { report: 'private' } }, ctx);
  assert.equal(refusal.block, true);
  const gate = f.s.all('native-event').find(e => e.tool_call_id === 'diagnostic');
  assert.equal(gate.kind, 'gate');
  assert.equal(gate.run_id, f.s.get('task', task_id).current_run_id);
  assert.doesNotMatch(gate.text, /private/);
  assert.match((await check('hidden.py')).content[0].text, /test_scope/);
  assert.match((await check('tests/verify.py')).content[0].text, /exit=0\nverified verify.py/);
  assert.equal(existsSync(join(root, 'tests/overwritten')), false);
  assert.equal(handlers.tool_call({ toolName: 'bash', toolCallId: 'unauthorized' }, ctx).block, true);
  assert.equal(f.s.get('task', task_id).state, 'needs_coordination');
  assert.match((await check('tests/verify.py')).content[0].text, /active_run/);
});

test('idle PM can attach a gate refusal to one task without borrowing the developer run', async t => {
  const f = adapter(t, true); await f.handlers.session_start({}, f.ctx);
  f.create('other');
  const before = f.s.get('task', 'task'), project = f.s.get('project', 'project');
  const denied = f.handlers.tool_call({ toolName: 'read', toolCallId: 'pm-read', input: { path: 'private-path' } }, f.ctx);
  assert.equal(denied.block, true); assert.match(denied.reason, /active_run/);
  const invoke = (command, fields) => f.lifecycle.execute('report', { command, request: JSON.stringify(fields) }, null, null, f.ctx);
  const [issue_id] = denied.reason.match(/auto:[a-f0-9-]+/);
  const { issue: auto } = (await invoke('issue-show', { issue_id })).details;
  assert.deepEqual(auto.task_ids, []);
  const report = { issue_id: auto.issue_id, entry_id: 'pm-report', type: 'blocker', title: auto.title, body: 'Task needs read access',
    task_id: 'task', observation_kind: 'structured_failure', attribution: 'unknown', source: auto.source,
    source_identity: auto.source_identity, source_event_ref: auto.source_event_ref, source_problem_key: auto.source_problem_key };
  for (const member of [f.dev, f.qa]) assert.throws(() => f.call('issue-observe', report, member), { code: 'role' });
  assert.throws(() => f.call('issue-observe', { ...report, task_id: undefined }, f.qa), { code: 'role' });
  assert.throws(() => f.call('issue-observe', { ...report, task_ids: ['other'] }, f.pm), { code: 'issue_task' });
  assert.match((await invoke('issue-observe', { ...report, control_epoch: -1 })).content[0].text, /epoch_conflict/);
  assert.match((await invoke('issue-observe', { ...report, source_identity: 'omp:other' })).content[0].text, /issue_source/);
  assert.match((await invoke('issue-observe', { ...report, run_id: before.current_run_id })).content[0].text, /issue_source/);
  const result = await invoke('issue-observe', report);
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(result.details.issue.task_ids, ['task']);
  assert.equal(result.details.issue.issue_id, auto.issue_id);
  assert.deepEqual((await invoke('issue-list', { task_id: 'task' })).details.issues.map(row => row.issue_id), [issue_id]);
  const retry = await invoke('issue-observe', { ...report, entry_id: 'retry' });
  assert.equal(retry.details.captured, false);
  assert.deepEqual(retry.details.issue, result.details.issue);
  for (const task_id of ['missing', 'other']) assert.equal((await invoke('issue-observe', { ...report, task_id })).isError, true);
  assert.equal(f.s.all('issue').length, 1);
  assert.equal(f.s.all('issue-source').length, 1);
  assert.equal(f.s.all('issue-entry').filter(e => e.task_refs.length).length, 1);
  assert.ok(f.s.all('issue-entry').every(e => e.run_id === null));
  assert.doesNotMatch(JSON.stringify(f.s.all('issue-entry')), /private-path/);
  assert.deepEqual(f.s.get('task', 'task'), before);
  assert.deepEqual(f.s.get('project', 'project'), project);
  assert.deepEqual(f.s.all('delivery'), []);
});

test('native PM can file a manual task blocker without a gate event or run and cannot override a stale epoch', async t => {
  const f = adapter(t, true); await f.handlers.session_start({}, f.ctx);
  const fields = { task_id: 'task', expected_revision: 0, issue_id: 'manual', entry_id: 'manual-report', type: 'blocker',
    title: 'Access required', body: 'Read permission not granted', source: 'fixture:access',
    source_identity: 'fixture:pm', source_event_ref: 'permission:1', source_problem_key: 'read' };
  const invoke = extra => f.lifecycle.execute('manual', { command: 'issue-create', request: JSON.stringify({ ...fields, ...extra }) }, null, null, f.ctx);
  const result = await invoke({ actor: f.dev, native_session_id: f.dev.session_id, project_id: 'wrong' });
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(result.details.reported_by, f.pm);
  assert.deepEqual(result.details.task_ids, ['task']);
  assert.match((await invoke({ control_epoch: -1 })).content[0].text, /epoch_conflict/);
  assert.equal(f.s.all('issue').length, 1);
  process.env.HERDR_TASK_TOOLS = 'read,glob,grep';
  f.reload();
  const denied = f.handlers.tool_call({ toolName: 'report_issue', toolCallId: 'external', input: { report: 'private-report' } }, f.ctx);
  assert.equal(denied.block, true);
  assert.match(denied.reason, /外部诊断未发送[\s\S]+issue-observe/);
  assert.doesNotMatch(JSON.stringify([denied, f.s.all('issue-entry'), f.s.all('native-event')]), /private-report/);
});

test('native Lead and discussion queries keep the bound identity, and messages do not start a second run', async t => {
  const f = adapter(t, true); await f.handlers.session_start({}, f.ctx);
  const invoke = async (command, fields) => {
    const result = await f.lifecycle.execute('fixture', { command, request: JSON.stringify(fields) }, null, null, f.ctx);
    assert.ok(!result.isError, result.content[0].text);
    return result.details;
  };
  const before = f.s.get('task', 'task');
  const plan = await invoke('show', { lead: true, goal: '多方向排查', task_id: 'task' });
  assert.equal(plan.action, 'executing');
  const { discussion_id } = await invoke('discuss', { actor: f.dev, channel: 'task', task_id: 'task', control_epoch: 0,
    text: '[done] 需要核对原始样本', mentions: [f.dev.address] });
  const view = await invoke('show', { relations: true, task_id: 'task' });
  assert.equal(view.messages[0].discussion_id, discussion_id);
  assert.equal(view.messages[0].author, f.pm.address);
  assert.equal(view.next_owner, f.dev.address);
  assert.deepEqual(f.s.get('task', 'task'), before);
  assert.deepEqual(f.s.all('delivery'), []);
});

test('paused native parent backs up unknown effects without a work run and preserves existing targets', async t => {
  const f = adapter(t, true); await f.handlers.session_start({}, f.ctx);
  assert.equal(f.lifecycle.parameters.command.includes('backup'), true);
  let task = f.s.get('task', 'task');
  task = f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    operation_ref: 'unknown-effect', outcome: 'unknown', evidence: 'unconfirmed response' });
  f.call('pause', { expected_revision: f.s.get('project', 'project').revision, source: 'user:pause-for-backup' }, f.pm);
  assert.match(f.handlers.tool_call({ toolName: 'bash', toolCallId: 'paused-parent-bash' }, f.ctx).reason, /paused/);
  const project = f.s.get('project', 'project'), destination = `${f.path}.snapshot`;
  const request = JSON.stringify({ destination, actor: f.dev, project_id: 'untrusted-project', native_session_id: f.dev.session_id });
  const result = await f.lifecycle.execute('parent-backup', { command: 'backup', request }, null, null, f.ctx);
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  assert.equal(result.details.path, destination);
  assert.equal(statSync(destination).mode & 0o777, 0o600);
  const restored = new TaskStore(destination);
  try {
    assert.deepEqual(restored.get('task', 'task'), task);
    assert.deepEqual(restored.get('project', 'project'), project);
    assert.equal(restored.get('task', 'task').runs.at(-1).last_operation.outcome, 'unknown');
    assert.equal(restored.get('project', 'project').paused, true);
    assert.equal(restored.get('project', 'project').enabled, false);
  } finally { restored.close(); }
  const bytes = readFileSync(destination);
  const repeated = await f.lifecycle.execute('repeat-backup', { command: 'backup', request }, null, null, f.ctx);
  assert.equal(repeated.isError, true); assert.match(repeated.content[0].text, /EEXIST/);
  assert.deepEqual(readFileSync(destination), bytes);
  const sourceTarget = await f.lifecycle.execute('source-target', { command: 'backup', request: JSON.stringify({ destination: f.path }) }, null, null, f.ctx);
  assert.equal(sourceTarget.isError, true); assert.match(sourceTarget.content[0].text, /EEXIST/);
  assert.deepEqual(f.s.get('task', 'task'), task);
  assert.deepEqual(f.s.get('project', 'project'), project);
});

test('paused child cannot back up by supplying the parent identity to the lifecycle route', async t => {
  const f = adapter(t); await f.handlers.session_start({}, f.ctx);
  assert.equal(f.lifecycle.parameters.command.includes('backup'), true);
  f.call('pause', { expected_revision: f.s.get('project', 'project').revision, source: 'user:pause' }, f.pm);
  const project = f.s.get('project', 'project'), task = f.s.get('task', 'task'), destination = `${f.path}.denied-snapshot`;
  const result = await f.lifecycle.execute('child-backup', { command: 'backup', request: JSON.stringify({
    destination, actor: f.pm, native_session_id: f.pm.session_id,
  }) }, null, null, f.ctx);
  assert.equal(result.isError, true); assert.match(result.content[0].text, /role_or_destination/);
  assert.equal(existsSync(destination), false);
  assert.deepEqual(f.s.get('project', 'project'), project);
  assert.deepEqual(f.s.get('task', 'task'), task);
  assert.match(f.handlers.tool_call({ toolName: 'read', toolCallId: 'paused-child-read' }, f.ctx).reason, /paused/);
});

test('session_stop settles the admitted run and clears its bounded fallback through real CLI', async t => {
  const f = adapter(t); await f.handlers.session_start({}, f.ctx);
  f.handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, f.ctx);
  assert.equal(f.s.get('task', 'task').runs.at(-1).state, 'running');
  const binding = f.s.get('native', `project:${f.dev.address}`);
  assert.equal(binding.pending_settlement.run_id, f.s.get('task', 'task').current_run_id);
  f.handlers.session_stop({}, f.ctx);
  assert.equal(f.timers.size, 0);
  const ended = f.s.get('task', 'task');
  assert.equal(ended.runs.at(-1).state, 'completed');
  assert.equal(ended.state, 'needs_coordination');
  assert.equal(ended.runs.at(-1).settlement.source.includes('#session_stop:'), true);
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
  assert.deepEqual(f.notifications, []);
});

test('QA B22 normal session_stop before agent_end completes without a timeout through real CLI', async t => {
  const f = adapter(t); await f.handlers.session_start({}, f.ctx);
  f.handlers.before_agent_start({ reason: 'prompt', prompt: 'Finish the claimed work normally' }, f.ctx);
  // Preserved native evidence: B22 normal seq6 turn_end, seq7 session_stop, seq8 agent_end.
  f.handlers.turn_end({ message: { stopReason: 'stop' } }, f.ctx);
  f.handlers.session_stop({}, f.ctx);
  const before = f.s.get('task', 'task');
  assert.equal(before.runs.at(-1).state, 'running');
  f.handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, f.ctx);
  const ended = f.s.get('task', 'task');
  assert.equal(ended.runs.at(-1).state, 'completed');
  assert.equal(ended.runs.at(-1).end_reason.reason, 'natural');
  assert.equal(ended.runs.at(-1).settlement.source.includes('#session_stop:'), true);
  assert.equal(ended.state, 'needs_coordination');
  assert.equal(ended.input_coverage, 'unknown');
  assert.equal(f.timers.size, 0);
  assert.equal(f.s.all('native-event').some(e => e.kind === 'settlement_timeout'), false);
  assert.deepEqual(f.notifications, []);
});

test('work after an early session_stop still requires fresh settlement or bounded unknown', async t => {
  const f = adapter(t); await f.handlers.session_start({}, f.ctx);
  f.handlers.before_agent_start({ reason: 'prompt', prompt: 'Continue authorized work' }, f.ctx);
  f.handlers.turn_end({ message: { stopReason: 'stop' } }, f.ctx);
  f.handlers.session_stop({}, f.ctx);
  f.handlers.turn_end({ message: { stopReason: 'toolUse' } }, f.ctx);
  f.handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, f.ctx);
  assert.equal(f.s.get('task', 'task').runs.at(-1).state, 'running');
  assert.equal(f.timers.size, 1);
  const timer = f.timers.values().next().value;
  assert.equal(timer.ms, 10000); timer.callback();
  const ended = f.s.get('task', 'task');
  assert.equal(ended.runs.at(-1).state, 'unknown');
  assert.equal(ended.reconciliation.owner, f.pm.address);
  f.handlers.session_stop({}, f.ctx);
  assert.equal(f.s.get('task', 'task').revision, ended.revision);
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
  assert.deepEqual(f.notifications, []);
});

test('late OMP session_stop is inspectable after timeout but cannot settle a separate operation', async t => {
  const f = adapter(t); await f.handlers.session_start({}, f.ctx);
  const task = f.s.get('task', 'task'), run_id = task.current_run_id;
  f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id,
    operation_ref: 'remote', outcome: 'unknown', evidence: 'no reply' });
  f.handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, f.ctx);
  f.timers.values().next().value.callback();
  const expired = f.s.get('task', 'task');
  assert.equal(f.handlers.session_stop({}, f.ctx), undefined);
  const result = await f.lifecycle.execute('inspect', { command: 'show', request: JSON.stringify({ task_id: 'task', run_id }) }, null, null, f.ctx);
  const { late_stop } = JSON.parse(result.content[0].text);
  assert.match(late_stop.source, /#session_stop:/);
  assert.deepEqual(f.s.get('task', 'task'), expired);
  const settled = f.call('end', { task_id: 'task', expected_revision: expired.revision, run_id, reason: 'natural', ...late_stop });
  assert.equal(settled.runs[0].state, 'completed');
  assert.equal(f.s.unsettledReason(settled.runs[0]), 'operation_unknown');
  assert.equal(f.s.get('reservation', 'project:task').active, true);
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
});

test('missing settlement uses one ten-second fallback and preserves unknown effects without replay', async t => {
  const f = adapter(t); await f.handlers.session_start({}, f.ctx);
  const task = f.s.get('task', 'task');
  f.call('operation', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    operation_ref: 'preserved-effect', outcome: 'unknown', evidence: 'response missing' });
  let timer;
  f.ctx.setTimeout = (callback, ms) => { timer = { callback, ms }; return timer; };
  f.handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, f.ctx);
  assert.equal(timer.ms, 10000);
  timer.callback();
  const ended = f.s.get('task', 'task');
  assert.equal(ended.state, 'needs_coordination');
  assert.equal(ended.runs.at(-1).state, 'unknown');
  assert.equal(ended.runs.at(-1).last_operation.id, 'preserved-effect');
  assert.equal(ended.runs.at(-1).last_operation.outcome, 'unknown');
  assert.equal(ended.reconciliation.owner, f.pm.address);
  timer.callback(); f.handlers.session_stop({}, f.ctx);
  assert.equal(f.s.get('task', 'task').revision, ended.revision);
  assert.equal(f.s.all('delivery').filter(d => d.action === 'reconcile').length, 1);
  assert.equal(f.s.all('delivery').some(d => d.action === 'continue'), false);
  assert.deepEqual(f.notifications, []);
});
function unavailable(f) {
  renameSync(f.path, `${f.path}.saved`); mkdirSync(f.path);
  return () => { rmdirSync(f.path); renameSync(`${f.path}.saved`, f.path); };
}

test('input persistence failure blocks tools until exact pending inputs are stored in order', async t => {
  const f = adapter(t); await f.handlers.session_start({}, f.ctx);
  const restore = unavailable(f);
  try {
    f.handlers.input({ text: 'New restriction: do not publish', source: 'interactive' }, f.ctx);
    f.handlers.before_agent_start({ prompt: 'New restriction: do not publish', reason: 'prompt' }, f.ctx);
    const denied = f.handlers.tool_call({ toolName: 'bash', toolCallId: 'blocked' }, f.ctx);
    assert.equal(denied.block, true);
    assert.equal(f.s.all('native-event').some(e => e.kind === 'tool_call'), false);
    assert.equal(f.s.get('task', 'task').input_coverage, 'complete');
  } finally { restore(); }
  const context = await f.lifecycle.execute('context', { command: 'context', request: JSON.stringify({ task_id: 'task' }) }, null, null, f.ctx);
  assert.notEqual(context.isError, true);
  assert.equal(context.details.input_coverage, 'unknown');
  assert.deepEqual(context.details.native_inputs, []);
  assert.equal(f.s.all('native-event').filter(e => !e.task_id && e.text === 'New restriction: do not publish').length, 2);
  assert.equal(f.handlers.tool_call({ toolName: 'bash', toolCallId: 'after-recovery' }, f.ctx), undefined);
  assert.equal(f.s.all('native-event').filter(e => e.kind === 'tool_call').length, 1);
  assert.equal(f.s.get('project', 'project').enabled, false);
});

test('input retained before initial binding failure is persisted before lifecycle reads after recovery', async t => {
  const f = adapter(t), restore = unavailable(f);
  try {
    await f.handlers.session_start({}, f.ctx);
    f.handlers.input({ text: 'Keep automation disabled', source: 'interactive' }, f.ctx);
    const result = await f.lifecycle.execute('read', { command: 'context', request: JSON.stringify({ task_id: 'task' }) }, null, null, f.ctx);
    assert.equal(result.isError, true);
  } finally { restore(); }
  const result = await f.lifecycle.execute('read', { command: 'context', request: JSON.stringify({ task_id: 'task' }) }, null, null, f.ctx);
  assert.notEqual(result.isError, true);
  assert.equal(result.details.input_coverage, 'unknown');
  assert.deepEqual(result.details.native_inputs, []);
  assert.ok(f.s.all('native-event').some(e => e.task_id === null && e.text === 'Keep automation disabled'));
});

test('lost CLI response after native input commit reuses its operation and never duplicates the input', async t => {
  const f = adapter(t); await f.handlers.session_start({}, f.ctx);
  const original = childProcess.spawnSync; let lose = true;
  const patched = t.mock.method(childProcess, 'spawnSync', (...args) => {
    const result = original(...args), input = JSON.parse(args[2].input);
    if (lose && input.kind === 'input') { lose = false; return { ...result, status: 1, stderr: 'Lost CLI response after commit' }; }
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
  f.handlers.input({ text: 'Latest original instruction', source: 'interactive' }, f.ctx);
  const committed = f.s.get('task', 'task');
  const result = await f.lifecycle.execute('read', { command: 'context', request: JSON.stringify({ task_id: 'task' }) }, null, null, f.ctx);
  assert.notEqual(result.isError, true);
  assert.equal(result.details.input_coverage, 'unknown');
  assert.equal(result.details.revision, committed.revision);
  assert.equal(result.details.native_inputs.filter(e => e.text === 'Latest original instruction').length, 1);
});

test('same-session adapter reload restores private pending input before any lifecycle read', async t => {
  const f = adapter(t); await f.handlers.session_start({}, f.ctx);
  const restore = unavailable(f);
  try { f.handlers.input({ text: 'Durable original restriction after reload', source: 'interactive' }, f.ctx); }
  finally { restore(); }
  const directory = f.path.slice(0, f.path.lastIndexOf('/'));
  const journal = readdirSync(directory).find(name => name.startsWith('tasks.sqlite.input-') && name.endsWith('.json'));
  assert.ok(journal);
  assert.equal(statSync(`${directory}/${journal}`).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(`${directory}/${journal}`, 'utf8'));
  assert.equal(saved[0].fields.text, 'Durable original restriction after reload');
  const lifecycle = f.reload();
  await f.handlers.session_start({}, f.ctx);
  const result = await lifecycle.execute('read', { command: 'context', request: JSON.stringify({ task_id: 'task' }) }, null, null, f.ctx);
  assert.notEqual(result.isError, true);
  assert.equal(result.details.input_coverage, 'unknown');
  assert.deepEqual(result.details.native_inputs, []);
  assert.equal(f.s.all('native-event').filter(e => e.task_id === null && e.text === 'Durable original restriction after reload').length, 1);
  assert.equal(readdirSync(directory).some(name => name.startsWith('tasks.sqlite.input-')), false);
});

test('single SQLite backup restores pending originals without source sidecars and repeated reload is deduplicated', async t => {
  const f = adapter(t); await f.handlers.session_start({}, f.ctx);
  const restore = unavailable(f);
  try {
    f.handlers.input({ text: 'Pending original must survive backup', source: 'interactive' }, f.ctx);
    f.handlers.before_agent_start({ prompt: 'Pending original must survive backup', reason: 'prompt' }, f.ctx);
  } finally { restore(); }
  const journal = inputJournalPath(f.path, 'project', f.dev.session_id);
  assert.equal(JSON.parse(readFileSync(journal, 'utf8')).length, 2);
  const destination = `${f.path}.backup`;
  const receipt = f.s.backup(destination);
  assert.equal(receipt.pending_inputs, 2);
  assert.equal(receipt.input_snapshots[0].control_epoch, f.s.get('project', 'project').control_epoch);
  assert.equal(f.s.all('native-event').filter(e => e.text === 'Pending original must survive backup').length, 0);
  rmSync(journal);
  process.env.HERDR_TASK_DB = destination;
  let lifecycle = f.reload(); await f.handlers.session_start({}, f.ctx);
  const first = await lifecycle.execute('read', { command: 'context', request: JSON.stringify({ task_id: 'task' }) }, null, null, f.ctx);
  assert.notEqual(first.isError, true, JSON.stringify(first));
  assert.deepEqual(first.details.native_inputs, []);
  assert.equal(first.details.input_coverage, 'unknown');
  assert.equal(first.details.pending_inputs.count, 0);
  assert.equal(Object.hasOwn(first.details.pending_inputs, 'events'), false);
  lifecycle = f.reload(); await f.handlers.session_start({}, f.ctx);
  const second = await lifecycle.execute('read', { command: 'context', request: JSON.stringify({ task_id: 'task' }) }, null, null, f.ctx);
  assert.notEqual(second.isError, true, JSON.stringify(second));
  assert.equal(second.details.revision, first.details.revision);
  assert.deepEqual(second.details.native_inputs, []);
  assert.equal(f.s.all('native-event').filter(e => e.text === 'Pending original must survive backup').length, 0);
});

test('TC16 native lifecycle question preserves a provider result until the same dialog answers', async t => {
  const f = adapter(t), run = f.s.get('task', 'task').current_run_id;
  let task = f.call('wait', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision,
    dependency_id: 'evidence', provider: f.pm.address, condition: 'Return evidence', version: 'v1', request: 'Provide evidence v1' });
  let answer, dialogs = 0;
  f.ctx.hasUI = true;
  f.ctx.ui.input = () => { dialogs++; return new Promise(resolve => { answer = resolve; }); };
  const request = { task_id: 'task', expected_revision: task.revision, control_epoch: 0, run_id: run,
    question_id: 'native-question', question: 'Which approved result should be used?', source: 'qa:question intent' };
  const pending = f.lifecycle.execute('native-dialog-call', { command: 'question', request: JSON.stringify(request) }, null, null, f.ctx);
  task = f.s.get('task', 'task'); assert.equal(task.questions[0].state, 'pending'); assert.equal(dialogs, 1);
  assert.match(f.handlers.tool_call({ toolName: 'ask', toolCallId: 'ordinary-ask' }, f.ctx).reason, /active_run/);
  task = f.call('satisfy', { task_id: 'task', expected_revision: task.revision, dependency_id: 'evidence',
    version: 'v1', evidence: 'qa:returned-v1', next_action: 'Use approved result' }, f.pm);
  assert.equal(task.state, 'waiting');
  const repeated = await f.lifecycle.execute('duplicate-dialog-call', { command: 'question', request: JSON.stringify(request) }, null, null, f.ctx);
  assert.notEqual(repeated.isError, true); assert.equal(dialogs, 1);
  answer('Use evidence v1');
  const result = await pending;
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.equal(result.details.state, 'ready');
  assert.equal(f.s.all('delivery').filter(d => d.action === 'dependency_resolved').length, 1);
});

test('OMP validates actual columns before asking and binds the native option to the stored brief', async t => {
  const f = adapter(t), task = f.s.get('task', 'task');
  const columns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  t.after(() => columns ? Object.defineProperty(process.stdout, 'columns', columns) : delete process.stdout.columns);
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 18 });
  const prompts = [];
  f.ctx.hasUI = true;
  f.ctx.ui.input = async prompt => { prompts.push(prompt); return ' 2 '; };
  const request = { task_id: 'task', expected_revision: task.revision, control_epoch: 0, run_id: task.current_run_id,
    question_id: 'decision', question: '何时切换？', source: 'qa:question intent', brief: {
      version: 1, kind: 'simple', impact: '现有预约不变', recommendation: '周一切换', reason: '有人值守',
      delay: '继续使用现有流程', scope: '只影响新预约', choices: [
        { id: 'monday', label: '周一切换', effect: '保留周末值守' },
        { id: 'today', label: '今天切换', effect: '今天需要值守' },
      ],
    } };
  const ask = () => f.lifecycle.execute('structured-dialog', { command: 'question', request: JSON.stringify(request) }, null, null, f.ctx);
  const narrow = await ask();
  assert.equal(narrow.isError, true);
  assert.match(narrow.content[0].text, /question_brief/);
  assert.equal(prompts.length, 0);
  assert.equal(f.s.get('task', 'task').questions?.length ?? 0, 0);
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 80 });
  const reply = await ask();
  assert.notEqual(reply.isError, true, reply.content[0].text);
  const q = reply.details.questions[0];
  assert.match(prompts[0], /2\. 今天切换 — 今天需要值守/);
  assert.equal(q.presentation.visibility, 'unverified');
  assert.equal(q.choice_id, 'today');
  assert.equal(q.answer, ' 2 ');
  await ask();
  assert.equal(prompts.length, 1);
});

test('managed Files labels only the validated short brief and leaves a failed request waiting', async t => {
  for (const labelFails of [false, true]) await t.test(labelFails ? 'label unavailable' : 'label and answer', async t => {
    const f = adapter(t), task = f.s.get('task', 'task'), root = dirname(f.path);
    const columns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    t.after(() => columns ? Object.defineProperty(process.stdout, 'columns', columns) : delete process.stdout.columns);
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 80 });
    const brief = { version: 1, kind: 'complex', impact: '新预约流程改变', recommendation: '周一切换', reason: '有人值守',
      delay: '继续旧流程', scope: '只影响新预约', choices: [
        { id: 'later', label: '周一', effect: '保留值守' }, { id: 'now', label: '今天', effect: '需要值守' },
      ] };
    const question = '何时切换？', html = join(root, 'brief.html'), md = join(root, 'brief.md');
    const write = (path, body) => {
      writeFileSync(path, body);
      return { path, sha256: createHash('sha256').update(body).digest('hex') };
    };
    const publication = { ref: 'agent-08d77608-be30-4c6f-9bea-215a753d60fa', room: 'isolated', title: '切换简报', version: 'v1',
      ...write(html, '<!doctype html><figure>切换图</figure>') };
    const file_review = write(md, reviewMarkdown(normalizeBrief(question, brief), md, html));
    const request = { task_id: 'task', expected_revision: task.revision, control_epoch: 0, run_id: task.current_run_id,
      question_id: 'decision', question, source: 'qa:question intent', brief, publication, file_review };
    const calls = [], original = childProcess.spawnSync;
    // 只替换 OMP 看到的展示模式和标签响应。事务、材料和读取仍走真实离线 CLI。
    const patched = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
      if (command === 'hc') { calls.push(args); return { status: labelFails ? 1 : 0 }; }
      const reply = original(command, args, options);
      if (args[1] === 'show' && reply.status === 0 && !JSON.parse(options.input).task_id) {
        reply.stdout = JSON.stringify({ ...JSON.parse(reply.stdout), mode: 'live' });
      }
      return reply;
    });
    syncBuiltinESMExports();
    t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
    f.ctx.hasUI = true;
    f.ctx.ui.input = async prompt => { calls.push(prompt); return 'later'; };
    const ask = fields => f.lifecycle.execute('files-dialog', { command: 'question', request: JSON.stringify(fields) }, null, null, f.ctx);
    await ask({ ...request, file_review: { ...file_review, key: 'review.path' } });
    assert.deepEqual(calls, []);
    const result = await ask(request);
    const q = f.s.get('task', 'task').questions[0];
    assert.deepEqual(calls[0], ['label', '--json', f.dev.address, `${q.file_review.key}=${realpathSync(md)}`]);
    if (labelFails) {
      assert.equal(calls.length, 1);
      assert.equal(result.isError, true);
      assert.equal(q.state, 'unavailable');
      assert.equal(q.answer, undefined);
      assert.equal(f.s.get('task', 'task').state, 'waiting');
    } else {
      assert.notEqual(result.isError, true, result.content[0].text);
      assert.match(calls[1], /图解：切换简报/);
      assert.deepEqual(calls[2], ['label', '--json', f.dev.address, `${q.file_review.key}=`]);
      assert.equal(q.choice_id, 'later');
    }
  });
});
