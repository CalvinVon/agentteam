import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskStore } from '../store.mjs';

function setup(t) {
  const repo = mkdtempSync(join(tmpdir(), 'tc33-')), project_id = randomUUID();
  const path = join(repo, 'tasks.sqlite'), store = new TaskStore(path);
  t.after(() => { store.close(); rmSync(repo, { recursive: true }); });
  const members = ['pm', 'developer', 'developer', 'tester'].map((role, n) => ({ role, machine: 'local',
    core_id: project_id, address: `synthetic-${n}`, created_ms: n + 1, harness: 'omp', session_id: randomUUID() }));
  const [parent, a, b, reviewer] = members;
  const input = (actor, fields) => ({ project_id, operation_id: randomUUID(), actor, control_epoch: 0, source: 'synthetic:tc33', ...fields });
  store.execute('init', input(parent, { team_id: project_id, repo, parent, members, mode: 'offline' }));
  const cli = (command, request) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), command, '--db', path]);
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(request));
  });
  const create = async (id, worker, fields) => {
    const result = await cli('create', input(parent, { task_id: id, expected_revision: 0, owner: worker.address,
      reviewer: reviewer.address, goal: id, acceptance: ['TC33'], next_action: '领取', ...fields }));
    assert.equal(result.status, 0, result.stderr);
    return store.get('task', id);
  };
  const claim = (id, actor) => cli('claim', input(actor, { task_id: id, expected_revision: 1 }));
  const snapshot = () => ['records', 'operations', 'events'].map(table => store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  return { store, project_id, a, b, create, claim, input, snapshot };
}

for (const temporary of [true, false]) {
  test(`TC33 开库${temporary ? '短锁释放后检查实际资源冲突' : '超时保留数据库错误'}`, async t => {
    const { store, a, b, create, claim, snapshot } = setup(t);
    await create('repo', a, {});
    await create('path', b, { resources: ['src/a'] });
    const winner = await claim('path', b);
    assert.equal(winner.status, 0, winner.stderr);
    const before = snapshot();
    // 仅在新私有库用无写入的排他事务阻塞首次读取。
    store.db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
    const pending = claim('repo', a);
    if (temporary) {
      await new Promise(resolve => setTimeout(resolve, 250));
      store.db.exec('ROLLBACK');
    }
    const result = await pending;
    if (!temporary) store.db.exec('ROLLBACK');
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    if (temporary) assert.match(result.stderr, /"error":"resource_conflict"/);
    else assert.match(result.stderr, /"error":"ERR_SQLITE_ERROR","message":"database is locked"/);
    assert.deepEqual(snapshot(), before);
  });
}

for (const [label, fields] of [['省略', {}], ['null', { resources: null }], ['空数组', { resources: [] }]]) {
  for (const order of ['整仓先领', '路径先领', '双进程竞争']) {
    test(`TC33 新建 ${label}，${order}仅允许一次领取`, async t => {
      const { store, a, b, create, claim, snapshot } = setup(t);
      const repo = await create('repo', a, fields);
      await create('path', b, { resources: ['src/a'] });
      const first = () => claim('repo', a), second = () => claim('path', b);
      let success, refused, before;
      if (order === '双进程竞争') {
        // 不让夹具的常驻连接改变两个 CLI 同时开库的条件。
        store.close();
        try {
          const results = await Promise.all([first(), second()]);
          [success, refused] = results.sort((x, y) => x.status - y.status);
        } finally { store.db.open(); }
      } else {
        const [win, lose] = order === '整仓先领' ? [first, second] : [second, first];
        success = await win();
        before = snapshot();
        refused = await lose();
      }
      assert.equal(success.status, 0, success.stderr);
      const winner = JSON.parse(success.stdout).task_id;
      const active = store.all('reservation').filter(r => r.active).map(r => [r.task_id, r.resources]);
      const running = store.all('task').flatMap(task => task.runs.filter(r => r.state === 'running').map(() => task.task_id));
      assert.deepEqual({ resources: repo.resources, scope: repo.resource_scope, active, running, refused: refused.status },
        { resources: [], scope: 'repo', active: [[winner, winner === 'repo' ? ['.'] : ['src/a']]], running: [winner], refused: 1 });
      assert.match(refused.stderr, /"error":"resource_conflict"/);
      if (before) assert.deepEqual(snapshot(), before);
    });
  }
}

test('TC33 已存缺字段和 null 的历史语义保持，显式路径按目录边界互斥', async t => {
  const { store, project_id, a, b, create } = setup(t);
  for (const fields of [{}, { resources: null }]) {
    const legacy = { project_id, task_id: randomUUID(), ...fields };
    store.put('task', legacy.task_id, legacy);
    assert.equal(store.reserveTask(store.get('task', legacy.task_id)), null);
    assert.deepEqual(store.get('task', legacy.task_id), legacy);
  }
  assert.deepEqual(store.all('reservation'), []);
  const path = await create('path', a, { resources: ['src/a'] });
  assert.equal(path.resource_scope, 'declared');
  store.reserveTask(path);
  for (const name of ['src/a', 'src', 'src/a/nested']) {
    const task = await create(randomUUID(), b, { resources: [name] });
    assert.throws(() => store.reserveTask(task), { code: 'resource_conflict' });
  }
  assert.deepEqual(store.reserveTask(await create('other', b, { resources: ['src/ab'] })).resources, ['src/ab']);
});

test('TC33 缺省整仓的未知效果保留原预留，派发预留入口拒绝重叠路径', async t => {
  const { store, project_id, a, b, create, input } = setup(t);
  const repo = await create('repo', a, { resource_scope: 'legacy' });
  const path = await create('path', b, { resources: ['src/a'] });
  const held = store.reserveTask(repo, 'synthetic-delivery');
  assert.deepEqual(held?.resources, ['.']);
  const task = store.execute('claim', input(a, { task_id: 'repo', expected_revision: 1 }));
  const reservation = store.get('reservation', `${project_id}:repo`);
  store.execute('operation', input(a, { task_id: 'repo', expected_revision: task.revision, run_id: task.current_run_id,
    operation_ref: 'synthetic:unknown', outcome: 'unknown', evidence: 'synthetic:no-effect' }));
  assert.throws(() => store.reserveTask(path), { code: 'resource_conflict' });
  assert.deepEqual(store.get('reservation', `${project_id}:repo`), reservation);
});
