import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';
import { readTask } from '../task-read.mjs';
import { digest } from '../store.mjs';
import { normalizeBrief, displayBrief, briefDigest } from '../question-brief.mjs';
import { inputJournalPath } from '../input-journal.mjs';
import { dispatch } from '../runner.mjs';
import { mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import taskRuntime from '../omp-extension.mjs';

// Core/OMP 身份来源为合成；持久化、原始输入审计和文件事件均为实际实现。
function setup(t, notify = false, fields = {}) {
  const f = fixture(t);
  if (notify) f.call('create', { task_id: 'task', expected_revision: 0, goal: 'synthetic:goal', source: 'synthetic:request',
    acceptance: ['R1'], owner: f.dev.address, reviewer: f.qa.address, next_action: 'synthetic:work', notify_parent_result: true, ...fields }, f.pm);
  else f.create();
  for (const actor of [f.pm, f.dev, f.qa]) f.call('native', { kind: 'session_start', native_pid: 123,
    session_file: `${f.path}.${actor.session_id}.jsonl`, source: `synthetic:session:${actor.address}` }, actor);
  let auditSequence = 0;
  const audits = () => {
    const input_audit_id = `synthetic-input-audit-${auditSequence++}`, pending_audit_id = `synthetic-pending-audit-${auditSequence++}`;
    readTask(f.s, f.s.get('project', 'project'), 'show', { actor: f.pm, audit: 'inputs', purpose: 'synthetic:verify raw current inputs', operation_id: input_audit_id });
    readTask(f.s, f.s.get('project', 'project'), 'show', { actor: f.pm, audit: 'pending', purpose: 'synthetic:verify pending inputs', operation_id: pending_audit_id });
    return { input_audit_id, pending_audit_id };
  };
  const input = (kind = 'prompt', actor = f.dev) => f.call('native', { kind, native_pid: 123,
    source: `synthetic:input:${auditSequence++}`, text: 'synthetic:current instruction', input_source: 'synthetic:OMP callback' }, actor);
  const request = (actor = f.dev, fields = {}) => f.call('input-await', { task_id: 'task',
    expected_revision: f.s.get('task', 'task').revision, timeout_ms: 5000,
    native_pid: 123, native_session_id: actor.session_id, ...fields }, actor);
  const approve = (approval, fields = {}) => f.call('input-approve', { task_id: 'task', approval_id: approval.approval_id,
    expected_revision: f.s.get('task', 'task').revision, ...audits(), source: 'synthetic:parent verified exact raw batch',
    native_pid: 123, native_session_id: f.pm.session_id, ...fields }, f.pm);
  const status = approval => f.s.inputApprovalStatus({ project_id: 'project', actor: f.dev,
    native_session_id: f.dev.session_id, native_pid: 123, approval_id: approval.approval_id });
  return { ...f, audits, input, request, approve, status };
}

test('WIRING1 精确输入批次经项目审计批准后，文件事件在原等待调用返回且不领取或执行工具', async t => {
  const f = setup(t); f.input('input'); f.input('prompt');
  const raw = f.s.all('native-event').filter(row => ['input', 'prompt'].includes(row.kind));
  assert.equal(raw.length, 2); assert.ok(raw.every(row => row.task_id === null));
  let approval;
  assert.doesNotThrow(() => { approval = f.request(); }, '原生入口应能登记当前输入批次');
  assert.equal(approval.state, 'pending');
  const { awaitInputApproval } = await import('../input-journal.mjs');
  const waiting = awaitInputApproval(f.path, { timeout_ms: 5000, readStatus: () => f.status(approval), cancel: () => {} });
  // parent 通知产生的本席输入也必须纳入随后项目级审计；不能向工作席再注入输入。
  f.input('prompt', f.pm);
  const approved = f.approve(approval);
  const result = await waiting;
  assert.equal(result.approval_id, approval.approval_id);
  assert.equal(result.approval_ref, approved.approval_ref);
  assert.equal(result.revision, f.s.get('task', 'task').revision);
  assert.deepEqual(f.s.get('task', 'task').runs, []);
  assert.equal(f.s.get('task', 'task').input_coverage, 'complete');
});

test('WIRING1 新输入、陈旧审计、暂停、身份或材料变化均不允许批准旧批次', t => {
  for (const change of ['input', 'audit', 'pause', 'identity', 'contract']) {
    const f = setup(t); f.input(); const approval = f.request(), audit = f.audits();
    if (change === 'input') f.input();
    if (change === 'audit') f.input('prompt', f.pm);
    if (change === 'pause') f.call('pause', { expected_revision: 1, source: 'synthetic:pause' }, f.pm);
    if (change === 'identity') f.call('native', { kind: 'session_start', native_pid: 456, source: 'synthetic:new-pid' });
    if (change === 'contract') f.call('constraint', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision,
      text: 'synthetic:new restriction', source: 'synthetic:restriction' }, f.pm);
    const before = JSON.stringify({ task: f.s.get('task', 'task'), approval: f.s.get('input-approval', approval.approval_id), deliveries: f.s.all('delivery') });
    assert.throws(() => f.approve(approval, audit), /input_batch|input_audit|paused|epoch|input_identity|input_material/);
    assert.equal(JSON.stringify({ task: f.s.get('task', 'task'), approval: f.s.get('input-approval', approval.approval_id), deliveries: f.s.all('delivery') }), before);
  }
});

test('WIRING1 事件等待先订阅再复读已批准结果，取消与超时均有界结束', async t => {
  const f = setup(t); f.input(); const approval = f.request(); f.approve(approval);
  const { awaitInputApproval } = await import('../input-journal.mjs');
  assert.equal((await awaitInputApproval(f.path, { timeout_ms: 5000, readStatus: () => f.status(approval), cancel: () => {} })).state, 'approved');
  for (const reason of ['cancelled', 'expired']) {
    const controller = new AbortController(); let cancelled;
    const waiting = awaitInputApproval(f.path, { timeout_ms: 20, signal: controller.signal,
      readStatus: () => ({ state: 'pending' }), cancel: value => { cancelled = value; } });
    if (reason === 'cancelled') controller.abort();
    await assert.rejects(waiting, new RegExp(reason)); assert.equal(cancelled, reason);
  }
});

function queuedReview(t, unsettled = false) {
  const f = setup(t, true);
  let work = f.call('claim', { task_id: 'task', expected_revision: 1 });
  if (unsettled) work = f.call('operation', { task_id: 'task', expected_revision: work.revision, run_id: work.current_run_id,
    operation_ref: 'synthetic:work', outcome: 'unknown', evidence: 'synthetic:pending' });
  writeFileSync(join(dirname(f.path), 'sample.txt'), 'synthetic:review\n', { flag: 'wx' });
  const task = f.call('deliver', { task_id: 'task', expected_revision: work.revision, run_id: work.current_run_id,
    version: 'v1', artifact: 'sample.txt', check: 'synthetic:checks', remaining: [] });
  assert.ok(task.artifacts[0].sha256);
  f.input('input', f.qa); f.input('prompt', f.qa);
  const native = actor => ({ native_session_id: actor.session_id, native_pid: 123 });
  const list = (actor = f.qa, fields = {}) => readTask(f.s, f.s.get('project', 'project'), 'show',
    { actor, ...native(actor), own_deliveries: true, ...fields });
  const snapshot = () => ['records', 'events', 'operations'].map(table => f.s.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  return { ...f, task, list, native, snapshot };
}

test('TC5-PULL 本人从零 ID 只读发现原评审，互斥查询且不能代查', t => {
  const f = queuedReview(t), before = f.snapshot();
  const rows = f.list();
  const [original] = f.s.all('delivery');
  assert.deepEqual(rows, [{ task_id: 'task', delivery_id: original.delivery_id, action: 'review', version: 'v1',
    revision: f.task.revision, control_epoch: 0, state: 'queued' }]);
  assert.deepEqual(f.list(f.dev), []);
  assert.deepEqual(f.list(f.pm), []);
  for (const fields of [{ task_id: 'task' }, { delivery_id: original.delivery_id }, { audit: 'inputs' },
    { member_address: f.qa.address }, { recipient: f.qa }, { pending_input_approvals: true }, { own_deliveries: 'true' }])
    assert.throws(() => f.list(f.pm, fields), /delivery_scope/);
  assert.throws(() => f.list(f.qa, { native_pid: 321 }), /input_identity/);
  assert.throws(() => f.list({ ...f.qa, created_ms: 999 }), /identity/);
  assert.deepEqual(f.snapshot(), before);
});

test('TC5-PULL 已知原 ID 也须核准本批，领取和评审各只提交一次', t => {
  const f = queuedReview(t), [original] = f.s.all('delivery');
  const { task_id, delivery_id, version, revision } = original;
  const pending = f.request(f.qa, { delivery_id, pull: true });
  assert.deepEqual(f.s.get('delivery', delivery_id), original);
  const approved = f.approve(pending);
  assert.equal(approved.revision, revision + 1);
  const request = { task_id, delivery_id, ...f.native(f.qa), pull: true, approval_id: approved.approval_id,
    expected_revision: approved.revision, operation_id: 'pull-once' };
  const claimed = f.call('claim', request, f.qa), run = claimed.runs.at(-1);
  const saved = f.s.get('delivery', delivery_id);
  assert.equal(saved.state, 'claimed');
  assert.equal(saved.attempt, 0);
  assert.equal(saved.run_id, run.run_id);
  assert.equal(run.delivery_id, delivery_id);
  assert.equal(run.input_approval_ref, approved.approval_ref);
  assert.equal(f.s.get('reservation', 'project:task').delivery_id, delivery_id);
  const before = f.snapshot();
  assert.deepEqual(f.call('claim', request, f.qa), claimed);
  assert.throws(() => f.call('claim', { ...request, operation_id: 'second' }, f.qa), /conflict/);
  assert.throws(() => f.s.dispatchUpdate(delivery_id, 'dispatching'), /delivery_state/);
  assert.deepEqual(f.snapshot(), before);
  const review = { task_id, expected_revision: claimed.revision, ...f.native(f.qa), run_id: run.run_id,
    operation_id: 'review-once', version, result: 'pass', covered: ['R1'], evidence: 'synthetic:checked sample' };
  const done = f.call('review', review, f.qa), after = f.snapshot();
  assert.equal(done.state, 'done');
  assert.deepEqual(f.call('review', review, f.qa), done);
  assert.deepEqual(f.snapshot(), after);
  assert.deepEqual(f.s.get('delivery', delivery_id), { ...saved, state: 'fulfilled', fulfillment: { event_id: review.operation_id, version } });
  const notice = f.s.all('delivery').find(d => d.action === 'parent_result');
  assert.equal(notice.state, 'queued');
  assert.equal(notice.consumption, undefined);
});

test('TC5-PULL 作者操作未结或交接已被保留时，不列出也不接受已知 ID', t => {
  for (const unsettled of [true, false]) {
    const f = queuedReview(t, unsettled), [{ delivery_id }] = f.s.all('delivery');
    if (!unsettled) assert.equal(f.s.dispatchUpdate(delivery_id, 'dispatching').state, 'held');
    const before = f.snapshot();
    assert.deepEqual(f.list(), []);
    assert.throws(() => f.request(f.qa, { delivery_id, pull: true }), /stale_delivery/);
    assert.deepEqual(f.snapshot(), before);
  }
});

test('TC5-PULL 拒绝跨批、跨代、抢占及失效批准，不留下领取或预留', t => {
  for (const change of ['input', 'binding', 'epoch', 'revision', 'held', 'closed', 'bytes', 'timeout']) {
    const f = queuedReview(t), [{ task_id, delivery_id }] = f.list();
    const pending = f.request(f.qa, { pull: true, delivery_id });
    const approved = f.approve(pending);
    const request = { pull: true, task_id, delivery_id, ...f.native(f.qa), approval_id: approved.approval_id, expected_revision: approved.revision };
    if (change === 'input') f.input('input', f.qa);
    if (change === 'binding') f.call('native', { kind: 'session_start', native_pid: 456, source: 'synthetic:new-session' }, f.qa);
    if (change === 'epoch') f.call('disable', { expected_revision: 1, source: 'synthetic:epoch' }, f.pm);
    if (change === 'revision') f.call('constraint', { task_id, expected_revision: approved.revision, text: 'new condition', source: 'synthetic:constraint' }, f.pm);
    if (change === 'held') f.s.dispatchUpdate(delivery_id, 'held');
    if (change === 'closed') f.call('input-cancel', { ...request, reason: 'cancelled' }, f.qa);
    if (change === 'bytes') writeFileSync(join(dirname(f.path), 'sample.txt'), 'changed');
    if (change === 'timeout') t.mock.method(Date, 'now', () => pending.expires_at);
    const before = f.snapshot();
    assert.throws(() => f.call('claim', request, f.qa), /input_batch|input_identity|stale_delivery|conflict|artifact_changed/, change);
    assert.deepEqual(f.snapshot(), before, change);
    if (change === 'timeout') t.mock.restoreAll();
  }
});

test('TC5-PULL 本人仍须提供原交接和当次批准，其他人及错误版本不能代领代评', t => {
  const f = queuedReview(t), [first] = f.list(), [second] = f.list();
  assert.deepEqual(first, second);
  const { task_id, delivery_id, revision } = first, fields = { pull: true, delivery_id };
  assert.throws(() => f.request(f.qa, { pull: true }), /stale_delivery/);
  assert.throws(() => f.request(f.qa, { delivery_id }), /stale_delivery/);
  assert.throws(() => f.request(f.pm, fields), /input_scope/);
  assert.throws(() => f.call('claim', { task_id, ...fields, ...f.native(f.qa), expected_revision: revision }, f.qa), /stale_delivery/);
  assert.throws(() => f.call('claim', { task_id, delivery_id, pull: 'true', ...f.native(f.qa), expected_revision: revision }, f.qa), /delivery_scope/);
  const pending = f.request(f.qa, fields);
  assert.throws(() => f.approve(pending, { pending_audit_id: 'missing' }), /input_audit/);
  const approved = f.approve(pending);
  const request = { task_id, ...fields, ...f.native(f.qa), expected_revision: approved.revision, approval_id: approved.approval_id };
  const before = f.snapshot();
  for (const change of [{ delivery_id: undefined }, { pull: undefined }, { approval_id: undefined }, { native_pid: 456 }])
    assert.throws(() => f.call('claim', { ...request, ...change }, f.qa), /stale_delivery|input_identity/);
  assert.throws(() => f.call('claim', request, f.pm), /identity/);
  assert.deepEqual(f.snapshot(), before);
  const claimed = f.call('claim', request, f.qa);
  const review = { task_id, run_id: claimed.current_run_id, expected_revision: claimed.revision,
    ...f.native(f.qa), version: first.version, covered: ['R1'], evidence: 'synthetic:failure', result: 'fail' };
  assert.throws(() => f.call('review', { ...review, version: 'other' }, f.qa), /stale_version/);
  assert.throws(() => f.call('review', { ...review, native_pid: 456 }, f.qa), /input_identity/);
  assert.throws(() => f.call('review', review, f.dev), /role/);
  assert.equal(f.call('review', review, f.qa).state, 'ready');
  assert.equal(f.s.get('delivery', delivery_id).state, 'fulfilled');
  assert.deepEqual(f.s.all('delivery').map(d => d.action).sort(), ['repair', 'review']);
});

function endedReview(t, nativeStop = true) {
  const f = queuedReview(t), [{ task_id, delivery_id }] = f.list();
  const pull = { delivery_id, pull: true }, first = f.approve(f.request(f.qa, pull));
  const claimed = f.call('claim', { task_id, ...pull, ...f.native(f.qa), expected_revision: first.revision, approval_id: first.approval_id }, f.qa);
  const run_id = claimed.current_run_id;
  if (nativeStop) {
    for (const kind of ['agent_end', 'session_stop']) f.call('native', { kind, native_pid: 123, source: `synthetic:${kind}`,
      settlement_id: 'original:stop', stop_reason: 'stop' }, f.qa);
  } else f.call('end', { task_id, expected_revision: claimed.revision, run_id, source: 'synthetic:no receipt', reason: 'natural' }, f.qa);
  const stopped = f.s.get('task', task_id);
  assert.equal(stopped.state, 'review');
  assert.equal(stopped.runs.at(-1).state, 'completed');
  return { ...f, task_id, run_id, pull, first, stopped };
}

test('TC5-PULL 同版独评自然结束无结论，核实停止、重新双审计，沿同一交接完成', t => {
  const f = endedReview(t), { task_id, run_id, pull, first, stopped } = f;
  const old = f.s.get('delivery', pull.delivery_id);
  assert.deepEqual(f.list(), [{ task_id, delivery_id: pull.delivery_id, state: 'claimed', action: 'review', version: 'v1',
    revision: stopped.revision, control_epoch: 0, resume_run_id: run_id }]);
  assert.deepEqual(f.list(f.dev), []);
  assert.throws(() => f.request(f.qa, pull), /input_batch/);
  const request = { task_id, ...pull, ...f.native(f.qa), expected_revision: stopped.revision };
  assert.throws(() => f.call('claim', { ...request, approval_id: first.approval_id }, f.qa), /stale_delivery/);
  assert.throws(() => f.call('claim', { task_id, expected_revision: stopped.revision }, f.qa), /delivery_required/);
  f.input('prompt', f.qa);
  const approved = f.approve(f.request(f.qa, pull));
  const fields = { ...request, expected_revision: approved.revision, approval_id: approved.approval_id, operation_id: 'review:resume' };
  const current = f.call('claim', fields, f.qa);
  assert.deepEqual(f.call('claim', fields, f.qa), current);
  assert.notEqual(current.current_run_id, run_id);
  assert.equal(current.runs.at(-1).recovery_from, run_id);
  assert.deepEqual(current.runs.slice(0, -1), stopped.runs);
  const d = f.s.get('delivery', pull.delivery_id);
  assert.equal(d.claim_history[0].input_approval_ref, old.input_approval_ref);
  assert.equal(d.input_approval_ref, approved.approval_ref);
  assert.deepEqual(f.list(), []);
  const pass = { task_id, version: 'v1', expected_revision: current.revision, run_id, ...f.native(f.qa),
    result: 'pass', evidence: 'synthetic:independent check', covered: ['R1'] };
  assert.throws(() => f.call('review', pass, f.qa), /active_run/);
  assert.equal(f.call('review', { ...pass, run_id: current.current_run_id }, f.qa).state, 'done');
  assert.deepEqual(f.s.all('delivery').filter(d => d.action === 'review').map(d => [d.delivery_id,d.state,d.attempt]), [[pull.delivery_id,'fulfilled',0]]);
});

test('TC5-PULL 无原生停止回执、变更原件、未知工具或限制变化时不接续', t => {
  for (const mode of ['no-stop', 'bytes', 'unsettled', 'constraint', 'wrong-reservation']) {
    const f = endedReview(t, mode !== 'no-stop');
    if (mode === 'bytes') writeFileSync(join(dirname(f.path), 'sample.txt'), 'different');
    if (mode === 'constraint') f.call('constraint', { task_id: f.task_id, expected_revision: f.stopped.revision,
      text: 'no further testing', source: 'synthetic:hold', denied_actions: ['read'] }, f.pm);
    if (mode === 'unsettled') {
      f.stopped.runs.at(-1).pending_tools = ['unsettled']; f.s.put('task', f.task_id, f.stopped);
    }
    if (mode === 'wrong-reservation') f.s.put('reservation', 'project:task', { active: true, delivery_id: 'other' });
    f.input('prompt', f.qa);
    const before = f.snapshot();
    assert.deepEqual(f.list(), [], mode);
    assert.throws(() => f.request(f.qa, f.pull), /stale_delivery|artifact_changed/, mode);
    assert.deepEqual(f.snapshot(), before);
  }
});

test('TC5-PULL 同会话换代接续后真实退回，仍由原作者领取本版返修', t => {
  const f = endedReview(t), { task_id, pull } = f;
  const members = [f.dev, f.qa].map(m => ({ ...m, address: `new-${m.address}`, created_ms: m.created_ms + 10 }));
  const [dev, qa] = members;
  f.call('rebind', { parent: f.pm, members: [f.pm, ...members], expected_revision: 1, source: 'synthetic:same sessions',
    replacements: [f.dev, f.qa].map((m, n) => ({ from: m.address, to: members[n].address })) }, f.pm);
  for (const m of members) f.call('native', { kind: 'session_start', native_pid: 123, source: `synthetic:restored:${m.role}` }, m);
  f.input('prompt', qa);
  const [resumed] = f.list(qa);
  assert.equal(resumed.control_epoch, 1);
  assert.equal(resumed.resume_run_id, f.run_id);
  assert.equal(resumed.delivery_id, pull.delivery_id);
  const approved = f.approve(f.request(qa, pull));
  const review = f.call('claim', { task_id, ...pull, ...f.native(qa), expected_revision: approved.revision, approval_id: approved.approval_id }, qa);
  f.call('review', { task_id, ...f.native(qa), run_id: review.current_run_id, expected_revision: review.revision,
    result: 'fail', version: 'v1', evidence: 'synthetic:wrong total', covered: [] }, qa);
  f.input('prompt', dev);
  const [repair] = f.list(dev);
  assert.equal(repair.action, 'repair');
  const handoff = { delivery_id: repair.delivery_id, pull: true };
  const next = f.approve(f.request(dev, handoff));
  const work = f.call('claim', { task_id, ...handoff, ...f.native(dev), expected_revision: next.revision, approval_id: next.approval_id }, dev);
  assert.equal(work.runs.at(-1).member.address, dev.address);
  assert.equal(f.s.get('reservation', 'project:task').delivery_id, repair.delivery_id);
});

function interruptedReview(t) {
  const f = queuedReview(t), [{ delivery_id, task_id }] = f.list();
  f.call('native', { kind: 'session_start', native_pid: 123, restricted_tools: ['read'], source: 'synthetic:restricted' }, f.qa);
  f.input('prompt', f.qa);
  const pull = { delivery_id, pull: true };
  const approved = f.approve(f.request(f.qa, pull));
  const review = f.call('claim', { task_id, ...pull, ...f.native(f.qa), expected_revision: approved.revision,
    approval_id: approved.approval_id }, f.qa);
  f.call('native', { kind: 'gate', native_pid: 123, blocked_tool: 'bash', tool_call_id: 'denied', source: 'synthetic:denied' }, f.qa);
  const stopped = f.s.get('task', task_id), reconcile = f.s.all('delivery').find(d => d.action === 'reconcile');
  assert.equal(stopped.runs.at(-1).state, 'interrupted');
  assert.equal(stopped.reconciliation.run_id, review.current_run_id);
  assert.equal(f.s.get('delivery', delivery_id).state, 'claimed');
  return { ...f, task_id, delivery_id, stopped, reconcile };
}

test('TC5-PULL 被中断的评审由 PM 持原单交还，原作者重新核准、新版独验才可结案', t => {
  const f = interruptedReview(t), { task_id, stopped, reconcile } = f;
  const claim = { task_id, expected_revision: stopped.revision, delivery_id: reconcile.delivery_id, operation_id: 'pm:claim' };
  assert.throws(() => f.call('claim', claim, f.dev), /identity/);
  assert.throws(() => f.call('claim', { ...claim, delivery_id: undefined }, f.pm), /delivery_required/);
  f.input();
  const pm = f.call('claim', claim, f.pm);
  assert.deepEqual(f.call('claim', claim, f.pm), pm);
  const back = { task_id, expected_revision: pm.revision, run_id: pm.current_run_id, source: 'synthetic:verified interruption',
    next_action: 'Issue a corrected report', disposition: 'return_to_owner' };
  assert.throws(() => f.call('coordinate', { ...back, disposition: undefined }, f.pm), /coordination_disposition/);
  assert.throws(() => f.call('coordinate', back, f.qa), /role/);
  const ready = f.call('coordinate', back, f.pm);
  assert.deepEqual(f.call('coordinate', back, f.pm), ready);
  assert.equal(f.s.get('delivery', f.delivery_id).state, 'superseded');
  assert.equal(f.s.get('delivery', reconcile.delivery_id).state, 'fulfilled');
  assert.deepEqual(ready.reviews, []);
  const delivery_id = ready.coordination.delivery_id, pull = { delivery_id, pull: true };
  assert.deepEqual(f.list(f.dev).map(d => [d.action, d.delivery_id]), [['coordinate_work', delivery_id]]);
  assert.deepEqual(f.list(), []);
  assert.throws(() => f.request(f.dev, pull), /input_batch/);
  assert.throws(() => f.call('claim', { task_id, delivery_id, expected_revision: ready.revision }), /delivery_required/);
  f.input();
  assert.throws(() => f.request(f.dev, { delivery_id }), /stale_delivery/);
  const approval = f.approve(f.request(f.dev, pull));
  const work = f.call('claim', { task_id, ...pull, ...f.native(f.dev), expected_revision: approval.revision, approval_id: approval.approval_id });
  const deliver = { task_id, expected_revision: work.revision, run_id: work.current_run_id, ...f.native(f.dev),
    version: 'v2', artifact: 'new.txt', check: 'new report', remaining: [] };
  const file = join(dirname(f.path), deliver.artifact);
  writeFileSync(file, 'synthetic:review\n');
  assert.throws(() => f.call('deliver', deliver), /artifact_changed/);
  writeFileSync(file, 'synthetic:revised\n');
  f.call('deliver', deliver);
  assert.equal(f.s.get('delivery', delivery_id).state, 'fulfilled');
  assert.equal(readFileSync(join(dirname(f.path), 'sample.txt'), 'utf8'), 'synthetic:review\n');
  f.input('prompt', f.qa);
  const next = { pull: true, delivery_id: f.list()[0].delivery_id };
  const qa = f.approve(f.request(f.qa, next));
  const current = f.call('claim', { task_id, ...next, ...f.native(f.qa), expected_revision: qa.revision, approval_id: qa.approval_id }, f.qa);
  const pass = { task_id, run_id: current.current_run_id, ...f.native(f.qa), expected_revision: current.revision,
    result: 'pass', covered: ['R1'], evidence: 'synthetic:rechecked new file', version: 'v2' };
  assert.throws(() => f.call('review', { ...pass, version: 'v1' }, f.qa), /stale_version/);
  const done = f.call('review', pass, f.qa);
  assert.equal(done.state, 'done');
  assert.deepEqual(done.reviews.map(r => [r.version, r.run_id]), [['v2', current.current_run_id]]);
  assert.equal(f.s.get('reservation', 'project:task').active, false);
});

test('TC5-PULL 原生团队换代后沿未发送协调单接续，不重领旧评审或重发新单', t => {
  const f = interruptedReview(t), { task_id, reconcile } = f;
  const members = [f.pm, f.dev, f.qa].map(m => ({ ...m, address: `new-${m.address}`, created_ms: m.created_ms + 10 }));
  const [parent, dev] = members;
  f.call('rebind', { parent, members, expected_revision: 1, source: 'synthetic:same sessions',
    replacements: [f.pm, f.dev, f.qa].map((m, n) => ({ from: m.address, to: members[n].address })) }, f.pm);
  const held = f.s.get('delivery', reconcile.delivery_id);
  assert.equal(held.state, 'held');
  assert.equal(held.rebound_recipient.address, parent.address);
  const request = { task_id, delivery_id: held.delivery_id, expected_revision: f.s.get('task', task_id).revision, evidence: 'synthetic:unsent' };
  assert.throws(() => f.call('claim', request, parent), /identity|stale_delivery/);
  const restored = f.call('redeliver', request, parent);
  assert.throws(() => f.call('redeliver', { ...request, expected_revision: restored.revision }, parent), /delivery_state/);
  const replacement = f.s.get('delivery', held.delivery_id).replaced_by;
  const pm = f.call('claim', { task_id, expected_revision: restored.revision, delivery_id: replacement }, parent);
  const returned = f.call('coordinate', { task_id, run_id: pm.current_run_id, expected_revision: pm.revision,
    source: 'synthetic:checked', next_action: 'Issue a new version', disposition: 'return_to_owner' }, parent);
  f.call('native', { kind: 'session_start', native_pid: 123, source: 'synthetic:resumed' }, dev);
  assert.equal(f.list(dev)[0].delivery_id, returned.coordination.delivery_id);
  assert.equal(f.s.get('delivery', f.delivery_id).coordinated_by, pm.current_run_id);
  assert.deepEqual(returned.reviews, []);
});

function failedReview(t, next_action, staleInput = false) {
  const f = queuedReview(t), [original] = f.list();
  if (staleInput) f.input();
  const pull = { delivery_id: original.delivery_id, pull: true };
  const approved = f.approve(f.request(f.qa, pull));
  const review = f.call('claim', { ...pull, task_id: 'task', ...f.native(f.qa), approval_id: approved.approval_id,
    expected_revision: approved.revision }, f.qa);
  const failed = f.call('review', { task_id: 'task', expected_revision: review.revision, run_id: review.current_run_id,
    ...f.native(f.qa), version: 'v1', result: 'fail', evidence: 'missing total', covered: [], next_action }, f.qa);
  const repair = f.s.all('delivery').find(d => d.action === 'repair');
  const reservation = () => f.s.get('reservation', 'project:task');
  assert.equal(reservation().delivery_id, original.delivery_id);
  assert.equal(reservation().active, true);
  if (!staleInput) { f.input('input'); f.input('prompt'); }
  return { ...f, original, failed, repair, reservation, pull: { delivery_id: repair.delivery_id, pull: true } };
}

test('TC50 获批 pull 失败独评与返修引用同一事件，保留原预留和批准', t => {
  const f = failedReview(t), before = f.snapshot();
  const { issues } = f.s.issueQuery({ project_id: 'project', actor: f.dev, task_id: 'task' });
  assert.equal(issues.length, 1);
  const [issue] = issues, [entry] = f.s.all('issue-entry');
  const review = f.s.get('delivery', f.original.delivery_id);
  assert.equal(issue.source_event_ref, review.fulfillment.event_id);
  assert.equal(issue.source_event_ref, f.repair.event_id);
  assert.equal(entry.delivery_id, review.delivery_id);
  assert.equal(entry.run_id, f.failed.current_run_id);
  assert.equal(review.input_approval_ref, f.failed.runs.at(-1).input_approval_ref);
  assert.equal(f.reservation().delivery_id, review.delivery_id);
  assert.deepEqual(f.snapshot(), before);
});

test('TC18-PULL 原作者只读发现本人返修，保留失败与下一动作', t => {
  const f = failedReview(t, 'add total'), before = f.snapshot();
  assert.deepEqual(f.list(f.dev), [{ task_id: 'task', delivery_id: f.repair.delivery_id, action: 'repair', version: 'v1',
    revision: f.failed.revision, control_epoch: 0, state: 'queued' }]);
  assert.deepEqual(f.list(f.qa), []);
  assert.deepEqual(f.list(f.pm), []);
  assert.equal(f.failed.next_action, 'add total');
  assert.deepEqual(f.snapshot(), before);
});

test('TC18-PULL 已知原 ID 经新批准连续换绑，重复领取只返回同一份回执', t => {
  const f = failedReview(t), prior = f.reservation();
  const approved = f.approve(f.request(f.dev, f.pull));
  assert.match(f.failed.next_action, /v1.*missing total/);
  assert.deepEqual(f.reservation(), prior);
  const request = { task_id: 'task', ...f.pull, ...f.native(f.dev), expected_revision: approved.revision,
    approval_id: approved.approval_id, operation_id: 'repair-claim' };
  const task = f.call('claim', request), run = task.runs.at(-1);
  assert.equal(run.purpose, 'work');
  assert.equal(run.previous_run_id, f.failed.current_run_id);
  assert.equal(run.input_approval_ref, approved.approval_ref);
  assert.deepEqual(f.reservation(), { ...prior, delivery_id: f.repair.delivery_id });
  const before = f.snapshot();
  assert.deepEqual(f.call('claim', request), task);
  assert.throws(() => f.call('claim', { ...request, operation_id: 'competing' }), /conflict/);
  assert.deepEqual(f.snapshot(), before);
});

for (const withId of [false, true]) test(`TC18-PULL 普通领取不得绕过返修批准 ${withId ? '带 ID' : '无 ID'}`, t => {
  const f = failedReview(t), before = f.snapshot();
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: f.failed.revision,
    ...(withId ? { delivery_id: f.repair.delivery_id } : {}) }), /delivery_required/);
  assert.deepEqual(f.snapshot(), before);
});

test('TC18-PULL 旧批准、错人、错轮次、原件变化和错误预留拒绝换绑', t => {
  for (const change of ['wrong', 'bytes', 'held', 'missing', 'approval', 'input', 'pause']) {
    const f = failedReview(t), task_id = 'task';
    const approved = f.approve(f.request(f.dev, f.pull));
    const request = { task_id, ...f.pull, ...f.native(f.dev), expected_revision: approved.revision, approval_id: approved.approval_id };
    if (change === 'wrong') request.delivery_id = f.original.delivery_id;
    if (change === 'bytes') writeFileSync(join(dirname(f.path), 'sample.txt'), 'changed');
    if (change === 'approval') request.approval_id = f.s.all('input-approval').find(a => a.delivery_id === f.original.delivery_id).approval_id;
    if (change === 'input') f.input();
    if (change === 'pause') f.call('pause', { expected_revision: 1, source: 'synthetic:stop' }, f.pm);
    assert.throws(() => f.call('claim', { ...request, ...f.pull }, f.qa), /identity|paused/);
    // 仅在本例模拟读取到错属或缺失的预留，不改写已有业务记录。
    if (change === 'held' || change === 'missing') {
      const get = f.s.get.bind(f.s), prior = f.reservation();
      t.mock.method(f.s, 'get', (kind, id) => kind !== 'reservation' ? get(kind, id)
        : change === 'held' ? { ...prior, delivery_id: f.repair.delivery_id } : null);
    }
    const before = f.snapshot();
    assert.throws(() => f.call('claim', request), /identity|artifact_changed|stale_delivery|input_batch|input_material|paused|operation_unknown/, change);
    assert.deepEqual(f.snapshot(), before, change);
  }
});

test('TC18-PULL 新版交付拒绝旧输出、同内容、旧路径、不可核字节与未结风险', t => {
  const f = failedReview(t), approved = f.approve(f.request(f.dev, f.pull));
  const task = f.call('claim', { task_id: 'task', ...f.pull, ...f.native(f.dev), expected_revision: approved.revision,
    approval_id: approved.approval_id });
  const req = { task_id: 'task', run_id: task.current_run_id, ...f.native(f.dev), expected_revision: task.revision,
    version: 'v2', artifact: 'fixed.txt', check: 'verified total', remaining: [] };
  writeFileSync(join(dirname(f.path), 'fixed.txt'), 'total 11', { flag: 'wx' });
  writeFileSync(join(dirname(f.path), 'copy.txt'), 'synthetic:review\n', { flag: 'wx' });
  const before = f.snapshot();
  for (const [change, reason] of [[{ artifact: 'legacy:proof' }, /artifact_unverified/], [{ artifact: 'copy.txt' }, /artifact_changed/],
    [{ output_key: 'different' }, /output_key/], [{ artifact: 'sample.txt' }, /artifact_binding/], [{ version: 'v1' }, /artifact_version/],
    [{ native_pid: 456 }, /input_identity/], [{ run_id: task.runs[0].run_id }, /role/]])
    assert.throws(() => f.call('deliver', { ...req, ...change }), reason);
  assert.deepEqual(f.snapshot(), before);
  req.expected_revision = f.call('operation', { ...req, operation_ref: 'unknown', outcome: 'unknown', evidence: 'missing' }).revision;
  const unsettled = f.snapshot();
  assert.throws(() => f.call('deliver', req), /stale_delivery/);
  assert.deepEqual(f.snapshot(), unsettled);
  assert.equal(f.reservation().active, true);
});

test('TC18-PULL 领取后原件、输入、预留或控制变化均不得交测或释放', t => {
  for (const change of ['bytes', 'batch', 'reservation', 'disabled']) {
    const f = failedReview(t), approved = f.approve(f.request(f.dev, f.pull));
    const task = f.call('claim', { task_id: 'task', ...f.pull, ...f.native(f.dev), expected_revision: approved.revision,
      approval_id: approved.approval_id });
    writeFileSync(join(dirname(f.path), 'fixed.txt'), 'total 11', { flag: 'wx' });
    if (change === 'bytes') writeFileSync(join(dirname(f.path), 'sample.txt'), 'changed');
    if (change === 'batch') f.input();
    if (change === 'disabled') f.call('disable', { expected_revision: 1, source: 'new epoch' }, f.pm);
    if (change === 'reservation') {
      const get = f.s.get.bind(f.s), prior = f.reservation();
      t.mock.method(f.s, 'get', (kind, id) => kind === 'reservation' ? { ...prior, resources: ['unrelated'] } : get(kind, id));
    }
    const before = f.snapshot();
    assert.throws(() => f.call('deliver', { task_id: 'task', ...f.native(f.dev), expected_revision: f.s.get('task', 'task').revision,
      run_id: task.current_run_id, version: 'v2', artifact: 'fixed.txt', check: 'total 11', remaining: [] }),
    /artifact_changed|input_batch|stale_delivery|run_binding/, change);
    assert.deepEqual(f.snapshot(), before, change);
    assert.equal(f.reservation().active, true);
  }
});

test('TC18-PULL 失败前的闲置输入不得用于返修批准，原件已改不得列出或等待', t => {
  const stale = failedReview(t, undefined, true), before = stale.snapshot();
  assert.throws(() => stale.request(stale.dev, stale.pull), /input_batch/);
  assert.deepEqual(stale.snapshot(), before);
  const f = failedReview(t);
  writeFileSync(join(dirname(f.path), 'sample.txt'), 'tampered');
  assert.deepEqual(f.list(f.dev), []);
  assert.throws(() => f.request(f.dev, f.pull), /artifact_changed|stale_delivery/);
});

test('TC18-PULL 两个 CLI 竞争同一批准仅一份返修，预留持续阻止同域任务', async t => {
  const f = failedReview(t), prior = f.reservation();
  f.call('create', { task_id: 'other', expected_revision: 0, goal: 'overlap', source: 'synthetic:other', acceptance: ['R1'],
    owner: f.pm.address, reviewer: f.qa.address, next_action: 'work' }, f.pm);
  const overlap = () => f.call('claim', { task_id: 'other', expected_revision: 1 }, f.pm);
  assert.throws(overlap, /resource_conflict/);
  f.call('native', { kind: 'session_start', native_pid: process.pid, source: 'synthetic:cli-parent' });
  f.call('native', { kind: 'prompt', native_pid: process.pid, source: 'synthetic:repair', text: 'repair', input_source: 'synthetic' });
  const approved = f.approve(f.request(f.dev, { ...f.pull, native_pid: process.pid }));
  const race = operation_id => new Promise(resolve => {
    const child = execFile(process.execPath, ['task-runtime/cli.mjs', 'claim', '--db', f.path],
      { env: { ...process.env, HC_TERMINAL_ID: f.dev.address } }, (error, stdout, stderr) => resolve({ operation_id, error, stdout, stderr }));
    child.stdin.end(JSON.stringify({ operation_id, project_id: 'project', control_epoch: 0, task_id: 'task', ...f.pull,
      native_session_id: f.dev.session_id, native_pid: process.pid, expected_revision: approved.revision, approval_id: approved.approval_id }));
  });
  const results = await Promise.all([race('left'), race('right')]);
  assert.equal(results.filter(x => !x.error).length, 1, results.map(x => x.stderr).join('\n'));
  const winner = results.find(x => !x.error), loser = results.find(x => x.error);
  assert.equal(JSON.parse(loser.stderr).error, 'conflict');
  const saved = f.s.get('task', 'task');
  assert.deepEqual(JSON.parse(winner.stdout), saved);
  assert.equal(saved.runs.length, 3);
  assert.equal(saved.current_run_id, f.s.get('delivery', f.repair.delivery_id).run_id);
  assert.deepEqual(f.reservation(), { ...prior, delivery_id: f.repair.delivery_id });
  const [, events, operations] = f.snapshot();
  for (const rows of [events, operations]) assert.deepEqual(rows.filter(x => ['left', 'right'].includes(x.id)).map(x => x.id), [winner.operation_id]);
  assert.throws(overlap, /resource_conflict/);
  t.diagnostic(JSON.stringify({ winner: winner.operation_id, loser: loser.operation_id, run: saved.current_run_id,
    before: prior, after: f.reservation(), approval: approved.approval_ref }));
});

test('TC18-PULL 新版部分评审不生成返修，再次失败只产生本次事件的新返修', t => {
  for (const result of ['partial', 'fail']) {
    const f = failedReview(t), task_id = 'task';
    const claim = (actor, delivery_id) => {
      const pull = { delivery_id, pull: true }, approved = f.approve(f.request(actor, pull));
      return f.call('claim', { task_id, ...pull, ...f.native(actor), expected_revision: approved.revision,
        approval_id: approved.approval_id }, actor);
    };
    const work = claim(f.dev, f.repair.delivery_id);
    writeFileSync(join(dirname(f.path), 'second.txt'), 'total 12', { flag: 'wx' });
    f.call('deliver', { task_id, run_id: work.current_run_id, ...f.native(f.dev), expected_revision: work.revision,
      version: 'v2', artifact: 'second.txt', check: 'total present', remaining: [] });
    const [second] = f.list();
    f.call('native', { kind: 'agent_end', native_pid: 123, source: 'synthetic:end' }, f.qa);
    f.input('prompt', f.qa);
    const review = claim(f.qa, second.delivery_id);
    const decision = { task_id, ...f.native(f.qa), run_id: review.current_run_id, expected_revision: review.revision,
      version: 'v2', result, covered: [], evidence: 'total 12 requires verification', operation_id: 'decision-v2' };
    const after = f.call('review', decision, f.qa);
    assert.deepEqual(f.call('review', decision, f.qa), after);
    const repairs = f.s.all('delivery').filter(d => d.action === 'repair');
    assert.equal(repairs.length, result === 'fail' ? 2 : 1);
    assert.equal(f.s.get('delivery', f.repair.delivery_id).state, 'fulfilled');
    if (result === 'partial') {
      assert.equal(after.state, 'review');
      assert.deepEqual(f.list(f.dev), []);
    } else {
      const [fresh] = f.list(f.dev);
      assert.notEqual(fresh.delivery_id, f.repair.delivery_id);
      assert.equal(fresh.version, 'v2');
      assert.equal(f.s.get('delivery', fresh.delivery_id).event_id, decision.operation_id);
      f.call('native', { kind: 'agent_end', native_pid: 123, source: 'synthetic:end' });
      f.input();
      assert.throws(() => f.request(f.dev, f.pull), /stale_delivery/);
      assert.equal(claim(f.dev, fresh.delivery_id).runs.at(-1).previous_run_id, review.current_run_id);
    }
  }
});

function dependencyPull(t, { result = false, providerClaim = false, stale = false } = {}) {
  const f = setup(t, true, { resources: ['answer.md'], contract: { read_scope: ['answer.md', 'source.json'] } });
  const task_id = 'task', dir = dirname(f.path), source = join(dir, 'source.json');
  const native = actor => ({ native_session_id: actor.session_id, native_pid: 123 });
  const list = (actor = f.dev) => readTask(f.s, f.s.get('project', 'project'), 'show', { actor, ...native(actor), own_deliveries: true });
  const snapshot = () => ['records', 'events', 'operations'].map(table => f.s.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const reservation = () => f.s.get('reservation', 'project:task');
  const work = f.call('claim', { task_id, expected_revision: 1 });
  let producer;
  if (result) {
    f.call('create', { task_id: 'source', expected_revision: 0, goal: 'supply status', source: 'synthetic:input', acceptance: ['status'],
      resources: ['source.json'], owner: f.pm.address, reviewer: f.qa.address, next_action: 'check', notify_parent_result: true }, f.pm);
    producer = f.call('claim', { task_id: 'source', expected_revision: 1 }, f.pm);
  }
  const waiting = f.call('wait', { task_id, expected_revision: work.revision, dependency_id: 'input', provider: f.pm.address,
    condition: 'provide status at v1', version: 'v1', request: 'return checked status',
    ...(result ? { result: { task_id: 'source', run_id: producer.current_run_id } } : {}) });
  assert.equal(reservation().active, false);
  assert.deepEqual(list(), []);
  if (result) {
    writeFileSync(source, JSON.stringify({ version: 'v1', status: 'checked' }), { flag: 'wx' });
    const delivered = f.call('deliver', { task_id: 'source', expected_revision: producer.revision, run_id: producer.current_run_id,
      version: 'v1', artifact: 'source.json', check: 'checked status', remaining: [] }, f.pm);
    const review = f.call('claim', { task_id: 'source', expected_revision: delivered.revision }, f.qa);
    assert.equal(JSON.parse(readFileSync(source)).status, 'checked');
    f.call('review', { task_id: 'source', expected_revision: review.revision, run_id: review.current_run_id,
      version: 'v1', result: 'pass', covered: ['status'], evidence: 'source.json checked' }, f.qa);
  }
  if (providerClaim) f.call('claim', { task_id, expected_revision: waiting.revision, delivery_id: waiting.dependencies[0].delivery_id }, f.pm);
  if (stale) f.input();
  const satisfy = { task_id, expected_revision: f.s.get('task', task_id).revision, dependency_id: 'input', version: 'v1',
    evidence: result ? 'source.json' : 'synthetic:checked', next_action: 'write answer', operation_id: 'resolved' };
  const before = snapshot();
  assert.throws(() => f.call('satisfy', { ...satisfy, version: 'v2' }, f.pm), /dependency_mismatch/);
  assert.throws(() => f.call('satisfy', satisfy, f.qa), /dependency_mismatch/);
  assert.deepEqual(snapshot(), before);
  const ready = f.call('satisfy', satisfy, f.pm), resolved = snapshot();
  assert.deepEqual(f.call('satisfy', satisfy, f.pm), ready);
  assert.deepEqual(snapshot(), resolved);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.runs[0].state, 'waiting');
  const deliveries = f.s.all('delivery').filter(d => d.action === 'dependency_resolved');
  assert.equal(deliveries.length, 1);
  const [delivery] = deliveries;
  if (!stale) { f.input('input'); f.input(); }
  const pull = { delivery_id: delivery.delivery_id, pull: true };
  const approvePull = () => f.approve(f.request(f.dev, pull));
  const claim = (approval, fields = {}) => f.call('claim', { task_id, expected_revision: approval.revision, ...native(f.dev),
    ...pull, approval_id: approval.approval_id, ...fields });
  return { ...f, dir, source, list, snapshot, reservation, ready, delivery, pull, approvePull, claim, native };
}

test('WT4-PULL 本人发现原恢复交接，通知无产物版本，依赖保留实际版本', t => {
  const f = dependencyPull(t, { result: true }), before = f.snapshot();
  assert.deepEqual(f.list(), [{ task_id: 'task', delivery_id: f.delivery.delivery_id, action: 'dependency_resolved',
    version: null, revision: f.ready.revision, state: 'queued', control_epoch: 0 }]);
  assert.deepEqual(f.list(f.pm), []);
  assert.equal(f.ready.dependencies[0].version, 'v1');
  assert.equal(f.ready.dependencies[0].result_revision, 3);
  assert.deepEqual(f.snapshot(), before);
});

test('WT4-PULL 提供者领取过原请求后，原 owner 获批重获资源，保留旧运行次序', t => {
  const f = dependencyPull(t, { providerClaim: true }), prior = f.reservation(), approved = f.approvePull();
  assert.equal(prior.active, false);
  assert.deepEqual(f.reservation(), prior);
  const claimed = f.claim(approved), run = claimed.runs.at(-1);
  assert.deepEqual(claimed.runs.slice(0, -1), f.ready.runs);
  assert.equal(run.previous_run_id, f.ready.current_run_id);
  assert.equal(f.ready.runs[1].purpose, 'dependency');
  assert.equal(run.member.address, f.dev.address);
  assert.equal(run.input_approval_ref, approved.approval_ref);
  assert.equal(run.delivery_id, f.pull.delivery_id);
  assert.equal(f.reservation().active, true);
  assert.equal(f.reservation().delivery_id, f.pull.delivery_id);
});

test('WT4-PULL 不得无 ID、无 pull 或改用普通批准绕行', t => {
  const f = dependencyPull(t), before = f.snapshot();
  for (const fields of [{}, { delivery_id: f.pull.delivery_id }]) {
    assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: f.ready.revision, ...fields }), /delivery_required/);
    assert.throws(() => f.request(f.dev, fields), fields.delivery_id ? /stale_delivery/ : /delivery_required/);
  }
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: f.ready.revision, ...f.pull, ...f.native(f.dev) }), /stale_delivery/);
  assert.deepEqual(f.snapshot(), before);
});

test('WT4-PULL 已中断的旧工作仍按原交接手工领取，不追认主动批准', t => {
  const f = setup(t), task_id = 'task';
  const work = f.call('claim', { task_id, expected_revision: 1 });
  const recovered = f.call('recover', { task_id, expected_revision: work.revision, source: 'synthetic:restart', next_action: 'check' });
  const waiting = f.call('wait', { task_id, expected_revision: recovered.revision, dependency_id: 'input', provider: f.pm.address,
    condition: 'check status', version: 'v1', request: 'return status' });
  assert.equal(waiting.runs[0].state, 'interrupted');
  assert.equal(Object.hasOwn(waiting.dependencies[0], 'wait_run_id'), false);
  const ready = f.call('satisfy', { task_id, expected_revision: waiting.revision, dependency_id: 'input', version: 'v1',
    evidence: 'synthetic:checked', next_action: 'resume' }, f.pm);
  const delivery = f.s.all('delivery').find(d => d.action === 'dependency_resolved');
  assert.deepEqual(readTask(f.s, f.s.get('project', 'project'), 'show', { actor: f.dev, native_session_id: f.dev.session_id,
    native_pid: 123, own_deliveries: true }), []);
  const claimed = f.call('claim', { task_id, expected_revision: ready.revision, delivery_id: delivery.delivery_id });
  assert.equal(claimed.runs.at(-1).delivery_id, delivery.delivery_id);
  assert.equal(claimed.runs.at(-1).input_approval_ref, undefined);
});

test('WT4-PULL 生产通知仍排队时按实物接续，首份产物履约后只生成一次评审', t => {
  const f = dependencyPull(t, { result: true });
  const notice = f.s.all('delivery').find(d => d.task_id === 'source' && d.action === 'parent_result');
  assert.equal(notice.state, 'queued');
  const approved = f.approvePull(), task = f.claim(approved), [dep] = task.dependencies;
  assert.equal(dep.wait_run_id, task.runs[0].run_id);
  const material = JSON.parse(readFileSync(join(f.dir, dep.evidence)));
  assert.equal(material.version, dep.version);
  const report = `依赖 ${dep.id}，依据 ${dep.evidence} ${dep.version}，状态 ${material.status}`;
  writeFileSync(join(f.dir, 'answer.md'), report, { flag: 'wx' });
  const deliver = { task_id: 'task', ...f.native(f.dev), run_id: task.current_run_id, expected_revision: task.revision,
    version: 'answer-v1', artifact: 'answer.md', check: report, remaining: [], operation_id: 'answer' };
  const before = f.snapshot();
  assert.throws(() => f.call('deliver', { ...deliver, artifact: 'legacy:no-bytes' }), /artifact_unverified/);
  assert.throws(() => f.call('deliver', { ...deliver, artifact: dep.evidence }), /artifact_binding/);
  assert.throws(() => f.call('deliver', { ...deliver, sha256: '0'.repeat(64) }), /artifact_changed/);
  assert.deepEqual(f.snapshot(), before);
  const delivered = f.call('deliver', deliver), done = f.snapshot();
  assert.deepEqual(f.call('deliver', deliver), delivered);
  assert.deepEqual(f.snapshot(), done);
  assert.deepEqual(delivered.runs[0], f.ready.runs[0]);
  assert.equal(delivered.artifacts[0].sha256, createHash('sha256').update(report).digest('hex'));
  assert.deepEqual(f.s.get('delivery', f.pull.delivery_id).fulfillment, { event_id: 'answer', version: 'answer-v1' });
  assert.equal(f.reservation().active, false);
  assert.equal(f.s.all('delivery').filter(d => d.task_id === 'task' && d.action === 'review').length, 1);
  assert.deepEqual(f.s.get('delivery', notice.delivery_id), notice);
});

test('WT4-PULL 材料在申请、批准、领取、交付前发生变化都安全拒绝', t => {
  for (const stage of ['request', 'approve', 'claim', 'deliver']) {
    const f = dependencyPull(t, { result: true });
    const pending = stage !== 'request' && f.request(f.dev, f.pull);
    const approved = ['claim', 'deliver'].includes(stage) && f.approve(pending);
    const task = stage === 'deliver' && f.claim(approved);
    writeFileSync(f.source, 'changed');
    const audit = stage === 'approve' && f.audits();
    const before = f.snapshot();
    assert.deepEqual(f.list(), []);
    assert.throws(() => {
      if (stage === 'request') return f.request(f.dev, f.pull);
      if (stage === 'approve') return f.call('input-approve', { ...audit, ...f.native(f.pm), task_id: 'task',
        expected_revision: f.ready.revision, approval_id: pending.approval_id, source: 'synthetic:checked' }, f.pm);
      if (stage === 'claim') return f.claim(approved);
      return f.call('deliver', { task_id: 'task', ...f.native(f.dev), run_id: task.current_run_id,
        expected_revision: task.revision, version: 'v1', artifact: 'answer.md', check: 'test', remaining: [] });
    }, /artifact_changed/, stage);
    assert.deepEqual(f.snapshot(), before, stage);
  }
});

test('WT4-PULL 旧提示、错交接、失效批准、控制和占用变化不能转成新执行', t => {
  const stale = dependencyPull(t, { stale: true });
  assert.throws(() => stale.request(stale.dev, stale.pull), /input_batch/);
  for (const change of ['wrong', 'owner', 'input', 'cancelled', 'pause', 'held', 'resource', 'active']) {
    const f = dependencyPull(t), approved = f.approvePull(), fields = {};
    if (change === 'wrong') fields.delivery_id = f.ready.dependencies[0].delivery_id;
    if (change === 'owner') fields.actor = f.qa;
    if (change === 'input') f.input();
    if (change === 'cancelled') f.call('cancel', { task_id: 'task', expected_revision: approved.revision, source: 'synthetic:stop' }, f.pm);
    if (change === 'pause') f.call('pause', { expected_revision: 1, source: 'synthetic:pause' }, f.pm);
    if (change === 'held') f.s.dispatchUpdate(f.pull.delivery_id, 'held');
    if (change === 'active') f.s.reserveTask(f.s.get('task', 'task'));
    if (change === 'resource') {
      f.call('create', { task_id: 'other', expected_revision: 0, goal: 'use resource', source: 'synthetic:other', acceptance: ['R1'],
        owner: f.pm.address, reviewer: f.qa.address, next_action: 'work', resources: ['answer.md'] }, f.pm);
      f.call('claim', { task_id: 'other', expected_revision: 1 }, f.pm);
    }
    const before = f.snapshot();
    assert.throws(() => f.claim(approved, fields), /identity|input_batch|conflict|paused|stale_delivery/, change);
    assert.deepEqual(f.snapshot(), before, change);
    assert.equal(f.s.get('task', 'task').runs.length, 1);
  }
});

test('WT4-PULL 交接被保留不能退到无 ID，续作效果未结不能交付释放', t => {
  for (const state of ['held', 'unknown']) {
    const f = dependencyPull(t);
    f.s.dispatchUpdate(f.pull.delivery_id, state);
    const before = f.snapshot();
    assert.deepEqual(f.list(), []);
    assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: f.ready.revision }), /delivery_required/);
    assert.throws(() => f.request(f.dev, f.pull), /stale_delivery/);
    assert.deepEqual(f.snapshot(), before);
  }
  const f = dependencyPull(t), task = f.claim(f.approvePull());
  const unknown = f.call('operation', { task_id: 'task', run_id: task.current_run_id, expected_revision: task.revision,
    operation_ref: 'synthetic:effect', outcome: 'unknown', evidence: 'no receipt' });
  const before = f.snapshot();
  assert.throws(() => f.call('deliver', { task_id: 'task', ...f.native(f.dev), run_id: task.current_run_id,
    expected_revision: unknown.revision, version: 'v1', artifact: 'answer.md', check: 'test', remaining: [] }), /stale_delivery/);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.reservation().active, true);
});

// 仅在新私有停用项目调用合成问答接口，不打开真人对话框。
function dualWait(t, { use = 'execution', provider = false, mapped = true, replace = false, result = false, deferOpen = false } = {}) {
  const f = setup(t, true, { resources: ['plan.md'], contract: { read_scope: ['status.txt', 'plan.md'] } });
  const task_id = 'task', dir = dirname(f.path), next_action = '编写周一切换说明';
  const task = () => f.s.get('task', task_id);
  const snapshot = () => ['records', 'events', 'operations'].map(table => f.s.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const notices = () => f.s.all('delivery').filter(d => d.action === 'dependency_resolved');
  const reservation = () => f.s.get('reservation', 'project:task');
  const work = f.call('claim', { task_id, expected_revision: 1 });
  const run_id = work.current_run_id, dependency_id = 'status', version = 'status-v1', evidence = 'status.txt';
  const bytes = '合成值守表：周一上午甲组', path = join(dir, evidence);
  let source;
  if (result) {
    f.call('create', { task_id: 'source', expected_revision: 0, goal: '合成值守表', source: 'synthetic:source',
      owner: f.pm.address, reviewer: f.qa.address, resources: [evidence], acceptance: ['R1'], next_action: '生成值守表' }, f.pm);
    const producer = f.call('claim', { task_id: 'source', expected_revision: 1 }, f.pm);
    source = { task_id: 'source', run_id: producer.current_run_id };
    writeFileSync(path, bytes, { flag: 'wx' });
    f.call('deliver', { ...source, expected_revision: producer.revision, version, artifact: evidence, check: '合成值守表', remaining: [] }, f.pm);
  }
  f.call('wait', { task_id, expected_revision: work.revision, dependency_id, provider: f.pm.address, version,
    condition: '合成值守表', request: '提供 status-v1', ...(source ? { result: source } : {}) });
  const resume = { dependency_id, version, material_use: use, next_action, allow_choices: ['yes'] };
  const brief = { version: 1, kind: 'simple', impact: '只写说明', recommendation: '周一', reason: '有人值守',
    delay: '维持原安排', scope: '合成样本', choices: [{ id: 'yes', label: '同意', effect: '写说明' },
      { id: 'no', label: '拒绝', effect: '停止编写' }], ...(mapped ? { resume } : {}) };
  const open = (question_id, fields = {}) => {
    const opened = f.call('question-open', { task_id, run_id, expected_revision: task().revision, question_id,
      question: '合成问题：允许写周一切换说明吗？', source: 'synthetic:question', brief, ...fields });
    const q = opened.questions.at(-1);
    return { task_id, run_id, question_id, open_revision: q.open_revision, question_epoch: q.control_epoch,
      brief_digest: q.brief_digest, scope: q.brief.scope, host_request_id: `synthetic:${question_id}`, source: 'synthetic:callback' };
  };
  const present = cb => { f.call('question-present', cb); f.call('question-pending', cb); };
  const original = deferOpen ? null : open('switch');
  if (use === 'execution') present(original);
  const cb = replace ? open('new', { supersedes: 'switch', change: '仅周一上午', brief: { ...brief, scope: '合成样本周一上午' } }) : original;
  if (replace) present(cb);
  const supply = () => f.call('claim', { task_id, expected_revision: task().revision, delivery_id: task().dependencies[0].delivery_id }, f.pm);
  if (provider) supply();
  const satisfy = (fields = {}) => {
    if (!result && task().dependencies[0].state === 'waiting' && !fields.version) writeFileSync(path, bytes);
    return f.call('satisfy', { task_id, expected_revision: task().revision, dependency_id, version, evidence, next_action, ...fields }, f.pm);
  };
  const answer = (fields = {}) => f.call('question-answer', { ...cb, answer: 'yes', ...fields });
  const list = () => readTask(f.s, f.s.get('project', 'project'), 'show', { actor: f.dev, native_session_id: f.dev.session_id,
    native_pid: 123, own_deliveries: true });
  const check = { brief_digest: cb?.brief_digest, choice_id: 'yes', next_action, evidence,
    sha256: createHash('sha256').update(bytes).digest('hex'), conclusion: 'unchanged' };
  const pull = () => ({ pull: true, delivery_id: notices()[0].delivery_id });
  const request = (resume_check = check, fields = pull()) => f.request(f.dev, { ...fields, resume_check });
  return { ...f, task, dir, material: path, next_action, run_id, cb, original, brief, open, present, supply, satisfy, answer,
    notices, reservation, snapshot, list, check, pull, request };
}

// 仅替代宿主注册和 UI。每次装载都由真实扩展通过 CLI 重新绑定本次私有库。
function decisionDialog(t) {
  const f = dualWait(t, { use: 'decision', result: true, deferOpen: true });
  const prompts = [], response = Promise.withResolvers();
  const env = { HERDR_TASK_DB: f.path, HERDR_TASK_PROJECT: 'project', HC_TERMINAL_ID: f.dev.address };
  for (const [key, value] of Object.entries(env)) {
    const saved = process.env[key];
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
    process.env[key] = value;
  }
  const load = () => {
    let tool;
    taskRuntime({ on() {}, registerTool: row => { if (row.name === 'task_runtime') tool = row; },
      zod: { object: schema => schema, enum: values => values, string: () => ({ describe: value => value }) } });
    const ctx = { hasUI: true, sessionManager: { getSessionId: () => f.dev.session_id, getSessionFile: () => `${f.path}.${f.dev.session_id}.jsonl` },
      ui: { input(prompt) { prompts.push(prompt); return response.promise; } } };
    return (id, request, command = 'question') => tool.execute(id, { command, request: JSON.stringify(request) }, null, null, ctx);
  };
  const intent = { task_id: 'task', run_id: f.run_id, question_id: 'switch', control_epoch: 0, expected_revision: f.task().revision,
    question: '合成问题：允许写周一切换说明吗？', source: 'synthetic:question', brief: f.brief };
  const present = (view = f.task()) => {
    const [q] = view.questions;
    return { task_id: 'task', question_id: q.question_id, run_id: q.run_id, open_revision: q.open_revision, expected_revision: view.revision,
      question_epoch: q.control_epoch, brief_digest: q.brief_digest, scope: q.brief.scope, present_prepared: true };
  };
  return { ...f, load, prompts, response, intent, present };
}

test('WT4-CURRENT 扩展登记待材料，重开后原作者首次呈现，合成答复后原通知唯一承接', async t => {
  const f = decisionDialog(t);
  const opened = await f.load()('register', f.intent);
  const [q] = f.task().questions;
  assert.equal(q.state, 'prepared');
  assert.equal(q.attempt, 0);
  assert.equal(f.prompts.length, 0);
  const provider = f.supply();
  // 仅用本例可共享的合成短文。原作者等待期间不借业务工具读文件。
  f.call('operation', { task_id: 'task', expected_revision: provider.revision, run_id: provider.current_run_id,
    operation_ref: 'synthetic:status-v1', outcome: 'confirmed', evidence: readFileSync(f.material, 'utf8') }, f.pm);
  const supplied = f.satisfy({ operation_id: 'material' });
  const original = f.s.get('delivery', supplied.dependencies[0].delivery_id);
  assert.equal(original.state, 'fulfilled');
  assert.equal(original.run_id, supplied.current_run_id);
  assert.deepEqual(supplied.runs.map(r => r.state), ['waiting', 'completed']);
  const ask = f.load(), view = (await ask('basis', { task_id: 'task' }, 'show')).details;
  const request = f.present(view), [dep] = view.dependencies;
  assert.notEqual(request.open_revision, request.expected_revision);
  assert.equal(view.owner, f.dev.address);
  assert.deepEqual(view.questions[0].member, f.dev);
  assert.ok(view.contract.body.read_scope.includes(dep.evidence));
  const proof = view.runs.at(-1);
  assert.equal(proof.run_id, original.run_id);
  assert.equal(proof.delivery_id, dep.delivery_id);
  assert.equal(proof.dependency_version, dep.version);
  assert.equal(proof.last_operation.outcome, 'confirmed');
  const bytes = proof.last_operation.evidence;
  assert.equal(createHash('sha256').update(bytes).digest('hex'), dep.material.sha256);
  assert.equal(bytes, '合成值守表：周一上午甲组');
  assert.equal(dep.version, q.brief.resume.version);
  assert.equal(q.brief.impact, '只写说明');
  assert.equal(q.brief.scope, '合成样本');
  assert.deepEqual(q.brief.resume.allow_choices, ['yes']);
  t.diagnostic(JSON.stringify({ owner: f.dev.address, session: f.dev.session_id, request, evidence: dep.evidence,
    version: dep.version, sha256: dep.material.sha256, bytes, check: '合成核对周一有人值守，选项、只写说明的影响、风险和范围未变' }));
  const result = ask('first', request);
  const pending = f.task();
  t.diagnostic(JSON.stringify({ registration: opened.isError ? opened.content[0].text : opened.details.waiting_for_material,
    request: original.delivery_id, fulfillment: original.fulfillment, current: supplied.current_run_id,
    state: pending.questions[0].state, dialogs: f.prompts.length }));
  assert.equal(f.prompts.length, 1);
  assert.equal(opened.details.waiting_for_material, 'status');
  assert.match(f.prompts[0], /status-v1/);
  assert.equal(pending.questions[0].state, 'pending');
  assert.equal(pending.questions[0].brief_digest, q.brief_digest);
  assert.equal(pending.current_run_id, supplied.current_run_id);
  assert.deepEqual(pending.runs, supplied.runs);
  assert.deepEqual(pending.dependencies, supplied.dependencies);
  assert.equal(pending.state, 'waiting');
  assert.deepEqual(f.notices(), []);
  assert.equal(f.reservation().active, false);
  assert.deepEqual(f.s.all('input-approval'), []);
  const deliveries = f.s.all('delivery');
  f.satisfy();
  assert.deepEqual(f.s.all('delivery'), deliveries);
  assert.deepEqual(f.task(), pending);
  const before = f.snapshot();
  assert.equal((await ask('query', f.intent)).details.questions[0].state, 'pending');
  assert.equal((await ask('again', request)).isError, true);
  assert.deepEqual(f.snapshot(), before);
  f.response.resolve('yes');
  const answered = await result;
  assert.notEqual(answered.isError, true, answered.content[0].text);
  const ready = f.task(), [d] = f.notices();
  assert.equal(ready.state, 'ready');
  assert.deepEqual(ready.runs[1], supplied.runs[1]);
  assert.equal(ready.runs[0].state, 'completed');
  assert.equal(ready.current_run_id, supplied.current_run_id);
  assert.equal(f.notices().length, 1);
  assert.equal(d.sender, f.dev.address);
  assert.equal(d.event_id, ready.questions[0].answer_event_id);
  assert.equal((await ask('answered', request)).isError, true);
  assert.equal(f.prompts.length, 1);
  f.check.brief_digest = q.brief_digest;
  await finishDual(t, f, '决定材料', ready, d, original);
});

test('WT4-CURRENT 显式呈现不补写、不改题、不代问，错链、未完成、暂停及换代零展示', async t => {
  const f = decisionDialog(t), ask = f.load();
  const stale = f.task().dependencies[0].delivery_id;
  await ask('register', f.intent);
  const request = f.present();
  const reject = async (patch, reason) => {
    const before = f.snapshot(), result = await ask('invalid', { ...f.present(), ...patch });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
    assert.equal(f.prompts.length, 0);
    assert.deepEqual(f.snapshot(), before);
  };
  await reject({}, /question_material/);
  assert.equal(f.s.get('delivery', stale).state, 'superseded');
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: f.task().revision, delivery_id: stale }, f.pm), /stale_delivery|delivery_state/);
  f.supply();
  await reject({}, /active_run/);
  f.satisfy();
  await reject(request, /conflict/);
  await reject({ expected_revision: undefined }, /question_version/);
  await reject({ question_id: 'absent' }, /question_identity/);
  for (const patch of [{ scope: undefined }, { run_id: f.task().current_run_id }, { open_revision: 1 }, { question_epoch: 7 },
    { brief_digest: 'other' }, { scope: '扩大范围' }, { brief: f.brief }, { evidence: 'other' }, { actor: f.dev },
    { answer: 'yes' }, { host_request_id: 'fake' }, { present_prepared: false }]) await reject(patch, /question_version/);
  const before = f.snapshot();
  for (const actor of [f.pm, f.qa]) assert.throws(() => f.call('question-present', { ...f.present(),
    host_request_id: 'synthetic:other', source: 'synthetic:other' }, actor), /question_identity/);
  assert.deepEqual(f.snapshot(), before);
  writeFileSync(f.material, '合成变化：无人值守');
  await reject({}, /artifact_changed/);
  f.call('pause', { expected_revision: 1, source: 'synthetic:pause' }, f.pm);
  await reject({}, /question_state/);
  f.call('resume', { expected_revision: 2, source: 'synthetic:resume' }, f.pm);
  await reject({}, /question_version/);
});

for (const mode of ['no', 'cancelled', 'unknown', 'changed', 'direct']) test(`WT4-CURRENT 合成 UI ${mode} 保留原题且不重复弹问`, async t => {
  const f = decisionDialog(t), ask = f.load();
  await ask('register', f.intent);
  if (mode !== 'direct') f.supply();
  const supplied = f.satisfy(), request = f.present();
  const pending = ask('first', request);
  assert.equal(f.task().questions[0].state, 'pending');
  if (mode === 'changed') writeFileSync(f.material, '合成变化：周一无人值守');
  if (mode === 'unknown') f.response.reject(new Error('合成 UI 失联'));
  else f.response.resolve(mode === 'cancelled' ? undefined : mode === 'no' ? 'no' : 'yes');
  const result = await pending;
  if (mode === 'changed') assert.match(result.content[0].text, /artifact_changed/);
  const [q] = f.task().questions;
  assert.equal(q.state, ({ changed: 'pending', no: 'answered', direct: 'answered' })[mode] ?? mode);
  if (mode === 'no') assert.equal(q.choice_id, 'no');
  assert.equal(f.task().current_run_id, supplied.current_run_id);
  assert.equal(f.task().state, mode === 'direct' ? 'ready' : 'waiting');
  assert.equal(f.notices().length, mode === 'direct' ? 1 : 0);
  assert.equal((await f.load()('retry', request)).isError, true);
  assert.equal(f.prompts.length, 1);
});

test('WT4-CURRENT 事务拒绝核对后过期的修订，不能只凭原题版本呈现', t => {
  const f = dualWait(t, { use: 'decision', provider: true });
  const checked = f.satisfy();
  f.call('coverage', { task_id: 'task', expected_revision: checked.revision, coverage: 'complete', source: 'synthetic:updated' }, f.pm);
  const before = f.snapshot();
  for (const expected_revision of [checked.revision, f.cb.open_revision, undefined]) {
    assert.throws(() => f.call('question-present', { ...f.cb, expected_revision }), /conflict/);
    assert.deepEqual(f.snapshot(), before);
  }
  f.present({ ...f.cb, expected_revision: f.task().revision });
  assert.equal(f.task().questions[0].state, 'pending');
});

test('WT4-CURRENT 原负责人断开绑定后不可沿旧身份呈现', t => {
  const f = dualWait(t, { use: 'decision', provider: true });
  const supplied = f.satisfy();
  f.call('native', { kind: 'session_shutdown', native_pid: 123, source: 'synthetic:disconnect' });
  const before = f.snapshot();
  assert.throws(() => f.present({ ...f.cb, expected_revision: supplied.revision }), /active_run|input_identity/);
  assert.deepEqual(f.snapshot(), before);
});

test('WT4-CURRENT 原请求存在未结效果时禁止呈现', t => {
  const f = dualWait(t, { use: 'decision', provider: true });
  f.call('operation', { task_id: 'task', expected_revision: f.task().revision, run_id: f.task().current_run_id,
    operation_ref: 'synthetic:unknown', outcome: 'unknown', evidence: '合成未结记录，无外部操作' }, f.pm);
  f.satisfy();
  const before = f.snapshot();
  assert.equal(f.reservation().active, true);
  assert.throws(() => f.present(f.cb), /active_run/);
  assert.deepEqual(f.snapshot(), before);
});

test('WT4-CURRENT 两个扩展进程同时请求同一版，合成 UI 总计只调用一次', async t => {
  const f = decisionDialog(t);
  await f.load()('register', f.intent);
  f.supply(); f.satisfy();
  const request = JSON.stringify(f.present());
  const code = `
    import taskRuntime from './task-runtime/omp-extension.mjs';
    const [id, session, request] = process.argv.slice(1);
    let tool, count = 0;
    taskRuntime({ on() {}, registerTool(row) { if (row.name === 'task_runtime') tool = row; },
      zod: { object: v => v, enum: v => v, string: () => ({ describe: v => v }) } });
    const ctx = { hasUI: true, sessionManager: { getSessionId: () => session, getSessionFile: () => process.env.HERDR_TASK_DB + '.' + session + '.jsonl' },
      ui: { input() { count++; return 'no'; } } };
    const start = Date.now();
    const result = await tool.execute(id, { command: 'question', request }, null, null, ctx);
    console.log(JSON.stringify({ id, pid: process.pid, start, end: Date.now(), count, error: result.isError && result.content[0].text }));`;
  const run = id => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', code, id, f.dev.session_id, request],
      (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
  });
  const results = await Promise.all([run('one'), run('two')]);
  t.diagnostic(JSON.stringify(results));
  const [winner, loser] = results.sort((a, b) => b.count - a.count);
  assert.ok(Math.max(winner.start, loser.start) < Math.min(winner.end, loser.end));
  assert.deepEqual([winner.count, loser.count], [1, 0]);
  assert.equal(winner.error, undefined);
  assert.match(loser.error, /question_identity|question_state|conflict/);
  const [q] = f.task().questions;
  assert.equal(q.host_request_id, `omp-tool:${f.dev.session_id}:${winner.id}`);
  assert.equal(q.choice_id, 'no');
  assert.deepEqual(f.notices(), []);
});

test('WT4-CURRENT 两个 CLI 竞争首次呈现，仅一笔 opening，重取原回执不重复呈现', async t => {
  const f = dualWait(t, { use: 'decision', provider: true });
  const { revision: expected_revision } = f.satisfy();
  const attempt = id => new Promise(resolve => {
    const child = execFile(process.execPath, ['task-runtime/cli.mjs', 'question-present', '--db', f.path],
      (error, stdout, stderr) => resolve({ id, pid: child.pid, error, stdout, stderr }));
    child.stdin.end(JSON.stringify({ ...f.cb, actor: f.dev, project_id: 'project', control_epoch: 0,
      operation_id: id, expected_revision, host_request_id: `synthetic:${id}` }));
  });
  const results = await Promise.all([attempt('first'), attempt('second')]);
  assert.equal(results.filter(r => !r.error).length, 1, results.map(r => r.stderr).join('\n'));
  const winner = results.find(r => !r.error), loser = results.find(r => r.error);
  assert.equal(JSON.parse(loser.stderr).error, 'question_identity');
  const [q] = f.task().questions, before = f.snapshot();
  assert.equal(q.state, 'opening');
  assert.equal(q.attempt, 1);
  assert.equal(q.host_request_id, `synthetic:${winner.id}`);
  assert.equal((await attempt(winner.id)).stdout, winner.stdout);
  assert.throws(() => f.present({ ...f.cb, host_request_id: q.host_request_id }), /question_state/);
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.notices(), []);
  t.diagnostic(JSON.stringify({ pids: results.map(r => r.pid), winner: winner.id, state: q.state, attempt: q.attempt }));
});

for (const first of ['决定', '材料']) test(`WT4-DUAL 合成${first}先到，原通知发现和新批次批准、竞争一领与交付`, async t => {
  const f = dualWait(t, { provider: true, result: true });
  const respond = () => f.answer({ operation_id: 'decision' }), supply = () => f.satisfy({ operation_id: 'material' });
  const [one, two] = first === '决定' ? [respond, supply] : [supply, respond];
  assert.equal(one().state, 'waiting');
  assert.deepEqual(f.notices(), []);
  assert.deepEqual(f.list(), []);
  const ready = two(), [d] = f.notices();
  assert.equal(ready.state, 'ready');
  assert.equal(f.notices().length, 1);
  assert.equal(d.event_id, first === '决定' ? 'material' : 'decision');
  assert.equal(d.sender, first === '决定' ? f.pm.address : f.dev.address);
  assert.equal(d.version, null);
  const original = f.s.get('delivery', ready.dependencies[0].delivery_id);
  assert.equal(original.fulfillment.event_id, 'material');
  const prior = f.snapshot();
  f.answer(); f.satisfy();
  assert.deepEqual(f.task(), ready);
  assert.deepEqual(f.notices(), [d]);
  assert.deepEqual(f.snapshot().slice(0, 2), prior.slice(0, 2));
  assert.equal(ready.questions[0].answer_event_id, 'decision');
  assert.equal(ready.runs[0].state, 'completed');
  await finishDual(t, f, first, ready, d, original);
});

async function finishDual(t, f, first, ready, d, original) {
  const native = { native_pid: process.pid, native_session_id: f.dev.session_id };
  f.call('native', { kind: 'session_start', ...native, source: 'synthetic:cli-parent' });
  for (const kind of ['input', 'prompt']) f.call('native', { kind, ...native, text: '合成核对选项和周一值守表',
    source: `synthetic:${kind}`, input_source: 'synthetic:callback' });
  const cli = (command, fields) => new Promise(resolve => {
    const child = execFile(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path],
      { env: { ...process.env, HC_TERMINAL_ID: f.dev.address } }, (error, stdout, stderr) =>
        resolve({ error, stdout, stderr, operation_id: fields.operation_id }));
    child.stdin.end(JSON.stringify({ project_id: 'project', control_epoch: 0, ...native, ...fields }));
  });
  const before = f.snapshot(), discovery = await cli('show', { own_deliveries: true });
  assert.equal(discovery.error, null, discovery.stderr);
  assert.deepEqual(f.snapshot(), before);
  const [item] = JSON.parse(discovery.stdout);
  assert.equal(item.delivery_id, digest([d.event_id, f.dev, 'dependency_resolved', null]));
  assert.equal(item.delivery_id, d.delivery_id);
  const pull = { delivery_id: item.delivery_id, pull: true, ...native };
  const pending = f.request(f.check, pull);
  const [view] = readTask(f.s, f.s.get('project', 'project'), 'show', { actor: f.pm, pending_input_approvals: true });
  assert.deepEqual(view.resume_check, f.check);
  const approved = f.approve(pending);
  assert.equal(approved.revision, ready.revision + 1);
  assert.equal(f.reservation().active, false);
  const fields = { ...pull, task_id: 'task', approval_id: approved.approval_id, expected_revision: approved.revision };
  const race = id => cli('claim', { ...fields, operation_id: id });
  const results = await Promise.all([race('left'), race('right')]);
  assert.equal(results.filter(r => !r.error).length, 1, results.map(r => r.stderr).join('\n'));
  const winner = results.find(r => !r.error), loser = results.find(r => r.error);
  assert.equal(JSON.parse(loser.stderr).error, 'conflict');
  for (const rows of f.snapshot().slice(1)) assert.deepEqual(rows.filter(r => ['left', 'right'].includes(r.id)).map(r => r.id), [winner.operation_id]);
  const claimed = JSON.parse(winner.stdout), run = claimed.runs.at(-1), committed = f.snapshot();
  assert.equal((await race(winner.operation_id)).stdout, winner.stdout);
  assert.deepEqual(f.snapshot(), committed);
  assert.deepEqual(claimed.runs.slice(0, -1), ready.runs);
  assert.equal(run.previous_run_id, ready.current_run_id);
  assert.equal(run.purpose, 'work');
  assert.equal(run.input_approval_ref, approved.approval_ref);
  assert.equal(f.reservation().active, true);
  assert.equal(f.reservation().delivery_id, d.delivery_id);
  const [dep] = claimed.dependencies, [q] = claimed.questions;
  const check = `${q.question_id} ${q.choice_id} ${q.brief.resume.next_action}，按 ${dep.id} ${dep.version} ${dep.evidence} 排班：${readFileSync(f.material, 'utf8')}`;
  writeFileSync(join(f.dir, 'plan.md'), check, { flag: 'wx' });
  const delivery = await cli('deliver', { task_id: 'task', run_id: run.run_id, expected_revision: claimed.revision,
    artifact: 'plan.md', version: 'plan-v1', check, remaining: [], operation_id: 'submit' });
  assert.equal(delivery.error, null, delivery.stderr);
  const delivered = JSON.parse(delivery.stdout), [artifact] = delivered.artifacts;
  assert.equal(artifact.sha256, createHash('sha256').update(check).digest('hex'));
  assert.match(check, /switch yes 编写周一切换说明.*status-v1.*周一上午甲组/);
  assert.equal(f.reservation().active, false);
  assert.deepEqual(f.s.get('delivery', original.delivery_id), original);
  assert.deepEqual(f.notices()[0].fulfillment, { event_id: 'submit', version: 'plan-v1' });
  const reviews = f.s.all('delivery').filter(row => row.task_id === 'task' && row.action === 'review');
  assert.equal(reviews.length, 1);
  f.input('input', f.qa); f.input('prompt', f.qa);
  const reviewFields = { task_id: 'task', native_pid: 123, native_session_id: f.qa.session_id };
  const handoff = { ...reviewFields, pull: true, delivery_id: reviews[0].delivery_id };
  const approval = f.approve(f.call('input-await', { ...handoff, expected_revision: delivered.revision, timeout_ms: 5000 }, f.qa));
  const review = f.call('claim', { ...handoff, expected_revision: approval.revision, approval_id: approval.approval_id }, f.qa);
  assert.equal(readFileSync(join(f.dir, review.artifacts[0].artifact), 'utf8'), check);
  assert.equal(review.artifacts[0].sha256, artifact.sha256);
  const done = f.call('review', { ...reviewFields, run_id: review.current_run_id, expected_revision: review.revision,
    version: artifact.version, result: 'pass', covered: ['R1'], evidence: '合成核对周一选项、值守材料版本与实际产物' }, f.qa);
  assert.equal(done.state, 'done');
  assert.deepEqual(done.questions, ready.questions);
  assert.deepEqual(done.dependencies, ready.dependencies);
  assert.ok(f.s.all('delivery').every(row => !row.attempt && !row.host_evidence && !row.consumption));
  assert.equal(f.s.get('project', 'project').enabled, false);
  t.diagnostic(JSON.stringify({ first, original: original.delivery_id, notice: d.delivery_id, event: d.event_id, sender: d.sender,
    work: f.run_id, previous: run.previous_run_id, winner: winner.operation_id, run: run.run_id, check, sha256: artifact.sha256,
    review: done.reviews[0].event_id, state: done.state }));
}

test('WT4-DUAL 合成明确拒绝保留原意，不能因已答而生成恢复通知', t => {
  const f = dualWait(t);
  f.answer({ answer: 'no' }); f.satisfy();
  assert.equal(f.task().questions[0].choice_id, 'no');
  assert.equal(f.task().state, 'waiting');
  assert.deepEqual(f.notices(), []);
});

test('WT4-DUAL 缺少决定必需材料时不能呈现、回答或执行', t => {
  const f = dualWait(t, { use: 'decision' }), before = f.snapshot();
  assert.throws(() => f.present(f.cb), /question_material/);
  assert.throws(() => f.answer(), /question_state|question_identity/);
  assert.deepEqual(f.snapshot(), before);
});

test('WT4-DUAL 许可映射入摘要，展示逐项后果，错版或歧义拒绝', t => {
  const f = dualWait(t), { brief } = f, question = f.task().questions[0].question;
  const normalize = changes => normalizeBrief(question, { ...brief, resume: { ...brief.resume, ...changes } });
  const body = displayBrief(normalize({}));
  assert.match(body, /仅执行所需：status status-v1/);
  assert.match(body, /同意.*允许下一步/);
  assert.match(body, /拒绝.*不允许下一步/);
  for (const changes of [{ allow_choices: ['no'] }, { next_action: '另写说明' }, { material_use: 'decision' }])
    assert.notEqual(briefDigest(normalize({})), briefDigest(normalize(changes)));
  for (const allow_choices of [['yes', 'yes'], ['absent'], ['同意'], undefined])
    assert.throws(() => normalize({ allow_choices }), /question_brief/);
  for (const changes of [{ dependency_id: 'other' }, { version: 'v0' }])
    assert.throws(() => f.open('bad', { supersedes: 'switch', change: '错误版', brief: normalize(changes) }), /question_version/);
  assert.throws(() => f.satisfy({ version: 'v0' }), /dependency_mismatch/);
  assert.throws(() => f.satisfy({ next_action: '改为直接切换' }), /question_version/);
  assert.deepEqual(f.notices(), []);
});

test('WT4-DUAL 决定必需材料先核实，提供者完成后只允许原题首次呈现', t => {
  const f = dualWait(t, { use: 'decision' });
  assert.equal(f.satisfy().state, 'waiting');
  f.present(f.cb);
  assert.equal(f.answer().state, 'ready');
  assert.equal(f.list().length, 1);
  const blocked = dualWait(t, { use: 'decision', provider: true });
  const before = blocked.snapshot();
  assert.throws(() => blocked.present(blocked.cb), /active_run/);
  assert.deepEqual(blocked.snapshot(), before);
  const supplied = blocked.satisfy();
  assert.deepEqual(supplied.runs.map(r => r.state), ['waiting', 'completed']);
  assert.equal(supplied.current_run_id, supplied.runs[1].run_id);
  assert.doesNotThrow(() => blocked.present({ ...blocked.cb, expected_revision: supplied.revision }));
  assert.deepEqual(blocked.task().runs, supplied.runs);
  assert.deepEqual(blocked.notices(), []);
  const changed = dualWait(t, { use: 'decision' });
  changed.satisfy(); changed.present(changed.cb);
  writeFileSync(changed.material, '合成变更：周一无人值守');
  assert.throws(() => changed.answer(), /artifact_changed/);
  assert.equal(changed.task().questions[0].state, 'pending');
});

test('WT4-DUAL 缺映射、拒绝、关闭、无回复、未齐或暂停恢复均不能通用领取', t => {
  for (const mode of ['missing', 'no', 'cancelled', 'unknown', 'pending', 'no-material', 'paused']) {
    const f = dualWait(t, { mapped: mode !== 'missing' });
    if (mode === 'paused') f.call('pause', { expected_revision: 1, source: 'synthetic:pause' }, f.pm);
    if (mode !== 'no-material') f.satisfy();
    if (['cancelled', 'unknown'].includes(mode)) f.call('question-unknown', { ...f.cb, cancelled: mode === 'cancelled' });
    else if (mode !== 'pending') f.answer({ answer: mode === 'no' ? 'no' : 'yes' });
    if (mode === 'paused') {
      f.call('resume', { expected_revision: 2, source: 'synthetic:resume' }, f.pm);
      assert.equal(f.task().questions[0].choice_applicable, false);
      assert.equal(f.task().questions[0].answer_event_id, undefined);
    }
    const before = f.snapshot();
    assert.equal(f.task().state, 'waiting', mode);
    assert.deepEqual(f.notices(), []);
    assert.deepEqual(f.list(), []);
    assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: f.task().revision }), /state|question_pending/);
    assert.deepEqual(f.snapshot(), before);
  }
});

test('WT4-DUAL 同运行改版只认新问题，旧晚答和重复不能改换事件', t => {
  const f = dualWait(t, { replace: true });
  f.answer({ ...f.original, answer: 'no' });
  assert.throws(() => f.answer({ brief_digest: f.original.brief_digest }), /question_version/);
  f.satisfy();
  assert.deepEqual(f.notices(), []);
  const ready = f.answer({ operation_id: 'valid' }), [old, current] = ready.questions;
  assert.equal(old.late_answer.choice_applicable, false);
  assert.equal(old.answer_event_id, undefined);
  assert.equal(current.answer_event_id, 'valid');
  assert.equal(f.list().length, 1);
  assert.throws(() => f.answer({ answer: 'no' }), /operation_conflict/);
  assert.throws(() => f.satisfy({ evidence: 'other' }), /operation_conflict/);
  f.answer(); f.satisfy();
  assert.deepEqual(f.task(), ready);
  assert.equal(f.notices().length, 1);
});

test('WT4-DUAL 旧提示、缺核对、依据改变、错交接或未知运输不得绕行', t => {
  const f = dualWait(t);
  f.input(); f.answer(); f.satisfy();
  assert.throws(() => f.request(), /input_batch/);
  f.input('input'); f.input();
  const before = f.snapshot(), task = f.task(), fields = { task_id: 'task', expected_revision: task.revision };
  for (const patch of [{ conclusion: 'changed' }, { choice_id: 'no' }, { next_action: '切换' }, { evidence: 'other' },
    { brief_digest: 'old' }, { sha256: 'old' }]) assert.throws(() => f.request({ ...f.check, ...patch }), /decision_basis/);
  assert.throws(() => f.request(null), /decision_basis/);
  assert.throws(() => f.request(f.check, {}), /delivery_required/);
  assert.throws(() => f.call('claim', fields), /delivery_required/);
  assert.throws(() => f.call('claim', { ...fields, delivery_id: f.pull().delivery_id }), /delivery_required/);
  assert.throws(() => f.call('claim', { ...fields, ...f.pull() }), /stale_delivery/);
  assert.throws(() => f.call('claim', { ...fields, ...f.pull(), approval_id: 'synthetic:old' }), /stale_delivery/);
  assert.throws(() => f.call('claim', { ...fields, pull: true, delivery_id: task.dependencies[0].delivery_id }), /identity/);
  assert.deepEqual(f.snapshot(), before);
  for (const state of ['held', 'unknown']) {
    const held = dualWait(t); held.answer(); held.satisfy();
    held.s.dispatchUpdate(held.pull().delivery_id, state);
    assert.deepEqual(held.list(), []);
    assert.throws(() => held.call('claim', { task_id: 'task', expected_revision: held.task().revision }), /delivery_required/);
  }
});

test('WT4-DUAL 材料在申请、批准、领取和交付前漂移，旧批准、限制变化与未结效果均阻断', t => {
  for (const stage of ['request', 'approve', 'claim', 'input', 'constraint', 'deliver', 'unknown']) {
    const f = dualWait(t); f.answer(); f.satisfy(); f.input('input'); f.input();
    const pending = stage !== 'request' && f.request();
    const approved = pending && stage !== 'approve' && f.approve(pending);
    const claim = () => f.call('claim', { task_id: 'task', expected_revision: f.task().revision, ...f.pull(),
      approval_id: approved.approval_id, native_pid: 123, native_session_id: f.dev.session_id });
    const claimed = ['deliver', 'unknown'].includes(stage) && claim();
    if (stage === 'input') f.input();
    else if (stage === 'constraint') f.call('constraint', { task_id: 'task', expected_revision: approved.revision,
      text: '合成限制变更', source: 'synthetic:restriction' }, f.pm);
    else if (stage === 'unknown') f.call('operation', { task_id: 'task', run_id: claimed.current_run_id,
      expected_revision: claimed.revision, operation_ref: 'synthetic:effect', outcome: 'unknown', evidence: 'synthetic:unsettled' });
    else writeFileSync(f.material, '合成变更：周一无人值守');
    const audits = stage === 'approve' && f.audits(), before = f.snapshot();
    assert.throws(() => {
      if (stage === 'request') return f.request();
      if (stage === 'approve') return f.call('input-approve', { task_id: 'task', ...audits, approval_id: pending.approval_id,
        expected_revision: f.task().revision, native_pid: 123, native_session_id: f.pm.session_id, source: 'synthetic:checked' }, f.pm);
      if (!claimed) return claim();
      return f.call('deliver', { task_id: 'task', run_id: claimed.current_run_id, expected_revision: f.task().revision,
        native_pid: 123, native_session_id: f.dev.session_id, version: 'v1', artifact: 'plan.md', check: 'synthetic:test', remaining: [] });
    }, /artifact_changed|stale_delivery|input_batch/, stage);
    assert.deepEqual(f.snapshot(), before);
    assert.equal(f.reservation().active, !!claimed);
    assert.equal(f.task().questions[0].answer, 'yes');
  }
});

test('WT4-DUAL 决定必需材料不能把已变化的生产文件登记为同版依据', t => {
  const f = dualWait(t, { use: 'decision', result: true });
  writeFileSync(f.material, '合成变更：周一无人值守');
  const before = f.snapshot();
  assert.throws(() => f.satisfy(), /artifact_changed/);
  assert.deepEqual(f.snapshot(), before);
  assert.throws(() => f.present(f.cb), /question_material/);
});

test('WT4-DUAL 材料先到后同工作合法改版，重核原件且不重复索取', t => {
  const f = dualWait(t, { result: true });
  f.satisfy();
  const next = f.open('new', { supersedes: 'switch', change: '周一只在上午值守', brief: { ...f.brief, scope: '合成周一上午' } });
  f.present(next);
  f.answer({ answer: 'no' });
  const ready = f.answer(next);
  assert.equal(ready.questions[0].late_answer.choice_applicable, false);
  assert.equal(ready.questions[1].choice_applicable, true);
  assert.equal(ready.dependencies[0].result_revision, 3);
  assert.equal(f.notices().length, 1);
  assert.equal(f.list().length, 1);
  f.input();
  assert.throws(() => f.request(), /decision_basis/);
  assert.ok(f.approve(f.request({ ...f.check, brief_digest: next.brief_digest })).approval_ref);
});

const syntheticHost = {
  inspect: async () => ({ valid: true, state: 'idle', source: 'synthetic:host inspection' }),
  send: async () => ({ started: true, turn: 1 }),
};

async function acceptedHandoff(t, action, notify = false) {
  const f = setup(t, notify);
  f.call('enable', { expected_revision: 1, source: 'synthetic:enable' }, f.pm);
  if (action === 'review') {
    const task = f.call('claim', { task_id: 'task', expected_revision: 1 });
    f.call('deliver', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
      version: 'v1', artifact: 'synthetic:build', check: 'synthetic:checks', remaining: [] });
  } else {
    const task = f.call('wait', { task_id: 'task', expected_revision: 1, dependency_id: 'dependency', provider: f.pm.address,
      condition: 'synthetic:manual condition', version: 'v1', request: 'synthetic:request' });
    f.call('satisfy', { task_id: 'task', expected_revision: task.revision, dependency_id: 'dependency', version: 'v1',
      evidence: 'synthetic:evidence', next_action: 'synthetic:continue' }, f.pm);
  }
  await dispatch(f.s, syntheticHost, 'project');
  const delivery = f.s.all('delivery').find(d => d.action === action);
  assert.equal(delivery?.state, 'host_accepted');
  const actor = action === 'review' ? f.qa : f.dev;
  f.input('input', actor); f.input('prompt', actor);
  const approval = f.request(actor, { delivery_id: delivery.delivery_id });
  const approved = f.approve(approval);
  const claim = (fields = {}, member = actor) => f.call('claim', { task_id: 'task', expected_revision: f.s.get('task', 'task').revision,
    delivery_id: delivery.delivery_id, approval_id: approval.approval_id, ...fields }, member);
  return { ...f, actor, approval, approved, delivery, claim };
}

test('WIRING2 只在一次精确批准后由原收件人领取已接受的评审或依赖解除交接', async t => {
  for (const action of ['review', 'dependency_resolved']) {
    const f = await acceptedHandoff(t, action);
    assert.equal(f.approved.revision, f.delivery.revision + 1);
    assert.throws(() => f.claim({ approval_id: undefined }), /stale_delivery/);
    assert.throws(() => f.claim({}, f.pm), /identity/);
    const count = f.s.all('delivery').length;
    const claimed = f.claim(), saved = f.s.get('delivery', f.delivery.delivery_id);
    assert.equal(saved.revision, f.delivery.revision);
    assert.equal(saved.attempt, f.delivery.attempt);
    assert.deepEqual(saved.host_evidence, f.delivery.host_evidence);
    assert.equal(saved.state, 'claimed');
    assert.equal(saved.run_id, claimed.current_run_id);
    assert.equal(saved.input_approval_ref, f.approved.approval_ref);
    assert.equal(saved.claimed_from_revision, f.approved.revision);
    assert.equal(f.s.all('delivery').length, count);
    assert.throws(() => f.claim(), /stale_delivery/);
  }
});

test('WIRING2 新输入、额外 revision、陈旧批准和未知效果均不改原交接或创建 run', async t => {
  for (const change of ['input', 'constraint', 'wrong_approval', 'unknown']) {
    const f = await acceptedHandoff(t, 'review');
    if (change === 'input') f.input('prompt', f.qa);
    if (change === 'constraint') f.call('constraint', { task_id: 'task', expected_revision: f.approved.revision,
      text: 'synthetic:changed constraints', source: 'synthetic:parent' }, f.pm);
    if (change === 'unknown') f.s.put('delivery', f.delivery.delivery_id, { ...f.delivery, state: 'unknown' });
    const before = { deliveries: f.s.all('delivery'), runs: f.s.get('task', 'task').runs };
    assert.throws(() => f.claim(change === 'wrong_approval' ? { approval_id: 'synthetic:other approval' } : {}), /stale_delivery|input_batch|input_material/);
    assert.deepEqual({ deliveries: f.s.all('delivery'), runs: f.s.get('task', 'task').runs }, before);
  }
});

async function reviewedTask(t, notify) {
  const f = await acceptedHandoff(t, 'review', notify), claimed = f.claim();
  const pass = { operation_id: 'synthetic:independent-pass', task_id: 'task', expected_revision: claimed.revision,
    run_id: claimed.current_run_id, version: 'v1', result: 'pass', covered: claimed.acceptance, evidence: 'synthetic:independent evidence' };
  const done = f.call('review', pass, f.qa);
  assert.deepEqual(f.call('review', pass, f.qa), done);
  const notices = f.s.all('delivery').filter(d => d.action === 'parent_result');
  assert.equal(notices.length, notify ? 1 : 0);
  return { ...f, done, notice: notices[0], pass };
}

function resultInputs(t, verify) {
  const { s, call, pm, dev, qa, path } = fixture(t);
  const project = () => s.get('project', 'project');
  const show = (actor, fields) => readTask(s, project(), 'show', { actor, ...fields });
  const marker = 'synthetic:copied private input';
  const native = (kind, actor = pm, fields = {}) => call('native', { native_pid: 123, kind, source: 'synthetic:callback',
    ...(['input', 'prompt'].includes(kind) ? { text: marker, input_source: 'synthetic:copy' } : {}), ...fields }, actor);
  function notice(task_id) {
    const job = (command, actor, fields) => call(command, { task_id, expected_revision: s.get('task', task_id)?.revision ?? 0, ...fields }, actor);
    job('create', pm, { owner: dev.address, reviewer: qa.address, notify_parent_result: true,
      goal: task_id, acceptance: ['check'], source: 'synthetic:request', next_action: 'work' });
    const work = job('claim', dev);
    job('deliver', dev, { run_id: work.current_run_id, version: 'v1', artifact: `synthetic:${task_id}`, check: 'check', remaining: [] });
    const delivery = action => s.all('delivery').find(d => d.task_id === task_id && d.action === action);
    const review = job('claim', qa, { delivery_id: delivery('review').delivery_id });
    job('review', qa, { run_id: review.current_run_id, version: 'v1', result: 'pass', covered: ['check'], evidence: 'synthetic:pass' });
    const { delivery_id } = delivery('parent_result');
    s.dispatchUpdate(delivery_id, 'dispatching');
    return s.dispatchUpdate(delivery_id, 'host_accepted', { turn: 42, source: 'synthetic:transport' });
  }
  const confirm = (d, fields = {}) => call('result-confirm', { task_id: d.task_id, delivery_id: d.delivery_id,
    review_event_id: d.event_id, version: d.version, expected_revision: d.revision, native_pid: 123,
    native_session_id: pm.session_id, source: 'synthetic:checked', ...fields }, pm);
  call('enable', { expected_revision: project().revision, source: 'synthetic:test' }, pm);
  try {
    native('session_start'); native('session_start', qa);
    verify({ s, pm, dev, qa, path, native, notice, confirm, show, marker });
  } finally { call('disable', { expected_revision: project().revision, source: 'synthetic:close' }, pm); }
}

test('RESULT-INPUT 同版双结果只绑定本人本批，复制同文与重试不换绑或扩权', t => {
  resultInputs(t, ({ s, pm, dev, qa, native, notice, confirm, show, marker }) => {
    const results = [];
    for (const task_id of ['B', 'A']) {
      const d = notice(task_id), scope = { task_id, delivery_id: d.delivery_id };
      for (const actor of [pm, qa]) { native('input', actor); native('prompt', actor); }
      const audit = { audit: 'inputs', operation_id: `audit-${task_id}`, purpose: 'synthetic:compare' };
      const batch = show(pm, audit).filter(e => e.member.address === pm.address).slice(-2);
      assert.ok(batch.every(e => e.text === marker && e.task_id === null));
      const events = s.events().filter(e => e.kind === 'native' && e.actor.address === pm.address).slice(-2)
        .map(({ event_id }, i) => ({ event_id, kind: batch[i].kind, sequence: batch[i].sequence }));
      const result = confirm(d, { operation_id: `confirm-${task_id}`, processing_input: { batch_hash: 'untrusted' } });
      assert.deepEqual(result.consumption.processing_input, { status: 'linked', events, batch_hash: digest(batch) });
      assert.deepEqual(show(pm, scope).consumption, result.consumption);
      assert.deepEqual(show(qa, scope).consumption, result.consumption);
      assert.throws(() => show(dev, scope), { code: 'delivery_scope' });
      assert.throws(() => show(qa, audit), { code: 'private_audit' });
      assert.ok(!JSON.stringify([result, show(qa, scope), s.events()]).includes(marker));
      results.push(result);
      native('agent_end');
    }
    assert.notEqual(results[0].consumption.processing_input.batch_hash, results[1].consumption.processing_input.batch_hash);
    native('input'); native('prompt');
    for (const d of results) {
      assert.deepEqual(confirm(d), d);
      assert.deepEqual(confirm(d, { operation_id: `confirm-${d.task_id}`, processing_input: { batch_hash: 'untrusted' } }), d);
      assert.deepEqual(show(pm, { delivery_id: d.delivery_id }).consumption, d.consumption);
    }
    assert.equal(s.events().filter(e => e.kind === 'result-confirm').length, 2);
    assert.deepEqual(s.all('input-approval'), []);
    t.diagnostic(JSON.stringify(results.map(d => ({ task_id: d.task_id, delivery_id: d.delivery_id, consumption: d.consumption }))));
  });
});

test('RESULT-INPUT 无可核批次仍按原规则签收，明确未关联且后续不可补绑', t => {
  resultInputs(t, ({ s, pm, path, native, notice, confirm }) => {
    const modes = ['empty', 'before-send', 'ended', 'turn-stop', 'rebound', 'incomplete', 'pending', 'unreadable'];
    for (const mode of modes) {
      if (mode === 'before-send') { native('input'); native('prompt'); }
      const d = notice(mode);
      if (!['empty', 'before-send'].includes(mode)) { native('input'); native('prompt'); }
      if (mode === 'ended') native('agent_end');
      if (mode === 'turn-stop') native('turn_end', pm, { stop_reason: 'stop' });
      if (mode === 'rebound') native('session_start');
      if (mode === 'unreadable') writeFileSync(inputJournalPath(path, 'project', pm.session_id), '{');
      if (mode === 'incomplete') native('input');
      if (mode === 'pending') writeFileSync(inputJournalPath(path, 'project', pm.session_id), JSON.stringify([
        { session: pm.session_id, fields: { kind: 'input', operation_id: 'pending', source: 'synthetic:pending', text: 'pending' } }]));
      assert.throws(() => confirm(d, { native_pid: 999 }), { code: 'input_identity' });
      assert.throws(() => confirm(d, { review_event_id: 'other' }), { code: 'result_delivery' });
      assert.equal(s.get('delivery', d.delivery_id).consumption, undefined);
      const result = confirm(d, { processing_input: { status: 'linked' } });
      assert.deepEqual(result.consumption.processing_input, { status: 'unlinked' }, mode);
      native('agent_end'); native('input'); native('prompt');
      assert.deepEqual(confirm(d), result);
      native('agent_end');
    }
    assert.equal(s.events().filter(e => e.kind === 'result-confirm').length, modes.length);
    assert.deepEqual(s.all('input-approval'), []);
  });
});

test('WIRING3 独立通过原子地产生一份通知，宿主接收和 parent 本人消费分别留证且任务保持 done', async t => {
  const f = await reviewedTask(t, true);
  const { delivery_id, revision, version, event_id } = f.notice;
  const fields = { task_id: 'task', expected_revision: revision, delivery_id, version, review_event_id: event_id,
    source: 'synthetic:parent checked the committed review', native_pid: 123, native_session_id: f.pm.session_id };
  const acknowledge = (changes = {}, actor = f.pm) => f.call('result-confirm', { ...fields, ...changes }, actor);
  assert.throws(() => acknowledge(), /result_delivery/);
  const sent = [];
  const host = { ...syntheticHost, send: async (d, message) => {
    sent.push(d.delivery_id); assert.match(message, /result-confirm/); assert.doesNotMatch(message, /claim/);
    return { started: true, turn: 2 };
  } };
  await dispatch(f.s, host, 'project'); await dispatch(f.s, host, 'project');
  assert.deepEqual(sent, [delivery_id]);
  const accepted = f.s.get('delivery', delivery_id);
  assert.equal(accepted.state, 'host_accepted'); assert.equal(accepted.consumption, undefined);
  assert.throws(() => acknowledge({ version: 'v2' }), /result_delivery/);
  assert.throws(() => acknowledge({}, f.qa), /role|input_identity/);
  assert.throws(() => f.call('claim', { task_id: 'task', expected_revision: revision, delivery_id }, f.pm), /terminal/);
  const consumed = acknowledge();
  assert.deepEqual(acknowledge(), consumed);
  assert.equal(consumed.state, 'fulfilled');
  assert.equal(consumed.run_id, null);
  assert.equal(consumed.consumption.review_event_id, event_id);
  assert.deepEqual(consumed.consumption.actor, f.pm);
  assert.deepEqual(consumed.host_evidence, accepted.host_evidence);
  assert.equal(f.s.events().filter(e => e.kind === 'result-confirm').length, 1);
  assert.deepEqual(f.s.get('task', 'task'), f.done);
  await reviewedTask(t, false);
});

test('WIRING3 暂停和发送不明保全原通知，禁止确认或再发', async t => {
  for (const change of ['pause', 'unknown', 'parent']) {
    const f = await reviewedTask(t, true);
    const p = f.s.get('project', 'project');
    if (change === 'pause') f.call('pause', { expected_revision: p.revision, source: 'synthetic:pause' }, f.pm);
    if (change === 'parent') f.s.put('project', p.project_id, { ...p, parent: f.dev });
    let sends = 0;
    const host = { ...syntheticHost, send: async () => { sends++; throw Error('synthetic:receipt unknown'); } };
    await dispatch(f.s, host, 'project'); await dispatch(f.s, host, 'project');
    assert.equal(sends, change === 'unknown' ? 1 : 0);
    const current = f.s.get('delivery', f.notice.delivery_id);
    assert.equal(current.state, change === 'unknown' ? 'unknown' : 'superseded');
    assert.throws(() => f.call('result-confirm', { task_id: 'task', expected_revision: f.done.revision,
      delivery_id: current.delivery_id, version: current.version, review_event_id: current.event_id,
      source: 'synthetic:parent check', native_pid: 123, native_session_id: f.pm.session_id }, f.pm), /result_delivery|role/);
    assert.throws(() => f.call('redeliver', { task_id: 'task', expected_revision: f.done.revision, delivery_id: current.delivery_id,
      outcome: 'not_sent', evidence: 'synthetic:untrusted' }, f.pm), { code: change === 'parent' ? 'role' : 'terminal' });
    assert.deepEqual(f.s.get('delivery', current.delivery_id), current);
    assert.deepEqual(f.s.get('task', 'task'), f.done);
  }
});

async function nativeWiring(t, pull, fields = {}, qaTools = 'read') {
  const f = fixture(t), dir = dirname(f.path), members = [f.pm, f.dev, f.qa];
  const env = { ...process.env };
  t.after(() => {
    for (const key of ['PATH', 'HC_TERMINAL_ID', 'HERDR_TASK_DB', 'HERDR_TASK_PROJECT', 'HERDR_TASK_TOOLS']) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
  });
  // 合成宿主仅回答身份查询。投递由下方独立替身记录。CLI、事件和数据库走真实路径。
  const terminals = Object.fromEntries(members.map(m => [m.address, {
    created_ms: m.created_ms, state: 'live', parent: f.pm.address, address: m.address,
    status: { app: 'omp', state: 'idle' }, foreground: { pid: process.pid, cwd: dir },
  }]));
  writeFileSync(join(dir, 'hc'), `#!${process.execPath}\nconst terminals = ${JSON.stringify(terminals)};\nconst args = process.argv.slice(2);\nif (args[0] === 'server' && args[1] === 'status') console.log(JSON.stringify({ core: { id: 'isolated' }, version: 'synthetic' }));\nelse if (args[0] === 'get' && terminals[args[1]]) console.log(JSON.stringify(terminals[args[1]]));\nelse process.exit(1);\n`, { mode: 0o700 });
  process.env.PATH = `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`;
  process.env.HERDR_TASK_DB = f.path; process.env.HERDR_TASK_PROJECT = 'project';
  const makeAdapter = async member => {
    process.env.HERDR_TASK_TOOLS = member === f.qa ? qaTools : 'read';
    const handlers = new Map(), tools = {};
    const ctx = { sessionManager: { getSessionId: () => member.session_id, getSessionFile: () => `${f.path}.${member.session_id}.jsonl` },
      ui: { notify: message => assert.fail(message) } };
    taskRuntime({ on: (event, handler) => handlers.set(event, handler), setActiveTools: async () => {}, registerTool: tool => { tools[tool.name] = tool; },
      zod: { object: schema => ({ ...schema, strict: () => schema }), enum: values => values, string: () => ({ describe: value => value }) } });
    const fire = (event, payload) => {
      process.env.HC_TERMINAL_ID = member.address;
      return handlers.get(event)(payload, ctx);
    };
    await fire('session_start', {});
    const run = async (command, fields = {}) => {
      process.env.HC_TERMINAL_ID = member.address;
      const result = await tools.task_runtime.execute(command, { command, request: JSON.stringify({ ...fields,
        control_epoch: f.s.get('project', 'project').control_epoch }) }, null, null, ctx);
      assert.notEqual(result.isError, true, result.content[0].text);
      if (['claim', 'deliver', 'review'].includes(command)) {
        const text = result.content[0].text, receipt = JSON.parse(text);
        assert.equal(receipt.task_id, fields.task_id);
        assert.equal(receipt.revision, fields.expected_revision + 1);
        assert.equal(receipt.current_run_id, command === 'claim' ? result.details.runs.at(-1).run_id : fields.run_id);
        if (command === 'claim' && fields.delivery_id) assert.equal(receipt.delivery_id, fields.delivery_id);
        if (command === 'claim' && fields.pull && receipt.state === 'review') {
          assert.equal(receipt.review_binding.matches_request, true);
          assert.equal(receipt.review_binding.version, result.details.artifacts.at(-1).version);
        }
        if (command !== 'claim') assert.equal(receipt.version, fields.version);
        if (command === 'review') assert.equal(receipt.result, fields.result);
        assert.ok(Buffer.byteLength(text) < 1024, `fixture ${command} receipt exceeded 1 KiB`);
      }
      return result.details;
    };
    const prompt = text => {
      fire('input', { text, source: 'synthetic:host' });
      fire('before_agent_start', { reason: 'prompt', prompt: text });
    };
    return { member, run, prompt, fire, tools, ctx };
  };
  const parent = await makeAdapter(f.pm), dev = await makeAdapter(f.dev), qa = await makeAdapter(f.qa);
  await parent.run('activate', { expected_revision: 1, source: 'synthetic:activate' });
  if (!pull) await parent.run('enable', { expected_revision: 2, source: 'synthetic:enable' });
  const initial = await parent.run('create', { task_id: 'task', expected_revision: 0, goal: 'synthetic:goal', source: 'synthetic:request',
    owner: dev.member.address, reviewer: qa.member.address, next_action: 'synthetic:work', acceptance: ['R1'], notify_parent_result: true, ...fields });
  const approveAndClaim = async (seat, task, delivery, claim = fields => seat.run('claim', fields)) => {
    const manual = pull && !task;
    seat.prompt(`synthetic:${manual ? 'my deliveries' : delivery?.action ?? 'initial work'}`);
    if (manual) {
      [delivery] = await seat.run('show', { own_deliveries: true });
      assert.equal(delivery.state, 'queued');
      task = await seat.run('show', { task_id: delivery.task_id });
      assert.equal(task.artifacts.at(-1)?.version ?? null, delivery.version);
    }
    const handoff = { delivery_id: delivery?.delivery_id, ...(manual ? { pull: true } : {}) };
    const seen = new Promise(resolve => {
      const watcher = watch(dir, (_event, name) => {
        if (name === `${basename(f.path)}.input-approval-event`) { watcher.close(); resolve(); }
      });
      t.after(() => watcher.close());
    });
    const waiting = seat.run('input-await', { task_id: task.task_id, expected_revision: task.revision, timeout_ms: 15000, ...handoff });
    await Promise.race([seen, waiting.then(() => assert.fail('审批前原工具返回'))]);
    parent.prompt('synthetic:operator asks parent to inspect the pending batch');
    const [pending] = await parent.run('show', { pending_input_approvals: true });
    assert.equal(pending.member.session_id, seat.member.session_id);
    const input_audit_id = `synthetic:project-inputs:${pending.approval_id}`, pending_audit_id = `synthetic:pending-inputs:${pending.approval_id}`;
    const inputs = await parent.run('show', { audit: 'inputs', purpose: 'Verify original input and prompt order', operation_id: input_audit_id });
    const current = inputs.filter(row => row.member.address === seat.member.address && row.task_id === null).slice(-2);
    assert.deepEqual(current.map(row => row.kind), ['input', 'prompt']);
    assert.deepEqual(pending.inputs.map(row => row.sequence), current.map(row => row.sequence));
    assert.ok(inputs.some(row => row.member.address === f.pm.address));
    const journal = await parent.run('show', { audit: 'pending', purpose: 'Verify input journal', operation_id: pending_audit_id });
    assert.deepEqual(journal.snapshot.events, []);
    const approved = await parent.run('input-approve', { task_id: task.task_id, expected_revision: task.revision,
      approval_id: pending.approval_id, input_audit_id, pending_audit_id, source: 'synthetic:parent checked original input' });
    assert.deepEqual(await waiting, approved);
    assert.equal(f.s.get('task', task.task_id).current_run_id, task.current_run_id);
    if (manual) {
      assert.equal(pending.pull, true);
      assert.equal(pending.delivery_id, handoff.delivery_id);
    }
    const claimed = await claim({ task_id: task.task_id, expected_revision: approved.revision, approval_id: approved.approval_id, ...handoff });
    assert.ok(claimed.runs.at(-1).material);
    const tool = { toolName: 'read', toolCallId: `synthetic:tool:${claimed.current_run_id}` };
    assert.equal(seat.fire('tool_call', tool), undefined);
    seat.fire('tool_result', tool);
    return claimed;
  };
  return { f, dir, parent, dev, qa, initial, approveAndClaim };
}

test('OMP review-read-grant: p0 原 QA 重领 v5 后 task_check 仅增读四个文件', { skip: process.platform !== 'darwin', timeout: 90000 }, async t => {
  const task_id = 'p0', entry = 'test/video-to-3d/initial_network.py';
  const { f, dir, parent, dev, qa, initial, approveAndClaim } = await nativeWiring(t, true, {
    task_id, resources: [dirname(entry)], contract: { capabilities: [{ name: 'python-test', version: '1' }] },
  }, 'read,task_check');
  assert.ok(parent.tools.task_runtime.parameters.command.includes('review-read-grant'));
  // 合成依赖与测试入口分目录。授权的 .py 也只能作为数据读取。
  const paths = ['skills/video-to-3d/scripts/check_map.py', 'skills/video-to-3d/assets/catalog.json',
    'skills/video-to-3d/assets/materials.json', 'skills/video-to-3d/assets/profiles.json'];
  mkdirSync(join(dir, dirname(entry)), { recursive: true });
  for (const path of [...paths, paths[0] + '.bak']) {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), path);
  }
  const script = `from pathlib import Path
paths = ${JSON.stringify(paths)}
readable = []
for name in paths:
    try: data = Path(name).read_text()
    except PermissionError: continue
    assert data == name
    readable.append(name)
print("readable", len(readable))
assert readable == paths
try: list(Path(paths[1]).parent.iterdir())
except PermissionError: pass
else: raise AssertionError('directory listing')
for name, mode in [(paths[0] + '.bak', 'r'), ('test/video-to-3d/new.py', 'x')] + [(p, 'r+') for p in paths]:
    try: open(name, mode)
    except PermissionError: continue
    raise AssertionError((name, mode))
print("directory, sibling and writes denied")
`;
  let checkId = 0;
  const check = async path => {
    const event = { toolName: 'task_check', toolCallId: `check:${++checkId}` };
    assert.equal(qa.fire('tool_call', event), undefined);
    const result = await qa.tools.task_check.execute(event.toolCallId, { path }, null, null, qa.ctx);
    qa.fire('tool_result', event);
    return result.content[0].text;
  };
  const fields = task => ({ task_id, expected_revision: task.revision, run_id: task.current_run_id });
  const ready = await parent.run('constraint', { task_id, expected_revision: initial.revision, text: 'manual only', source: 'synthetic:p0' });
  let review;
  for (let i = 1; i <= 5; i++) {
    const work = await approveAndClaim(dev, i === 1 ? ready : undefined);
    const artifact = i === 5 ? entry : `test/video-to-3d/v${i}.py`;
    writeFileSync(join(dir, artifact), i === 5 ? script : `# v${i}\n`);
    await dev.run('deliver', { ...fields(work), version: `v${i}`, artifact, remaining: [], check: 'synthetic:dev' });
    dev.fire('agent_end', {});
    review = await approveAndClaim(qa);
    if (i === 5) break;
    await qa.run('review', { ...fields(review), version: `v${i}`, operation_id: `fail-v${i}`, result: 'fail', covered: [], evidence: 'synthetic:incomplete' });
    qa.fire('agent_end', {});
  }
  assert.match(await check(entry), /exit=1\nreadable 0/);
  const stopped = await parent.run('end', { ...fields(review), reason: 'interrupted', source: 'synthetic:read denied' });
  qa.fire('agent_end', {});
  const { issue_id } = f.s.all('issue').find(issue => issue.source_event_ref === 'fail-v4');
  const updateIssue = n => parent.run('issue-update', { issue_id, expected_revision: n, entry_id: 'detail-' + n,
    action: n === 5 ? 'candidate' : 'append', body: 'synthetic:dependency check', source: 'synthetic:p0' });
  for (let n = 1; n < 6; n++) await updateIssue(n);
  const request = { task_id, expected_revision: stopped.revision, version: 'v5', issue_id, issue_revision: 6, paths };
  assert.equal(stopped.revision, 32);
  await assert.rejects(qa.run('review-read-grant', { ...request, actor: f.pm, native_session_id: f.pm.session_id }), /role/);
  await assert.rejects(parent.run('review-read-grant', { ...request, version: 'v4' }), /stale_version/);
  await assert.rejects(parent.run('review-read-grant', { ...request, issue_revision: 5 }), /issue_conflict/);
  const paused = await parent.run('pause', { expected_revision: f.s.get('project', 'project').revision, source: 'synthetic:pause' });
  await parent.run('resume', { expected_revision: paused.revision, source: 'synthetic:resume' });
  const grant = await parent.run('review-read-grant', request);
  assert.equal(grant.replaces, review.review_binding.delivery_id);
  assert.notEqual(grant.delivery_id, grant.replaces);
  assert.deepEqual(grant.paths, paths);
  const handoff = await qa.run('show', { task_id, handoff: true });
  assert.deepEqual(handoff.own_deliveries.map(d => d.delivery_id), [grant.delivery_id]);
  await assert.rejects(qa.run('claim', { task_id, expected_revision: grant.revision, pull: true, delivery_id: grant.replaces }), /delivery_required/);
  const unclaimed = await qa.tools.task_check.execute('unclaimed', { path: entry }, null, null, qa.ctx);
  assert.match(unclaimed.content[0].text, /active_run/);
  const current = await approveAndClaim(qa);
  assert.deepEqual(current.review_binding, { run_id: current.current_run_id, delivery_id: grant.delivery_id, version: 'v5', matches_request: true });
  assert.deepEqual(current.runs.at(-1).member, f.qa);
  assert.deepEqual(current.contract, initial.contract);
  assert.deepEqual(current.artifacts, stopped.artifacts);
  assert.match(await check(paths[0]), /test_scope/);
  assert.match(await check(entry), /exit=0\nreadable 4\ndirectory, sibling and writes denied/);
  await updateIssue(6);
  const stale = qa.fire('tool_call', { toolName: 'task_check', toolCallId: 'changed-defect' });
  assert.equal(stale.block, true);
  assert.match(stale.reason, /issue_conflict/);
  assert.deepEqual(f.s.get('task', task_id).reviews, stopped.reviews);
});

test('WT4-PULL 扩展发现与双审计后两个 CLI 仅一胜，新运行交付实际引用材料并独评', { timeout: 45000 }, async t => {
  const { f, dir, parent, dev, qa, initial, approveAndClaim } = await nativeWiring(t, true, { resources: ['progress.md'],
    contract: { read_scope: ['status.json', 'progress.md'] } });
  const task_id = initial.task_id, work = await approveAndClaim(dev, initial);
  const waiting = await dev.run('wait', { task_id, expected_revision: work.revision, dependency_id: 'status', provider: f.pm.address,
    version: 'status-v1', condition: '核对评审与通知状态', request: '交付 status.json' });
  dev.fire('agent_end', {});
  const reservation = () => f.s.get('reservation', 'project:task');
  assert.equal(reservation().active, false);
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ version: 'status-v1', review: 'pass', notice: 'queued' }), { flag: 'wx' });
  const ready = await parent.run('satisfy', { task_id, expected_revision: waiting.revision, dependency_id: 'status',
    version: 'status-v1', evidence: 'status.json', next_action: '补充进度说明', operation_id: 'resolve-status' });
  const request = await parent.run('show', { delivery_id: waiting.dependencies[0].delivery_id });
  assert.equal(request.state, 'fulfilled');
  const race = async fields => {
    const compete = operation_id => new Promise(resolve => {
      const child = execFile(process.execPath, ['task-runtime/cli.mjs', 'claim', '--db', f.path],
        { env: { ...process.env, HC_TERMINAL_ID: f.dev.address } }, (error, stdout, stderr) => resolve({ operation_id, error, stdout, stderr }));
      child.stdin.end(JSON.stringify({ operation_id, ...fields, control_epoch: request.control_epoch, project_id: request.project_id,
        native_session_id: f.dev.session_id, native_pid: process.pid }));
    });
    assert.equal(reservation().active, false);
    const results = await Promise.all([compete('first'), compete('second')]);
    assert.equal(results.filter(r => !r.error).length, 1, results.map(r => r.stderr).join('\n'));
    const loser = results.find(r => r.error), winner = results.find(r => !r.error);
    assert.equal(JSON.parse(loser.stderr).error, 'conflict');
    for (const table of ['events', 'operations']) assert.equal(f.s.db.prepare(`SELECT id FROM ${table} WHERE id=?`).get(loser.operation_id), undefined);
    const claimed = JSON.parse(winner.stdout);
    assert.deepEqual(await dev.run('claim', { ...fields, operation_id: winner.operation_id }), claimed);
    t.diagnostic(JSON.stringify({ winner: winner.operation_id, rejected: loser.operation_id, ...fields }));
    return claimed;
  };
  const resumed = await approveAndClaim(dev, undefined, undefined, race), run = resumed.runs.at(-1);
  assert.deepEqual(resumed.runs.slice(0, -1), ready.runs);
  assert.equal(resumed.runs[0].state, 'waiting');
  assert.equal(run.previous_run_id, work.current_run_id);
  assert.equal(run.purpose, 'work');
  assert.equal(reservation().active, true);
  assert.equal(reservation().delivery_id, run.delivery_id);
  const handoff = await dev.run('show', { delivery_id: run.delivery_id });
  assert.equal(handoff.action, 'dependency_resolved');
  assert.equal(handoff.event_id, request.fulfillment.event_id);
  assert.equal(handoff.run_id, run.run_id);
  assert.equal(handoff.state, 'claimed');
  const [dep] = resumed.dependencies, facts = JSON.parse(readFileSync(join(dir, dep.evidence)));
  assert.equal(facts.version, dep.version);
  assert.equal(facts.review, 'pass');
  assert.equal(facts.notice, 'queued');
  const check = `${dep.id} ${dep.version} ${dep.evidence}`;
  writeFileSync(join(dir, 'progress.md'), `${check}：所列评审已通过，结果通知排队中，尚未签收。`, { flag: 'wx' });
  const delivered = await dev.run('deliver', { task_id, expected_revision: resumed.revision, run_id: run.run_id,
    version: 'progress-v1', artifact: 'progress.md', check, remaining: [], operation_id: 'progress' });
  assert.equal(reservation().active, false);
  const fulfilled = await dev.run('show', { delivery_id: run.delivery_id });
  assert.equal(fulfilled.state, 'fulfilled');
  assert.deepEqual(fulfilled.fulfillment, { event_id: 'progress', version: 'progress-v1' });
  assert.deepEqual(await parent.run('show', { delivery_id: request.delivery_id }), request);
  assert.equal(f.s.all('delivery').filter(d => d.action === 'review').length, 1);
  const review = await approveAndClaim(qa), [artifact] = review.artifacts;
  const content = readFileSync(join(dir, artifact.artifact), 'utf8');
  assert.equal(content, 'status status-v1 status.json：所列评审已通过，结果通知排队中，尚未签收。');
  assert.equal(createHash('sha256').update(content).digest('hex'), artifact.sha256);
  assert.deepEqual(review.contract, delivered.contract);
  const done = await qa.run('review', { task_id, expected_revision: review.revision, run_id: review.current_run_id,
    version: artifact.version, result: 'pass', covered: ['R1'], evidence: '核对 status-v1 及进度说明，未将排队当作签收' });
  assert.equal((await parent.run('show', { task_id })).state, 'done');
  const all = f.s.all('delivery');
  assert.ok(all.every(d => d.attempt === 0 && !d.host_evidence && !d.consumption));
  assert.equal(all.find(d => d.action === 'parent_result').state, 'queued');
  assert.equal(f.s.get('project', 'project').enabled, false);
  t.diagnostic(JSON.stringify({ wait: work.current_run_id, request: request.delivery_id, delivery: fulfilled.delivery_id,
    run: run.run_id, approval: run.input_approval_ref, version: artifact.version, sha256: artifact.sha256, check,
    fulfillment: fulfilled.fulfillment, review: done.reviews[0].event_id, state: done.state }));
});

test('TC18-PULL 扩展跨进程原作者修正合计，独评按新批次核两版并关闭', { timeout: 45000 }, async t => {
  const resources = ['v1.json', 'v2.json'], acceptance = ['明细为 4 和 7', '合计等于明细之和'];
  const { f, dir, parent, dev, qa, initial, approveAndClaim } = await nativeWiring(t, true, { resources, acceptance,
    contract: { read_scope: resources, write_scope: resources, outputs: [{ key: 'summary', requirements: acceptance }] } });
  const fields = task => ({ task_id: task.task_id, expected_revision: task.revision, run_id: task.current_run_id });
  const read = file => JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const save = (file, data) => writeFileSync(join(dir, file), JSON.stringify(data), { flag: 'wx' });
  const held = () => f.s.get('reservation', 'project:task');
  const work = await approveAndClaim(dev, initial);
  save(resources[0], { items: [4, 7], total: 12 });
  const v1 = await dev.run('deliver', { ...fields(work), version: 'v1', output_key: 'summary', artifact: resources[0],
    check: 'JSON parsed, two entries', remaining: [] });
  dev.fire('agent_end', {});
  const review = await approveAndClaim(qa), old = read(resources[0]);
  assert.deepEqual(old.items, [4, 7]);
  assert.equal(old.total, 12);
  assert.equal(old.items[0] + old.items[1], 11);
  const failure = { ...fields(review), version: 'v1', result: 'fail', covered: [acceptance[0]], operation_id: 'fail-v1',
    evidence: 'v1.json 4+7=11, found 12', next_action: 'Recompute total in v2.json' };
  const failed = await qa.run('review', failure);
  qa.fire('agent_end', {});
  const [repair] = await dev.run('show', { own_deliveries: true });
  assert.equal(repair.action, 'repair');
  const returned = await dev.run('show', { task_id: repair.task_id });
  assert.equal(returned.reviews.at(-1).evidence, failure.evidence);
  assert.equal(returned.next_action, failure.next_action);
  const prior = held(), original = await qa.run('show', { delivery_id: prior.delivery_id });
  assert.equal(prior.active, true);
  assert.equal(original.run_id, review.current_run_id);
  assert.equal(original.state, 'fulfilled');
  assert.deepEqual(original.fulfillment, { event_id: failure.operation_id, version: 'v1' });
  await assert.rejects(dev.run('claim', { task_id: 'task', expected_revision: failed.revision }), /delivery_required/);
  const fixed = await approveAndClaim(dev), run = fixed.runs.at(-1);
  assert.deepEqual(held(), { ...prior, delivery_id: repair.delivery_id });
  assert.equal(run.delivery_id, repair.delivery_id);
  assert.equal(run.member.address, f.dev.address);
  const claimed = await dev.run('show', { delivery_id: repair.delivery_id });
  assert.equal(claimed.state, 'claimed');
  assert.equal(claimed.run_id, run.run_id);
  assert.equal(claimed.event_id, failure.operation_id);
  const { items } = read(resources[0]);
  save(resources[1], { items, total: items.reduce((a, b) => a + b, 0) });
  assert.equal(read(resources[1]).total, 11);
  const delivery = { ...fields(fixed), version: 'v2', output_key: 'summary', artifact: resources[1], operation_id: 'deliver-v2',
    check: 'fail-v1: independently parsed v2.json, sum 11', remaining: [] };
  const v2 = await dev.run('deliver', delivery);
  assert.deepEqual(await dev.run('deliver', delivery), v2);
  assert.deepEqual(v2.artifacts[0], v1.artifacts[0]);
  assert.deepEqual(v2.reviews, failed.reviews);
  assert.equal(held().active, false);
  const repaired = await dev.run('show', { delivery_id: repair.delivery_id });
  assert.equal(repaired.version, 'v1');
  assert.equal(repaired.state, 'fulfilled');
  assert.deepEqual(repaired.fulfillment, { event_id: delivery.operation_id, version: 'v2' });
  await assert.rejects(qa.run('claim', { task_id: 'task', expected_revision: v2.revision }), /delivery_required/);
  const final = await approveAndClaim(qa), finalRun = final.runs.at(-1);
  assert.deepEqual(final.contract, initial.contract);
  assert.equal(finalRun.member.address, f.qa.address);
  assert.equal(new Set(final.runs.map(r => r.input_approval_ref)).size, 4);
  assert.equal(new Set(final.runs.map(r => r.run_id)).size, 4);
  assert.equal(held().delivery_id, finalRun.delivery_id);
  for (const a of final.artifacts) assert.equal(createHash('sha256').update(readFileSync(join(dir, a.artifact))).digest('hex'), a.sha256);
  assert.deepEqual(read(resources[0]), old);
  const actual = read(final.artifacts.at(-1).artifact);
  assert.deepEqual(actual.items, [4, 7]);
  assert.equal(actual.total, actual.items[0] + actual.items[1]);
  assert.deepEqual(final.artifacts.at(-1).remaining, []);
  const pass = { ...fields(final), version: 'v2', result: 'pass', covered: acceptance, evidence: 'v2.json: [4,7], 4+7=11; fail-v1 corrected' };
  for (const [field, value] of [['evidence', ' '], ['result', 'passed'], ['covered', ['paraphrased']]]) {
    await assert.rejects(qa.run('review', { ...pass, [field]: value }), new RegExp(`review\\.${field}`));
  }
  assert.equal((await qa.run('show', { task_id: final.task_id, run_id: finalRun.run_id })).contract_digest, final.contract.digest);
  await assert.rejects(qa.run('review', { ...pass, covered: acceptance.slice(0, 1) }), /coverage/);
  await assert.rejects(qa.run('review', { ...pass, version: 'v1' }), /stale_version/);
  const done = await qa.run('review', pass);
  assert.equal(held().active, false);
  const reopened = await parent.run('show', { task_id: 'task' });
  assert.equal(reopened.state, 'done');
  assert.deepEqual(reopened.reviews, done.reviews);
  const fresh = await qa.run('show', { delivery_id: finalRun.delivery_id });
  assert.equal(fresh.state, 'fulfilled');
  assert.equal(fresh.event_id, delivery.operation_id);
  assert.equal(fresh.fulfillment.version, 'v2');
  qa.fire('agent_end', {});
  qa.prompt('synthetic:verify the original rejection against the accepted revision');
  const { issues: [issue] } = await qa.run('issue-list', { task_id: 'task' });
  const resolution = { issue_id: issue.issue_id, expected_revision: issue.revision, entry_id: 'total-verified',
    action: 'resolve', result: 'fixed', entry_type: 'resolution', body: pass.evidence, source: 'synthetic:independent check',
    verifications: [{ task_id: 'task', version: pass.version, review_run_id: finalRun.run_id }] };
  await assert.rejects(qa.run('issue-update', { ...resolution, verifications: [{ task_id: 'task', version: 'v1',
    review_run_id: review.current_run_id }] }), /issue_acceptance/);
  await qa.run('issue-update', resolution);
  assert.equal((await qa.run('issue-show', { issue_id: issue.issue_id })).issue.state, 'closed');
  assert.deepEqual(f.s.get('task', 'task'), done);
  const all = f.s.all('delivery');
  assert.deepEqual(all.map(d => d.action).sort(), ['parent_result', 'repair', 'review', 'review']);
  assert.ok(all.every(d => d.attempt === 0 && !d.host_evidence && !d.consumption));
  assert.equal(f.s.get('project', 'project').enabled, false);
  t.diagnostic(JSON.stringify({ runs: done.runs.map(({ run_id, delivery_id, input_approval_ref }) => ({ run_id, delivery_id, input_approval_ref })),
    hashes: done.artifacts.map(a => a.sha256), contract: done.contract.digest, prior, repair: repaired.fulfillment, review: fresh.fulfillment, old, actual }));
});

test('TC5-PULL 扩展经 CLI 发现、核准、领取、核验字节，重开核同版履约', { timeout: 30000 }, async t => {
  const { f, dir, parent, dev, qa, initial, approveAndClaim } = await nativeWiring(t, true);
  const work = await approveAndClaim(dev, initial);
  const artifact = 'review.txt';
  writeFileSync(join(dir, artifact), 'synthetic:review bytes\n', { flag: 'wx' });
  const delivered = await dev.run('deliver', { task_id: 'task', expected_revision: work.revision, run_id: work.current_run_id,
    version: 'v1', artifact, check: 'synthetic:check', remaining: [] });
  const core = join(dir, 'hc'), source = readFileSync(core, 'utf8');
  for (const change of ['parent = "other"', 'foreground.pid = 1', 'status.app = "other"', 'created_ms = 99']) {
    writeFileSync(core, source.replace('const args =', `terminals.${f.qa.address}.${change};\nconst args =`));
    await assert.rejects(qa.run('show', { own_deliveries: true }), /identity/);
  }
  writeFileSync(core, source);
  const query = { task_id: 'task', handoff: true };
  const packet = await qa.run('show', query);
  assert.deepEqual(packet.own_deliveries, await qa.run('show', { own_deliveries: true }));
  assert.equal(packet.own_deliveries[0].revision, delivered.revision);
  assert.deepEqual(packet.task, await qa.run('show', { task_id: 'task' }));
  assert.deepEqual((await dev.run('show', query)).own_deliveries, []);
  await assert.rejects(qa.run('show', { ...query, audit: 'inputs' }), /delivery_scope/);
  await assert.rejects(qa.run('show', { ...query, actor: f.dev }), /delivery_scope/);
  const review = await approveAndClaim(qa);
  const run = review.runs.at(-1), item = review.artifacts.at(-1);
  assert.equal(run.pull, true);
  assert.deepEqual(review.review_binding, { run_id: review.current_run_id, delivery_id: run.delivery_id, version: 'v1', matches_request: true });
  assert.equal(run.contract_digest, delivered.contract.digest);
  assert.equal(run.contract_version, delivered.contract.version);
  const hash = createHash('sha256').update(readFileSync(join(dir, item.artifact))).digest('hex');
  assert.equal(hash, item.sha256);
  const decision = { task_id: review.task_id, expected_revision: review.revision, run_id: run.run_id,
    version: item.version, result: 'pass', covered: ['R1'], evidence: `synthetic:R1:${hash}` };
  // 即使请求写入正确的前台 PID，插入一个中间进程也不能替本人提交。
  const indirect = spawnSync(process.execPath, ['-e', `require('node:child_process').spawnSync(process.execPath,
    ['task-runtime/cli.mjs', 'review', '--db', process.env.HERDR_TASK_DB], { stdio: 'inherit' })`], {
    encoding: 'utf8', input: JSON.stringify({ ...decision, project_id: 'project', control_epoch: run.control_epoch,
      operation_id: 'indirect', native_session_id: f.qa.session_id, native_pid: process.pid }) });
  assert.equal(JSON.parse(indirect.stderr).error, 'input_identity');
  const done = await qa.run('review', decision);
  const reopened = await parent.run('show', { task_id: review.task_id });
  assert.equal(reopened.state, 'done');
  assert.deepEqual(reopened.reviews, done.reviews);
  const original = await qa.run('show', { delivery_id: run.delivery_id });
  assert.equal(original.state, 'fulfilled');
  assert.equal(original.run_id, run.run_id);
  assert.deepEqual(original.fulfillment, { event_id: done.reviews[0].event_id, version: item.version });
  assert.equal(original.attempt, 0);
  assert.equal(original.host_evidence, undefined);
  assert.equal(f.s.get('project', 'project').enabled, false);
  assert.deepEqual(await qa.run('show', { own_deliveries: true }), []);
  t.diagnostic(JSON.stringify({ delivery_id: original.delivery_id, run_id: run.run_id, approval: run.input_approval_ref,
    version: item.version, hash, contract: run.contract_digest, reviewer: run.member.address, fulfillment: original.fulfillment, attempt: original.attempt }));
});

test('WIRING V3 原生工具经 CLI 和 SQLite 完成同回合核准、门禁、独立评审及 parent 消费', { timeout: 30000 }, async t => {
  const { f, parent, dev, qa, initial, approveAndClaim } = await nativeWiring(t, false);
  const work = await approveAndClaim(dev, initial);
  const delivered = await dev.run('deliver', { task_id: 'task', expected_revision: work.revision, run_id: work.current_run_id,
    version: 'v1', artifact: 'synthetic:build', check: 'synthetic:check', remaining: [] });
  const messages = [];
  const host = { ...syntheticHost, send: async (d, message) => { messages.push({ action: d.action, message }); return { started: true, turn: messages.length }; } };
  const [reviewDelivery] = await dispatch(f.s, host, 'project');
  const review = await approveAndClaim(qa, delivered, reviewDelivery);
  const done = await qa.run('review', { task_id: 'task', expected_revision: review.revision, run_id: review.current_run_id,
    version: 'v1', result: 'pass', covered: ['R1'], evidence: 'synthetic:independent review' });
  const [notice] = await dispatch(f.s, host, 'project');
  assert.equal(notice.action, 'parent_result'); assert.equal(notice.state, 'host_accepted');
  parent.prompt(messages.at(-1).message);
  const read = await parent.run('show', { task_id: 'task' });
  assert.equal(read.reviews.at(-1).event_id, notice.event_id);
  const result = await parent.run('result-confirm', { task_id: 'task', expected_revision: done.revision, delivery_id: notice.delivery_id,
    version: read.reviews.at(-1).version, review_event_id: notice.event_id, source: 'synthetic:read committed pass' });
  assert.equal(result.state, 'fulfilled'); assert.equal(result.consumption.actor.session_id, f.pm.session_id);
  assert.deepEqual(f.s.get('task', 'task'), done);
  await dispatch(f.s, host, 'project');
  assert.deepEqual(messages.map(message => message.action), ['review', 'parent_result']);
});
