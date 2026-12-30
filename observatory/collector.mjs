import { openSync, closeSync, readSync, fstatSync, lstatSync, realpathSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { diagnostic, hash, normalize } from './normalize.mjs';

const exec = promisify(execFile);
const MAX_CHUNK = 1024 * 1024, MAX_LINE = 256 * 1024;
export function validateConfig(config) {
  const name = x => typeof x === 'string' && /^[\w.:-]{1,100}$/u.test(x);
  if (!config || !Array.isArray(config.sources) || config.sources.length > 32) throw new Error('sources must be an explicit allowlist of at most 32 files');
  const ids = new Set();
  for (const s of config.sources) {
    if (!name(s.id) || ids.has(s.id) || !name(s.team) || !['omp', 'codex', 'task-runtime'].includes(s.format) || typeof s.path !== 'string' || !s.path.startsWith('/') || s.path.includes('\0')) throw new Error('invalid or duplicate source registration');
    for (const key of ['session', 'role']) if (s[key] !== undefined && !name(s[key])) throw new Error(`invalid ${key} binding`);
    if (s.terminal !== undefined && !/^(?:[\w.-]+\/)?t[a-z0-9]+$/u.test(s.terminal)) throw new Error('invalid terminal binding');
    if (s.identity !== undefined && !name(s.identity)) throw new Error('invalid identity binding');
    if (s.role && !Number.isSafeInteger(s.roleFrom)) throw new Error('role requires evidence-valid roleFrom timestamp');
    if (s.roleTo !== undefined && (!Number.isSafeInteger(s.roleTo) || s.roleTo < s.roleFrom)) throw new Error('invalid role validity');
    if (s.session && s.session.length > 100) throw new Error('invalid session');
    ids.add(s.id);
  }
  if (config.herdr) {
    const h = config.herdr;
    if (!name(h.core) || !name(h.team) || !Array.isArray(h.terminals) || !h.terminals.length || h.terminals.length > 16) throw new Error('herdr requires core/team and at most 16 explicit terminals');
    for (const t of h.terminals) if (!/^t[a-z0-9]+$/u.test(t.address) || !Number.isSafeInteger(t.created_ms) || t.created_ms < 0) throw new Error('invalid Herdr terminal creation identity');
  }
  return config;
}

export class Collector {
  constructor(store, config, onCommit = () => {}) { this.store = store; this.config = validateConfig(config); this.onCommit = onCommit; this.streams = new Set(); this.timers = new Set(); this.closed = false; this.epoch = randomUUID(); }
  collect(source) {
    if (source.format === 'task-runtime') return this.collectTasks(source);
    const old = this.store.cursor(source.id);
    const observedAt = Date.now();
    let fd;
    try {
      if (lstatSync(source.path).isSymbolicLink() || realpathSync(source.path) !== source.path) throw new Error('unregistered-realpath');
      fd = openSync(source.path, 'r');
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error('not-regular-file');
      const inode = `${stat.dev}:${stat.ino}`;
      let generation = old?.generation ?? 0, offset = old?.offset ?? 0;
      const events = [];
      const prefixLength = old?.prefixLength ?? Math.min(stat.size, 256);
      const prefix = Buffer.alloc(Math.min(prefixLength, stat.size));
      readSync(fd, prefix, 0, prefix.length, 0);
      const prefixHash = hash(prefix);
      const replaced = old?.inode && old.inode !== inode;
      const truncated = old && (stat.size < offset || old.prefixLength > stat.size || old.prefixHash && old.prefixHash !== prefixHash);
      if (replaced || truncated) {
        generation++; offset = 0;
        events.push(diagnostic(source, replaced ? 'file-replaced-history-gap' : 'file-truncated-history-gap', { generation, offset }, observedAt));
      }
      const chunk = Buffer.alloc(Math.min(MAX_CHUNK, Math.max(0, stat.size - offset)));
      readSync(fd, chunk, 0, chunk.length, offset);
      const lastNewline = chunk.lastIndexOf(10);
      let consumed = 0, skipping = !replaced && !truncated && old?.skipping === true;
      let session = source.session ?? (!replaced && !truncated ? old?.session : null);
      if (lastNewline >= 0) {
        while (consumed <= lastNewline) {
          const end = chunk.indexOf(10, consumed);
          const lineOffset = offset + consumed;
          const line = chunk.subarray(consumed, end);
          consumed = end + 1;
          if (skipping) { skipping = false; continue; }
          const ref = { generation, offset: lineOffset, bytes: line.length + 1 };
          if (line.length > MAX_LINE) { events.push(diagnostic(source, 'oversize-line-skipped', ref, observedAt)); continue; }
          if (!line.toString('utf8').trim()) continue;
          let record;
          try { record = JSON.parse(line.toString('utf8')); } catch { events.push(diagnostic(source, 'malformed-json-line', ref, observedAt)); continue; }
          if (!record || typeof record !== 'object' || Array.isArray(record)) { events.push(diagnostic(source, 'invalid-record-shape', ref, observedAt)); continue; }
          if (!source.session && ['session', 'session_meta'].includes(record.type)) {
            const native = record.id ?? record.payload?.id;
            if (typeof native === 'string' && /^[\w.:-]{1,100}$/u.test(native)) session = native;
          }
          events.push(...normalize(record, { ...source, session }, ref, observedAt));
        }
      }
      if (chunk.length - consumed > MAX_LINE || skipping) {
        events.push(diagnostic(source, 'oversize-partial-line-skipped', { generation, offset: offset + consumed }, observedAt));
        consumed = chunk.length; skipping = true;
      }
      const cursor = { inode, generation, offset: offset + consumed, prefixLength: prefix.length, prefixHash, session, skipping, team: source.team, status: 'available', observedAt, pending: stat.size > offset + consumed };
      if (!old) events.push(diagnostic(source, 'bounded-file-history-only', { generation, offset: 0 }, observedAt));
      if (!session) events.push(diagnostic(source, 'session-identity-unknown', { generation, offset: 0 }, observedAt));
      events.push(diagnostic(source, 'host-approval-events-unsupported', { generation, offset: 0 }, observedAt));
      const seq = this.store.commit(source.id, events, cursor); this.onCommit(seq);
      return { records: events.length, cursor };
    } catch (error) {
      // Database failures must not advance or replace the transactional file cursor.
      if (!['ENOENT', 'EACCES', 'EPERM', 'EIO'].includes(error.code) && !['unregistered-realpath', 'not-regular-file'].includes(error.message)) throw error;
      const code = ['ENOENT', 'EACCES', 'EPERM'].includes(error.code) ? `source-${error.code.toLowerCase()}` : error.message === 'unregistered-realpath' ? 'source-realpath-rejected' : 'source-read-failed';
      const cursor = { ...old, team: source.team, observedAt, status: code };
      const seq = this.store.commit(source.id, [diagnostic(source, code, { generation: old?.generation ?? 0, offset: old?.offset ?? 0 }, observedAt)], cursor); this.onCommit(seq);
      return { records: 0, cursor };
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  collectTasks(source) {
    const old = this.store.cursor(source.id), observedAt = Date.now();
    let db;
    try {
      if (lstatSync(source.path).isSymbolicLink() || realpathSync(source.path) !== source.path) throw new Error('task-source-realpath-rejected');
      db = new DatabaseSync(source.path, { readOnly: true });
      const inode = `${lstatSync(source.path).dev}:${lstatSync(source.path).ino}`;
      const max = db.prepare('SELECT coalesce(max(seq),0) AS n FROM events').get().n;
      const reset = old && (old.inode !== inode || max < old.offset);
      const offset = reset ? 0 : old?.offset ?? 0;
      const rows = db.prepare('SELECT seq,body FROM events WHERE seq>? ORDER BY seq LIMIT 256').all(offset);
      const events = reset ? [diagnostic(source, 'task-source-replaced-history-gap')] : [];
      for (const row of rows) {
        const event = JSON.parse(row.body);
        for (const record of event.public ?? []) if (record.team === source.team && (!source.project || record.project_id === source.project)) events.push(...normalize(record, source, { offset: row.seq, generation: reset ? (old?.generation ?? 0) + 1 : old?.generation ?? 0 }, observedAt));
      }
      const cursor = { team: source.team, inode, offset: rows.at(-1)?.seq ?? offset, generation: reset ? (old?.generation ?? 0) + 1 : old?.generation ?? 0, status: 'available', observedAt, pending: rows.length === 256 };
      this.onCommit(this.store.commit(source.id, events, cursor));
      return { records: events.length, cursor };
    } catch (error) {
      this.onCommit(this.store.commit(source.id, [diagnostic(source, 'task-source-unavailable')], { ...old, team: source.team, status: 'unavailable', observedAt }));
      return { records: 0, error: error.message };
    } finally { db?.close(); }
  }
  scan() { for (const source of this.config.sources) this.collect(source); }
  async start() {
    this.scan();
    this.interval = setInterval(() => { try { this.scan(); } catch { this.onError?.('collector-transaction-failed'); } }, 1000);
    this.interval.unref();
    if (this.config.herdr) await this.startHerdr();
  }
  async startHerdr() {
    const h = this.config.herdr;
    let core;
    try { core = JSON.parse((await exec('hc', ['server', 'status'], { timeout: 5000, maxBuffer: MAX_CHUNK })).stdout).core?.id; } catch { core = null; }
    if (core !== h.core) {
      const s = { id: 'herdr', team: h.team };
      this.store.commit(s.id, [diagnostic(s, 'herdr-core-unavailable-or-mismatch')], { team: h.team, status: 'unavailable', observedAt: Date.now() }); return;
    }
    for (const terminal of h.terminals) if (![...this.streams].some(child => child.address === terminal.address)) await this.subscribe(terminal);
  }
  async subscribe(binding) {
    if (this.closed) return;
    const h = this.config.herdr;
    const source = { id: `herdr:${binding.address}`, team: h.team, terminal: binding.address };
    const gap = code => { this.onCommit(this.store.commit(source.id, [diagnostic(source, code, { generation: this.epoch })], { team: h.team, status: code, observedAt: Date.now() })); };
    const snapshot = async () => {
      try {
        const info = JSON.parse((await exec('hc', ['get', binding.address], { timeout: 5000, maxBuffer: MAX_CHUNK })).stdout);
        if (info.created_ms !== binding.created_ms) { gap('terminal-identity-mismatch'); return false; }
        this.state(source, info); return true;
      } catch { gap('herdr-snapshot-unavailable'); return false; }
    };
    if (!await snapshot()) return;
    gap('herdr-no-history-replay');
    if (this.closed) return;
    const child = spawn('hc', ['events', '--terminal', binding.address], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.address = binding.address;
    this.streams.add(child);
    const reader = createInterface({ input: child.stdout });
    child.stderr.resume();
    reader.on('line', line => {
      if (line.length > MAX_CHUNK) { gap('herdr-oversize-event'); return; }
      let event; try { event = JSON.parse(line); } catch { gap('herdr-malformed-event'); return; }
      this.observeHerdr(event, binding, snapshot);
    });
    child.on('error', () => gap('herdr-subscription-unavailable'));
    child.on('close', () => {
      reader.close(); this.streams.delete(child);
      if (!this.closed) {
        gap('herdr-disconnected-history-gap');
        const timer = setTimeout(() => { this.timers.delete(timer); void this.startHerdr(); }, 3000);
        this.timers.add(timer);
      }
    });
  }
  observeHerdr(event, binding, refresh = () => {}) {
    const source = { id: `herdr:${binding.address}`, team: this.config.herdr.team, terminal: binding.address };
    const visit = (e, depth = 0) => {
      if (!e || depth > 5 || typeof e !== 'object') return;
      if (e.type === 'missed' || e.kind === 'missed' || e.event === 'missed') {
        this.onCommit(this.store.commit(source.id, [diagnostic(source, 'herdr-missed-history-gap', { generation: this.epoch, offset: e.seq ?? event.seq ?? 0 })]));
        void refresh();
      }
      if (e.address === binding.address) {
        if (e.created_ms === binding.created_ms) this.state(source, e);
        else if (e.created_ms === undefined) void refresh();
        else this.onCommit(this.store.commit(source.id, [diagnostic(source, 'terminal-identity-mismatch', { generation: this.epoch, offset: e.seq ?? 0 })]));
      }
      if (Array.isArray(e.terminals)) for (const terminal of e.terminals.slice(0, 32)) visit(terminal, depth + 1);
      for (const key of ['data', 'result', 'event', 'params', 'terminal']) visit(e[key], depth + 1);
    };
    visit(event);
  }
  state(source, info) {
    const observedAt = Date.now();
    const status = info.state === 'finished' ? 'finished' : ['idle', 'working', 'done', 'blocked', 'error'].includes(info.status?.state) ? info.status.state : 'unknown';
    const at = info.status?.status_ms ?? info.status_ms ?? observedAt;
    const identity = `${this.config.herdr.core}:${info.address}:${info.created_ms}`;
    const bindings = this.config.sources.filter(item => item.identity === identity && at >= (item.roleFrom ?? 0) && at <= (item.roleTo ?? Infinity));
    const binding = bindings.length === 1 ? bindings[0] : null;
    const key = [identity, info.state, info.status, info.turn, info.status_ms];
    const event = { id: hash(key), source: source.id, team: source.team, session: binding?.session ?? null, terminal: info.address, identity, role: binding?.role ?? null, at, observedAt, kind: 'state', link: null, data: { status, turn: info.turn ?? info.status?.turn ?? null }, evidence: { source: source.id, core: this.config.herdr.core, address: info.address, created_ms: info.created_ms, bindingSource: binding?.id ?? null } };
    this.onCommit(this.store.commit(source.id, [event], { team: source.team, status: 'available', observedAt }));
  }
  close() { this.closed = true; clearInterval(this.interval); for (const t of this.timers) clearTimeout(t); for (const child of this.streams) child.kill(); this.streams.clear(); }
}
