import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite, { DatabaseSync } from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, statSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { TaskStore } from '../store.mjs';
import { withTaskSnapshot } from '../task-reader.mjs';

// 全部为新建合成夹具。测试 source 不是生产来源或授权提供方。
function synthetic(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-synthetic-task-reader-'))), path = join(dir, 'tasks.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path };
}
const identity = path => { const info = statSync(path); return { realpath: realpathSync(path), dev: info.dev, ino: info.ino }; };
const files = dir => readdirSync(dir).sort().map(name => ({ name, data: readFileSync(join(dir, name)), mode: statSync(join(dir, name)).mode }));
function noSQLite(t) {
  let opened = 0;
  const stub = t.mock.method(sqlite, 'DatabaseSync', function () { opened++; throw new Error('Unexpected SQLite open'); });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  return () => opened;
}
const rejectedSource = { withRollbackSnapshot: (_identity, read) => read() };

function rollback(path, version = 2) {
  const db = new DatabaseSync(path);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  db.exec(`CREATE TABLE records(kind TEXT,id TEXT,body TEXT NOT NULL,PRIMARY KEY(kind,id));
    CREATE TABLE operations(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL);
    CREATE TABLE events(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,body TEXT NOT NULL);
    PRAGMA user_version=${version};`);
  db.prepare('INSERT INTO records VALUES(?,?,?)').run('project', 'synthetic-project', JSON.stringify({ revision: 7, control_epoch: 3, enabled: false, latest: 'synthetic-committed-fact' }));
  db.prepare('INSERT INTO operations VALUES(?,?,?)').run('synthetic-operation', 'synthetic-fingerprint', JSON.stringify({ revision: 6, epoch: 2 }));
  db.close();
}

test('缺少受支持来源时，在接触目标路径及 SQLite open 前拒绝', t => {
  const opened = noSQLite(t);
  const target = new Proxy({}, { get() { assert.fail('Unqualified source must not inspect a target'); } });
  assert.throws(() => withTaskSnapshot(target, null, () => assert.fail('must not read')), { code: 'snapshot_unavailable' });
  assert.equal(opened(), 0);
});

test('WAL 来源含未 checkpoint 的已提交事实时，SQLite open 前拒绝并原样保全', t => {
  const { dir, path } = synthetic(t), store = new TaskStore(path);
  store.put('project', 'synthetic-project', { latest: 'synthetic-committed-wal-fact' });
  t.after(() => store.close());
  const target = identity(path), before = files(dir), opened = noSQLite(t);
  assert.throws(() => withTaskSnapshot(target, rejectedSource, () => assert.fail('must not read')), { code: 'snapshot_unavailable' });
  assert.equal(opened(), 0); assert.deepEqual(files(dir), before);
});

test('已关闭且无 sidecar 的 WAL 来源仍在 SQLite open 前拒绝', t => {
  const { dir, path } = synthetic(t), store = new TaskStore(path); store.close();
  assert.deepEqual(readdirSync(dir), ['tasks.sqlite']);
  const before = files(dir), opened = noSQLite(t);
  assert.throws(() => withTaskSnapshot(identity(path), rejectedSource, () => assert.fail('must not read')), { code: 'snapshot_unavailable' });
  assert.equal(opened(), 0); assert.deepEqual(files(dir), before);
});

test('未知模式、待恢复 journal 和换库身份均在 SQLite open 前拒绝', t => {
  const { dir, path } = synthetic(t); rollback(path);
  const target = identity(path), before = readFileSync(path), opened = noSQLite(t);
  assert.throws(() => withTaskSnapshot({ ...target, ino: target.ino + 1 }, rejectedSource, () => null), { code: 'snapshot_unavailable' });
  writeFileSync(`${path}-journal`, 'synthetic-recovery-is-unknown');
  const journal = files(dir);
  assert.throws(() => withTaskSnapshot(target, rejectedSource, () => null), { code: 'snapshot_unavailable' });
  assert.deepEqual(files(dir), journal);
  rmSync(`${path}-journal`);
  const unknown = Buffer.from(before); unknown[18] = 0; writeFileSync(path, unknown);
  assert.throws(() => withTaskSnapshot(target, rejectedSource, () => null), { code: 'snapshot_unavailable' });
  assert.deepEqual(readFileSync(path), unknown); assert.equal(opened(), 0);
});

test('缺库或缺目录拒绝而不创建任何文件', t => {
  const { dir, path } = synthetic(t), opened = noSQLite(t);
  for (const target of [path, join(dir, 'missing', 'tasks.sqlite')]) {
    assert.throws(() => withTaskSnapshot({ realpath: target, dev: 1, ino: 1 }, rejectedSource, () => null), { code: 'snapshot_unavailable' });
  }
  assert.deepEqual(readdirSync(dir), []); assert.equal(opened(), 0);
});

// 只在新合成目录使用操作系统的进程写限制，不改文件权限或宿主信任。
function protectedRead(t, dir, path, expected) {
  if (process.platform !== 'darwin') { t.skip('本夹具需 macOS sandbox-exec；正向零写保护未验'); return; }
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import sqlite from 'node:sqlite';
    import { syncBuiltinESMExports } from 'node:module';
    import { withTaskSnapshot } from ${JSON.stringify(new URL('../task-reader.mjs', import.meta.url).href)};
    const target = JSON.parse(process.argv[1]), expected = process.argv[2];
    let opens=0;
    const Database=sqlite.DatabaseSync;
    sqlite.DatabaseSync=class extends Database { constructor(...args) { opens++; super(...args); } };
    syncBuiltinESMExports();
    const source={withRollbackSnapshot(identity, read) {
      // 先确认底层拒绝现有文件写打开、sidecar 创建及目录内新写，再运行候选读取。
      for (const suffix of ['', '-wal', '-shm', '-journal', '.new']) {
        assert.throws(()=>{ const fd=fs.openSync(identity.realpath+suffix, suffix ? 'wx' : 'r+'); fs.closeSync(fd); }, /EPERM|EACCES/);
      }
      return read();
    }};
    if (expected==='accepted') {
      const value=withTaskSnapshot(target,source,reader=>{
        assert.equal(reader.schema_version,2);
        assert.equal(reader.execute,undefined); assert.equal(reader.put,undefined); assert.equal(reader.db,undefined);
        const project=reader.get('project','synthetic-project');
        assert.equal(project.latest,'synthetic-committed-fact');
        assert.deepEqual(reader.all('project'),[project]);
        assert.deepEqual(reader.operation('synthetic-operation'),{fingerprint:'synthetic-fingerprint',result:{revision:6,epoch:2}});
        assert.equal(reader.operation('absent'),null);
        return project;
      });
      assert.equal(value.revision,7);
    } else {
      assert.throws(()=>withTaskSnapshot(target,source,()=>assert.fail('must not read unsupported schema')),{code:'unsupported_schema'});
    }
    assert.equal(opens,1);
    console.log(JSON.stringify({synthetic:true,protection:'sandbox-exec file-write deny',opens,status:expected}));
  `;
  const before = files(dir);
  const profile = `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(dir)}))`;
  const result = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '--input-type=module', '-e', script, JSON.stringify(identity(path)), expected], { encoding: 'utf8', timeout: 5000 });
  if (result.error?.code === 'ENOENT' || /sandbox_apply: Operation not permitted/.test(result.stderr ?? '')) {
    t.skip(`底层保护不可用，正向分支未验：${result.error?.message ?? result.stderr.trim()}`); return;
  }
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).protection, 'sandbox-exec file-write deny');
  assert.deepEqual(files(dir), before);
  t.diagnostic(result.stdout.trim());
}

test('受底层零写保护的 rollback 合成库在同一事务读取最新事实与回执', t => {
  const { dir, path } = synthetic(t); rollback(path); protectedRead(t, dir, path, 'accepted');
});

test('受保护来源的不支持 schema 仅拒绝，不运行迁移或写审计', t => {
  const { dir, path } = synthetic(t); rollback(path, 3); protectedRead(t, dir, path, 'refused');
});

for (const command of ['leader-inspect', 'leader-offer', 'leader-accept', 'leader-receipt']) {
  test(`${command} 无生产提供方时不触碰目标、不创建库、不泄露回执`, t => {
    const { dir } = synthetic(t), path = join(dir, 'missing-project', 'tasks.sqlite');
    const probe = `
      import fs from 'node:fs'; import sqlite from 'node:sqlite'; import {syncBuiltinESMExports} from 'node:module';
      const root=${JSON.stringify(dir)}; let opens=0,touches=0;
      for(const name of ['readFileSync','statSync','realpathSync','openSync','mkdirSync','chmodSync','existsSync']) {
        const original=fs[name]; fs[name]=function(path,...args){if(typeof path==='string'&&path.startsWith(root)) touches++;return original.call(this,path,...args);};
      }
      sqlite.DatabaseSync=function(){opens++;throw new Error('Unexpected SQLite open');}; syncBuiltinESMExports();
      process.on('exit',()=>process.stderr.write(JSON.stringify({opens,touches})+'\\n'));
    `;
    const result = spawnSync(process.execPath, ['--import', `data:text/javascript;base64,${Buffer.from(probe).toString('base64')}`,
      new URL('../cli.mjs', import.meta.url).pathname, command, '--db', path], {
      input: JSON.stringify({ v: 1, command, project_id: 'synthetic-project', grant: { key_id: 'caller-cannot-register-production-keys' }, ...(command !== 'leader-inspect' ? { operation_id: 'must-not-leak' } : {}) }),
      env: { ...process.env, XDG_STATE_HOME: join(dir, 'state'), HERDR_TASK_DB: path }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { v: 1, status: 'refused', code: 'authority_unavailable' });
    assert.deepEqual(JSON.parse(result.stderr), { opens: 0, touches: 0 });
    assert.deepEqual(readdirSync(dir), []);
  });
}

test('公开入口解析失败只返回脱敏拒绝，不泄露输入或创建默认项目', t => {
  const { dir } = synthetic(t);
  const result = spawnSync(process.execPath, [new URL('../cli.mjs', import.meta.url).pathname, 'leader-inspect'], {
    input: '{"project_id":"synthetic-private', env: { ...process.env, XDG_STATE_HOME: dir }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { v: 1, status: 'refused', code: 'denied' });
  assert.equal(result.stderr, ''); assert.deepEqual(readdirSync(dir), []);
});
