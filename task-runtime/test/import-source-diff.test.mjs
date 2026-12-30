import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixture } from './tasks.test.mjs';

function scopeFixture(t, outer = {}) {
  const f = fixture(t);
  const item = (source_ref, fields) => ({ source_ref, goal: source_ref, acceptance: ['R1'],
    owner: f.dev.address, reviewer: f.qa.address, next_action: 'Work', state: 'ready', ...fields });
  const request = (operation_id, tasks, actor = f.pm) => {
    const project = f.s.get('project', 'project');
    return spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'import', '--db', f.path], {
      input: JSON.stringify({ project_id: project.project_id, operation_id, actor, control_epoch: project.control_epoch,
        expected_revision: project.revision, source: 'synthetic:scope', source_version: 'v1', paused: true, ...outer, tasks }),
      encoding: 'utf8', timeout: 5000, env: { NODE_NO_WARNINGS: '1' } });
  };
  const snapshot = () => ['records', 'events', 'operations'].map(table => f.s.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  return { store: f.s, pm: f.pm, dev: f.dev, item, request, snapshot };
}

for (const reverse of [false, true]) {
  test(`TC23-IMPORT-RELATED-CC03-1 显式 ID 与来源引用${reverse ? '前向' : '正序'}配对并保留原回执`, t => {
    const { store, pm, item, request, snapshot } = scopeFixture(t);
    const original = item('old-a', { task_id: 'original', state: 'cancelled',
      artifacts: [{ version: 'v1', artifact: 'synthetic:original' }],
      reviews: [{ result: 'partial', version: 'v1', covered: [], evidence: 'synthetic:partial' }],
      dependencies: [{ id: 'pending-input', provider: pm.address, condition: 'pending', version: 'v1', request: 'needed', state: 'waiting' }] });
    const redo = item('redo-a', { related_task: 'original', constraints: [{ text: 'new', active: true, source: 'redo' }] });
    const tasks = [original, redo, item('old-b', { state: 'cancelled' }), item('redo-b', { related_task: 'old-b' })];
    if (reverse) tasks.reverse();
    const first = request('first', tasks);
    assert.equal(first.status, 0, first.stderr);
    const { imported } = JSON.parse(first.stdout);
    const rows = new Map(imported.map(row => [row.source_ref, row]));
    const task = ref => store.get('task', rows.get(ref).task_id);
    assert.equal(rows.get('old-a').task_id, 'original');
    assert.match(rows.get('old-b').task_id, /^import-[0-9a-f]{24}$/);
    assert.equal(new Set(imported.map(row => row.task_id)).size, 4);
    assert.deepEqual(store.events().filter(e => e.kind === 'create').map(e => e.task_id),
      tasks.map(row => rows.get(row.source_ref).task_id));
    assert.deepEqual([task('redo-a').related_task, task('redo-b').related_task], ['original', task('old-b').task_id]);
    for (const [from, to] of [['redo-a', 'old-a'], ['redo-b', 'old-b']]) {
      const old = task(to), next = task(from);
      assert.equal(old.source_ref, to);
      assert.equal(old.state, 'cancelled');
      assert.equal(next.state, 'ready');
      assert.equal(rows.get(from).related_task, old.task_id);
      assert.deepEqual([old.runs, next.runs, next.artifacts, next.reviews, next.dependencies], [[], [], [], [], []]);
    }
    for (const key of ['artifacts', 'reviews', 'dependencies']) assert.deepEqual(task('old-a')[key], original[key]);
    assert.deepEqual(task('redo-a').constraints, redo.constraints);
    const project = store.get('project', 'project');
    assert.deepEqual([project.paused, project.enabled, store.all('reservation'), store.all('delivery')], [true, false, [], []]);
    const before = snapshot();
    const again = request('repeat', tasks);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.stdout, first.stdout);
    const after = snapshot();
    assert.equal(after[2].pop().id, 'repeat');
    assert.deepEqual(after, before);
    const stable = snapshot();
    const changed = request('changed', tasks.map(row => row === redo ? { ...row, related_task: 'old-b' } : row));
    assert.equal(changed.status, 1);
    assert.equal(JSON.parse(changed.stderr).error, 'migration_conflict');
    assert.match(JSON.parse(changed.stderr).message, /source changed/);
    assert.deepEqual(snapshot(), stable);
  });
}

test('TC23-IMPORT-RELATED-CC03-1 双命中去重，缺省与 null 不受外层污染', t => {
  const { store, item, request } = scopeFixture(t, { related_task: 'outer' });
  const result = request('first', [item('same', { task_id: 'same', state: 'cancelled' }),
    item('redo', { related_task: 'same' }), item('plain'), item('none', { related_task: null })]);
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(result.stdout).imported;
  assert.deepEqual(rows.map(r => store.get('task', r.task_id).related_task), [null, 'same', null, null]);
  assert.deepEqual(rows.filter(r => Object.hasOwn(r, 'related_task')).map(r => r.related_task), ['same']);
});

function rejectRelation(f, tasks, reason, { row = tasks.at(-1), field = 'related_task' } = {}) {
  const before = f.snapshot();
  const result = f.request('refused', tasks);
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout, '');
  const { error, message } = JSON.parse(result.stderr);
  assert.equal(error, 'migration_conflict');
  assert.doesNotMatch(message, /private-body/);
  assert.ok(message.includes('{'), message);
  const detail = JSON.parse(message.slice(message.indexOf('{')));
  assert.deepEqual([detail.source, detail.source_version, detail.source_ref, detail.field, detail.related_task, detail.reason],
    ['synthetic:scope', 'v1', row.source_ref, field, row.related_task ?? null, reason]);
  assert.ok(detail.action.trim());
  assert.deepEqual(f.snapshot(), before);
  return detail;
}

for (const [label, fields] of [
  ['仅重做缺引用', { is_redo: true }],
  ['仅期望取消缺引用', { expected_related_state: 'cancelled', related_task: null }],
  ['两项声明指向非取消目标', { is_redo: true, expected_related_state: 'cancelled', related_task: 'open' }],
]) {
  test(`TC23-DECLARED ${label}整批回滚，纠正引用后可重新提交`, t => {
    const f = scopeFixture(t);
    const valid = [f.item('open'), f.item('closed', { state: 'cancelled' })];
    const row = f.item('redo', fields);
    if (fields.related_task) {
      const detail = rejectRelation(f, [...valid, row], 'cancellation_mismatch', { field: 'expected_related_state' });
      assert.deepEqual([detail.expected_state, detail.actual_state], ['cancelled', 'ready']);
    } else rejectRelation(f, [...valid, row], 'missing_reference');
    const corrected = f.request('corrected', [...valid, { ...row, related_task: 'closed' }]);
    assert.equal(corrected.status, 0, corrected.stderr);
    const [open, closed, redo] = JSON.parse(corrected.stdout).imported;
    assert.equal(f.store.get('task', open.task_id).state, 'ready');
    assert.equal(f.store.get('task', closed.task_id).state, 'cancelled');
    assert.notEqual(redo.task_id, closed.task_id);
    assert.equal(redo.related_task, closed.task_id);
    assert.equal(f.store.get('project', 'project').enabled, false);
  });
}

for (const reverse of [false, true]) {
  test(`TC23-DECLARED ${reverse ? '前向' : '正序'}仅保留逐行肯定声明，复导与改声明冲突`, t => {
    const f = scopeFixture(t, { is_redo: true, expected_related_state: 'cancelled', related_task: 'outer' });
    const tasks = [f.item('closed', { task_id: 'old', state: 'cancelled' }), f.item('open'),
      f.item('both', { related_task: 'closed', is_redo: true, expected_related_state: 'cancelled' }),
      f.item('check', { related_task: 'old', expected_related_state: 'cancelled' }),
      f.item('redo', { related_task: 'open', is_redo: true }), f.item('ordinary', { related_task: 'open' }),
      f.item('none', { related_task: null })];
    if (reverse) tasks.reverse();
    const result = f.request('first', tasks);
    assert.equal(result.status, 0, result.stderr);
    const { imported } = JSON.parse(result.stdout);
    const open = imported.find(r => r.source_ref === 'open').task_id;
    for (const [index, receipt] of imported.entries()) {
      const input = tasks[index], task = f.store.get('task', receipt.task_id);
      const expected = input.related_task === 'open' ? open : input.related_task ? 'old' : null;
      assert.equal(task.related_task, expected);
      assert.equal(receipt.related_task, expected ?? undefined);
      for (const field of ['is_redo', 'expected_related_state']) for (const record of [receipt, task]) {
        assert.equal(Object.hasOwn(record, field), Object.hasOwn(input, field));
        assert.equal(record[field], input[field]);
      }
    }
    const before = f.snapshot();
    assert.equal(f.request('repeat', tasks).stdout, result.stdout);
    const after = f.snapshot();
    assert.equal(after[2].pop().id, 'repeat');
    assert.deepEqual(after, before);
    const stable = f.snapshot();
    for (const field of ['is_redo', 'expected_related_state']) {
      const changed = structuredClone(tasks);
      delete changed.find(r => r.source_ref === 'both')[field];
      const conflict = f.request(`change-${field}`, changed);
      assert.equal(conflict.status, 1);
      assert.match(JSON.parse(conflict.stderr).message, /source changed/);
      assert.equal(JSON.parse(f.request('first', changed).stderr).error, 'operation_conflict');
      assert.deepEqual(f.snapshot(), stable);
    }
  });
}

test('TC23-DECLARED 非肯定声明不得静默省略，目标状态不能用于消歧', t => {
  const f = scopeFixture(t);
  for (const [field, invalid] of [['is_redo', [false, null, 1, '', 'true']],
    ['expected_related_state', [false, null, 1, '', 'ready', 'cancelled ']]]) {
    for (const value of invalid) rejectRelation(f, [f.item('valid'), f.item('bad', { [field]: value })],
      'invalid_declaration', { field });
  }
  const row = f.item('redo', { is_redo: true, expected_related_state: 'cancelled', related_task: 'both' });
  rejectRelation(f, [f.item('both', { state: 'cancelled' }), f.item('other', { task_id: 'both' }), row], 'ambiguous');
  rejectRelation(f, [f.item('valid'), { ...row, related_task: ' ' }], 'invalid_reference');
});

test('TC23-DECLARED 实际状态缺失或非法与顺序无关，不能拿当前行状态作证', t => {
  const f = scopeFixture(t), row = f.item('link', { state: 'cancelled', related_task: 'original', expected_related_state: 'cancelled' });
  const check = { row, field: 'expected_related_state' };
  for (const state of [undefined, 'invalid']) {
    const original = f.item('original', { state });
    for (const tasks of [[original, row], [row, original]]) rejectRelation(f, tasks, 'state_unverifiable', check);
  }
  const detail = rejectRelation(f, [row, f.item('original', { state: 'active' })], 'cancellation_mismatch', check);
  assert.equal(detail.actual_state, 'active');
});

test('TC23-DECLARED 同项目既有目标按当前状态核对，不用 source_state', t => {
  const f = scopeFixture(t);
  f.store.execute('import', { project_id: 'project', actor: f.pm, operation_id: 'prior', control_epoch: 0,
    expected_revision: 1, source: 'synthetic:prior', source_version: 'v1', tasks: [
      f.item('was-active', { task_id: 'open', state: 'active' }), f.item('closed', { task_id: 'old', state: 'cancelled' })] });
  const original = f.store.get('task', 'old');
  const row = f.item('link', { related_task: 'open', expected_related_state: 'cancelled' });
  const detail = rejectRelation(f, [f.item('valid'), row], 'cancellation_mismatch', { field: 'expected_related_state' });
  assert.equal(detail.actual_state, 'needs_coordination');
  const result = f.request('corrected', [f.item('valid'), { ...row, related_task: 'old' }]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).imported[1].related_task, 'old');
  assert.deepEqual(f.store.get('task', 'old'), original);
});

for (const [label, ref, reason] of [['歧义', 'both', 'ambiguous'], ['未知', 'missing', 'not_found'],
  ['原样匹配', ' both ', 'not_found'], ['自指', 'self', 'self_reference'], ['空白', '  ', 'invalid_reference'],
  ['非字符串', 123, 'invalid_reference']]) {
  test(`TC23-IMPORT-RELATED-CC03-1 ${label}拒绝并回滚`, t => {
    const f = scopeFixture(t);
    rejectRelation(f, [f.item('both', { task_id: 'one', state: 'cancelled' }),
      f.item('other', { task_id: 'both', state: 'cancelled' }), f.item('self', { related_task: ref })], reason);
  });
}

test('TC23-IMPORT-RELATED-CC03-1 跨批仅接受同项目实际 ID，已有 ID 也参与消歧', t => {
  const f = scopeFixture(t);
  const prior = f.store.execute('import', { project_id: 'project', actor: f.pm, operation_id: 'prior', control_epoch: 0,
    expected_revision: 1, source: 'synthetic:prior', source_version: 'v1', tasks: [f.item('prior-ref', { state: 'cancelled' })] });
  const id = prior.imported[0].task_id;
  rejectRelation(f, [f.item('valid'), f.item('redo', { related_task: 'prior-ref' })], 'not_found');
  rejectRelation(f, [f.item(id, { task_id: 'other' }), f.item('redo', { related_task: id })], 'ambiguous');
  const result = f.request('new', [f.item('redo', { task_id: 'new', related_task: id })]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.store.get('task', 'new').related_task, id);
  assert.equal(JSON.parse(result.stdout).imported[0].related_task, id);
});

test('TC23-IMPORT-RELATED-CC03-1 其他项目目标不可见，非 parent 不得对账', t => {
  const f = scopeFixture(t), project = f.store.get('project', 'project');
  const input = { project_id: 'elsewhere', actor: f.pm, control_epoch: 0, source: 'private-body' };
  f.store.execute('init', { ...input, operation_id: 'init-other', team_id: 'other', repo: project.repo,
    members: project.members, parent: f.pm, mode: 'offline' });
  f.store.execute('create', { ...input, ...f.item('private-body'), task_id: 'foreign', operation_id: 'other', expected_revision: 0 });
  const tasks = [f.item('valid'), f.item('redo', { related_task: 'foreign' })];
  rejectRelation(f, tasks, 'not_found');
  const detail = rejectRelation(f, [tasks[0], { ...tasks[1], expected_related_state: 'cancelled' }], 'not_found');
  assert.equal(Object.hasOwn(detail, 'actual_state'), false);
  const before = f.snapshot();
  const denied = f.request('denied', tasks, f.dev);
  assert.equal(denied.status, 1);
  assert.equal(JSON.parse(denied.stderr).error, 'role_or_conflict');
  assert.doesNotMatch(denied.stderr, /foreign|private-body|related_task/);
  assert.deepEqual(f.snapshot(), before);
});

test('TC23-IMPORT-RELATED-CC03-1 重复来源、重复目标和已有目标冲突保留原拒绝', t => {
  const { store, pm, item, request, snapshot } = scopeFixture(t);
  store.execute('create', { ...item('existing'), project_id: 'project', actor: pm, source: 'synthetic:new',
    control_epoch: 0, operation_id: 'existing', task_id: 'taken', expected_revision: 0 });
  const before = snapshot();
  for (const tasks of [[item('a'), item('a')], [item('a', { task_id: 'x' }), item('b', { task_id: 'x' })],
    [item('a'), item('b', { task_id: 'taken' })]]) {
    const result = request('collision', tasks);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stderr).error, 'migration_conflict');
    assert.deepEqual(snapshot(), before);
  }
});

test('TC23-IMPORT-FIELDS-FFA5-1 逐项保留责任、结果选择和合同，控制字段取自外层', t => {
  const { store, pm, dev, item, request, snapshot } = scopeFixture(t);
  const contract = { inputs: [{ from: 'up', input: 'sample', output_key: 'result', required_stage: 'accepted' }],
    outputs: [{ key: 'report', requirements: ['R1'] }], capabilities: [{ name: 'read', version: '1' }],
    read_scope: ['bundle/source'], write_scope: ['bundle/report'] };
  const tasks = [item('explicit', { task_id: 'work', responsible: pm.address, notify_parent_result: true,
    resources: ['bundle'], contract, actor: dev, project_id: 'other', control_epoch: 99, expected_revision: 99,
    operation_id: 'inner', source: 'inner' }), item('off', { task_id: 'up', notify_parent_result: false }),
    item('default', { task_id: 'default' })];
  const first = request('outer', tasks);
  assert.equal(first.status, 0, first.stderr);
  const task = store.get('task', 'work');
  assert.equal(task.owner, dev.address);
  assert.equal(task.responsible, pm.address);
  assert.equal(task.notify_parent_result, true);
  for (const [key, value] of Object.entries(contract)) assert.deepEqual(task.contract.body[key], value);
  const event = store.events().find(e => e.kind === 'create' && e.task_id === 'work');
  assert.deepEqual([event.actor, event.project_id, event.control_epoch, event.event_id, task.source],
    [pm, 'project', 0, 'outer:work', 'synthetic:scope@v1#explicit']);
  for (const id of ['up', 'default']) {
    const other = store.get('task', id);
    assert.equal(other.responsible, dev.address);
    assert.equal(Object.hasOwn(other, 'notify_parent_result'), false);
    assert.deepEqual(other.contract.body.outputs, []);
  }
  const before = snapshot();
  const repeat = request('repeat', tasks);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(repeat.stdout, first.stdout);
  const after = snapshot();
  assert.equal(after[2].pop().id, 'repeat');
  assert.deepEqual(after, before);
});

for (const [field, value, code] of [['responsible', 'unknown-member', 'unreachable'],
  ['notify_parent_result', 'true', 'role'], ['contract', { digest: 'not-a-declaration' }, 'contract_body']]) {
  test(`TC23-IMPORT-FIELDS-FFA5-1 后项 ${field} 非法时整批回滚`, t => {
    const { item, request, snapshot } = scopeFixture(t);
    const before = snapshot();
    const result = request('invalid', [item('first'), item('bad', { [field]: value })]);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(JSON.parse(result.stderr).error, code);
    assert.deepEqual(snapshot(), before);
  });
}

test('TC23-IMPORT-FIELDS-FFA5-1 行内 parent 身份不能授权外层执行者导入', t => {
  const { pm, dev, item, request, snapshot } = scopeFixture(t);
  const before = snapshot();
  const result = request('denied', [item('work', { actor: pm, notify_parent_result: true })], dev);
  assert.equal(result.status, 1, result.stdout);
  assert.equal(JSON.parse(result.stderr).error, 'role_or_conflict');
  assert.deepEqual(snapshot(), before);
});

test('TC23-IMPORT-SCOPE-B1F7-1 逐项资源进入任务与合同，同源复导只追加操作回执', t => {
  const { store, item, request, snapshot } = scopeFixture(t);
  const paths = ['src/isolated', 'docs/notes'];
  const tasks = [item('omitted'), item('declared', { task_id: 'explicit', resources: paths }),
    item('null', { resources: null }), item('empty', { resources: [] })];
  const first = request('first', tasks);
  assert.equal(first.status, 0, first.stderr);
  const { imported } = JSON.parse(first.stdout);
  assert.equal(imported.length, tasks.length);
  for (const { source_ref, task_id } of imported) {
    const task = store.get('task', task_id), declared = source_ref === 'declared';
    assert.deepEqual([task.resources, task.resource_scope, task.contract.body.resources, task.contract.body.write_scope],
      declared ? [paths, 'declared', paths, paths] : [[], 'repo', [], ['.']]);
  }
  assert.equal(imported.find(row => row.source_ref === 'declared').task_id, 'explicit');
  const before = snapshot();
  const repeat = request('repeat', tasks);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(repeat.stdout, first.stdout);
  const after = snapshot(), receipt = after[2].pop();
  assert.equal(receipt.id, 'repeat');
  assert.deepEqual(JSON.parse(receipt.result), JSON.parse(first.stdout));
  assert.deepEqual(after, before);
  const project = store.get('project', 'project');
  assert.equal(project.paused, true);
  assert.equal(project.enabled, false);
});

test('TC23-IMPORT-SCOPE-B1F7-1 后项越界路径沿用 create 校验并回滚整批', t => {
  const { item, request, snapshot } = scopeFixture(t);
  const before = snapshot();
  const result = request('invalid', [item('first'), item('bad', { resources: ['../outside'] })]);
  assert.equal(result.status, 1, result.stdout);
  assert.equal(JSON.parse(result.stderr).error, 'resources');
  assert.deepEqual(snapshot(), before);
});

test('IMPORT-SOURCE-DIFF-1 CLI reports source/version differences without leaking content or changing the import', t => {
  const f = fixture(t);
  let sequence = 0;
  const cli = (fields, actor = f.pm) => {
    const project = f.s.get('project', 'project');
    return spawnSync(process.execPath, ['task-runtime/cli.mjs', 'import', '--db', f.path], {
      input: JSON.stringify({ project_id: 'project', operation_id: `import-diff-${sequence++}`, actor,
        control_epoch: project.control_epoch, expected_revision: project.revision, ...fields }),
      encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin', NODE_NO_WARNINGS: '1' } });
  };
  const input = { source: 'synthetic:legacy-ledger', source_version: 'ledger-v1', paused: true, tasks: [
    { source_ref: 'B01', goal: 'synthetic:private goal', acceptance: ['synthetic:private acceptance'],
      owner: f.dev.address, reviewer: f.qa.address, next_action: 'synthetic:private next action', state: 'waiting',
      dependencies: [{ id: 'manual', provider: f.pm.address, condition: 'synthetic:manual approval', version: 'manual-v1',
        request: 'synthetic:private request', state: 'waiting' }],
      artifacts: [{ version: 'artifact-v0', artifact: 'synthetic:private artifact' }],
      reviews: [{ result: 'partial', version: 'artifact-v0', reviewer: f.qa, covered: [], evidence: 'synthetic:private review' }] },
    { source_ref: 'B02', goal: 'synthetic:second private goal', acceptance: ['synthetic:second acceptance'],
      owner: f.dev.address, reviewer: f.qa.address, next_action: 'synthetic:work', state: 'ready' },
  ] };
  const initial = cli(input);
  assert.equal(initial.status, 0, initial.stderr);
  const receipt = JSON.parse(initial.stdout);
  assert.equal(receipt.imported.length, 2);
  const snapshot = () => ({
    records: f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    operations: f.s.db.prepare('SELECT * FROM operations ORDER BY id').all(),
    events: f.s.db.prepare('SELECT * FROM events ORDER BY seq').all(),
  });
  const changed = input.tasks.map((item, index) => index === 0 ? { ...item, goal: 'synthetic:changed private goal' } : item);
  for (const [fields, content_changed] of [[{ source_version: 'ledger-v2' }, false], [{ tasks: changed }, true],
    [{ source_version: 'ledger-v2', tasks: changed }, true]]) {
    const before = snapshot();
    const result = cli({ ...input, ...fields });
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr);
    assert.equal(error.error, 'migration_conflict');
    assert.match(error.message, /source changed/);
    assert.ok(error.message.includes(input.source), 'Conflict must identify the actual source');
    assert.ok(error.message.includes('ledger-v1'), 'Conflict must show the registered source version');
    const detail = JSON.parse(error.message.slice(error.message.indexOf('{')));
    assert.deepEqual(detail, { source: input.source, registered_version: 'ledger-v1',
      requested_version: fields.source_version ?? 'ledger-v1', content_changed });
    t.diagnostic(result.stderr.trim());
    for (const secret of ['private goal', 'private acceptance', 'private request', 'private artifact', 'private review'])
      assert.equal(result.stderr.includes(secret), false, `Leaked ${secret}`);
    assert.deepEqual(snapshot(), before, 'Rejected source change modified records, operations or events');
  }
  const before = snapshot();
  const denied = cli({ ...input, source_version: 'ledger-v2' }, f.dev);
  assert.equal(denied.status, 1);
  assert.equal(JSON.parse(denied.stderr).error, 'role_or_conflict');
  assert.equal(denied.stderr.includes('registered_version'), false);
  assert.equal(denied.stderr.includes('ledger-v1'), false);
  assert.deepEqual(snapshot(), before);
  const repeat = cli(input);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(JSON.parse(repeat.stdout), receipt);
  assert.equal(f.s.all('task').length, 2);
  const project = f.s.get('project', 'project');
  assert.equal(project.enabled, false);
  assert.equal(project.paused, true);
  const imported = f.s.get('task', receipt.imported[0].task_id);
  assert.equal(imported.state, 'waiting');
  assert.deepEqual(imported.dependencies, input.tasks[0].dependencies);
  assert.deepEqual(imported.reviews, input.tasks[0].reviews);
});
