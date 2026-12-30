import { DatabaseSync } from 'node:sqlite';
import { hash } from './normalize.mjs';

export class Store {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, source TEXT NOT NULL, team TEXT, session TEXT, role TEXT, at INTEGER NOT NULL, kind TEXT NOT NULL, link TEXT, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS scope ON events(team,at);
      CREATE INDEX IF NOT EXISTS links ON events(link);
      CREATE TABLE IF NOT EXISTS cursors(source TEXT PRIMARY KEY, body TEXT NOT NULL);`);
    this.insert = this.db.prepare('INSERT OR IGNORE INTO events(id,source,team,session,role,at,kind,link,body) VALUES(?,?,?,?,?,?,?,?,?)');
  }
  close() { this.db.close(); }
  cursor(source) { const row = this.db.prepare('SELECT body FROM cursors WHERE source=?').get(source); return row ? JSON.parse(row.body) : null; }
  commit(source, events, cursor) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = cursor ? this.cursor(source) : null;
      if (cursor?.status && previous?.status && cursor.status !== previous.status) {
        const at = cursor.observedAt;
        events = [...events, { id: hash([source, previous.status, cursor.status, at]), source, team: cursor.team, session: null, role: null, at, observedAt: at, kind: 'source-state', link: null, data: { status: cursor.status }, evidence: { source } }];
      }
      for (const e of events) this.insert.run(e.id, e.source, e.team ?? null, e.session ?? null, e.role ?? null, e.at, e.kind, e.link ?? null, JSON.stringify(e));
      if (cursor) this.db.prepare('INSERT INTO cursors VALUES(?,?) ON CONFLICT(source) DO UPDATE SET body=excluded.body').run(source, JSON.stringify(cursor));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return this.sequence();
  }
  sequence() { return this.db.prepare('SELECT coalesce(max(seq),0) AS n FROM events').get().n; }
  changes(after) { return this.db.prepare('SELECT seq FROM events WHERE seq>? ORDER BY seq LIMIT 256').all(after).map(x => x.seq); }
  evidence(id) {
    const found = this.db.prepare('SELECT body,link FROM events WHERE id=?').get(id);
    if (!found) return null;
    return (found.link ? this.db.prepare('SELECT body FROM events WHERE link=? ORDER BY seq LIMIT 100').all(found.link) : [found]).map(x => JSON.parse(x.body));
  }
  snapshot(selection = {}) {
    const conditions = [], args = [];
    for (const key of ['team', 'session', 'role']) if (selection[key]) { conditions.push(`${key}=?`); args.push(selection[key]); }
    if (selection.from) { conditions.push('at>=?'); args.push(Number(selection.from)); }
    if (selection.to) { conditions.push('at<=?'); args.push(Number(selection.to)); }
    const selected = this.db.prepare(`SELECT seq,body FROM events ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY at DESC,seq DESC LIMIT 10001`).all(...args);
    const truncated = selected.length > 10000;
    const events = selected.slice(0, 10000).map(x => ({ ...JSON.parse(x.body), seq: x.seq }));
    const matrix = new Map();
    const communications = events.filter(e => e.kind === 'send').map(e => {
      const result = this.db.prepare("SELECT body FROM events WHERE link=? AND kind='result' ORDER BY seq DESC LIMIT 1").get(e.link);
      const outcome = result ? JSON.parse(result.body) : null;
      const data = { ...e, accepted: outcome?.data.accepted ?? null, started: outcome?.data.started ?? null, resultId: outcome?.id ?? null };
      const key = JSON.stringify([e.terminal ?? null, e.data.target]);
      const cell = matrix.get(key) ?? { sender: e.terminal ?? null, target: e.data.target, attempts: 0, accepted: 0, started: 0, unknown: 0, evidenceIds: [] };
      cell.attempts++;
      if (data.accepted === true) cell.accepted++;
      if (data.started === true) cell.started++;
      if (data.accepted === null) cell.unknown++;
      if (cell.evidenceIds.length < 200) cell.evidenceIds.push(e.id);
      matrix.set(key, cell);
      return data;
    });
    const questions = events.filter(e => e.kind === 'question').map(e => {
      const result = this.db.prepare("SELECT body FROM events WHERE link=? AND kind='answer' ORDER BY seq DESC LIMIT 1").get(e.link);
      const answer = result ? JSON.parse(result.body).data : null;
      const status = answer?.status === 'unknown' && e.data.fieldKeys?.length && e.data.fieldKeys.every(key => answer.fieldKeys?.includes(key)) ? 'answered' : answer?.status ?? 'unknown';
      return { ...e, status };
    });
    const usage = [];
    // Compute cumulative deltas before time filtering, including the preceding baseline.
    const readings = this.db.prepare("SELECT body FROM events WHERE kind='usage' ORDER BY at,seq LIMIT 100001").all();
    const meters = new Map();
    for (const row of readings.slice(0, 100000)) {
      const e = JSON.parse(row.body), d = e.data;
      const key = JSON.stringify([e.source, e.session, d.stream]);
      const previous = meters.get(key);
      let delta = d.total;
      let reset = false;
      if (d.mode === 'cumulative') {
        reset = previous !== undefined && d.total < previous;
        delta = previous === undefined || reset ? d.total : d.total - previous;
        meters.set(key, d.total);
      }
      if (selection.team && e.team !== selection.team || selection.session && e.session !== selection.session || selection.role && e.role !== selection.role || selection.from && e.at < Number(selection.from) || selection.to && e.at > Number(selection.to)) continue;
      usage.push({ ...e, data: { ...d, delta, reset } });
    }
    const usageGroups = new Map();
    for (const e of usage) {
      const key = JSON.stringify([e.source, e.session, e.role, e.data.stream]);
      const group = usageGroups.get(key) ?? { source: e.source, session: e.session, role: e.role, task: null, stream: e.data.stream, tokens: 0, cost: null, costLabel: 'unavailable', evidenceIds: [] };
      group.tokens += e.data.delta;
      if (e.data.cost !== null && e.data.cost !== undefined) { group.cost = (group.cost ?? 0) + e.data.cost; group.costLabel = 'OMP 日志记录费用（USD，非账单）'; }
      if (group.evidenceIds.length < 200) group.evidenceIds.push(e.id);
      usageGroups.set(key, group);
    }
    const members = new Map();
    for (const e of events) {
      if (!e.terminal || !['state', 'action'].includes(e.kind)) continue;
      const key = e.identity ?? `${e.source}:${e.session ?? 'unknown'}:${e.terminal}`;
      const member = members.get(key) ?? { identity: key, terminal: e.terminal, session: e.session, role: e.role, fields: {} };
      const field = e.kind === 'state' ? 'status' : 'action';
      if (!member.fields[field]) member.fields[field] = { value: e.kind === 'state' ? e.data.status : e.data.tool, at: e.at, source: e.source, evidenceId: e.id };
      if (e.kind === 'action' && !member.fields.result) {
        const result = this.db.prepare("SELECT body FROM events WHERE link=? AND kind='result' ORDER BY seq DESC LIMIT 1").get(e.link);
        if (result) { const r = JSON.parse(result.body); member.fields.result = { value: '结果已记录（不代表任务完成）', at: r.at, source: r.source, evidenceId: r.id }; }
      }
      members.set(key, member);
    }
    const taskStates = new Map();
    for (const e of events.toReversed().filter(event => event.kind === 'task')) {
      const key = e.identity ?? `${e.source}:${e.session ?? 'unknown'}:${e.terminal}`;
      const member = members.get(key);
      const result = this.db.prepare("SELECT body FROM events WHERE link=? AND kind='result' ORDER BY seq DESC LIMIT 1").get(e.link);
      if (!member || !result || JSON.parse(result.body).data.toolSucceeded !== true) continue;
      let state = taskStates.get(key) ?? { known: false, items: new Set(), done: new Set() };
      if (e.data.operation === 'init') state = { known: true, items: new Set(e.data.keys), done: new Set() };
      if (e.data.operation === 'drop') state = { known: true, items: new Set(), done: new Set() };
      if (e.data.operation === 'append') for (const id of e.data.keys) state.items.add(id);
      if (e.data.operation === 'done') for (const id of e.data.keys) if (state.items.has(id)) state.done.add(id);
      if (e.data.operation === 'rm') for (const id of e.data.keys) { state.items.delete(id); state.done.delete(id); }
      taskStates.set(key, state);
      member.fields.task = { value: state.known ? `任务登记 ${state.items.size} 项，已标记完成 ${state.done.size}（标题已脱敏）` : '任务变更已记录，初始清单缺失', at: e.at, source: e.source, evidenceId: e.id };
    }
    const persistentTasks = new Map();
    const trustedObservations = new Map();
    for (const e of events.filter(e => e.kind === 'persistent-task')) {
      const taskKey = JSON.stringify([e.data.project_id, e.data.task_id]);
      const prior = persistentTasks.get(taskKey), observed_generation = e.evidence?.generation ?? null;
      if (e.data.projection_version === 1 && e.data.execution_gap === false && observed_generation != null && e.data.project_id && e.data.task_id && e.data.owner && e.data.revision != null && e.evidence.source === e.source) {
        const observationKey = JSON.stringify([e.source, e.data.project_id, e.data.task_id]);
        const last = trustedObservations.get(observationKey);
        if (!last || observed_generation > last.generation || (observed_generation === last.generation && e.data.revision > last.revision)) {
          trustedObservations.set(observationKey, { source: e.source, generation: observed_generation, revision: e.data.revision, at: e.at, evidenceId: e.id });
        }
      }
      if (prior) {
        const sameSource = prior.source === e.source;
        if (sameSource && prior.observed_generation !== observed_generation) {
          if ((prior.observed_generation ?? -1) > (observed_generation ?? -1)) continue;
        } else if (prior.revision >= e.data.revision) continue;
      }
      persistentTasks.set(taskKey, { ...e.data, source: e.source, observed_generation, at: e.at, evidenceId: e.id });
      const key = e.identity ?? `${e.source}:${e.session ?? 'unknown'}:${e.terminal}`;
      const member = members.get(key) ?? { identity: key, terminal: e.terminal, session: e.session, role: e.role, fields: {} };
      member.tasks ??= []; member.tasks.push(e.data.task_id);
      member.fields.persistentTask ??= { value: `${e.data.task_id} · ${e.data.state} · r${e.data.revision}`, source: e.source, at: e.at, evidenceId: e.id };
      member.fields.nextAction ??= { value: `${e.data.next} → ${e.data.next_owner ?? '未知'}${e.data.paused ? ' · 已暂停' : ''}`, source: e.source, at: e.at, evidenceId: e.id };
      members.set(key, member);
    }
    for (const member of members.values()) if (member.fields.status?.value === 'blocked') member.fields.waiting = { ...member.fields.status, value: '下一步未知；等待人工（宿主 blocked）' };
    const sources = this.db.prepare('SELECT source,body FROM cursors').all().map(x => { const c = JSON.parse(x.body); return { source: x.source, team: c.team, status: c.status, observedAt: c.observedAt, generation: c.generation, offset: c.offset, pending: c.pending ?? false }; });
    const summary = { executing: 0, members: 0, waiting: 0, unknown: 0, held: 0, reservations: 0, incomplete: truncated || !persistentTasks.size };
    summary.coordination = 0;
    const activeMembers = new Set();
    for (const task of persistentTasks.values()) {
      const source = sources.find(s => s.source === task.source);
      task.source_status = source?.status ?? 'unknown';
      task.source_generation = source?.generation ?? null;
      const confirmed = source?.status === 'available' && !source.pending && !truncated && task.projection_version === 1
        && !task.execution_gap && task.observed_generation != null && task.observed_generation === source.generation;
      if (!confirmed) { task.execution = 'unknown'; task.capacity_held = null; summary.incomplete = true; }
      task.last_trusted_observation = source && !truncated ? trustedObservations.get(JSON.stringify([task.source, task.project_id, task.task_id])) ?? null : null;
      if (task.reservation_active) summary.reservations++;
      if (task.reservation_active == null) summary.incomplete = true;
      if (confirmed && task.state === 'waiting') summary.waiting++;
      if (confirmed && task.state === 'needs_coordination') summary.coordination++;
      if (!task.execution || task.execution === 'unknown') summary.unknown++;
      for (const run of task.execution_runs ?? []) {
        if (confirmed && run.capacity_held) summary.held++;
        if (confirmed && run.state === 'executing') { summary.executing++; activeMembers.add(run.member); }
        if (run.state === 'unknown' && task.execution !== 'unknown') summary.unknown++;
      }
    }
    summary.members = activeMembers.size;
    const inventory = this.db.prepare('SELECT DISTINCT team,session,role FROM events LIMIT 500').all();
    return {
      sequence: this.sequence(), selection, inventory, sources, truncated,
      executionSummary: summary,
      tasks: [...persistentTasks.values()], taskCoverage: persistentTasks.size ? 'recorded' : 'unknown',
      coverage: [
        ...this.db.prepare("SELECT body FROM events WHERE kind='coverage' AND (? IS NULL OR team=?) ORDER BY seq DESC LIMIT 100").all(selection.team ?? null, selection.team ?? null).map(row => JSON.parse(row.body)),
        ...(truncated ? [{ kind: 'coverage', data: { code: 'query-limit', detail: '仅覆盖最近 10000 条事件，请缩小时间范围' } }] : []),
        ...(readings.length > 100000 ? [{ kind: 'coverage', data: { code: 'usage-query-limit', detail: '用量基线超过 100000 条，统计不完整' } }] : []),
      ],
      questionCounts: { requests: questions.filter(e => !e.data.approval).length, items: questions.some(e => !e.data.approval && e.data.count === null) ? null : questions.filter(e => !e.data.approval).reduce((n, e) => n + e.data.count, 0), approvals: questions.filter(e => e.data.approval).length, answered: questions.filter(e => e.status === 'answered').length, cancelled: questions.filter(e => e.status === 'cancelled').length, unknown: questions.filter(e => e.status === 'unknown').length },
      members: [...members.values()], matrix: [...matrix.values()], communications: communications.slice(0, 200), questions: questions.slice(0, 200),
      usage: [...usageGroups.values()], timeline: events.filter(e => !['usage', 'result', 'answer'].includes(e.kind)).slice(0, 200),
      limits: { events: 10000, details: 200, evidence: 100, inventory: 500 },
    };
  }
}
