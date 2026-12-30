import sqlite from 'node:sqlite';
import { openSync, readSync, closeSync, realpathSync, statSync, existsSync } from 'node:fs';
import { requireThat } from './store.mjs';

// source 由受保护的适配器注入，绝不从请求、环境变量或 CLI 配置取得。
// 当前没有生产来源；隔离夹具可在实际零写保护和稳定边界内提供此接口。
export function withTaskSnapshot(identity, source, read) {
  requireThat(typeof source?.withRollbackSnapshot === 'function', 'snapshot_unavailable');
  return source.withRollbackSnapshot(identity, () => {
    let reader;
    try {
      requireThat(identity && realpathSync(identity.realpath) === identity.realpath, 'snapshot_unavailable');
      const before = statSync(identity.realpath);
      requireThat(before.isFile() && before.dev === identity.dev && before.ino === identity.ino, 'snapshot_unavailable');
      const fd = openSync(identity.realpath, 'r'), header = Buffer.alloc(100);
      let count;
      try { count = readSync(fd, header, 0, header.length, 0); }
      finally { closeSync(fd); }
      // 不尝试用 SQLite open 探测 WAL 或恢复条件，不忽略任何 sidecar 中的新事实。
      requireThat(count === 100 && header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))
        && header[18] === 1 && header[19] === 1
        && ['-wal', '-shm', '-journal'].every(suffix => !existsSync(`${identity.realpath}${suffix}`)), 'snapshot_unavailable');
      reader = new TaskReader(identity.realpath);
      const value = read(reader);
      requireThat(!value || typeof value.then !== 'function', 'snapshot_unavailable', 'Snapshot reads must finish inside the synchronous protected interval');
      const after = statSync(identity.realpath);
      requireThat(after.dev === before.dev && after.ino === before.ino && after.size === before.size
        && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs, 'snapshot_unavailable');
      return value;
    } catch (error) {
      if (error.code === 'unsupported_schema' || error.code === 'snapshot_unavailable') throw error;
      throw Object.assign(new Error('snapshot_unavailable'), { code: 'snapshot_unavailable' });
    } finally { reader?.close(); }
  });
}

class TaskReader {
  #db;
  constructor(path) {
    this.#db = new sqlite.DatabaseSync(path, { readOnly: true });
    try {
      this.#db.exec('BEGIN');
      this.schema_version = this.#db.prepare('PRAGMA user_version').get().user_version;
      requireThat([1, 2].includes(this.schema_version), 'unsupported_schema');
      for (const [table, columns] of [['records', ['kind', 'id', 'body']], ['operations', ['id', 'fingerprint', 'result']], ['events', ['seq', 'id', 'body']]]) {
        const actual = this.#db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
        requireThat(columns.every(column => actual.includes(column)), 'unsupported_schema');
      }
      if (this.schema_version === 1) requireThat(!this.#db.prepare(`SELECT 1 FROM records WHERE kind IN ('issue','issue-entry','issue-source') LIMIT 1`).get(), 'unsupported_schema');
    } catch (error) { this.#db.close(); throw error; }
  }
  close() { this.#db.close(); }
  get(kind, id) { const row = this.#db.prepare('SELECT body FROM records WHERE kind=? AND id=?').get(kind, id); return row ? JSON.parse(row.body) : null; }
  all(kind) { return this.#db.prepare('SELECT body FROM records WHERE kind=? ORDER BY id').all(kind).map(row => JSON.parse(row.body)); }
  records() { return this.#db.prepare('SELECT kind,id,body FROM records ORDER BY kind,id').all().map(row => ({ ...row, body: JSON.parse(row.body) })); }
  operation(id) {
    const row = this.#db.prepare('SELECT fingerprint,result FROM operations WHERE id=?').get(id);
    return row ? { fingerprint: row.fingerprint, result: JSON.parse(row.result) } : null;
  }
}
