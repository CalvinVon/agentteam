import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tasks.test.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { reviewMarkdown, verifyQuestionMaterials } from '../question-materials.mjs';
import { normalizeBrief } from '../question-brief.mjs';

const decision = {
  version: 1, kind: 'simple', impact: '现有预约不变', recommendation: '周一切换', reason: '有人值守',
  delay: '继续使用现有流程', scope: '只影响新预约', choices: [
    { id: 'monday', label: '周一切换', effect: '保留周末值守' },
    { id: 'today', label: '今天切换', effect: '今天需要值守' },
  ],
};

function setup(t) {
  const f = fixture(t);
  f.create();
  const task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const request = { task_id: 'task', run_id: task.current_run_id, expected_revision: task.revision,
    question_id: 'switch', question: '何时切换？', source: 'qa:original', brief: decision };
  const event = (q, command, fields = {}, actor = f.dev) => f.call(command, {
    task_id: 'task', question_id: q.question_id, run_id: q.run_id, open_revision: q.open_revision,
    question_epoch: q.control_epoch, brief_digest: q.brief_digest, scope: q.brief.scope,
    host_request_id: `dialog-${q.question_id}`, source: 'qa:callback', ...fields,
  }, actor);
  return { ...f, request, event };
}

test('structured question freezes the choice and records only an unambiguous applicable answer', t => {
  const f = setup(t);
  const q = f.call('question-open', f.request).questions[0];
  assert.deepEqual(q.brief, { ...decision, prompt: f.request.question });
  assert.match(q.brief_digest, /^[a-f0-9]{64}$/);
  f.event(q, 'question-present');
  f.event(q, 'question-pending');
  assert.throws(() => f.event(q, 'question-answer', { answer: '1', brief_digest: 'wrong' }), /question_version/);
  assert.throws(() => f.event(q, 'question-answer', { answer: '1', scope: '全部预约' }), /question_version/);
  const unclear = f.event(q, 'question-answer', { answer: '都可以' });
  assert.equal(unclear.state, 'waiting');
  assert.equal(unclear.questions[0].answer, '都可以');
  assert.equal(unclear.questions[0].choice_applicable, false);
  const answered = f.event(q, 'question-answer', { answer: ' 1 ' });
  assert.equal(answered.questions[0].choice_id, 'monday');
  assert.equal(answered.questions[0].choice_applicable, true);
  assert.equal(answered.questions[0].answer, ' 1 ');
  assert.equal(answered.state, 'ready');
});

test('a structured wait permits independent work and keeps a paused reply historical', t => {
  const f = setup(t);
  const q = f.call('question-open', f.request).questions[0];
  f.event(q, 'question-present');
  f.event(q, 'question-pending');
  f.create('independent');
  const other = f.call('claim', { task_id: 'independent', expected_revision: 1 });
  assert.equal(other.state, 'active');
  f.call('pause', { expected_revision: 1, source: 'qa:pause' }, f.pm);
  const late = f.event(q, 'question-answer', { answer: '2' });
  assert.equal(late.state, 'waiting');
  assert.equal(late.questions[0].answer, '2');
  assert.equal(late.questions[0].choice_applicable, false);
  assert.equal(f.s.all('delivery').some(d => d.action === 'dependency_resolved'), false);
});

test('complex decision verifies external publication bytes before opening, showing and applying', t => {
  const f = setup(t);
  const path = join(dirname(f.path), 'decision.html');
  const html = '<!doctype html><meta charset="utf-8"><title>切换简报</title><main><h1>何时切换？</h1><table><tr><td>周一</td><td>有人值守</td></tr></table></main>';
  const publication = { ref: 'agent-2b4040b0-39f2-4dc5-8673-81048ffd1403', room: 'isolated',
    title: '切换简报', version: 'v1', path, sha256: createHash('sha256').update(html).digest('hex') };
  const input = { ...f.request, brief: { ...decision, kind: 'complex' }, publication };
  assert.throws(() => f.call('question-open', input), /artifact_unverified/);
  writeFileSync(path, html);
  assert.throws(() => f.call('question-open', { ...input, publication: { ...publication, sha256: 'a'.repeat(64) } }), /question_material/);
  const opened = f.call('question-open', input), q = opened.questions[0];
  assert.equal(q.publication.sha256, publication.sha256);
  const previousHome = process.env.HERDR_APP_HOME;
  process.env.HERDR_APP_HOME = dirname(f.path);
  t.after(() => { if (previousHome === undefined) delete process.env.HERDR_APP_HOME; else process.env.HERDR_APP_HOME = previousHome; });
  const registry = join(dirname(f.path), 'agent-office-publications');
  mkdirSync(registry);
  const recordPath = join(registry, `${publication.ref}.json`);
  const record = { id: publication.ref, version: 1, roomKey: publication.room, name: publication.title, kind: 'file', published: true,
    path: q.publication.path, author: { terminal: f.dev.address, createdMs: f.dev.created_ms } };
  assert.throws(() => verifyQuestionMaterials(q, opened.contract, true), /question_material/);
  writeFileSync(recordPath, JSON.stringify({ ...record, author: { ...record.author, createdMs: 999 } }));
  assert.throws(() => verifyQuestionMaterials(q, opened.contract, true), /question_material/);
  writeFileSync(recordPath, JSON.stringify(record));
  assert.doesNotThrow(() => verifyQuestionMaterials(q, opened.contract, true));
  writeFileSync(path, `${html}\n<!-- changed -->`);
  assert.throws(() => f.event(q, 'question-present'), /question_material/);
  assert.equal(f.s.get('task', 'task').questions[0].attempt, 0);
  writeFileSync(path, html);
  f.event(q, 'question-present');
  f.event(q, 'question-pending');
  writeFileSync(path, `${html}\r\n`);
  assert.throws(() => f.event(q, 'question-answer', { answer: '1' }), /question_material/);
  assert.equal(f.s.get('task', 'task').questions[0].state, 'pending');
});

test('replacement retires the old pending version atomically and keeps its late answer', t => {
  const f = setup(t);
  const old = f.call('question-open', f.request).questions[0];
  f.event(old, 'question-present');
  const pending = f.event(old, 'question-pending');
  const next = { ...f.request, question_id: 'switch-v2', expected_revision: pending.revision,
    supersedes: old.question_id, change: '只保留本月范围', brief: { ...decision, scope: '只影响本月的新预约' } };
  assert.throws(() => f.call('question-open', { ...next, change: '' }), /question_brief/);
  assert.equal(f.s.get('task', 'task').questions[0].state, 'pending');
  const replaced = f.call('question-open', next);
  const [retired, current] = replaced.questions;
  assert.equal(retired.state, 'superseded');
  assert.equal(retired.superseded_by, current.question_id);
  assert.notEqual(old.brief_digest, current.brief_digest);
  const late = f.event(old, 'question-answer', { answer: ' 2 ' });
  assert.equal(late.revision, replaced.revision);
  assert.equal(late.questions[0].late_answer.answer, ' 2 ');
  assert.equal(late.questions[0].late_answer.choice_id, 'today');
  assert.equal(late.questions[0].late_answer.choice_applicable, false);
  assert.deepEqual(late.questions[1], current);
  f.event(current, 'question-present');
  f.event(current, 'question-pending');
  const result = f.event(current, 'question-answer', { answer: '1' });
  assert.equal(result.state, 'ready');
  assert.equal(f.s.all('delivery').filter(d => d.action === 'dependency_resolved').length, 1);
});

test('Files accepts only same-version short Markdown, allocates a UUID key and preserves scoped CLI readback', t => {
  const f = setup(t), dir = dirname(f.path);
  const path = join(dir, 'choice.html'), mdPath = join(dir, 'choice.md'), figure = join(dir, 'diagram.svg');
  const brief = { ...decision, kind: 'complex' };
  const write = (path, body) => {
    writeFileSync(path, body);
    return { path, sha256: createHash('sha256').update(body).digest('hex') };
  };
  const materials = [{ version: 'figure-v1', ...write(figure, '<svg><title>两种切换时机</title></svg>') }];
  const publication = { ref: 'agent-0ac572f7-f9ce-415c-8a4a-fd98fcff32c9', room: 'private', title: '切换简报', version: 'v1',
    ...write(path, '<!doctype html><meta charset="utf-8"><figure>对照图</figure>'), materials };
  const badReview = write(mdPath, '# 完整日志\n'.repeat(200));
  const base = { ...f.request, brief, publication };
  let sequence = 0;
  const cli = (command, input, actor = f.dev) => spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path], {
    input: JSON.stringify({ project_id: 'project', control_epoch: 0, operation_id: `qa-files-${sequence++}`, actor, ...input }), encoding: 'utf8',
  });
  assert.match(cli('question-open', { ...base, file_review: badReview }).stderr, /question_material/);
  assert.match(cli('question-open', { ...base, file_review: { path, sha256: publication.sha256 } }).stderr, /question_material/);
  const markdown = reviewMarkdown(normalizeBrief(base.question, brief), mdPath, path);
  assert.match(markdown, /\[打开 HTML 简报\]\(\.\/choice\.html\)/);
  const file_review = write(mdPath, markdown);
  const input = { ...base, file_review, operation_id: 'files-open' };
  const result = cli('question-open', input);
  assert.equal(result.status, 0, result.stderr);
  const q = JSON.parse(result.stdout).questions[0];
  assert.match(q.file_review.key, /^review\.path\.[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  assert.deepEqual(JSON.parse(cli('question-open', input).stdout).questions[0], q);
  assert.match(cli('question-open', { ...input, source: 'different' }).stderr, /operation_conflict/);
  assert.deepEqual(JSON.parse(cli('show', { task_id: 'task' }).stdout).questions[0], q);
  assert.deepEqual(JSON.parse(cli('show', { task_id: 'task' }, f.qa).stdout).questions, []);
  write(figure, '<svg>替换图</svg>');
  assert.throws(() => f.event(q, 'question-present'), /question_material/);
  write(figure, '<svg><title>两种切换时机</title></svg>');
  write(mdPath, `${markdown}\n`);
  assert.throws(() => f.event(q, 'question-present'), /question_material/);
  assert.equal(f.s.get('task', 'task').questions[0].state, 'prepared');
});
