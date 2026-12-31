import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { TaskStore } from '../store.mjs';
import { readTask } from '../task-read.mjs';
import { checkExecution } from '../hosts.mjs';
import { awaitInputApproval } from '../input-journal.mjs';

// Synthetic seats only. All deliveries, defects, approvals, stops and revisions use the runtime transactions.
function setup(t, { version = 2, mode = 'live' } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-read-'))), path = join(dir, 'isolated.sqlite');
  const repo = join(dir, 'repo'), project_id = 'private', task_id = 'verify';
  const members = ['pm', 'developer', 'tester'].map((role, i) => ({ role, address: 'seat-' + i,
    session_id: 'synthetic-' + i, created_ms: i + 1, machine: 'local', core_id: 'isolated', harness: 'omp' }));
  const [pm, dev, qa] = members;
  let s = new TaskStore(path), seq = 0;
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(repo, 'tests'), { recursive: true });
  mkdirSync(join(repo, 'inputs'));
  const paths = ['inputs/sample.txt', 'inputs/样本 2.txt'];
  for (const file of paths) writeFileSync(join(repo, file), 'approved');
  writeFileSync(join(repo, 'inputs/private.txt'), 'not approved');
  const project = () => s.get('project', project_id), task = () => s.get('task', task_id);
  const native = actor => ({ actor, native_session_id: actor.session_id, native_pid: process.pid });
  const call = (command, actor, fields = {}) => s.execute(command, { ...native(actor), project_id, control_epoch: project()?.control_epoch ?? 0,
    operation_id: 'op-' + seq++, ...fields });
  const change = (command, actor, fields) => call(command, actor, { task_id, expected_revision: task().revision, ...fields });
  const show = (actor, fields) => readTask(s, project(), 'show', { ...native(actor), project_id, ...fields });
  const inbox = (actor = qa) => show(actor, { own_deliveries: true });
  const prompt = actor => call('native', actor, { kind: 'prompt', source: 'fixture:prompt-' + seq,
    text: 'Process the current task', input_source: 'synthetic:callback' });
  const request = (actor, delivery_id) => change('input-await', actor, { timeout_ms: 60000, ...(delivery_id ? { pull: true, delivery_id } : {}) });
  const approve = ({ approval_id }) => {
    const pm = project().parent;
    const input_audit_id = 'inputs-' + seq++, pending_audit_id = 'pending-' + seq++;
    for (const [audit, operation_id] of [['inputs', input_audit_id], ['pending', pending_audit_id]])
      show(pm, { audit, operation_id, purpose: 'verify exact batch' });
    return change('input-approve', pm, { approval_id, input_audit_id, pending_audit_id, source: 'fixture:checked' });
  };
  const claim = (actor, delivery_id) => {
    prompt(actor);
    const { approval_id } = approve(request(actor, delivery_id));
    return change('claim', actor, { approval_id, ...(delivery_id ? { pull: true, delivery_id } : {}) });
  };
  const review = result => change('review', qa, { run_id: task().current_run_id, version: task().artifacts.at(-1).version,
    result, covered: result === 'pass' ? ['R1'] : [], evidence: 'fixture:QA' });
  call('init', pm, { mode, parent: pm, members, team_id: 'fixtures', repo,
    source: mode === 'live' ? 'herdr:verified-omp-team' : 'fixture:offline' });
  for (const actor of members) call('native', actor, { kind: 'session_start', source: 'fixture:bound' });
  call('create', pm, { task_id, expected_revision: 0, owner: dev.address, reviewer: qa.address, goal: 'Verify the fixture',
    source: 'fixture:goal', acceptance: ['R1'], resources: ['tests'], next_action: 'Implement',
    contract: { capabilities: [{ name: 'python-test', version: '1' }] } });
  change('constraint', pm, { text: 'manual execution only', source: 'fixture:user' });
  let issue_id;
  for (let index = 1; index <= version; index++) {
    const work = claim(dev, inbox(dev)[0]?.delivery_id), artifact = 'tests/check-' + index + '.py';
    writeFileSync(join(repo, artifact), `from pathlib import Path
for name in ${JSON.stringify(paths)}:
    assert Path(name).read_text() == 'approved'
for name, mode in [('inputs/private.txt', 'r'), ('inputs/sample.txt', 'a'), ('tests/extra.txt', 'w')]:
    try: open(name, mode)
    except PermissionError: continue
    raise AssertionError(name)
print('verified v${index}')\n`);
    change('deliver', dev, { run_id: work.current_run_id, version: 'v' + index, artifact, remaining: [], check: 'fixture:dev' });
    if (index === version) break;
    claim(qa, inbox()[0].delivery_id);
    review('fail');
    issue_id ??= s.all('issue')[0].issue_id;
  }
  const update = fields => call('issue-update', pm, { issue_id, expected_revision: s.get('issue', issue_id).revision,
    body: 'Check the current sample', entry_id: 'entry-' + seq++, source: 'fixture:decision', ...fields });
  for (let n = 1; n < 6; n++) update({ action: n === 5 ? 'candidate' : 'append' });
  const old = inbox()[0];
  const grant = (fields = {}, actor = pm) => change('review-read-grant', actor, { version: old.version, issue_id, issue_revision: 6, paths, ...fields });
  const snapshot = () => ['records', 'operations', 'events'].map(table => s.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
  const gate = (tool = 'task_check', actor = qa) => checkExecution(s, project_id, actor, tool);
  return { get s() { return s; }, repo, path, pm, dev, qa, task_id, project_id, task, project, call, change, show, inbox,
    paths, issue_id, old, prompt, request, approve, claim, review, update, grant, snapshot, gate,
    reopen() { s.close(); s = TaskStore.openExisting(path); } };
}

test('rev32 / defect rev6: parent interruption, new approval and same QA reviewing the original v5', t => {
  const f = setup(t, { version: 5 }), { pm, qa, dev, old, issue_id, task_id } = f;
  const stopped = f.claim(qa, old.delivery_id);
  f.change('end', pm, { run_id: stopped.current_run_id, reason: 'interrupted', source: 'fixture:read-denied' });
  const before = f.task(), previous = f.s.get('delivery', old.delivery_id), approvals = f.s.all('input-approval');
  const issue = f.s.get('issue', issue_id);
  assert.equal(before.revision, 32);
  assert.equal(issue.revision, 6);
  assert.deepEqual(f.inbox(), []);
  const fields = { operation_id: 'one-grant', expected_revision: 32 };
  const receipt = f.grant(fields);
  assert.equal(receipt.revision, 33);
  assert.equal(receipt.replaces, old.delivery_id);
  assert.equal(receipt.version, 'v5');
  assert.deepEqual(f.task(), { ...before, revision: 33, review_read_delivery_id: receipt.delivery_id });
  assert.deepEqual(f.s.get('issue', issue_id), issue);
  assert.deepEqual(f.s.all('input-approval'), approvals);
  assert.deepEqual(f.s.get('delivery', old.delivery_id), { ...previous, state: 'superseded', replaced_by: receipt.delivery_id });
  assert.equal(f.s.all('delivery').filter(d => !['fulfilled', 'superseded'].includes(d.state)).length, 1);
  const saved = f.snapshot();
  f.reopen();
  assert.deepEqual(f.grant(fields), receipt);
  assert.throws(() => f.grant({ ...fields, paths: ['inputs/private.txt'] }), /operation_conflict/);
  assert.throws(() => f.grant({ ...fields, operation_id: 'racer' }), /conflict/);
  assert.deepEqual(f.snapshot(), saved);
  const { delivery_id } = receipt, handoff = f.show(qa, { task_id, handoff: true });
  assert.equal(handoff.task.review_read_delivery_id, delivery_id);
  assert.deepEqual(handoff.own_deliveries, [{ task_id, delivery_id, action: 'review', version: 'v5', state: 'queued', revision: 33, control_epoch: 0 }]);
  assert.deepEqual(f.inbox(dev), []);
  assert.deepEqual(f.inbox(pm), []);
  assert.throws(() => f.gate(), /active_run/);
  assert.throws(() => f.request(qa, old.delivery_id), /delivery_required/);
  assert.throws(() => f.request(qa, delivery_id), /input_batch/);
  assert.throws(() => f.change('claim', qa, {}), /delivery_required/);
  assert.throws(() => f.change('claim', qa, { delivery_id, pull: true }), /stale_delivery/);
  const current = f.claim(qa, delivery_id);
  assert.deepEqual(current.runs.slice(0, -1), before.runs);
  assert.deepEqual(current.runs.at(-1).contract_snapshot, before.runs.at(-1).contract_snapshot);
  assert.equal(current.runs.at(-1).previous_run_id, stopped.current_run_id);
  assert.equal(f.s.get('reservation', f.project_id + ':' + task_id).delivery_id, delivery_id);
  assert.deepEqual(f.inbox(), []);
  assert.deepEqual(f.gate().review_read_paths, f.paths);
  assert.equal(f.gate('read').review_read_paths, undefined);
  assert.throws(() => f.gate('write'), /tool_scope/);
  assert.throws(() => f.gate('task_check', dev), /tool_scope|active_run/);
  assert.throws(() => f.grant(), /review_unsettled/);
  const done = f.review('pass');
  assert.equal(done.state, 'done');
  assert.equal(done.reviews.at(-1).version, 'v5');
  assert.deepEqual(done.reviews.at(-1).reviewer, qa);
  assert.deepEqual(done.artifacts, before.artifacts);
  assert.deepEqual(done.contract, before.contract);
  assert.deepEqual(done.reviews.slice(0, -1), before.reviews);
  assert.equal(f.s.get('issue', issue_id).state, 'review');
  assert.throws(() => f.gate(), /active_run/);
  assert.throws(() => f.grant(), /terminal/);
});

function resumeSeat(f, role) {
  const project = f.project(), previous = project.members.find(m => m.role === role);
  const member = { ...previous, address: `${role}-${project.revision}`, created_ms: previous.created_ms + 10 };
  const pm = role === 'pm', parent = pm ? member : project.parent;
  const proof = { previous, member, old_state: 'finished', native_pid: process.pid, session_file: join(f.repo, `${role}.jsonl`),
    kind: pm ? 'same-session-parent-exit' : 'same-session-member-exit' };
  f.call(pm ? 'restore-parent' : 'rebind', parent, { parent, expected_revision: project.revision, source: 'herdr:verified-omp-resume',
    members: project.members.map(m => m === previous ? member : m), replacements: [{ from: previous.address, to: member.address }],
    ...(pm ? { recovery_proof: proof } : { scope: 'member', replacement_proof: proof }) });
  f.call('native', member, { kind: 'session_start', session_file: proof.session_file, source: 'fixture:resumed' });
  return member;
}

for (const result of ['pass', 'fail']) test(`cross-epoch v5 grant: original QA can ${result} without replaying the held delivery`, t => {
  const f = setup(t, { version: 5 });
  resumeSeat(f, 'tester');
  resumeSeat(f, 'pm');
  const dev = resumeSeat(f, 'developer'), qa = resumeSeat(f, 'tester');
  resumeSeat(f, 'pm');
  const before = f.task(), epoch = f.project().control_epoch, issue_revision = f.s.get('issue', f.issue_id).revision;
  const old = f.s.get('delivery', f.old.delivery_id);
  assert.equal(old.state, 'held');
  assert.equal(old.attempt, 0);
  assert.equal(old.control_epoch, 0);
  assert.deepEqual(old.rebound_recipient, qa);
  assert.deepEqual(f.inbox(qa), []);
  assert.throws(() => f.grant({ control_epoch: 0, issue_revision }, f.project().parent), /epoch_conflict/);
  const grant = f.grant({ issue_revision }, f.project().parent);
  f.reopen();
  assert.equal(grant.control_epoch, epoch);
  assert.equal(grant.replaces, old.delivery_id);
  assert.notEqual(grant.delivery_id, old.delivery_id);
  assert.deepEqual(f.inbox(qa).map(d => d.delivery_id), [grant.delivery_id]);
  assert.throws(() => f.request(qa, old.delivery_id), /delivery_required/);
  assert.throws(() => f.change('claim', qa, { pull: true, delivery_id: grant.delivery_id }), /stale_delivery/);
  const current = f.claim(qa, grant.delivery_id);
  assert.equal(current.runs.at(-1).control_epoch, epoch);
  assert.deepEqual(f.gate('task_check', qa).review_read_paths, f.paths);
  const reviewed = f.change('review', qa, { run_id: current.current_run_id, version: 'v5', result, covered: ['R1'], evidence: 'fixture:verified' });
  assert.deepEqual(reviewed.runs.slice(0, -1), before.runs);
  assert.deepEqual(reviewed.artifacts, before.artifacts);
  assert.deepEqual(reviewed.reviews.at(-1).reviewer, qa);
  assert.deepEqual(f.s.get('delivery', old.delivery_id), { ...old, state: 'superseded', replaced_by: grant.delivery_id });
  if (result === 'pass') return assert.equal(reviewed.state, 'done');
  const [repair] = f.inbox(dev);
  assert.equal(repair?.action, 'repair');
  f.claim(dev, repair.delivery_id);
  assert.equal(f.gate('task_shell', dev).review_read_paths, undefined);
});

test('a control change fences both ordinary and previously granted deliveries until a fresh grant', t => {
  const f = setup(t);
  const advance = () => f.call('disable', f.pm, { expected_revision: f.project().revision, source: 'fixture:disable' });
  const prior = f.s.get('delivery', f.old.delivery_id);
  const project = advance();
  assert.equal(f.s.pullCurrent(project, f.task(), { ...prior, control_epoch: project.control_epoch }, f.qa), false);
  const first = f.grant();
  advance();
  assert.deepEqual(f.inbox(), []);
  f.prompt(f.qa);
  assert.throws(() => f.request(f.qa, first.delivery_id), /stale_delivery/);
  const next = f.grant();
  assert.equal(next.replaces, first.delivery_id);
  assert.deepEqual(f.inbox().map(d => d.delivery_id), [next.delivery_id]);
});

test('stale approval snapshots close without authorizing the replacement or deleting historical evidence', t => {
  for (const state of ['pending', 'approved', 'cancelled', 'held', 'superseded']) {
    const f = setup(t), { old, pm, qa } = f;
    let approval;
    if (['held', 'superseded'].includes(state)) {
      if (state === 'superseded') f.change('coverage', pm, { coverage: 'unknown', source: 'fixture:input' });
      assert.equal(f.s.dispatchUpdate(old.delivery_id, 'dispatching').state, state);
    } else {
      f.prompt(qa);
      approval = f.request(qa, old.delivery_id);
      if (state !== 'pending') f.approve(approval);
      if (state === 'cancelled') f.call('input-cancel', qa, { approval_id: approval.approval_id, reason: 'expired' });
      f.prompt(qa);
    }
    const { delivery_id } = f.grant();
    assert.equal(f.task().input_approval_id, undefined);
    assert.deepEqual(f.show(pm, { pending_input_approvals: true }), []);
    if (approval) {
      assert.equal(f.s.get('input-approval', approval.approval_id).state, 'closed');
      assert.throws(() => f.approve(approval), /input_batch/);
      assert.throws(() => f.change('claim', qa, { delivery_id, pull: true, approval_id: approval.approval_id }), /stale_delivery/);
    }
    assert.deepEqual(f.inbox().map(d => d.delivery_id), [delivery_id]);
    assert.equal(f.claim(qa, delivery_id).runs.at(-1).purpose, 'review');
    assert.deepEqual(f.gate().review_read_paths, f.paths);
  }
});

test('a fresh grant can recover a second invalidated approval after a parent stop without replaying either handoff', t => {
  const f = setup(t), { qa, pm } = f;
  const { current_run_id: run_id } = f.claim(qa, f.old.delivery_id);
  f.change('end', pm, { run_id, reason: 'interrupted', source: 'fixture:stop' });
  const first = f.grant();
  f.prompt(qa);
  const { approval_id } = f.approve(f.request(qa, first.delivery_id));
  f.prompt(qa);
  assert.throws(() => f.change('claim', qa, { delivery_id: first.delivery_id, pull: true, approval_id }), /input_batch/);
  const current = f.grant();
  assert.equal(current.replaces, first.delivery_id);
  assert.equal(f.s.get('input-approval', approval_id).state, 'closed');
  assert.deepEqual(f.inbox().map(d => d.delivery_id), [current.delivery_id]);
  assert.throws(() => f.request(qa, first.delivery_id), /delivery_required/);
  f.claim(qa, current.delivery_id);
  f.review('fail');
  assert.deepEqual(f.inbox(f.dev).map(d => d.action), ['repair']);
});

test('a rejected grant leaves the pending wait intact, a committed one wakes it as closed', async t => {
  const f = setup(t);
  f.reopen();
  f.prompt(f.qa);
  const { approval_id } = f.request(f.qa, f.old.delivery_id);
  const before = f.snapshot();
  assert.throws(() => f.grant({ paths: ['inputs/missing'] }), /review_read_scope/);
  assert.deepEqual(f.snapshot(), before);
  const waiting = awaitInputApproval(f.path, {
    timeout_ms: 5000,
    readStatus: () => f.s.inputApprovalStatus({ approval_id, project_id: f.project_id, actor: f.qa,
      native_pid: process.pid, native_session_id: f.qa.session_id }),
    cancel: reason => f.call('input-cancel', f.qa, { approval_id, reason }),
  });
  const next = f.grant();
  await assert.rejects(waiting, /input_await: closed/);
  assert.equal(f.s.get('input-approval', approval_id).reason, 'review-read-grant');
  assert.deepEqual(f.inbox().map(d => d.delivery_id), [next.delivery_id]);
});

test('two isolated CLI writers racing the same revision create a single grant and one executable handoff', async t => {
  const f = setup(t, { mode: 'offline' });
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const submit = operation_id => {
    const input = { project_id: f.project_id, task_id: f.task_id, actor: f.pm, operation_id,
      control_epoch: 0, expected_revision: f.old.revision, version: f.old.version, issue_id: f.issue_id, issue_revision: 6, paths: f.paths };
    return promisify(execFile)(process.execPath, ['--no-warnings', cli, 'review-read-grant', '--db', f.path,
      '--request', Buffer.from(JSON.stringify(input)).toString('base64url')]);
  };
  const results = await Promise.allSettled([submit('one'), submit('two')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(JSON.parse(results.find(r => r.status === 'rejected').reason.stderr).error, 'conflict');
  const receipt = JSON.parse(results.find(r => r.status === 'fulfilled').value.stdout);
  f.reopen();
  assert.equal(f.s.events().filter(e => e.kind === 'review-read-grant').length, 1);
  assert.deepEqual(f.inbox().map(d => d.delivery_id), [receipt.delivery_id]);
  f.claim(f.qa, receipt.delivery_id);
  assert.deepEqual(f.gate().review_read_paths, f.paths);
});

test('rejects stale authority, mismatched defects, scope injection and non-files atomically', t => {
  const f = setup(t), { pm, qa, dev, repo, old, issue_id } = f;
  symlinkSync('inputs', join(repo, 'alias'));
  symlinkSync('sample.txt', join(repo, 'inputs', 'link'));
  linkSync(join(repo, 'inputs/private.txt'), join(repo, 'inputs/hard'));
  f.call('create', pm, { task_id: 'other', expected_revision: 0, goal: 'other', source: 'fixture:other',
    acceptance: ['one'], owner: dev.address, reviewer: qa.address, next_action: 'work' });
  for (const [id, type, task_ids] of [['other', 'defect', ['other']], ['many', 'defect', ['other', f.task_id]], ['question', 'question', [f.task_id]]])
    f.call('issue-create', qa, { issue_id: id, task_ids, type, title: id, body: id, source: 'fixture:report', expected_revision: 0,
      entry_id: 'entry:' + id, source_identity: 'fixture:qa', source_event_ref: 'event:' + id, source_problem_key: id });
  const before = f.snapshot();
  for (const actor of [dev, qa, { ...dev, role: 'pm' }, { ...pm, session_id: 'spoof' }])
    assert.throws(() => f.grant({}, actor), /role|identity/);
  for (const [change, code] of [[{ control_epoch: 1 }, 'epoch_conflict'], [{ native_pid: 1 }, 'input_identity'],
    [{ expected_revision: old.revision - 1 }, 'conflict'], [{ version: 'v1' }, 'stale_version'], [{ issue_revision: 5 }, 'issue_conflict'],
    [{ reviewer: pm.address }, 'invalid'], [{ write_scope: ['.'] }, 'invalid'], [{ contract: { read_scope: ['.'] } }, 'invalid']])
    assert.throws(() => f.grant(change), { code });
  for (const id of ['missing', 'other', 'many', 'question'])
    assert.throws(() => f.grant({ issue_id: id, issue_revision: 1 }), /issue_scope/);
  for (const paths of [null, [], 'inputs', [false], [''], ['.'], ['inputs'], ['../isolated.sqlite'], ['inputs/../tests/check-2.py'],
    ['./inputs/sample.txt'], ['inputs//sample.txt'], ['inputs\\sample.txt'], [join(repo, 'inputs/sample.txt')],
    ['file:inputs/sample.txt'], ['inputs/link'], ['alias/sample.txt'], ['inputs/hard'], ['inputs/no-file'],
    ['inputs/sample.txt', 'inputs/sample.txt'], [f.paths[0], 'inputs/link']])
    assert.throws(() => f.grant({ paths }), { code: 'review_read_scope' });
  assert.deepEqual(f.snapshot(), before);
  f.update({ action: 'resolve', result: 'cancelled' });
  assert.throws(() => f.grant({ issue_id, issue_revision: 7 }), /issue_scope/);
});

test('review grant cannot override unknown sends, unsettled effects, changed artifacts or a read denial', t => {
  for (const mode of ['unknown', 'host_accepted', 'running', 'pending', 'artifact', 'constraint', 'pause']) {
    const f = setup(t), { pm, qa, old } = f;
    if (mode === 'unknown' || mode === 'host_accepted') f.s.dispatchUpdate(old.delivery_id, mode, { source: 'fixture:transport' });
    if (mode === 'running' || mode === 'pending') {
      const { current_run_id: run_id } = f.claim(qa, old.delivery_id);
      if (mode === 'pending') {
        f.change('operation', qa, { run_id, operation_ref: 'effect', outcome: 'unknown', evidence: 'fixture:uncertain' });
        f.change('end', pm, { run_id, reason: 'interrupted', source: 'fixture:stop' });
      }
    }
    if (mode === 'artifact') writeFileSync(join(f.repo, 'tests/check-2.py'), 'changed');
    if (mode === 'constraint') f.change('constraint', pm, { denied_actions: ['read'], text: 'do not read', source: 'fixture:deny' });
    if (mode === 'pause') f.call('pause', pm, { expected_revision: f.project().revision, source: 'fixture:pause' });
    const before = f.snapshot();
    assert.throws(() => f.grant({ control_epoch: f.project().control_epoch }), /delivery_state|review_unsettled|artifact_changed|restricted|state/, mode);
    assert.deepEqual(f.snapshot(), before, mode);
  }
});

test('file replacement and defect changes invalidate inbox, pending approvals and running task_check', t => {
  for (const stage of ['inbox', 'approval', 'claim', 'gate']) {
    const f = setup(t), { qa } = f;
    const { delivery_id } = f.grant();
    f.prompt(qa);
    const pending = stage !== 'inbox' && f.request(qa, delivery_id);
    const approval = ['claim', 'gate'].includes(stage) && f.approve(pending);
    const claim = () => f.change('claim', qa, { pull: true, delivery_id, approval_id: approval.approval_id });
    if (stage === 'gate') claim();
    if (stage === 'approval' || stage === 'claim') f.update({ action: 'append' });
    else {
      const path = join(f.repo, f.paths[0]);
      rmSync(path);
      symlinkSync('private.txt', path);
    }
    const before = f.snapshot();
    assert.deepEqual(f.inbox(), []);
    if (stage === 'approval') assert.throws(() => f.approve(pending), /issue_conflict/);
    if (stage === 'claim') assert.throws(claim, /issue_conflict/);
    if (stage === 'gate') {
      assert.throws(() => f.gate(), /review_read_scope/);
      assert.throws(() => f.review('pass'), /review_read_scope/);
    }
    if (stage !== 'approval') assert.deepEqual(f.snapshot(), before);
  }
});

test('natural stop can resume the granted review, then fail and return to the original owner without carrying permissions forward', t => {
  const f = setup(t), { qa, dev, pm } = f;
  const stopped = f.claim(qa, f.old.delivery_id);
  f.change('end', pm, { run_id: stopped.current_run_id, reason: 'interrupted', source: 'fixture:read-denied' });
  const { delivery_id } = f.grant();
  const review = f.claim(qa, delivery_id);
  for (const kind of ['agent_end', 'session_stop']) f.call('native', qa, { kind, settlement_id: 'qa-stop', stop_reason: 'stop', source: 'fixture:' + kind });
  assert.equal(f.inbox()[0].resume_run_id, review.current_run_id);
  f.claim(qa, delivery_id);
  assert.deepEqual(f.gate().review_read_paths, f.paths);
  f.review('fail');
  assert.equal(f.task().review_read_delivery_id, undefined);
  const [repair] = f.inbox(dev);
  assert.equal(repair.action, 'repair');
  const work = f.claim(dev, repair.delivery_id);
  assert.equal(f.gate('task_shell', dev).review_read_paths, undefined);
  writeFileSync(join(f.repo, 'tests/next.py'), 'print(3)\n');
  f.change('deliver', dev, { run_id: work.current_run_id, version: 'next', artifact: 'tests/next.py', check: 'fixture:next', remaining: [] });
  f.claim(qa, f.inbox()[0].delivery_id);
  assert.equal(f.gate().review_read_paths, undefined);
  assert.equal(f.review('pass').state, 'done');
});
