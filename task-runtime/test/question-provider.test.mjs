import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

function fixture(t, providers = 1) {
  const directory = mkdtempSync(join(tmpdir(), 'herdr-question-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'tasks.sqlite');
  const members = ['pm', 'developer', 'tester'].map((role, index) => ({ role, address: `t${index}`, created_ms: index + 1,
    core_id: 'isolated', machine: 'local', harness: 'omp', session_id: `s${index}` }));
  const [pm, owner, reviewer] = members;
  let sequence = 0;
  const invoke = (command, fields = {}, actor = owner, cli = 'task-runtime/cli.mjs') => spawnSync(process.execPath, [cli, command, '--db', path], {
    input: JSON.stringify({ project_id: 'project', operation_id: `provider-${sequence++}`, control_epoch: 0, actor, ...fields }), encoding: 'utf8',
    env: { ...process.env, HC_TERMINAL_ID: actor.address },
  });
  const call = (command, fields = {}, actor = owner) => {
    const result = invoke(command, fields, actor);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const show = () => call('show', { task_id: 'task' });
  call('init', { team_id: 'team', repo: directory, members, parent: pm, source: 'qa:isolated', mode: 'offline' }, pm);
  const products = [];
  for (let index = 0; index < providers; index++) {
    const task_id = `producer-${index}`;
    call('create', { task_id, expected_revision: 0, goal: 'Produce the requested evidence', source: 'qa:provider-source',
      acceptance: ['R1'], owner: pm.address, reviewer: reviewer.address, next_action: 'Write the original file' });
    const producer = call('claim', { task_id, expected_revision: 1 }, pm);
    const artifact = join(directory, `evidence-${index}.txt`);
    writeFileSync(artifact, `Checked provider evidence ${index}\n`);
    const delivered = call('deliver', { task_id, expected_revision: producer.revision, run_id: producer.current_run_id,
      version: 'v1', artifact, check: 'qa:read original bytes', remaining: [] }, pm);
    products.push({ task_id, run_id: producer.current_run_id, artifact: delivered.artifacts[0] });
  }
  call('create', { task_id: 'task', expected_revision: 0, goal: 'Choose a switch time', source: 'qa:original', acceptance: ['R1'],
    owner: owner.address, reviewer: reviewer.address, next_action: 'Prepare the choice' });
  let task = call('claim', { task_id: 'task', expected_revision: 1 });
  const work = task.current_run_id;
  for (let index = 0; index < providers; index++) task = call('wait', { task_id: 'task', expected_revision: task.revision,
    dependency_id: `evidence-${index}`, provider: pm.address, condition: 'Return checked evidence', version: 'v1', request: 'Return original v1',
    result: { task_id: products[index].task_id, run_id: products[index].run_id } });
  task = call('question-open', { task_id: 'task', expected_revision: task.revision, run_id: work, question_id: 'switch',
    question: '何时切换？', source: 'qa:question', brief: { version: 1, kind: 'simple', impact: '新预约会改变',
      recommendation: '周一切换', reason: '有人值守', delay: '继续旧流程', scope: '只影响新预约',
      choices: [{ id: 'later', label: '周一', effect: '保留值守' }, { id: 'now', label: '今天', effect: '需要值守' }] } });
  const question = task.questions[0];
  const callback = { task_id: 'task', question_id: question.question_id, run_id: work, open_revision: question.open_revision,
    question_epoch: question.control_epoch, host_request_id: 'qa:original-dialog', brief_digest: question.brief_digest,
    scope: question.brief.scope, source: 'qa:owner-callback' };
  call('question-present', callback);
  call('question-pending', callback);
  const claim = (index = 0) => {
    const task = show();
    return call('claim', { task_id: 'task', expected_revision: task.revision,
      delivery_id: task.dependencies[index].delivery_id }, pm);
  };
  const satisfy = (index = 0) => {
    const task = show();
    return call('satisfy', { task_id: 'task', expected_revision: task.revision, dependency_id: `evidence-${index}`,
      version: 'v1', evidence: products[index].artifact.artifact, next_action: 'Continue with the evidence and answer' }, pm);
  };
  const answer = (fields = {}, actor = owner) => call('question-answer', { ...callback, answer: ' later ', ...fields }, actor);
  const deliveries = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return db.prepare("SELECT body FROM records WHERE kind='delivery'").all().map(row => JSON.parse(row.body)); }
    finally { db.close(); }
  };
  const snapshot = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return Object.fromEntries(['records', 'events', 'operations'].map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])); }
    finally { db.close(); }
  };
  const rawTask = () => JSON.parse(snapshot().records.find(row => row.kind === 'task' && row.id === 'task').body);
  return { path, directory, call, invoke, show, claim, satisfy, answer, callback, question, work, pm, owner, reviewer, deliveries,
    products, snapshot, rawTask };
}

test('original Owner answer survives a complete provider claim in both settlement orders', async t => {
  for (const answerFirst of [true, false]) await t.test(answerFirst ? 'answer before provider result' : 'provider result before answer', t => {
    const f = fixture(t);
    const claimed = f.claim(), provider = claimed.current_run_id;
    const providerBefore = f.call('show', { task_id: 'task', run_id: provider });
    assert.equal(providerBefore.previous_run_id, f.work);
    assert.equal(providerBefore.dependency_id, 'evidence-0');
    if (!answerFirst) f.satisfy();
    const rawBefore = f.rawTask().runs.find(run => run.run_id === provider);
    const replied = f.answer();
    assert.equal(replied.questions[0].choice_applicable, true);
    assert.equal(replied.questions[0].state, 'answered');
    assert.equal(replied.current_run_id, provider);
    assert.deepEqual(f.rawTask().runs.find(run => run.run_id === provider), rawBefore);
    assert.deepEqual(f.call('show', { task_id: 'task', run_id: provider }), answerFirst ? providerBefore
      : { ...providerBefore, state: 'completed' });
    assert.equal(replied.runs.find(run => run.run_id === f.work).state, 'completed');
    assert.equal(replied.state, answerFirst ? 'waiting' : 'ready');
    if (answerFirst) {
      assert.equal(f.deliveries().filter(d => d.action === 'dependency_resolved').length, 0);
      assert.equal(f.satisfy().state, 'ready');
    }
    const final = f.show();
    f.answer(); f.satisfy();
    assert.deepEqual(f.show(), final);
    assert.equal(f.deliveries().filter(d => d.action === 'dependency_resolved').length, 1);
    assert.equal(f.deliveries().find(d => d.action === 'dependency_resolved').recipient.address, f.owner.address);
  });
});

test('an already inapplicable historical choice cannot become effective on callback retry', t => {
  const f = fixture(t);
  f.claim();
  const oldCLI = existsSync('legacy/uxd-168dc12a/task-runtime/cli.mjs') ? 'legacy/uxd-168dc12a/task-runtime/cli.mjs'
    : '.context/uxd-dev-20261205/candidate-uxd-v1/task-runtime/cli.mjs';
  const result = f.invoke('question-answer', { ...f.callback, answer: ' later ' }, f.owner, oldCLI);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).questions[0].choice_applicable, false);
  const before = f.show();
  f.answer();
  assert.deepEqual(f.show(), before);
  assert.equal(f.show().questions[0].choice_applicable, false);
  assert.equal(f.deliveries().filter(d => d.action === 'dependency_resolved').length, 0);
  const conflict = f.invoke('question-answer', { ...f.callback, answer: 'now' });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /operation_conflict/);
});

test('all provider claims must remain provable, not just the last dependency run', t => {
  const f = fixture(t, 2);
  const first = f.claim().current_run_id;
  f.satisfy();
  // 含糊原话只保留问答等待，并按现有流程刷新另一份 queued delivery 的修订。
  f.answer({ answer: '再确认一下' });
  const second = f.claim(1).current_run_id;
  const original = f.rawTask();
  assert.equal(original.runs.at(-1).previous_run_id, first);
  assert.equal(f.deliveries().filter(d => d.action === 'dependency_resolved').length, 0);
  const delivery = f.deliveries().find(d => d.run_id === second);
  const setRecord = (kind, id, value) => {
    // 仅破坏本测试新建的私有库，构造公开门禁通常不允许产生的反事实缺证。
    const db = new DatabaseSync(f.path);
    try { db.prepare('UPDATE records SET body=? WHERE kind=? AND id=?').run(JSON.stringify(value), kind, id); }
    finally { db.close(); }
  };
  const cases = [
    task => { delete task.runs.at(-1).previous_run_id; },
    task => { delete task.runs.at(-1).dependency_id; },
    task => { task.runs.at(-1).previous_run_id = f.work; },
    task => { task.runs.find(r => r.run_id === first).purpose = 'work'; },
    task => { task.runs.find(r => r.run_id === first).purpose = 'review'; },
    task => { task.runs.find(r => r.run_id === first).purpose = 'coordination'; },
    task => { task.current_run_id = first; },
    task => { task.dependencies[0].delivery_id = 'unrelated'; },
    task => { task.runs.at(-1).control_epoch = -1; },
    task => { task.runs.at(-1).last_operation = { outcome: 'unknown' }; },
    task => { task.runs.find(r => r.run_id === f.work).cancel_request = { settled: true }; },
    task => { task.runs.find(r => r.run_id === f.work).state = 'completed'; },
    task => { task.runs.find(r => r.run_id === f.work).end_reason = { reason: 'interrupted' }; },
    task => { task.owner = f.reviewer.address; },
  ];
  for (const corrupt of cases) {
    const task = structuredClone(original); corrupt(task); setRecord('task', 'task', task);
    const providerBefore = task.runs.filter(r => r.purpose === 'dependency');
    const answer = f.answer();
    assert.equal(answer.questions[0].choice_applicable, false);
    assert.equal(answer.state, 'waiting');
    assert.deepEqual(f.rawTask().runs.filter(r => r.purpose === 'dependency'), providerBefore);
    assert.equal(f.deliveries().filter(d => d.action === 'dependency_resolved').length, 0);
  }
  for (const bad of [ { ...delivery, project_id: 'elsewhere' }, { ...delivery, task_id: 'unrelated' },
    { ...delivery, recipient: f.reviewer }, { ...delivery, run_id: first } ]) {
    setRecord('task', 'task', original); setRecord('delivery', delivery.delivery_id, bad);
    assert.equal(f.answer().questions[0].choice_applicable, false);
    assert.equal(f.deliveries().filter(d => d.action === 'dependency_resolved').length, 0);
  }
  setRecord('task', 'task', original); setRecord('delivery', delivery.delivery_id, delivery);
  const answered = f.answer();
  assert.equal(answered.questions[0].choice_applicable, true);
  assert.equal(answered.state, 'waiting');
  assert.equal(answered.current_run_id, second);
  assert.equal(f.satisfy(1).state, 'ready');
  assert.equal(f.deliveries().filter(d => d.action === 'dependency_resolved').length, 1);
});

test('provider answer exception keeps callback, presentation and business gates in place', t => {
  const f = fixture(t);
  const task = f.claim(), before = f.snapshot();
  for (const [fields, actor, error] of [
    [{}, f.pm, /question_identity/],
    [{ host_request_id: 'another-dialog' }, f.owner, /question_identity/],
    [{ run_id: task.current_run_id }, f.owner, /question_identity/],
    [{ brief_digest: 'old' }, f.owner, /question_version/],
    [{ scope: '所有任务' }, f.owner, /question_version/],
  ]) {
    const result = f.invoke('question-answer', { ...f.callback, answer: 'later', ...fields }, actor);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
    assert.deepEqual(f.snapshot(), before);
  }
  const repeatedDisplay = f.invoke('question-present', f.callback);
  assert.notEqual(repeatedDisplay.status, 0);
  assert.match(repeatedDisplay.stderr, /question_state/);
  const business = f.invoke('gate', { tool: 'read' });
  assert.notEqual(business.status, 0);
  assert.match(business.stderr, /active_run/);
  assert.deepEqual(f.snapshot(), before);
  const callback = { operation_id: 'same-callback', answer: 'later' };
  const answered = f.answer(callback), committed = f.snapshot();
  assert.equal(answered.questions[0].choice_applicable, true);
  assert.deepEqual(f.answer(callback), answered);
  assert.deepEqual(f.snapshot(), committed);
  const conflict = f.invoke('question-answer', { ...f.callback, ...callback, answer: 'now' });
  assert.match(conflict.stderr, /operation_conflict/);
  assert.deepEqual(f.snapshot(), committed);
});

// 本组只在全新私有合成库替代终态来源；CLI end 和所有业务门禁使用产品实现。
function lateQuestionTerminal(f) {
  const unknown = f.call('end', { task_id: 'task', expected_revision: f.show().revision, run_id: f.work,
    reason: 'unknown', source: 'synthetic:original-unknown' }, f.pm);
  const event_id = `synthetic:terminal:${f.work}`, source = `synthetic:terminal-source:${f.work}`;
  const run = unknown.runs.find(row => row.run_id === f.work);
  const event = { project_id: 'project', task_id: 'task', run_id: f.work, member: f.owner,
    kind: 'session_stop', stop_reason: 'stop', source, occurred_at: run.ended_at + 1, synthetic: true };
  run.settlement = { event_id, source, pid: 424242 };
  const db = new DatabaseSync(f.path);
  try {
    db.prepare('INSERT INTO records VALUES(?,?,?)').run('native-event', event_id, JSON.stringify(event));
    db.prepare("UPDATE records SET body=? WHERE kind='task' AND id='task'").run(JSON.stringify(unknown));
  } finally { db.close(); }
  return () => f.call('end', { task_id: 'task', expected_revision: f.show().revision, run_id: f.work,
    reason: 'natural', source, settlement_event_id: event_id }, f.pm);
}

test('WT2-QUESTION-SETTLED-CHAIN-1：合法迟到结算后首次答复与provider双等待各自结算且至多恢复一次', async t => {
  for (const answerFirst of [false, true]) await t.test(answerFirst ? '先答复后provider齐备' : 'QA原顺序：先provider齐备后首次答复', t => {
    const f = fixture(t); f.claim();
    const settle = lateQuestionTerminal(f); settle();
    if (!answerFirst) f.satisfy();
    const before = f.rawTask(), work = before.runs.find(row => row.run_id === f.work);
    assert.equal(work.state, 'completed');
    assert.equal(work.end_reason.reason, 'natural');
    assert.equal(work.end_history.at(-1).reason.reason, 'unknown');
    assert.equal(work.end_reason.settlement_event_id, work.settlement.event_id);
    assert.equal(before.questions[0].state, 'pending');
    assert.equal(before.questions[0].attempt, 1);
    assert.equal(f.deliveries().filter(row => row.action === 'dependency_resolved').length, 0);
    const result = f.answer();
    assert.equal(result.questions[0].choice_applicable, true);
    assert.equal(result.questions[0].state, 'answered');
    assert.equal(result.state, answerFirst ? 'waiting' : 'ready');
    if (answerFirst) {
      assert.equal(f.deliveries().filter(row => row.action === 'dependency_resolved').length, 0);
      assert.equal(f.satisfy().state, 'ready');
    }
    const final = f.rawTask();
    f.answer(); f.satisfy();
    assert.deepEqual(f.rawTask(), final);
    assert.deepEqual(final.runs.find(row => row.run_id === f.work), work);
    assert.equal(final.runs.length, before.runs.length);
    const intents = f.deliveries().filter(row => row.action === 'dependency_resolved');
    assert.equal(intents.length, 1);
    assert.equal(intents[0].recipient.address, f.owner.address);
    assert.equal(intents[0].state, 'queued');
  });
});

test('WT2 late question chain rejects unbound completed, terminal substitution and remaining unknown effects', t => {
  const f = fixture(t); f.claim(); lateQuestionTerminal(f)(); f.satisfy();
  const original = f.rawTask(), work = original.runs.find(run => run.run_id === f.work);
  const terminalRow = f.snapshot().records.find(row => row.kind === 'native-event' && row.id === work.end_reason.settlement_event_id);
  const terminal = JSON.parse(terminalRow.body);
  const cases = [
    ['bare completed', run => { delete run.end_reason; delete run.end_history; delete run.settlement; }],
    ['ordinary natural', run => { delete run.end_history; delete run.end_reason.settlement_event_id; }],
    ['last history is not unknown', run => { run.end_history.push({ reason: { reason: 'natural' }, ended_at: run.ended_at }); }],
    ['failed', run => { run.state = 'failed'; run.end_reason.reason = 'failed'; }],
    ['interrupted', run => { run.state = 'interrupted'; run.end_reason.reason = 'interrupted'; }],
    ['missing terminal', run => { run.end_reason.settlement_event_id = 'synthetic:missing'; }],
    ['wrong run', (_run, _task, event) => { event.run_id = original.current_run_id; }],
    ['wrong project', (_run, _task, event) => { event.project_id = 'other'; }],
    ['wrong task', (_run, _task, event) => { event.task_id = 'other'; }],
    ['wrong member', (_run, _task, event) => { event.member = f.pm; }],
    ['wrong source', (_run, _task, event) => { event.source = 'synthetic:unrelated'; }],
    ['wrong reason', (_run, _task, event) => { event.kind = 'agent_end'; event.stop_reason = 'error'; }],
    ['earlier terminal', (_run, _task, event) => { event.occurred_at = 0; }],
    ['wrong settlement binding', run => { run.settlement.event_id = 'synthetic:other'; }],
    ['cancelled work', run => { run.cancel_request = { settled: true }; }],
    ['unsettled work', run => { run.last_operation = { outcome: 'unknown' }; }],
    ['broken provider chain', (_run, task) => { task.runs.at(-1).previous_run_id = 'synthetic:other'; }],
    ['unsettled provider', (_run, task) => { task.runs.at(-1).last_operation = { outcome: 'unknown' }; }],
  ];
  for (const [name, corrupt] of cases) {
    // 仅在本测试私有库构造缺证；答复仍走公开CLI，不写真实或历史业务库。
    const value = structuredClone(original), evidence = structuredClone(terminal);
    corrupt(value.runs.find(run => run.run_id === f.work), value, evidence);
    const db = new DatabaseSync(f.path);
    try {
      db.prepare("UPDATE records SET body=? WHERE kind='task' AND id='task'").run(JSON.stringify(value));
      db.prepare("UPDATE records SET body=? WHERE kind='native-event' AND id=?").run(JSON.stringify(evidence), terminalRow.id);
    } finally { db.close(); }
    const result = f.answer();
    assert.equal(result.questions[0].choice_applicable, false, name);
    assert.equal(result.questions[0].state, 'pending', name);
    assert.equal(result.state, 'waiting', name);
    assert.deepEqual(f.rawTask().runs, value.runs, name);
    assert.equal(f.deliveries().filter(row => row.action === 'dependency_resolved').length, 0, name);
  }
});

test('WT2 unknown期间已存不适用答复在合法结算后仍不能升级', t => {
  const f = fixture(t); f.claim();
  const settle = lateQuestionTerminal(f);
  const reply = f.answer();
  assert.equal(reply.questions[0].choice_applicable, false);
  assert.equal(reply.questions[0].state, 'pending');
  settle(); f.satisfy();
  const before = f.rawTask();
  const repeated = f.answer();
  assert.equal(repeated.questions[0].choice_applicable, false);
  assert.equal(repeated.questions[0].state, 'pending');
  assert.deepEqual(f.rawTask(), before);
  assert.equal(f.deliveries().filter(row => row.action === 'dependency_resolved').length, 0);
});
