import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { join, dirname } from 'node:path';
import { existsSync, mkdtempSync, mkdirSync, chmodSync, statSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fixture } from './tasks.test.mjs';
import { TaskStore, digest } from '../store.mjs';
import { recoveryContext } from '../context.mjs';

function journal(t) {
  const f = fixture(t); f.create(); let n = 0;
  const create = (id, extra = {}, actor = f.dev) => f.call('issue-create', { issue_id: id, entry_id: `report:${id}`,
    expected_revision: 0, title: `Question ${id}`, type: 'question', owner: f.dev.address, source: 'qa:source',
    source_identity: 'qa:original-author', source_event_ref: `event:${id}`, source_problem_key: 'one',
    body: `Original question ${id}`, summary: { background: 'Known background', cause: 'Not yet known', design: '', result: '' },
    task_ids: ['task'], ...extra }, actor);
  const update = (id, extra = {}, actor = f.dev) => f.call('issue-update', { issue_id: id, entry_id: `entry:${n++}`,
    expected_revision: f.s.get('issue', id).revision, body: 'Detailed observation with rationale', source: 'qa:investigation', ...extra }, actor);
  const query = extra => f.s.issueQuery({ project_id: 'project', actor: f.dev, ...extra });
  const show = (id, extra = {}) => f.s.issueQuery({ project_id: 'project', actor: f.dev, issue_id: id, ...extra }, true);
  return { ...f, createIssue: create, update, query, show };
}

test('TC44/45 independent issue revision, exact source identity and immutable corrections survive reopening', t => {
  const f = journal(t), task = f.s.get('task', 'task');
  const first = f.createIssue('q');
  const duplicate = f.createIssue('different-id', { title: first.title, body: 'Original question q', source_event_ref: 'event:q' });
  assert.equal(duplicate.issue_id, 'q');
  f.createIssue('second-question', { source_event_ref: 'event:q', source_problem_key: 'two' });
  f.createIssue('similar-other-source', { title: first.title, body: 'Original question q', source_identity: 'qa:different-author' });
  const added = f.update('q', { entry_id: 'attempt', entry_type: 'attempt', body: 'Tried reading; observed 100%_literal failure' });
  assert.throws(() => f.update('q', { entry_id: 'attempt', entry_type: 'attempt', body: 'Replace historical detail' }), /entry_conflict/);
  assert.throws(() => f.update('q', { expected_revision: 1, body: 'Concurrent stale summary', summary: { cause: 'Overwrite' } }), /conflict/);
  f.update('q', { entry_type: 'correction', supersedes: 'attempt', body: 'The earlier theory was disproved by the captured result',
    summary: { cause: 'Verified source mismatch', design: 'Use explicit source', result: 'Pending verification' }, cause_status: 'confirmed', evidence: ['qa:captured-result'] });
  const fresh = new TaskStore(f.path);
  try {
    const detail = fresh.issueQuery({ project_id: 'project', actor: f.dev, issue_id: 'q' }, true);
    assert.equal(detail.issue.cause_status, 'confirmed');
    assert(detail.entries.some(e => e.body === 'Tried reading; observed 100%_literal failure'));
    assert(detail.entries.some(e => e.supersedes === 'attempt'));
  } finally { fresh.close(); }
  assert.deepEqual(f.s.get('task', 'task'), task);
  assert.equal(f.s.all('issue').length, 3); assert.equal(added.revision, 2);
  const members = f.s.get('project', 'project').members.map(m => m.address === f.dev.address ? { ...m, address: 'replacement', created_ms: 10 } : m);
  f.call('rebind', { expected_revision: 1, parent: f.pm, members, replacements: [{ from: f.dev.address, to: 'replacement' }], source: 'qa:verified replacement' }, f.pm);
  assert.equal(f.s.get('issue', 'q').owner, 'replacement');
  assert.equal(f.s.all('issue-entry').find(e => e.entry_id === 'report:q').author.address, f.dev.address);
});

test('TC46 fixed closure requires the actual current independent complete task acceptance', t => {
  const f = journal(t); f.createIssue('bug', { type: 'defect' });
  assert.throws(() => f.update('bug', { action: 'resolve', result: 'fixed', verifications: [] }), /role|issue_acceptance/);
  assert.throws(() => f.update('bug', { action: 'resolve', result: 'fixed', verifications: [] }, f.qa), /issue_acceptance/);
  let task = f.call('claim', { task_id: 'task', expected_revision: 1 });
  task = f.call('deliver', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    version: 'v1', artifact: 'qa:build-v1', check: 'qa:focused', remaining: [] });
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.qa);
  const review_run_id = task.current_run_id;
  task = f.call('review', { task_id: 'task', expected_revision: task.revision, run_id: review_run_id, version: 'v1',
    result: 'pass', evidence: 'qa:independent-v1', covered: task.acceptance }, f.qa);
  assert.throws(() => f.update('bug', { action: 'resolve', result: 'fixed', verifications: [{ task_id: 'task', version: 'old', review_run_id }] }, f.qa), /issue_acceptance/);
  const closed = f.update('bug', { entry_type: 'resolution', action: 'resolve', result: 'fixed', body: 'Current version independently passed',
    verifications: [{ task_id: 'task', version: 'v1', review_run_id }], summary: { result: 'Fixed and independently verified v1' } }, f.qa);
  assert.equal(closed.state, 'closed'); assert.equal(f.s.get('task', 'task').revision, task.revision);
  f.update('bug', { action: 'reopen', body: 'New reproduction after v1' });
  assert.equal(f.s.get('issue', 'bug').summary.result, '');
  assert(f.show('bug').entries.some(e => e.result === 'fixed' && e.verifications[0].version === 'v1'));
});

test('TC47 SQL pages, literal search, full private export and backup retain complete readable solution', t => {
  const f = journal(t); f.createIssue('q');
  for (let n = 0; n < 7; n++) f.update('q', { body: `Detailed step ${n}: ${n === 3 ? '100%_literal CaseNeedle' : 'ordinary'}`,
    evidence: n === 5 ? [join(dirname(f.path), 'missing-attachment.txt')] : [] });
  const bodies = []; let after = 0;
  do { const page = f.show('q', { limit: 2, after }); bodies.push(...page.entries.map(e => e.entry_id)); after = page.next_cursor; } while (after !== null);
  assert.equal(new Set(bodies).size, 8);
  assert.equal(f.query({ keyword: '100%_literal' }).issues.length, 1);
  assert.equal(f.query({ keyword: 'caseneedle' }).issues.length, 1);
  assert.equal(f.query({ keyword: '100%anything' }).issues.length, 0);
  assert.equal(f.show('q', { after: 4, limit: 4 }).evidence_gaps.length, 1);
  const destination = join(dirname(f.path), 'issues-backup.sqlite'); f.s.backup(destination);
  const restored = new TaskStore(destination);
  try {
    assert.match(restored.issueExport({ project_id: 'project', actor: f.dev }), /Detailed step 6/);
    assert.deepEqual(restored.issueQuery({ project_id: 'project', actor: f.dev, issue_id: 'q', after: 4, limit: 2 }, true).entries.map(e => e.entry_id), f.show('q', { after: 4, limit: 2 }).entries.map(e => e.entry_id));
  } finally { restored.close(); }
  const result = spawnSync(process.execPath, ['task-runtime/cli.mjs', 'issue-show', '--db', f.path], { encoding: 'utf8',
    input: JSON.stringify({ project_id: 'project', actor: f.dev, issue_id: 'q', keyword: 'CaseNeedle' }) });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /100%_literal/);
  assert.match(f.s.markdown('project'), /private issue journal/);
});

test('TC48 failed writes roll back source key, entries and receipt; wrong actors and projects cannot read', t => {
  const f = journal(t);
  f.s.db.exec(`CREATE TRIGGER fail_issue BEFORE INSERT ON records WHEN NEW.kind='issue-entry' BEGIN SELECT RAISE(ABORT,'qa write failure'); END;`);
  assert.throws(() => f.createIssue('failed', { operation_id: 'retry-create' }), /qa write failure/);
  assert.equal(f.s.all('issue').length, 0); assert.equal(f.s.all('issue-source').length, 0);
  f.s.db.exec('DROP TRIGGER fail_issue'); f.createIssue('failed', { operation_id: 'retry-create' });
  assert.throws(() => f.s.issueQuery({ project_id: 'project', actor: { ...f.dev, session_id: 'wrong' } }), /identity/);
  assert.throws(() => f.s.issueQuery({ project_id: 'other-project', actor: f.dev, issue_id: 'failed' }, true), /unknown_project/);
  assert.equal(f.s.all('issue').length, 1);
});

test('TC49 answered, deferred, duplicate, cancelled and reopen keep their real disposition history', t => {
  const f = journal(t); f.createIssue('answer');
  f.update('answer', { entry_type: 'resolution', action: 'resolve', result: 'answered', body: 'Actual answer with cited basis', evidence: ['qa:answer-source'] });
  f.createIssue('duplicate'); f.update('duplicate', { action: 'resolve', result: 'duplicate', canonical_issue_id: 'answer' });
  assert.equal(f.s.get('issue', 'duplicate').canonical_issue_id, 'answer');
  f.createIssue('deferred'); f.update('deferred', { action: 'resolve', result: 'deferred', provider: f.pm.address, condition: 'Authorized window opens', next_action: 'Parent supplies the window' });
  assert.equal(f.s.get('issue', 'deferred').state, 'waiting');
  f.createIssue('cancelled'); f.update('cancelled', { action: 'resolve', result: 'cancelled', source: 'qa:parent records cancellation' }, f.pm);
  f.update('answer', { action: 'reopen', body: 'A new occurrence needs another answer' });
  assert(f.show('answer').entries.some(e => e.result === 'answered'));
  assert.equal(f.s.get('issue', 'cancelled').result, 'cancelled');
});

test('TC59 schema guard rejects unknown writers and explicit legacy upgrade backs up before new issue records', t => {
  const f = journal(t), dir = dirname(f.path), legacy = join(dir, 'legacy.sqlite'); f.s.backup(legacy);
  let sql = new DatabaseSync(legacy); sql.exec('PRAGMA user_version=1'); sql.close();
  const old = new TaskStore(legacy);
  const upgrade = { project_id: 'project', actor: f.pm, operation_id: 'upgrade', expected_revision: 1, control_epoch: 0,
    source: 'qa:old writers stopped for isolated migration', old_writers_stopped: true, destination: join(dir, 'before-upgrade.sqlite') };
  try {
    assert.throws(() => old.execute('issue-create', { project_id: 'project', actor: f.dev, operation_id: 'premature', control_epoch: 0 }), /migration_required/);
    const result = old.migrate(upgrade); assert.equal(result.schema_version, 2); assert(existsSync(upgrade.destination));
    assert.deepEqual(old.migrate(upgrade), result);
  } finally { old.close(); }
  sql = new DatabaseSync(upgrade.destination); assert.equal(sql.prepare('PRAGMA user_version').get().user_version, 1); sql.close();
  const future = join(dir, 'future.sqlite'); sql = new DatabaseSync(future); sql.exec("CREATE TABLE sentinel(value TEXT);INSERT INTO sentinel VALUES('preserved');PRAGMA user_version=77"); sql.close();
  assert.throws(() => new TaskStore(future), /schema_unsupported/);
  sql = new DatabaseSync(future); assert.equal(sql.prepare('PRAGMA user_version').get().user_version, 77); assert.equal(sql.prepare('SELECT value FROM sentinel').get().value, 'preserved'); sql.close();
});

test('TC59 rejects incompatible existing table layouts before initialization', async t => {
  const schema = { records: ['kind', 'id', 'body'], operations: ['id', 'fingerprint', 'result'], events: ['seq', 'id', 'body'] };
  const root = mkdtempSync(join(tmpdir(), 'herdr-tc59-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const version of [1, 2]) {
    for (const mode of ['DELETE', 'WAL']) {
      for (const [table, columns] of Object.entries(schema)) {
        for (const missing of [null, ...columns, 'view']) {
          if (mode === 'WAL' && (table !== 'records' || ![null, 'body'].includes(missing))) continue;
          const label = `v${version}-${mode}-${table}-${missing ?? 'table'}`;
          await t.test(label, () => {
            const dir = join(root, label), path = join(dir, 'runtime.sqlite');
            mkdirSync(dir, { mode: 0o700 });
            const db = new DatabaseSync(path);
            try {
              assert.equal(db.prepare(`PRAGMA journal_mode=${mode}`).get().journal_mode, mode.toLowerCase());
              db.exec(`CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('preserved'); PRAGMA user_version=${version};`);
              for (const [name, fields] of Object.entries(schema)) {
                if (name === table && missing === null) continue;
                if (name === table && missing === 'view') {
                  db.exec(`CREATE VIEW ${name} AS SELECT ${fields.map(field => `NULL AS ${field}`).join(',')}`);
                } else {
                  db.exec(`CREATE TABLE ${name}(${fields.filter(field => name !== table || field !== missing).join(',')})`);
                }
              }
            } finally { db.close(); }
            chmodSync(dir, 0o750); chmodSync(path, 0o640);
            const snapshot = () => ({ bytes: readFileSync(path), directoryMode: statSync(dir).mode & 0o777,
              fileMode: statSync(path).mode & 0o777, entries: readdirSync(dir).sort() });
            const before = snapshot();
            assert.deepEqual(before.entries, ['runtime.sqlite']);
            assert.equal(before.directoryMode, 0o750); assert.equal(before.fileMode, 0o640);
            let code;
            try { const store = new TaskStore(path); store.close(); code = 'accepted'; }
            catch (error) { code = error.code; }
            const after = snapshot();
            assert.deepEqual({ code, sameBytes: after.bytes.equals(before.bytes), directoryMode: after.directoryMode,
              fileMode: after.fileMode, entries: after.entries }, { code: 'schema_unsupported', sameBytes: true,
              directoryMode: before.directoryMode, fileMode: before.fileMode, entries: before.entries });
            const preserved = new DatabaseSync(path, { readOnly: true });
            try {
              assert.equal(preserved.prepare('SELECT value FROM sentinel').get().value, 'preserved');
              assert.equal(preserved.prepare('PRAGMA user_version').get().user_version, version);
              assert.equal(preserved.prepare('PRAGMA journal_mode').get().journal_mode, mode.toLowerCase());
            } finally { preserved.close(); }
          });
        }
      }
    }
  }
});

test('TC59 accepts compatible mixed-case names and extra objects, preserving downgrade rejection', t => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-tc59-compatible-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const version of [1, 2]) {
    const path = join(dir, `v${version}.sqlite`), db = new DatabaseSync(path);
    try {
      db.exec(`CREATE TABLE Records(KIND, ID, BODY, extra);
        CREATE TABLE Operations(ID, FINGERPRINT, RESULT);
        CREATE TABLE Events(SEQ, ID, BODY);
        CREATE TABLE extension_data(value);
        INSERT INTO Records VALUES('sentinel','one','{"value":"preserved"}',42);
        PRAGMA user_version=${version};`);
    } finally { db.close(); }
    const store = new TaskStore(path);
    try {
      assert.equal(store.schema_version, version);
      assert.equal(store.db.prepare("SELECT BODY AS body FROM records WHERE KIND='sentinel'").get().body, '{"value":"preserved"}');
      assert.equal(store.db.prepare('SELECT extra FROM records').get().extra, 42);
      if (version === 2) assert(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='issue_project'").get());
      else store.db.exec(`INSERT INTO Records VALUES('issue','one','{}',0)`);
    } finally { store.close(); }
    if (version === 1) assert.throws(() => new TaskStore(path), { code: 'schema_downgraded' });
  }
});

test('TC59 Store maps declared column case for records, events and original receipts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-tc59-mapping-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const version of [1, 2]) {
    for (const casing of ['lower', 'UPPER', 'MiXeD']) {
      await t.test(`schema${version}-${casing}`, async t => {
        const name = column => casing === 'lower' ? column : casing === 'UPPER' ? column.toUpperCase()
          : [...column].map((letter, index) => index % 2 ? letter.toUpperCase() : letter).join('');
        const path = join(dir, `v${version}-${casing}.sqlite`), db = new DatabaseSync(path);
        const input = { operation_id: 'original-receipt' }, command = version === 1 ? 'migrate' : 'not-applied';
        const receipt = { original: '原回执', sequence: 17 }, fingerprint = digest([command, input]);
        db.exec(`CREATE TABLE records(${name('kind')} TEXT,${name('id')} TEXT,${name('body')} TEXT NOT NULL,PRIMARY KEY(kind,id));
          CREATE TABLE operations(${name('id')} TEXT PRIMARY KEY,${name('fingerprint')} TEXT NOT NULL,${name('result')} TEXT NOT NULL);
          CREATE TABLE events(${name('seq')} INTEGER PRIMARY KEY,${name('id')} TEXT UNIQUE NOT NULL,${name('body')} TEXT NOT NULL);
          PRAGMA user_version=${version};`);
        for (const id of ['b', 'a']) db.prepare('INSERT INTO records VALUES(?,?,?)').run('sentinel', id, JSON.stringify({ id, text: `原文${id}` }));
        for (const seq of [9, 3]) db.prepare('INSERT INTO events VALUES(?,?,?)').run(seq, `event-${seq}`, JSON.stringify({ text: `事件${seq}` }));
        db.prepare('INSERT INTO operations VALUES(?,?,?)').run(input.operation_id, fingerprint, JSON.stringify(receipt));
        db.close();
        const store = new TaskStore(path);
        try {
          await t.test('get/all preserve content and id order', () => {
            assert.deepEqual(store.get('sentinel', 'a'), { id: 'a', text: '原文a' });
            assert.equal(store.get('sentinel', 'missing'), null);
            assert.deepEqual(store.all('sentinel'), [{ id: 'a', text: '原文a' }, { id: 'b', text: '原文b' }]);
          });
          await t.test('events preserve seq, order and after cursor', () => {
            assert.deepEqual(store.events(), [{ seq: 3, text: '事件3' }, { seq: 9, text: '事件9' }]);
            assert.deepEqual(store.events(3), [{ seq: 9, text: '事件9' }]);
          });
          await t.test('same request returns original receipt; conflicting fingerprint preserves it', () => {
            const before = store.db.prepare('SELECT total_changes() AS n').get().n;
            const replay = value => version === 1 ? store.migrate(value) : store.execute(command, value);
            assert.deepEqual(replay(input), receipt); assert.deepEqual(replay(input), receipt);
            assert.throws(() => replay({ ...input, changed: true }), { code: 'operation_conflict' });
            assert.equal(store.db.prepare('SELECT total_changes() AS n').get().n, before);
            assert.deepEqual({ ...store.db.prepare('SELECT fingerprint AS fingerprint,result AS result FROM operations WHERE id=?').get(input.operation_id) },
              { fingerprint, result: JSON.stringify(receipt) });
            assert.equal(store.db.prepare('SELECT count(*) AS n FROM events').get().n, 2);
            assert.equal(store.db.prepare('SELECT count(*) AS n FROM records').get().n, 2);
            assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, version);
          });
        } finally { store.close(); }
      });
    }
  }
});

test('TC59 Store column case preserves issue pages and exported history', async t => {
  const f = journal(t);
  f.createIssue('first'); f.createIssue('second');
  for (let n = 0; n < 4; n++) f.update('first', { body: `完整排查步骤 ${n}` });
  const records = f.s.db.prepare('SELECT kind,id,body FROM records ORDER BY kind,id').all();
  const listInputs = [{ limit: 1 }, { limit: 1, after: 1 }, { limit: 1, after: 2 }];
  const detailInputs = [{ limit: 2 }, { limit: 2, after: 2 }, { limit: 2, after: 4 }];
  const lists = listInputs.map(input => f.query(input)), details = detailInputs.map(input => f.show('first', input));
  const exported = f.s.issueExport({ project_id: 'project', actor: f.pm });
  assert.deepEqual(lists.flatMap(page => page.issues.map(issue => issue.issue_id)), ['first', 'second']);
  assert.deepEqual(details.flatMap(page => page.entries.map(entry => entry.body)),
    ['Original question first', '完整排查步骤 0', '完整排查步骤 1', '完整排查步骤 2', '完整排查步骤 3']);
  for (const casing of ['lower', 'UPPER', 'MiXeD']) {
    await t.test(casing, async t => {
      const name = column => casing === 'lower' ? column : casing === 'UPPER' ? column.toUpperCase()
        : [...column].map((letter, index) => index % 2 ? letter.toUpperCase() : letter).join('');
      const path = join(dirname(f.path), `issue-case-${casing}.sqlite`), db = new DatabaseSync(path);
      db.exec(`CREATE TABLE records(${name('kind')} TEXT,${name('id')} TEXT,${name('body')} TEXT NOT NULL,PRIMARY KEY(kind,id));
        CREATE TABLE operations(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL);
        CREATE TABLE events(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,body TEXT NOT NULL); PRAGMA user_version=2;`);
      for (const row of records) db.prepare('INSERT INTO records VALUES(?,?,?)').run(row.kind, row.id, row.body);
      db.close();
      const store = new TaskStore(path);
      try {
        await t.test('list retains pages, cursors and order', () => {
          assert.deepEqual(listInputs.map(input => store.issueQuery({ project_id: 'project', actor: f.dev, ...input })), lists);
        });
        await t.test('detail retains pages, cursors and order', () => {
          assert.deepEqual(detailInputs.map(input => store.issueQuery({ project_id: 'project', actor: f.dev, issue_id: 'first', ...input }, true)), details);
        });
        await t.test('export retains exact original body and history order', () => {
          assert.equal(store.issueExport({ project_id: 'project', actor: f.pm }), exported);
        });
      } finally { store.close(); }
    });
  }
});

test('TC44/47 actual CLI creates, records full solution, exports and restores the issue journal', t => {
  const f = journal(t); let seq = 0;
  const cli = (command, fields, actor = f.dev, expectedError) => {
    const request = { project_id: 'project', actor, operation_id: `issue-cli:${seq++}`, control_epoch: 0, ...fields };
    const result = spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path], { encoding: 'utf8', input: JSON.stringify(request) });
    if (expectedError) {
      assert.equal(result.status, 1);
      assert.equal(JSON.parse(result.stderr).error, expectedError);
      assert.equal(result.stdout, '');
      return;
    }
    assert.equal(result.status, 0, result.stderr); return command === 'issue-export' ? result.stdout : JSON.parse(result.stdout);
  };
  let issue = cli('issue-create', { issue_id: 'cli-question', entry_id: 'cli-report', expected_revision: 0, title: 'Why did the read fail?',
    type: 'question', source_identity: 'qa:cli-author', source_event_ref: 'qa:cli-message', source_problem_key: 'one',
    source: 'qa:original-message', body: 'The exact path was unavailable', task_ids: ['task'] });
  issue = cli('issue-update', { issue_id: issue.issue_id, entry_id: 'cli-attempt', expected_revision: issue.revision,
    entry_type: 'attempt', source: 'qa:cli-attempt', body: 'Tried the old path, observed failure, then located the exact supplied path',
    summary: { background: 'An old path was used', cause: 'The supplied path differs', design: 'Use the exact supplied path' },
    cause_status: 'confirmed', design_status: 'adopted', evidence: ['qa:captured-path'] });
  issue = cli('issue-update', { issue_id: issue.issue_id, entry_id: 'cli-answer', expected_revision: issue.revision,
    action: 'resolve', result: 'answered', entry_type: 'resolution', source: 'qa:actual-answer', evidence: ['qa:captured-path'],
    body: 'The complete solution is to use the exact supplied path and verify its source', summary: { result: 'Answered with the captured path evidence' } });
  cli('issue-export', {}, f.dev, 'private_export');
  assert.match(cli('issue-export', {}, f.pm), /complete solution is to use the exact supplied path/);
  const destination = join(dirname(f.path), 'cli-journal-backup.sqlite'); cli('backup', { destination }, f.pm);
  const restored = new TaskStore(destination);
  try {
    const detail = restored.issueQuery({ project_id: 'project', actor: f.dev, issue_id: issue.issue_id }, true);
    assert.equal(detail.issue.state, 'closed'); assert.equal(detail.entries.length, 3);
    assert(detail.entries.some(e => e.body.includes('complete solution')));
  } finally { restored.close(); }
});

function reviewCase(t, withDelivery = true) {
  const f = journal(t), task_id = 'task';
  function submit(version, repair) {
    const work = f.call('claim', { task_id, expected_revision: f.s.get('task', task_id).revision, delivery_id: repair?.delivery_id });
    const delivered = f.call('deliver', { task_id, expected_revision: work.revision, run_id: work.current_run_id,
      version, artifact: `build:${version}`, check: 'synthetic:total', remaining: [] });
    const original = f.s.all('delivery').find(d => d.action === 'review' && d.version === version);
    const review = f.call('claim', { task_id, expected_revision: delivered.revision, delivery_id: withDelivery ? original.delivery_id : undefined }, f.qa);
    return { task_id, expected_revision: review.revision, run_id: review.current_run_id, version, result: 'fail',
      covered: ['R1'], evidence: 'private synthetic evidence', operation_id: `fail:${version}` };
  }
  const snapshot = () => ['records', 'events', 'operations'].map(table => f.s.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  return { ...f, submit, request: submit('v1'), snapshot };
}

test('TC50 失败独评后原作者重开即见一条报告，返修与新版独评沿原档案补齐', t => {
  const f = reviewCase(t), { request } = f;
  const [original] = f.s.all('delivery'), held = f.s.all('reservation');
  const failed = f.call('review', request, f.qa);
  assert.equal(failed.reviews.at(-1).result, 'fail');
  assert.equal(failed.revision, request.expected_revision + 1);
  const query = { project_id: 'project', actor: f.dev, task_id: 'task' };
  const read = (command, fields) => {
    const result = spawnSync(process.execPath, ['task-runtime/cli.mjs', command, '--db', f.path],
      { input: JSON.stringify({ ...query, ...fields }), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const { issues } = read('issue-list');
  assert.equal(issues.length, 1);
  const [issue] = issues, id = issue.issue_id;
  const { entries } = read('issue-show', { issue_id: id });
  assert.equal(entries.length, 1);
  const [entry] = entries, repair = f.s.all('delivery').find(d => d.action === 'repair');
  assert.deepEqual([issue.owner, issue.reported_by, entry.author], [f.dev.address, f.qa, f.qa]);
  assert.deepEqual([issue.type, issue.state, issue.result, issue.capture_status, issue.attribution, issue.cause_status],
    ['defect', 'open', null, 'unreviewed', 'unknown', 'unknown']);
  assert.ok(issue.summary.background);
  assert.deepEqual([issue.summary.cause, issue.summary.design, issue.summary.result], ['', '', '']);
  assert.deepEqual(entry.task_refs, [{ task_id: 'task', revision: failed.revision, version: 'v1' }]);
  assert.deepEqual([entry.entry_type, entry.run_id, entry.delivery_id], ['report', request.run_id, original.delivery_id]);
  assert.ok(entry.evidence.some(ref => ref.includes(request.run_id)));
  assert.ok(entry.evidence.some(ref => ref.includes(repair.delivery_id)));
  assert.ok(!JSON.stringify([issue, entry]).includes(request.evidence));
  const events = f.s.events(), event = events.find(e => e.event_id === issue.source_event_ref);
  assert.deepEqual([event.kind, event.run_id, event.revision, event.event_id], ['review', request.run_id, failed.revision, request.operation_id]);
  assert.equal(f.s.get('delivery', original.delivery_id).fulfillment.event_id, event.event_id);
  assert.equal(repair.event_id, event.event_id);
  assert.notEqual(entry.event_id, event.event_id);
  assert.equal(events.find(e => e.event_id === entry.event_id).kind, 'issue-observe');
  assert.equal(f.s.all('issue-source').length, 1);
  assert.deepEqual(f.s.all('delivery').map(d => d.attempt), [0, 0]);
  assert.deepEqual(f.s.all('reservation'), held);
  const before = f.snapshot();
  assert.deepEqual(f.call('review', request, f.qa), failed);
  assert.deepEqual(f.snapshot(), before);
  f.update(id, { summary: { cause: 'incorrect total' }, cause_status: 'confirmed', evidence: entry.evidence });
  const next = f.submit('v2', repair);
  f.update(id, { entry_type: 'attempt', summary: { design: 'recompute total' }, design_status: 'adopted', delivery_id: repair.delivery_id });
  const passed = f.call('review', { ...next, operation_id: 'pass:v2', result: 'pass', covered: ['R1', 'R2'] }, f.qa);
  const resolve = review => f.update(id, { action: 'resolve', entry_type: 'resolution', result: 'fixed', summary: { result: 'verified v2' },
    verifications: [{ task_id: 'task', version: review.version, review_run_id: review.run_id }] }, f.qa);
  assert.throws(() => resolve(request), /issue_acceptance/);
  assert.equal(resolve(next).state, 'closed');
  assert.equal(f.query(query).issues.length, 1);
  assert.deepEqual(f.show(id).entries[0], entry);
  assert.deepEqual(f.s.get('task', 'task'), passed);
});

test('TC50 评审拒绝三表不变，partial 不建档，外部不能指定已核评审', t => {
  const f = reviewCase(t), before = f.snapshot();
  for (const [fields, code] of [[{ project_id: 'missing' }, /unknown_project/], [{ run_id: 'old' }, /active_run/],
    [{ version: 'old' }, /stale_version/], [{ actor: f.dev }, /role/], [{ evidence: '' }, /evidence/]]) {
    assert.throws(() => f.call('review', { ...f.request, ...fields }, f.qa), code);
    assert.deepEqual(f.snapshot(), before);
  }
  f.call('review', { ...f.request, result: 'partial' }, f.qa);
  assert.equal(f.s.all('issue').length, 0);
  assert.equal(f.s.all('delivery').length, 1);
  for (const observation_kind of ['structured_failure', 'review_failure']) {
    assert.throws(() => f.call('issue-observe', { observation_kind, issue_id: 'fake', entry_id: 'fake', task_id: 'task',
      type: 'defect', title: 'fake', body: 'fake', source: 'fake', source_identity: 'fake', attribution: 'unknown',
      source_event_ref: f.request.operation_id, source_problem_key: 'review_failure' }), /issue_source/);
  }
});

test('TC50 未凭交接领取和 schema 1 的评审保留原行为，不补档或迁移', t => {
  const manual = reviewCase(t, false);
  assert.equal(manual.call('review', manual.request, manual.qa).state, 'ready');
  assert.equal(manual.s.all('issue').length, 0);
  const f = reviewCase(t), path = join(dirname(f.path), 'legacy-review.sqlite');
  f.s.backup(path);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA user_version=1'); db.close();
  const legacy = new TaskStore(path);
  try {
    const task = legacy.execute('review', { project_id: 'project', actor: f.qa, control_epoch: 0, ...f.request });
    assert.equal(task.state, 'ready');
    assert.equal(legacy.all('issue').length, 0);
    assert.equal(legacy.db.prepare('PRAGMA user_version').get().user_version, 1);
  } finally { legacy.close(); }
});

test('TC50 新评审来源遭人工预占时整笔回滚，不能沿用别的任务', t => {
  const f = reviewCase(t), a = f.qa;
  f.create('other');
  f.createIssue('reserved', { task_ids: ['other'], source_event_ref: f.request.operation_id, source_problem_key: 'review_failure',
    source_identity: `review:${digest([a.core_id, a.machine, a.address, a.created_ms, a.harness, a.session_id])}` });
  const before = f.snapshot();
  assert.throws(() => f.call('review', f.request, a), /source_conflict/);
  assert.deepEqual(f.snapshot(), before);
});

test('TC50 档案写入失败回滚评审和返修，重开仅按原键恢复一次', t => {
  const f = reviewCase(t), before = f.snapshot();
  f.s.db.exec(`CREATE TRIGGER fail_capture BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.kind')='issue-observe'
    BEGIN SELECT RAISE(ABORT,'capture failed'); END;`);
  assert.throws(() => f.call('review', f.request, f.qa), /capture failed/);
  assert.deepEqual(f.snapshot(), before);
  f.s.db.exec('DROP TRIGGER fail_capture');
  const reopened = new TaskStore(f.path);
  try {
    assert.equal(reopened.db.prepare('SELECT id FROM operations WHERE id=?').get(f.request.operation_id), undefined);
    const input = { project_id: 'project', operation_id: f.request.operation_id, actor: f.qa, control_epoch: 0, ...f.request };
    const saved = reopened.execute('review', input);
    assert.deepEqual(reopened.execute('review', input), saved);
    assert.equal(reopened.all('issue').length, 1);
    assert.equal(reopened.all('delivery').filter(d => d.action === 'repair').length, 1);
  } finally { reopened.close(); }
});

test('TC50 两个 CLI 竞争同一修订只生成一份报告和返修，同文新失败保留独立来源', async t => {
  const f = reviewCase(t);
  const race = operation_id => new Promise(resolve => {
    const child = execFile(process.execPath, ['task-runtime/cli.mjs', 'review', '--db', f.path],
      (error, stdout, stderr) => resolve({ operation_id, error, stdout, stderr }));
    child.stdin.end(JSON.stringify({ project_id: 'project', actor: f.qa, control_epoch: 0, ...f.request, operation_id }));
  });
  const results = await Promise.all([race('left'), race('right')]);
  assert.equal(results.filter(r => !r.error).length, 1, results.map(r => r.stderr).join('\n'));
  const winner = results.find(r => !r.error), loser = results.find(r => r.error);
  assert.equal(JSON.parse(loser.stderr).error, 'conflict');
  assert.equal(f.s.events().some(e => e.event_id === loser.operation_id), false);
  assert.deepEqual(f.s.all('issue').map(i => i.source_event_ref), [winner.operation_id]);
  const repairs = f.s.all('delivery').filter(d => d.action === 'repair');
  assert.deepEqual(repairs.map(d => d.event_id), [winner.operation_id]);
  const next = f.submit('v2', repairs[0]);
  f.call('review', next, f.qa);
  assert.deepEqual(f.s.all('issue').map(i => i.source_event_ref).sort(), [winner.operation_id, next.operation_id].sort());
  assert.deepEqual(f.s.all('issue-entry').map(e => e.run_id).sort(), [f.request.run_id, next.run_id].sort());
});

test('only the project PM can report a task blocker without a run, including on a source retry', t => {
  const f = journal(t), before = f.s.get('task', 'task');
  const blocker = { type: 'blocker', title: 'Permission denied', body: 'Read access requires approval',
    source_identity: 'pm:report', source_event_ref: 'access:1', source_problem_key: 'read' };
  const first = f.createIssue('access', blocker, f.pm);
  assert.deepEqual(first.task_ids, ['task']);
  assert.deepEqual(first.reported_by, f.pm);
  assert.equal(f.show('access').entries[0].run_id, null);
  assert.deepEqual(f.createIssue('retry', blocker, f.pm), first);
  for (const actor of [f.dev, f.qa, { ...f.dev, role: 'pm' }]) {
    assert.throws(() => f.createIssue('spoof', blocker, actor), { code: 'role' });
  }
  assert.throws(() => f.createIssue('bad', blocker, { ...f.pm, session_id: 'wrong' }), { code: 'identity' });
  assert.throws(() => f.createIssue('bad', { ...blocker, control_epoch: -1 }, f.pm), { code: 'epoch_conflict' });
  f.s.put('task', 'foreign', { ...before, project_id: 'another', task_id: 'foreign' });
  for (const task_ids of [[], ['missing'], ['foreign'], ['task', 'foreign']])
    assert.throws(() => f.createIssue('bad', { ...blocker, task_ids }, f.pm), { code: 'issue_task' });
  assert.throws(() => f.createIssue('bad', { ...blocker, run_id: 'unknown' }, f.pm), { code: 'issue_run' });
  assert.throws(() => f.createIssue('bad', { ...blocker, body: 'conflicting report' }, f.pm), { code: 'source_conflict' });
  assert.equal(f.s.all('issue-entry').length, 1);
  assert.deepEqual(f.s.get('task', 'task'), before);
  assert.deepEqual(f.s.all('delivery'), []);
  const work = f.call('claim', { task_id: 'task', expected_revision: before.revision });
  const active = { type: 'blocker', run_id: work.current_run_id };
  assert.throws(() => f.createIssue('borrow', active, f.pm), { code: 'issue_run' });
  assert.throws(() => f.createIssue('borrow', active, f.qa), { code: 'role' });
  assert.deepEqual(f.createIssue('own', active, f.dev).reported_by, f.dev);
});

test('PM can recover a missed gate capture, but a disconnected native session cannot report or relink it', t => {
  const f = journal(t), work = f.call('claim', { task_id: 'task', expected_revision: 1 });
  const native = { native_session_id: f.pm.session_id, native_pid: process.pid, source: 'fixture:pm' };
  f.call('native', { ...native, kind: 'session_start', session_file: f.path + '.jsonl' }, f.pm);
  f.call('native', { ...native, kind: 'gate', operation_id: 'denied', tool_call_id: 'read' }, f.pm);
  const report = { ...native, issue_id: 'access', entry_id: 'report', task_id: 'task', type: 'blocker',
    title: 'Read refused', body: 'Needs approval', observation_kind: 'structured_failure', attribution: 'unknown',
    source_identity: `omp:${f.pm.session_id}`, source_event_ref: 'denied', source_problem_key: 'gate:denied' };
  const result = f.call('issue-observe', report, f.pm);
  assert.equal(result.captured, true);
  assert.deepEqual(result.issue.task_ids, ['task']);
  assert.equal(f.show('access').entries[0].run_id, null);
  assert.equal(f.s.events().at(-1).run_id, null);
  f.call('native', { ...native, kind: 'session_shutdown' }, f.pm);
  assert.throws(() => f.call('issue-observe', report, f.pm), { code: 'input_identity' });
  assert.throws(() => f.createIssue('manual', { ...native, type: 'blocker' }, f.pm), { code: 'input_identity' });
  assert.deepEqual(f.s.all('issue'), [result.issue]);
  assert.deepEqual(f.s.get('task', 'task'), work);
});

test('TC50/52 structured failure links its original native event once; user words remain untriaged', t => {
  const f = journal(t), run = f.s.get('task', 'task').current_run_id;
  f.call('native', { kind: 'session_start', native_pid: 123, session_file: '/tmp/u11-session', source: 'qa:session' }, f.dev);
  f.call('native', { operation_id: 'u11-native-failure', kind: 'gate', native_pid: 123, source: 'qa:native-failure', tool_call_id: 'call-u11', text: 'Gate refused the call' }, f.dev);
  const source = { source: 'qa:native-failure', source_identity: 'omp:qa-session', source_event_ref: 'u11-native-failure', source_problem_key: 'failure-call' };
  const first = f.call('issue-observe', { issue_id: 'source-defect', entry_id: 'source-report', title: 'Gate refusal',
    type: 'defect', task_id: 'task', source: 'qa:native-failure', source_identity: source.source_identity,
    source_event_ref: source.source_event_ref, source_problem_key: source.source_problem_key,
    body: 'The original gate event refused the call; no tool input is copied', observation_kind: 'structured_failure', attribution: 'unknown' }, f.dev);
  assert.equal(first.captured, true); assert.equal(first.issue.attribution, 'unknown');
  const duplicate = f.call('issue-observe', { ...source, issue_id: 'different', entry_id: 'different', title: 'Duplicate', type: 'defect',
    task_id: 'task', body: 'Different body', observation_kind: 'structured_failure', attribution: 'unknown' }, f.dev);
  assert.equal(duplicate.captured, false); assert.equal(duplicate.issue.issue_id, 'source-defect');
  assert.equal(f.s.all('issue').length, 1);
  f.call('pause', { expected_revision: 1, source: 'qa:pause-for-metadata' }, f.pm);
  const user = f.call('issue-observe', { issue_id: 'user-question', entry_id: 'user-report', title: 'User asked for the exact next step',
    type: 'question', task_id: 'task', source: 'qa:user-message', source_identity: 'user:original',
    source_event_ref: 'qa:user-message-1', source_problem_key: 'question', body: 'Original user wording retained; not authorization',
    observation_kind: 'user_question', attribution: 'unknown' }, f.dev);
  assert.equal(user.issue.capture_status, 'unreviewed'); assert.equal(user.issue.attribution, 'unknown');
  assert.equal(f.s.get('project', 'project').paused, true); assert.equal(f.s.all('delivery').filter(d => d.action === 'reconcile').length, 0);
  const context = f.s.issueQuery({ project_id: 'project', actor: f.dev, issue_id: 'user-question' }, true);
  assert.equal(context.issue.reported_by.address, f.dev.address);
});

test('TC51/54 proxied Codex refusal requires actual parent and preserves original member/evidence; unrelated task issues do not leak', t => {
  const f = journal(t); f.createIssue('private-a');
  const issue = f.call('issue-observe', { issue_id: 'codex-refusal', entry_id: 'proxy-report', title: 'Codex sandbox refused the database write',
    type: 'blocker', source: 'codex:hook-readonly', source_identity: 'codex:worker-session', source_event_ref: 'codex:refusal:1',
    source_problem_key: 'db-write', body: 'The named parent recorded the original worker refusal', observation_kind: 'proxy_refusal',
    attribution: 'unknown', original_member: 'codex:worker', denial_evidence: 'codex:EPERM-db-write' }, f.pm);
  assert.equal(issue.issue.capture_status, 'proxy_recorded'); assert.equal(issue.issue.original_member, 'codex:worker');
  assert.equal(issue.issue.recorded_by, f.pm.address);
  assert.throws(() => f.call('issue-observe', { issue_id: 'forged-proxy', entry_id: 'forged', title: 'Forged',
    type: 'blocker', source: 'qa:forged', source_identity: 'codex:worker-session', source_event_ref: 'codex:refusal:2',
    source_problem_key: 'db-write', body: 'Wrong actor', observation_kind: 'proxy_refusal', attribution: 'unknown',
    original_member: 'codex:worker', denial_evidence: 'qa:none' }, f.dev), /role/);
  const fresh = f.s.get('task', 'task');
  assert.equal(fresh.revision, 1);
  assert.equal(recoveryContext(f.s, 'project', 'task').open_issues.every(i => i.issue_id === 'private-a'), true);
});

test('codex shared hook ignores unmanaged sessions without target writes', async t => {
  const { codexHook } = await import('../codex-hook.mjs');
  const names = ['HERDR_TASK_DB', 'HERDR_TASK_PROJECT'];
  const prior = Object.fromEntries(names.map(name => [name, process.env[name]]));
  delete process.env.HERDR_TASK_DB; delete process.env.HERDR_TASK_PROJECT;
  try { assert.deepEqual(codexHook({ hook_event_name: 'PreToolUse', session_id: 'unmanaged' }), {}); }
  finally { for (const name of names) if (prior[name] === undefined) delete process.env[name]; else process.env[name] = prior[name]; }
});
