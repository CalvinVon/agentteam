import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fixture } from './tasks.test.mjs';
import { TaskStore } from '../store.mjs';
import { readTask } from '../task-read.mjs';

function setup(t) {
  const f = fixture(t);
  const show = (actor = f.pm, fields = {}, db = f.s) => readTask(db, db.get('project', 'project'), 'show',
    { actor, project_id: 'project', board: true, ...fields });
  const check = () => f.call('board-check', {}, f.pm);
  const wait = (id, owner, provider, deadline) => {
    f.call('create', { task_id: id, owner: owner.address, reviewer: f.qa.address, expected_revision: 0,
      source: 'request:secret', acceptance: ['private checks'], goal: 'index', next_action: 'index' });
    return f.call('wait', { task_id: id, expected_revision: 1, provider: provider.address, dependency_id: 'index',
      request: 'private request', version: 'v1', condition: 'index ready', deadline }, owner);
  };
  return { ...f, show, check, wait };
}

test('current actor reports steps without changing revision or approval and QA starts with no inherited checks', t => {
  const f = setup(t); f.create();
  const work = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const input = { task_id: 'task', expected_revision: work.revision, run_id: work.current_run_id, expected_step_version: 0,
    steps: [{ id: 'build', title: 'Build index', state: 'done' }] };
  assert.throws(() => f.call('board-update', input, f.qa), /board_owner/);
  assert.throws(() => f.call('board-update', { ...input, steps: [...input.steps, ...input.steps] }), /board_steps/);
  const update = f.call('board-update', input);
  assert.equal(update.step_version, 1);
  assert.throws(() => f.call('board-update', input), /current=1/);
  const count = f.s.events().length;
  assert.equal(f.call('board-update', { ...input, expected_step_version: 1 }).step_version, 1);
  assert.equal(f.s.events().length, count);
  const reopened = TaskStore.openExisting(f.path); t.after(() => reopened.close());
  const row = f.show(f.pm, {}, reopened).rows[0];
  assert.equal(row.steps.done, 1); assert.equal(row.state, 'executing'); assert.equal(row.steps.source, 'self_report');
  assert.equal(f.check().notices.length, 0); assert.deepEqual(f.s.get('task', 'task'), work);
  const delivered = f.call('deliver', { task_id: 'task', expected_revision: work.revision, run_id: work.current_run_id,
    version: 'v1', artifact: '/private/secret/file', check: 'private check', remaining: [] });
  assert.equal(f.show().rows[0].next_owner, f.qa.address);
  const review = f.call('claim', { task_id: 'task', expected_revision: delivered.revision,
    delivery_id: f.s.all('delivery')[0].delivery_id }, f.qa);
  assert.equal(f.show().rows[0].executor, f.qa.address); assert.equal(f.show().rows[0].steps, null);
  assert.throws(() => f.call('board-update', { ...input, expected_revision: review.revision }), /board_owner/);
  f.call('review', { task_id: 'task', expected_revision: review.revision, run_id: review.current_run_id,
    result: 'pass', covered: ['R1','R2'], evidence: 'private evidence', version: 'v1' }, f.qa);
  assert.equal(f.show().rows[0].state, 'done'); assert.doesNotMatch(JSON.stringify(f.show()), /private|secret/);
  assert.equal(f.check().notices[0].reason, 'complete'); assert.deepEqual(f.check().notices, []);
});

test('member isolation, explicit revocation, stable pages, mutually exclusive show modes and no read side effects', t => {
  const f = setup(t);
  for (let n = 0; n < 22; n++) f.call('create', { task_id: `q${n}`, owner: f.pm.address, reviewer: f.qa.address,
    expected_revision: 0, source: 'request:secret', acceptance: ['verify'], goal: 'index', next_action: 'index' }, f.pm);
  const count = f.s.db.prepare('SELECT total_changes() AS n'); const before = count.get().n;
  assert.equal(f.show(f.dev).total, 0);
  assert.equal(f.show({ ...f.dev, role: 'pm' }).total, 0);
  assert.throws(() => f.show({ ...f.pm, session_id: 'old' }), /identity/);
  assert.throws(() => f.show(f.pm, { audit: 'inputs' }), /board_scope/);
  const first = f.show(), second = f.show(f.pm, { offset: first.next_offset });
  assert.equal(first.rows.length, 20); assert.equal(second.rows.length, 2);
  assert.equal(new Set([...first.rows, ...second.rows].map(r => r.task_id)).size, 22);
  assert.equal(count.get().n, before);
  const grant = { expected_revision: 1, expected_grant_version: 0, member: f.dev, summary: true, alerts: false };
  assert.throws(() => f.call('board-grant', grant, f.qa), /board_parent/);
  f.call('board-grant', grant, f.pm); assert.equal(f.show(f.dev).total, 22);
  assert.throws(() => f.call('board-check', {}, f.dev), /board_parent/);
  assert.throws(() => f.call('board-grant', grant, f.pm), /grant_conflict/);
  f.call('board-grant', { ...grant, member: f.qa, expected_grant_version: 1 }, f.pm);
  assert.equal(f.show(f.dev).total, 0);
});

test('host acceptance of the QA result does not complete the board before explicit parent confirmation', t => {
  const f = setup(t);
  f.call('enable', { expected_revision: 1, source: 'fixture:enable' }, f.pm);
  f.call('native', { kind: 'session_start', native_pid: 45, source: 'fixture:parent' }, f.pm);
  const task_id = 'signoff';
  let task = f.call('create', { task_id, expected_revision: 0, goal: 'Verify receipt', source: 'request:1', acceptance: ['R1'],
    owner: f.dev.address, reviewer: f.qa.address, next_action: 'Work', notify_parent_result: true }, f.pm);
  const step = (command, fields, actor) => task = f.call(command, { task_id, expected_revision: task.revision, run_id: task.current_run_id, ...fields }, actor);
  step('claim', {}, f.dev);
  step('deliver', { version: 'v1', artifact: 'build:v1', check: 'check:v1', remaining: [] }, f.dev);
  step('claim', { delivery_id: f.s.all('delivery')[0].delivery_id }, f.qa);
  step('review', { result: 'pass', version: 'v1', covered: ['R1'], evidence: 'fixture:review' }, f.qa);
  const receipt = f.s.all('delivery').find(d => d.action === 'parent_result');
  f.s.dispatchUpdate(receipt.delivery_id, 'dispatching');
  f.s.dispatchUpdate(receipt.delivery_id, 'host_accepted', { turn: 1 });
  assert.equal(f.show().rows[0].state, 'awaiting_receipt');
  assert.equal(f.show().stages[0].done, 0);
  assert.deepEqual(f.check().notices, []);
  f.call('result-confirm', { task_id, expected_revision: task.revision, native_session_id: f.pm.session_id, native_pid: 45,
    delivery_id: receipt.delivery_id, version: 'v1', review_event_id: receipt.event_id, source: 'fixture:consumed' }, f.pm);
  assert.equal(f.show().stages[0].done, 1);
  assert.deepEqual(f.check().notices.map(n => n.reason), ['complete']);
});

test('two genuine waits stay quiet across restart until the real deadline, then a single local notice', t => {
  const f = setup(t); const now = Date.now(); t.mock.method(Date, 'now', () => now);
  f.wait('a', f.dev, f.pm); f.wait('b', f.dev, f.pm, now + 900000);
  const first = f.check(); assert.equal(first.next_check_at, now + 900000); assert.deepEqual(first.notices, []);
  assert.equal(f.show().next_check_at, first.next_check_at);
  const changes = f.s.db.prepare('SELECT total_changes() AS n'); const before = changes.get().n;
  Date.now.mock.mockImplementation(() => now + 700000);
  assert.deepEqual(f.check().notices, []); assert.equal(changes.get().n, before);
  Date.now.mock.mockImplementation(() => now + 900000);
  const overdue = f.check(); assert.deepEqual(overdue.notices.map(n => n.reason), ['deadline']);
  assert.deepEqual(overdue.notices[0].tasks, ['b']); assert.equal(overdue.next_check_at, null);
  const other = TaskStore.openExisting(f.path); t.after(() => other.close());
  assert.deepEqual(other.execute('board-check', { project_id: 'project', actor: f.pm, control_epoch: 0 }).notices, []);
  const b = f.s.get('task', 'b');
  f.call('satisfy', { task_id: 'b', expected_revision: b.revision, dependency_id: 'index', version: 'v1', evidence: 'result', next_action: 'resume' }, f.pm);
  assert.deepEqual(f.check().notices, []);
  assert.equal(f.show().rows.find(r => r.task_id === 'a').state, 'waiting');
  assert.equal(f.s.all('board-notice')[0].state, 'closed');
});

test('closed wait cycle is localized and grouped; no duplicated reminder or accidental wake', t => {
  const f = setup(t); f.wait('a', f.dev, f.pm); f.wait('b', f.pm, f.dev);
  const prior = f.s.all('delivery'); const result = f.check();
  assert.deepEqual(result.notices.map(n => [n.reason, n.tasks]), [['cycle', ['a', 'b']]]);
  assert.equal(f.show().risks, 2); assert.deepEqual(f.check().notices, []);
  assert.deepEqual(f.s.all('delivery'), prior);
});

test('unavailable provider blocks only its dependants, restoration and a new incident get separate receipts', t => {
  const f = setup(t);
  f.wait('a', f.dev, f.pm); f.wait('b', f.dev, f.pm); f.create('parallel');
  const signal = kind => f.call('native', { kind, native_pid: 1234, source: 'isolated:test' }, f.pm);
  signal('session_start'); signal('session_shutdown');
  const [notice] = f.check().notices;
  assert.equal(notice.reason, 'unavailable'); assert.deepEqual(notice.tasks, ['a','b']);
  f.call('board-ack', { notice_id: notice.notice_id }, f.pm);
  assert.deepEqual(f.check().notices, []);
  assert.equal(f.show().rows.find(r => r.task_id === 'parallel').reason, null);
  signal('session_start'); assert.deepEqual(f.check().notices, []); assert.deepEqual(f.show().notices, []);
  signal('session_shutdown'); assert.notEqual(f.check().notices[0].notice_id, notice.notice_id);
});

test('check rollback never advances the cursor or loses a due reminder', t => {
  const f = setup(t); f.wait('late', f.dev, f.pm, 1);
  f.s.db.exec(`CREATE TRIGGER fail_board BEFORE INSERT ON records WHEN NEW.kind='board-monitor'
    BEGIN SELECT RAISE(ABORT, 'lost commit'); END;`);
  assert.throws(f.check, /lost commit/);
  assert.deepEqual(f.s.all('board-notice'), []);
  f.s.db.exec('DROP TRIGGER fail_board');
  assert.deepEqual(f.check().notices.map(n => n.reason), ['deadline']);
});

test('two CLI processes competing on one due obligation produce a single durable notice', async t => {
  const f = setup(t); f.wait('late', f.dev, f.pm, 1);
  const request = Buffer.from(JSON.stringify({ project_id: 'project', actor: f.pm, control_epoch: 0 })).toString('base64url');
  const run = () => promisify(execFile)(process.execPath,
    ['task-runtime/cli.mjs', 'board-check', '--db', f.path, '--request', request], { timeout: 5000 });
  const results = await Promise.all([run(), run()]);
  const notices = results.flatMap(({ stdout }) => JSON.parse(stdout).notices);
  assert.equal(notices.length, 1); assert.equal(notices[0].reason, 'deadline');
  assert.deepEqual(f.show().notices, notices); assert.equal(f.show().rows[0].changed_at, f.s.events().at(-1).occurred_at);
});

test('a paused or stale run cannot report progress or turn acknowledgement into acceptance', t => {
  const f = setup(t); f.create(); const work = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const fields = { task_id: 'task', run_id: work.current_run_id, expected_revision: work.revision, expected_step_version: 0,
    steps: [{ id: 'check', title: 'Review', state: 'done' }] };
  assert.throws(() => f.call('board-update', { ...fields, run_id: 'previous' }), /board_owner/);
  f.call('pause', { expected_revision: 1, source: 'user:pause' }, f.pm);
  assert.throws(() => f.call('board-update', fields), /board_owner/);
  assert.throws(() => f.call('board-update', { ...fields, control_epoch: 0 }), /epoch_conflict/);
  assert.equal(f.show().rows[0].steps, null); assert.equal(f.s.get('task', 'task').state, 'active');
});

test('offline CLI has a bounded read and one-shot check; incompatible requests fail before any audit', t => {
  const f = setup(t); f.create();
  const invoke = (cmd, fields) => spawnSync(process.execPath, ['task-runtime/cli.mjs', cmd, '--db', f.path], { encoding: 'utf8',
    input: JSON.stringify({ actor: f.pm, project_id: 'project', control_epoch: 0, ...fields }) });
  assert.equal(invoke('show', { board: true, creation_ref: 'bad' }).status, 1);
  const result = invoke('show', { board: true }); assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).total, 1);
  assert.deepEqual(JSON.parse(invoke('board-check', {}).stdout).notices, []);
  assert.equal(invoke('show', { board: true }).status, 0);
});

test('the authorized coordinator controls readiness, including a pending cycle after an atomic handover', t => {
  for (const cycle of [false,true]) {
    const f = setup(t);
    const signal = (actor, kind) => f.call('native', { kind, native_pid: actor.created_ms, source: `fixture:${kind}` }, actor);
    const grant = (member, expected_grant_version) => f.call('board-grant', { member, expected_grant_version, expected_revision: 1,
      summary: true, alerts: true }, f.pm);
    for (const m of [f.dev, f.pm, f.qa]) { signal(m, 'session_start'); signal(m, m === f.dev ? 'compact' : 'session_stop'); }
    grant(f.dev, 0);
    f.wait('alpha', f.dev, f.pm, cycle ? undefined : 1);
    if (cycle) f.wait('beta', f.pm, f.dev);
    const first = f.check();
    assert.equal(first.notices[0].tier, cycle ? 'P0' : 'P1');
    if (cycle) {
      assert.equal(first.prompt_intents[0].recipient, f.dev.address);
      assert.equal(first.prompt_intents[0].state, 'pending');
    } else assert.deepEqual(first.prompt_intents, []);
    grant(f.qa, 1);
    const other = TaskStore.openExisting(f.path); t.after(() => other.close());
    const [intent] = other.execute('board-check', { project_id: 'project', actor: f.pm, control_epoch: 0 }).prompt_intents;
    assert.equal(intent.state, 'ready'); assert.equal(intent.recipient, f.qa.address);
    if (cycle) assert.equal(intent.intent_id, first.prompt_intents[0].intent_id);
    assert.deepEqual(f.show(f.dev).notices, []);
    grant(f.dev, 2); signal(f.dev, 'session_stop');
    assert.equal(f.show().notices[0].prompt_intent, undefined);
    const [redirect] = f.check().prompt_intents;
    assert.equal(redirect.intent_id, intent.intent_id); assert.equal(redirect.recipient, f.dev.address);
    assert.equal(redirect.grant_version, 3); assert.deepEqual(f.show().notices[0].prompt_intent, redirect);
    assert.deepEqual(f.check().prompt_intents, []);
    f.call('board-ack', { notice_id: first.notices[0].notice_id }, f.dev);
    grant(f.qa, 3); assert.deepEqual(f.check().prompt_intents, []);
    assert.equal(f.show().notices[0].prompt_intent, undefined);
  }
});

test('a separate wait by the same owner lowers priority while upstream changes preserve the cycle and its acknowledgement', t => {
  const f = setup(t), extra = { ...f.dev, created_ms: 4, address: 'extra', session_id: 'extra' };
  f.call('rebind', { expected_revision: 1, source: 'fixture:extra', parent: f.pm, members: [f.pm, f.dev, f.qa, extra] }, f.pm);
  f.wait('a', f.dev, f.pm); f.wait('b', f.pm, f.dev); f.wait('external', f.dev, f.qa);
  const [notice] = f.check().notices;
  assert.deepEqual([notice.tier, notice.tasks], ['P1', ['a','b']]);
  f.call('board-ack', { notice_id: notice.notice_id }, f.pm);
  f.wait('upstream', extra, f.dev);
  assert.deepEqual(f.check().notices, []);
  assert.deepEqual(f.show().notices[0].tasks, ['a','b','upstream']);
  for (const task_id of ['external','upstream']) {
    f.call('cancel', { task_id, expected_revision: f.s.get('task', task_id).revision, source: 'fixture:cancel' }, f.pm);
    assert.deepEqual(f.check().notices, []);
    const [updated] = f.show().notices;
    assert.equal(updated.tier, 'P0'); assert.equal(updated.notice_id, notice.notice_id); assert.equal(updated.seen_by, f.pm.address);
  }
});

test('deadlines belong to each obligation and the actual overdue provider is next', t => {
  const f = setup(t), now = Date.now(); t.mock.method(Date, 'now', () => now);
  const task = f.wait('both', f.dev, f.pm, now + 20);
  const other = f.call('wait', { task_id: 'both', expected_revision: task.revision, dependency_id: 'first', provider: f.qa.address,
    request: 'evidence', version: 'v2', condition: 'ready', deadline: now + 10 });
  Date.now.mock.mockImplementation(() => now + 10);
  const [first] = f.check().notices;
  assert.equal(f.show().rows[0].next_owner, f.qa.address); assert.equal(first.basis.cause.dependency_id, 'first');
  f.call('board-ack', { notice_id: first.notice_id }, f.pm);
  f.call('satisfy', { task_id: 'both', expected_revision: other.revision, dependency_id: 'first', version: 'v2', evidence: 'supplied', next_action: 'resume' }, f.qa);
  Date.now.mock.mockImplementation(() => now + 20);
  const [second] = f.check().notices;
  assert.equal(second.basis.cause.dependency_id, 'index'); assert.notEqual(first.notice_id, second.notice_id);
  assert.equal(second.seen_at, undefined); assert.deepEqual(f.check().notices, []);
});

test('coordinator summaries hide paths after punctuation in goals, step details and wait conditions', t => {
  const f = setup(t), secret = '文件=/private/pay.csv，请检查（~/secret） 和 C:\\private\\user.txt';
  f.call('board-grant', { member: f.qa, summary: true, alerts: false, expected_revision: 1, expected_grant_version: 0 }, f.pm);
  const task = f.call('create', { task_id: 'paths', owner: f.dev.address, reviewer: f.qa.address, expected_revision: 0,
    source: 'request:1', acceptance: ['verify'], goal: secret, next_action: 'index' });
  const run = f.call('claim', { task_id: task.task_id, expected_revision: task.revision });
  f.call('board-update', { task_id: task.task_id, expected_revision: run.revision, run_id: run.current_run_id, expected_step_version: 0,
    steps: [{ id: 'file', title: secret, state: 'blocked', blocker: secret, resume: secret }] });
  assert.doesNotMatch(JSON.stringify(f.show(f.qa)), /private|secret|pay\.csv/);
  f.call('wait', { task_id: task.task_id, expected_revision: run.revision, provider: f.pm.address, dependency_id: 'index',
    request: 'evidence', version: 'v1', condition: secret });
  assert.doesNotMatch(JSON.stringify(f.show(f.qa)), /private|secret|pay\.csv/);
});

test('merged pending provider reminders exclude cancelled tasks from both the action and its evidence', t => {
  const f = setup(t);
  for (const task of ['stay', 'gone']) f.wait(task, f.dev, f.qa);
  const signal = (actor, kind) => f.call('native', { kind, native_pid: actor.created_ms, source: 'fixture:provider' }, actor);
  signal(f.pm, 'session_start'); signal(f.qa, 'session_start'); signal(f.qa, 'session_shutdown');
  assert.equal(f.check().notices.length, 1);
  f.call('cancel', { task_id: 'gone', expected_revision: 2, source: 'fixture:cancel' }, f.pm);
  signal(f.pm, 'session_stop');
  const [intent] = f.check().prompt_intents;
  assert.deepEqual(intent.tasks, ['stay']); assert.deepEqual(intent.basis[0].tasks, ['stay']);
});

test('a ready cycle retains its identity when a blocked follower is cancelled', t => {
  const f = setup(t), extra = { ...f.dev, created_ms: 4, address: 'follower', session_id: 'follower' };
  f.call('rebind', { expected_revision: 1, source: 'fixture:extra', parent: f.pm, members: [f.pm, f.dev, f.qa, extra] }, f.pm);
  f.wait('a', f.dev, f.pm); f.wait('b', f.pm, f.dev); f.wait('c', extra, f.pm);
  for (const kind of ['session_start','session_stop']) f.call('native', { kind, native_pid: 11, source: 'fixture:idle' }, f.pm);
  const [first] = f.check().prompt_intents;
  assert.deepEqual(first.tasks, ['a','b','c']); assert.equal(first.state, 'ready');
  f.call('cancel', { task_id: 'c', expected_revision: 2, source: 'fixture:cancel' }, f.pm);
  assert.deepEqual(f.check().prompt_intents, []);
  const [notice] = f.show().notices;
  assert.equal(notice.prompt_intent.intent_id, first.intent_id);
  assert.deepEqual(notice.prompt_intent.tasks, ['a','b']); assert.deepEqual(notice.prompt_intent.basis.tasks, ['a','b']);
});

test('ready P1 batches drop cancelled tasks and closed sibling notices without another prompt', t => {
  const f = setup(t);
  for (const id of ['stay', 'gone']) f.wait(id, f.dev, f.qa);
  f.wait('elapsed', f.dev, f.pm, 1);
  const signal = (actor, kind) => f.call('native', { kind, native_pid: actor.created_ms, source: 'fixture:ready' }, actor);
  signal(f.qa, 'session_start'); signal(f.qa, 'session_shutdown'); signal(f.pm, 'session_start'); signal(f.pm, 'session_stop');
  const [batch] = f.check().prompt_intents;
  assert.deepEqual(batch.tasks, ['elapsed','gone','stay']); assert.equal(batch.notice_ids.length, 2);
  for (const task_id of ['gone','elapsed']) {
    f.call('cancel', { task_id, expected_revision: 2, source: 'fixture:cancel' }, f.pm);
    assert.deepEqual(f.check().prompt_intents, []);
    const notices = f.show().notices;
    for (const { prompt_intent } of notices) {
      assert.equal(prompt_intent.intent_id, batch.intent_id);
      assert.deepEqual(prompt_intent.notice_ids, notices.map(n => n.notice_id).sort());
      assert.deepEqual(prompt_intent.tasks, task_id === 'gone' ? ['elapsed','stay'] : ['stay']);
      assert.deepEqual(prompt_intent.basis.flatMap(b => b.tasks).sort(), prompt_intent.tasks);
    }
  }
  assert.equal(f.show().notices.length, 1);
});

test('V2 P1 reminders merge once after a trusted idle event and keep resolved causes out', t => {
  const f = setup(t); const now = Date.now(); t.mock.method(Date, 'now', () => now);
  f.wait('a', f.dev, f.pm, 1); f.wait('b', f.dev, f.qa, 1);
  f.call('native', { kind: 'session_start', native_pid: 41, source: 'isolated:test' }, f.pm);
  f.call('native', { kind: 'compact', native_pid: 41, source: 'isolated:test' }, f.pm);
  const busy = f.check();
  assert.equal(busy.notices.length, 2); assert.deepEqual(busy.prompt_intents, []);
  f.call('satisfy', { task_id: 'a', expected_revision: f.s.get('task', 'a').revision, dependency_id: 'index', version: 'v1', evidence: 'result', next_action: 'resume' }, f.pm);
  f.call('native', { kind: 'turn_end', native_pid: 41, source: 'isolated:test' }, f.pm);
  assert.deepEqual(f.check().prompt_intents, []);
  f.call('native', { kind: 'session_stop', native_pid: 41, settlement_id: 'idle-41', source: 'isolated:test' }, f.pm);
  const idle = f.check();
  assert.equal(idle.prompt_intents.length, 1); assert.equal(idle.prompt_intents[0].tier, 'P1');
  assert.deepEqual(idle.prompt_intents[0].notice_ids, [f.s.all('board-notice').find(n => n.reason === 'deadline' && n.tasks.includes('b')).notice_id]);
  assert.deepEqual(f.check().prompt_intents, []);
});

test('V3 unknown work stays incomplete and only prompts after trusted idle without trusting input flags', t => {
  const f = setup(t); f.create(); const work = f.call('claim', { task_id: 'task', expected_revision: 1 });
  f.call('native', { kind: 'session_start', native_pid: 42, source: 'isolated:test' }, f.pm);
  f.call('native', { kind: 'compact', native_pid: 42, source: 'isolated:test' }, f.pm);
  const task = f.s.get('task', 'task'); task.runs.find(run => run.run_id === work.current_run_id).state = 'unknown'; f.s.put('task', 'task', task);
  assert.throws(() => f.call('board-check', { online: true }, f.pm), /board_scope/);
  assert.deepEqual(f.check().prompt_intents, []);
  f.call('native', { kind: 'agent_end', native_pid: 42, source: 'isolated:test' }, f.pm);
  assert.deepEqual(f.check().prompt_intents, []);
  f.call('native', { kind: 'session_stop', native_pid: 42, settlement_id: 'idle-42', source: 'isolated:test' }, f.pm);
  const result = f.check();
  assert.equal(result.prompt_intents.length, 1); assert.equal(result.prompt_intents[0].tier, 'P1');
  assert.equal(result.prompt_intents[0].interrupt, false); assert.equal(result.prompt_intents[0].wake, true);
  assert.equal(f.show().rows[0].state, 'unknown'); assert.notEqual(f.show().last_check_at, null);
});

test('V3 confirmed closed cycle creates one non-interrupting P0 intent', t => {
  const f = setup(t);
  f.wait('a', f.dev, f.pm); f.wait('b', f.pm, f.dev);
  f.call('native', { kind: 'session_start', native_pid: 43, source: 'isolated:test' }, f.pm);
  f.call('native', { kind: 'compact', native_pid: 43, source: 'isolated:test' }, f.pm);
  const result = f.check();
  assert.equal(result.prompt_intents.length, 1); assert.equal(result.prompt_intents[0].tier, 'P0');
  assert.equal(result.prompt_intents[0].interrupt, false); assert.equal(result.prompt_intents[0].wake, false);
  assert.equal(result.prompt_intents[0].state, 'pending');
  assert.equal(f.show().notices[0].tier, 'P0');
  f.call('native', { kind: 'session_stop', native_pid: 43, source: 'isolated:idle' }, f.pm);
  const [ready] = f.check().prompt_intents;
  assert.equal(ready.intent_id, result.prompt_intents[0].intent_id);
  assert.equal(ready.state, 'ready'); assert.equal(ready.interrupt, false);
  assert.deepEqual(f.check().prompt_intents, []);
});

test('V3 local cycle with another reachable route stays P1 and upgrades only when the route closes', t => {
  const f = setup(t);
  f.wait('a', f.dev, f.pm); f.wait('b', f.pm, f.dev); f.create('parallel');
  f.call('native', { kind: 'session_start', native_pid: 44, source: 'isolated:test' }, f.pm);
  f.call('native', { kind: 'compact', native_pid: 44, source: 'isolated:test' }, f.pm);
  const busy = f.check();
  assert.equal(busy.notices[0].tier, 'P1'); assert.deepEqual(busy.prompt_intents, []);
  assert.deepEqual(busy.notices[0].tasks, ['a', 'b']);
  assert.equal(f.show().rows.find(row => row.task_id === 'parallel').reason, null);
  const priorNotice = f.s.all('board-notice').find(notice => notice.reason === 'cycle');
  f.call('cancel', { task_id: 'parallel', expected_revision: f.s.get('task', 'parallel').revision, source: 'isolated:test' }, f.pm);
  f.call('native', { kind: 'turn_end', native_pid: 44, source: 'isolated:test' }, f.pm);
  const upgraded = f.check();
  assert.equal(upgraded.prompt_intents.length, 1); assert.equal(upgraded.prompt_intents[0].tier, 'P0');
  assert.equal(upgraded.prompt_intents[0].notice_id, priorNotice.notice_id);
  assert.deepEqual(f.s.get('board-notice', priorNotice.notice_id).basis.tasks.sort(), ['a', 'b']);
  assert.deepEqual(f.check().prompt_intents, []);
});
