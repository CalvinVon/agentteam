import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { TaskStore } from '../store.mjs';
import taskRuntime from '../omp-extension.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
let repository = fileURLToPath(new URL('../../', import.meta.url));
while (!existsSync(join(repository, '.context/history-release-dev-20261206/candidate-historical-release-v1/manifest.json'))) {
  assert.notEqual(repository, dirname(repository), '冻结41e输入原件必须存在，不能用合成小清单替代');
  repository = dirname(repository);
}
const baseSpecPath = join(repository, '.context/first-chain-business-materials-41e1262b-20261206/spec.json');
const baseSpec = JSON.parse(readFileSync(baseSpecPath));
const inputCandidate = join(repository, '.context/history-release-dev-20261206/candidate-historical-release-v1');
function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'herdr-file-scope-'));
  mkdirSync(join(root, 'inputs'));
  const manifest = JSON.parse(readFileSync(join(inputCandidate, 'manifest.json')));
  for (const relative of [...manifest.files.map(row => row.path), 'manifest.json']) {
    const target = join(root, 'inputs/candidate', relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(inputCandidate, relative)));
  }
  // 副本只在新私有夹具中使用；不改原封存候选。
  const receipt = [];
  for (const [n, row] of manifest.files.entries()) receipt.push({ file_key: `input.candidate.${String(n + 1).padStart(4, '0')}`,
    path: `inputs/candidate/${row.path}`, bytes: readFileSync(join(inputCandidate, row.path)).length, sha256: row.sha256 });
  receipt.push({ file_key: 'input.candidate.manifest', path: 'inputs/candidate/manifest.json',
    bytes: readFileSync(join(inputCandidate, 'manifest.json')).length, sha256: sha(readFileSync(join(inputCandidate, 'manifest.json'))) });
  for (const row of baseSpec.sources) {
    mkdirSync(dirname(join(root, row.mount)), { recursive: true });
    copyFileSync(join(repository, row.path), join(root, row.mount));
    receipt.push({ file_key: `input.source.${row.id.replaceAll('-', '_')}`, path: row.mount,
      bytes: readFileSync(join(root, row.mount)).length, sha256: row.sha256 });
  }
  copyFileSync(baseSpecPath, join(root, 'inputs/spec.json'));
  receipt.push({ file_key: 'input.spec', path: 'inputs/spec.json', bytes: readFileSync(baseSpecPath).length, sha256: sha(readFileSync(baseSpecPath)) });
  writeFileSync(join(root, 'inputs/staging-receipt.json'), JSON.stringify({ source: 'synthetic:protected-staging', files: receipt }));
  for (const seat of ['A', 'B']) mkdirSync(join(root, 'work', seat), { recursive: true });
  const members = ['pm', 'developer', 'developer', 'tester'].map((role, i) => ({ role, address: `f${i}`,
    created_ms: i + 1, core_id: 'synthetic', machine: 'local', harness: 'omp', session_id: `synthetic-session-${i}` }));
  const [pm, a, b, reviewer] = members;
  const domain = { root, reference: 'synthetic:exclusive-domain', generation: 'synthetic:g1', expires_at: Date.now() + 600000,
    stable_directories: true, read_only_inputs: true, fixed_outputs: true, covers_auxiliary: true,
    effective_tools: true, context_restricted: true, durable_file_and_directory: true };
  const provider = {
    withStaging(_project, use) { return use({ root, reference: 'synthetic:protected-staging' }); },
    withDomain(_binding, use) { return use(domain); },
    checkpoint(stage, detail) { options.checkpoint?.(stage, detail); },
  };
  let store = new TaskStore(join(root, 'control.sqlite'), { fileProvider: provider }), sequence = 0;
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const call = (command, fields = {}, actor = pm) => store.execute(command, { project_id: 'files', actor,
    operation_id: `file-op-${sequence++}`, control_epoch: store.get('project', 'files')?.control_epoch ?? 0, ...fields });
  const init = () => call('init', { team_id: 'files', repo: root, mode: 'offline', parent: pm, members, source: 'synthetic:authority',
    file_access: { slots: { a: a.address, b: b.address, reviewer: reviewer.address } } });
  const create = id => call('create', { ...baseSpec.tasks.find(task => task.task_id === id).create_fields,
    task_id: id, owner: id === 'A' ? a.address : b.address, reviewer: reviewer.address,
    expected_revision: 0, source: 'synthetic:approved-business-input' });
  const claim = (id, actor) => call('claim', { task_id: id, expected_revision: store.get('task', id).revision }, actor);
  return { root, get s() { return store; }, call, init, create, claim, pm, a, b, reviewer, domain, provider,
    reopen() { store.close(); store = new TaskStore(join(root, 'control.sqlite'), { fileProvider: provider }); return store; } };
}

test('FC2 受保护staging逐项核全部原件并原子绑定；PNG保留，缺原件/同长度漂移/互换拒绝', t => {
  const f = setup(t), project = f.init();
  assert.equal(project.file_access?.inputs?.length, 256);
  assert.equal(project.file_access.inputs.filter(row => row.projection === 'manifest_metadata').length, 2);
  assert.equal(f.reopen().get('project', 'files').file_access.policy_sha256, project.file_access.policy_sha256);
  assert.throws(() => f.init(), { code: 'conflict' });
  for (const mode of ['missing', 'changed', 'swapped']) {
    const bad = setup(t), first = join(bad.root, 'inputs/candidate/docs/diagrams/defect-loop.png');
    if (mode === 'missing') rmSync(first);
    else if (mode === 'changed') { const bytes = readFileSync(first); bytes[bytes.length - 1] ^= 1; writeFileSync(first, bytes); }
    else copyFileSync(join(bad.root, 'inputs/candidate/docs/diagrams/message-loop.png'), first);
    assert.throws(() => bad.init(), mode === 'missing' ? { code: 'ENOENT' } : /file_/);
    assert.equal(bad.s.get('project', 'files'), null);
  }
});

test('FC3 本人当前run按固定键读文本及两PNG元数据，越权/请求自报/域失效拒绝', t => {
  const f = setup(t); f.init(); f.create('B'); f.claim('B', f.b);
  let input;
  try { input = f.call('file-read', { file_key: 'input.spec' }, f.b); }
  catch (error) { input = { error: error.code }; }
  assert.equal(input.error, undefined, '合法本人run应能通过窄入口读取固定文本');
  assert.equal(input.text, readFileSync(baseSpecPath, 'utf8'));
  assert.equal(input.sha256, sha(readFileSync(baseSpecPath)));
  for (const index of [7, 9]) {
    const key = `input.candidate.${String(index).padStart(4, '0')}`;
    const metadata = f.call('file-read', { file_key: key }, f.b);
    assert.equal(metadata.projection, 'manifest_metadata');
    assert.equal(metadata.text, undefined); assert.equal(metadata.path, undefined);
    assert.equal(metadata.candidate_id, baseSpec.candidate.candidate_id);
    assert.match(metadata.staging_ref, /synthetic/);
  }
  assert.throws(() => f.call('file-read', { file_key: 'output.A.summary.v1' }, f.b), { code: 'file_read_denied' });
  for (const extra of [{ role: 'pm' }, { root: f.root }, { path: '/etc/passwd' }, { files: ['input.spec'] }])
    assert.throws(() => f.call('file-read', { file_key: 'input.spec', ...extra }, f.b), { code: 'file_request' });
  assert.throws(() => f.call('file-read', { file_key: 'file:///outside' }, f.b), { code: 'file_key_denied' });
  f.domain.expires_at = 0;
  assert.throws(() => f.call('file-read', { file_key: 'input.spec' }, f.b), { code: 'file_scope_unavailable' });
  f.domain.expires_at = Date.now() + 600000;
  f.call('pause', { expected_revision: f.s.get('project', 'files').revision, source: 'synthetic:pause' });
  assert.throws(() => f.call('file-read', { file_key: 'input.spec' }, f.b), { code: 'paused' });
});

test('FC4 固定输出先持久意图再排他创建；confirmed原件可读、同请求重开回读，不能二写或伪交付', t => {
  const f = setup(t); f.init(); f.create('B'); const work = f.claim('B', f.b);
  const request = { file_key: 'output.B.index.v1', content: '# Index\n实际同版索引\n', operation_id: 'create-index' };
  let created;
  try { created = f.call('file-write', request, f.b); } catch (error) { created = { error: error.code }; }
  assert.equal(created.state, 'confirmed', '合法固定输出必须经写前意图和第二事务取得confirmed');
  assert.equal(readFileSync(join(f.root, 'work/B/index.md'), 'utf8'), request.content);
  assert.equal(f.call('file-read', { file_key: request.file_key }, f.b).text, request.content);
  f.reopen(); assert.deepEqual(f.call('file-write', request, f.b), created);
  assert.throws(() => f.call('file-write', { ...request, content: 'changed' }, f.b), { code: 'operation_conflict' });
  assert.throws(() => f.call('file-write', { ...request, operation_id: 'second' }, f.b), { code: 'file_slot' });
  const shown = f.call('file-show', { creation_ref: created.creation_ref }, f.b);
  assert.equal(shown.state, 'confirmed'); assert.equal(shown.sha256, sha(Buffer.from(request.content)));
  assert.equal(shown.content, undefined); assert.equal(shown.run_id, work.current_run_id);
  let b = f.s.get('task', 'B');
  b = f.call('deliver', { task_id: 'B', expected_revision: b.revision, run_id: work.current_run_id,
    output_key: 'index', version: 'B-index-v1', artifact: join(f.root, 'work/B/index.md'), check: 'synthetic:self-check', remaining: [] }, f.b);
  assert.equal(b.artifacts[0].creation_ref, created.creation_ref);
  const review = f.claim('B', f.reviewer);
  assert.equal(f.call('file-read', { file_key: request.file_key }, f.reviewer).text, request.content);
  assert.throws(() => f.call('file-write', { ...request, operation_id: 'review-write' }, f.reviewer), { code: 'file_write_denied' });
  b = f.call('review', { task_id: 'B', expected_revision: review.revision, run_id: review.current_run_id,
    version: 'B-index-v1', result: 'pass', covered: b.acceptance, evidence: 'synthetic:independent-pass' }, f.reviewer);
  assert.equal(b.state, 'done');
  assert.equal(f.call('file-show', { creation_ref: created.creation_ref }, f.pm).state, 'confirmed');
  const unconfirmed = setup(t); unconfirmed.init(); unconfirmed.create('B'); const run = unconfirmed.claim('B', unconfirmed.b);
  writeFileSync(join(unconfirmed.root, 'work/B/index.md'), '外部写入不能自认confirmed');
  assert.throws(() => unconfirmed.call('deliver', { task_id: 'B', expected_revision: run.revision, run_id: run.current_run_id,
    output_key: 'index', version: 'B-index-v1', artifact: join(unconfirmed.root, 'work/B/index.md'), check: 'synthetic', remaining: [] }, unconfirmed.b), { code: 'file_unconfirmed' });
});

test('FC5 四个真实进程退出断点重开不补写，确认提交后只回原confirmed', t => {
  for (const stop of ['after_intent', 'after_partial_write', 'before_confirm', 'after_confirm']) {
    const f = setup(t); f.init(); f.create('B'); f.claim('B', f.b);
    const request = { project_id: 'files', actor: f.b, control_epoch: 0, operation_id: 'crash-write',
      file_key: 'output.B.index.v1', content: '多'.repeat(30000) };
    const source = `import { TaskStore } from ${JSON.stringify(new URL('../store.mjs', import.meta.url).href)};
      const store = new TaskStore(process.argv[1], {fileProvider:{
        withDomain(_binding,use){return use(JSON.parse(process.argv[4]));},
        checkpoint(stage){if(stage===process.argv[3])process.exit(97);}
      }}); store.execute('file-write',JSON.parse(process.argv[2])); process.exit(98);`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source, join(f.root, 'control.sqlite'),
      JSON.stringify(request), stop, JSON.stringify(f.domain)], { encoding: 'utf8' });
    assert.equal(child.status, 97, child.stderr);
    f.reopen();
    const before = existsSync(join(f.root, 'work/B/index.md')) ? readFileSync(join(f.root, 'work/B/index.md')) : null;
    const receipt = f.s.execute('file-write', request);
    assert.equal(receipt.state, stop === 'after_confirm' ? 'confirmed' : 'uncertain');
    assert.equal(f.call('file-show', { creation_ref: receipt.creation_ref }, f.pm).state, receipt.state);
    assert.deepEqual(existsSync(join(f.root, 'work/B/index.md')) ? readFileSync(join(f.root, 'work/B/index.md')) : null, before);
    assert.throws(() => f.s.execute('file-write', { ...request, operation_id: 'new-attempt' }), { code: 'file_slot' });
    if (stop !== 'after_confirm') {
      const task = f.s.get('task', 'B');
      assert.throws(() => f.call('deliver', { task_id: 'B', expected_revision: task.revision, run_id: task.current_run_id,
        output_key: 'index', version: 'B-index-v1', artifact: join(f.root, 'work/B/index.md'), check: 'synthetic', remaining: [] }, f.b), { code: 'file_unconfirmed' });
    }
  }
});

test('FC6 创建前UTF8/字节上限拒绝不占槽；两事务间控制变化零目标创建', t => {
  const f = setup(t); f.init(); f.create('B'); f.claim('B', f.b);
  for (const content of ['x'.repeat(262145), '中'.repeat(87382)])
    assert.throws(() => f.call('file-write', { file_key: 'output.B.index.v1', content }, f.b), { code: 'file_size' });
  assert.throws(() => f.call('file-write', { file_key: 'output.B.index.v1', content: '\ud800' }, f.b), { code: 'file_request' });
  assert.equal(f.s.all('file-creation').length, 0); assert.equal(existsSync(join(f.root, 'work/B/index.md')), false);
  const created = f.call('file-write', { file_key: 'output.B.index.v1', content: 'x'.repeat(262144) }, f.b);
  assert.equal(created.state, 'confirmed'); assert.equal(created.bytes, 262144);
  const paused = setup(t, { checkpoint(stage) {
    if (stage === 'after_intent') paused.call('pause', { expected_revision: paused.s.get('project', 'files').revision, source: 'synthetic:pause-between-transactions' });
  } });
  paused.init(); paused.create('B'); paused.claim('B', paused.b);
  const receipt = paused.call('file-write', { file_key: 'output.B.index.v1', content: 'not written' }, paused.b);
  assert.equal(receipt.state, 'pre_io_refused'); assert.equal(receipt.reason, 'paused');
  assert.equal(existsSync(join(paused.root, 'work/B/index.md')), false);
});

test('FC7 OMP 按绑定席位启用窄工具，严格拒绝额外字段，无生产提供方的 CLI 在打开库前关闭', async t => {
  const f = setup(t); f.init(); f.create('B'); f.claim('B', f.b);
  const names = ['HERDR_TASK_DB', 'HERDR_TASK_PROJECT', 'HERDR_TASK_TOOLS', 'HC_TERMINAL_ID'];
  const prior = Object.fromEntries(names.map(name => [name, process.env[name]]));
  t.after(() => { for (const name of names) if (prior[name] === undefined) delete process.env[name]; else process.env[name] = prior[name]; });
  const configure = async (member, requested) => {
    process.env.HERDR_TASK_DB = join(f.root, 'control.sqlite'); process.env.HERDR_TASK_PROJECT = 'files';
    process.env.HC_TERMINAL_ID = member.address;
    if (requested) process.env.HERDR_TASK_TOOLS = requested; else delete process.env.HERDR_TASK_TOOLS;
    const handlers = {}, tools = {}, notices = [];
    let active;
    taskRuntime({ on: (name, handler) => { handlers[name] = handler; }, registerTool: tool => { tools[tool.name] = tool; },
      setActiveTools: list => { active = list; }, zod: { object: fields => ({ strict: () => fields }), enum: values => values,
        string: () => ({ describe: value => value }) } });
    const ctx = { sessionManager: { getSessionId: () => member.session_id, getSessionFile: () => join(f.root, `${member.address}.jsonl`) },
      ui: { notify: message => notices.push(message) } };
    await handlers.session_start({}, ctx);
    return { handlers, tools, ctx, active, notices };
  };
  let author;
  try { author = await configure(f.b, 'task_file_read,task_file_write'); } catch (error) { author = { error: error.message }; }
  assert.deepEqual(author.active, ['task_runtime', 'task_file_read', 'task_file_write'], author.error ?? author.notices?.join('\n'));
  assert.deepEqual(f.s.get('native', 'files:f2').restricted_tools, ['task_file_read', 'task_file_write']);
  const created = f.call('file-write', { file_key: 'output.B.index.v1', content: '同版索引' }, f.b);
  assert.equal(author.handlers.tool_call({ toolName: 'write', toolCallId: 'raw-write' }, author.ctx).block, true);
  const bad = await author.tools.task_file_read.execute('bad-read', { file_key: 'input.spec', actor: f.pm }, null, null, author.ctx);
  assert.equal(bad.isError, true); assert.match(bad.content[0].text, /file_request/);
  const closed = await author.tools.task_file_read.execute('read', { file_key: 'input.spec' }, null, null, author.ctx);
  assert.equal(closed.isError, true); assert.match(closed.content[0].text, /file_scope_unavailable/);

  const reviewer = await configure(f.reviewer, 'task_file_read');
  assert.deepEqual(reviewer.active, ['task_runtime', 'task_file_read']);
  assert.equal(reviewer.tools.task_file_write, undefined);
  const invalid = await configure(f.reviewer, 'task_file_read,task_file_write');
  assert.match(invalid.notices.join('\n'), /tool_scope/);
  assert.equal(invalid.handlers.tool_call({ toolName: 'write', toolCallId: 'reviewer-write' }, invalid.ctx).block, true);

  const parent = await configure(f.pm);
  assert.deepEqual(parent.active, ['task_runtime']);
  for (const locator of [{ creation_ref: created.creation_ref }, { task_id: 'B', file_output_key: 'index', version: 'B-index-v1' }]) {
    const shown = await parent.tools.task_runtime.execute('show', { command: 'show', request: JSON.stringify(locator) }, null, null, parent.ctx);
    assert.equal(shown.details?.creation_ref, created.creation_ref, shown.content[0].text);
    assert.equal(shown.details.state, 'confirmed'); assert.equal(shown.details.content, undefined);
  }
  const missingDb = join(f.root, 'no-cli-db.sqlite');
  for (const [command, fields] of [['file-read', { file_key: 'input.spec' }], ['file-write', { file_key: 'output.B.index.v1', content: '不能创建' }],
    ['init', { file_access: { slots: { a: 'f1', b: 'f2', reviewer: 'f3' } } }]]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), command, '--db', missingDb],
      { encoding: 'utf8', input: JSON.stringify({ project_id: 'files', ...fields }) });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stderr).error, 'file_scope_unavailable');
    assert.equal(existsSync(missingDb), false);
  }
});

test('FC8 创建意图必须具名 operation_id，缺失或空值拒绝且不占槽', t => {
  for (const operation_id of [undefined, '', 42]) {
    const f = setup(t); f.init(); f.create('B'); f.claim('B', f.b);
    let code;
    try { f.call('file-write', { file_key: 'output.B.index.v1', content: '无原请求引用', operation_id }, f.b); }
    catch (error) { code = error.code; }
    assert.equal(code, 'invalid');
    assert.equal(f.s.all('file-creation').length, 0);
    assert.equal(existsSync(join(f.root, 'work/B/index.md')), false);
  }
});

test('FC1 本链init没有受保护的域和staging提供方时默认关闭，不留下项目半绑定', t => {
  const root = mkdtempSync(join(tmpdir(), 'herdr-files-'));
  const store = new TaskStore(join(root, 'control.sqlite'));
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const members = ['pm', 'developer', 'developer', 'tester'].map((role, i) => ({ role, address: `f${i}`,
    created_ms: i + 1, core_id: 'synthetic', machine: 'local', harness: 'omp', session_id: `synthetic-session-${i}` }));
  assert.throws(() => store.execute('init', { project_id: 'files', team_id: 'files', repo: root, mode: 'offline',
    actor: members[0], parent: members[0], members, operation_id: 'init', source: 'synthetic:authority',
    file_access: { slots: { a: 'f1', b: 'f2', reviewer: 'f3' } } }), { code: 'file_scope_unavailable' });
  assert.equal(store.get('project', 'files'), null);
});
