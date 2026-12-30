import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { requireThat, sameIdentity, validFixedRoster, digest } from './store.mjs';

const name = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(s);
const text = (s, max = 4000) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
const integer = (n, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n > 0 && n <= max;
const fields = ['tokens', 'seconds', 'tools', 'cost_minor'];
const key = (p, topic) => `${p.project_id}:${topic}`;
const counts = () => ({ tokens: 0, seconds: 0, tools: 0, cost_minor: 0 });

export function validateBudget(value) {
  const { tokens, seconds, tools, cost_minor, max_parallel = 2, sources } = value ?? {};
  requireThat(value && Object.keys(value).every(k => [...fields, 'max_parallel', 'sources'].includes(k))
    && integer(max_parallel, 5) && sources && typeof sources === 'object' && !Array.isArray(sources)
    && Object.keys(sources).length <= 100 && JSON.stringify(sources).length <= 500000
    && (fields.every(k => value[k] === 0) && !Object.keys(sources).length
      || integer(tokens, 100000000) && integer(seconds, 86400) && integer(tools, 1000) && integer(cost_minor, 10000000)
        && Object.keys(sources).length), 'research_budget');
  for (const [id, source] of Object.entries(sources)) {
    requireThat(name(id) && source && Object.keys(source).length === 1, 'research_budget');
    if (text(source.text, 200000)) continue;
    requireThat(text(source.url, 2048) && URL.canParse(source.url), 'research_budget');
    const url = new URL(source.url);
    requireThat(url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash, 'research_budget');
  }
  return { tokens, seconds, tools, cost_minor, max_parallel, sources };
}

function publicTopic(row) {
  const { topic, state, revision, run_id, question, usage, reason, report, review, sources, task_id, expires_at, version, hashes } = row;
  return { topic, state, revision, task_id, question, sources, run_id, usage, reason, report, review, expires_at, version, hashes };
}

export function researchStatus(store, p, topic) {
  if (topic !== undefined) {
    const row = store.get('research', key(p, topic));
    requireThat(name(topic) && row?.project_id === p.project_id, 'research_scope');
    return publicTopic(row);
  }
  const b = store.get('research-budget', p.project_id);
  if (!b) return { enabled: false };
  const { max_parallel, active, spent, reserved, observed_usd, unknown_cost, revision } = b;
  const remaining = Object.fromEntries(fields.map(k => [k, Math.max(0, b[k] - spent[k] - reserved[k])]));
  return { enabled: !!b.tokens, revision, max_parallel, active, remaining, spent, reserved, observed_usd, unknown_cost,
    sources: b.sources, topics: store.db.prepare(`SELECT json_extract(body,'$.topic') AS topic,
      json_extract(body,'$.state') AS state, json_extract(body,'$.revision') AS revision FROM records
      WHERE kind='research' AND json_extract(body,'$.project_id')=? ORDER BY rowid DESC LIMIT 40`).all(p.project_id) };
}

export function readResearch(store, p, actor, i) {
  requireThat(validFixedRoster(p) && i.research === true && (!i.project_id || i.project_id === p.project_id)
    && !p.member_holds?.some(h => sameIdentity(h.member, actor)), 'research_scope');
  const parent = sameIdentity(p.parent, actor);
  if (i.keyword !== undefined) {
    requireThat(text(i.keyword, 160) && !i.topic, 'research_scope');
    return store.db.prepare(`SELECT json_extract(body,'$.topic') AS topic,json_extract(body,'$.question') AS question,
      json_extract(body,'$.run_id') AS run_id, json_extract(body,'$.report.conclusion') AS conclusion FROM records
      WHERE kind='research' AND json_extract(body,'$.project_id')=? AND json_extract(body,'$.state')='accepted'
      AND instr(lower(json_extract(body,'$.topic')||' '||json_extract(body,'$.question')||' '||json_extract(body,'$.report')),lower(?))>0
      ORDER BY rowid DESC LIMIT 10`).all(p.project_id, i.keyword);
  }
  if (i.topic === undefined) { requireThat(parent, 'research_scope'); return researchStatus(store, p); }
  const row = store.get('research', key(p, i.topic));
  requireThat(name(i.topic) && row?.project_id === p.project_id, 'research_scope');
  if (parent) return publicTopic(row);
  if (row.state === 'accepted') return { topic: row.topic, run_id: row.run_id, question: row.question, report: row.report };
  requireThat(sameIdentity(row.requester, actor), 'research_scope');
  return { topic: row.topic, state: row.state, revision: row.revision };
}

export function validateReport(report, sources) {
  const words = ['conclusion', 'comparison', 'risks', 'open_items', 'recommendation'];
  requireThat(report && words.every(k => text(report[k])) && Object.keys(report).length === words.length + 1
    && Array.isArray(report.evidence) && report.evidence.length && new Set(report.evidence).size === report.evidence.length
    && report.evidence.every(id => sources.includes(id)), 'research_report');
}

// Only the verified controller handles grants. Start and settlement are private to the one-shot worker runner.
export function updateResearch(store, command, i, p, actor) {
  const parent = sameIdentity(actor, p.parent), id = p.project_id;
  requireThat(validFixedRoster(p) && !p.enabled && !p.file_access && (parent || command === 'research-request'), 'research_scope');
  store.approvalBinding(p, actor, i);
  requireThat(!p.paused || command === 'research-settle', 'paused');
  let b = store.get('research-budget', id);
  if (command === 'research-budget') {
    requireThat(i.source === 'herdr:user-budget' && i.expected_revision === p.revision, 'research_scope');
    requireThat(!b?.active, 'research_busy');
    requireThat(i.budget_revision === (b?.revision ?? 0), 'research_revision');
    const { sources, ...grant } = validateBudget(i.budget);
    store.put('research-material', id, sources);
    b = { ...grant, sources: Object.keys(sources), project_id: id, revision: (b?.revision ?? 0) + 1, active: 0, reserved: counts(),
      spent: b?.spent ?? counts(), observed_usd: b?.observed_usd ?? 0, unknown_cost: b?.unknown_cost ?? 0 };
    store.put('research-budget', id, b);
    store.event(command, i, null, p);
    return researchStatus(store, p);
  }
  requireThat(name(i.topic), 'research_scope');
  const k = key(p, i.topic);
  let row = store.get('research', k);
  if (command === 'research-request') {
    requireThat(!row && text(i.question) && i.expected_revision === 0, 'research_request');
    if (!parent || i.task_id !== undefined) {
      const task = store.get('task', i.task_id ?? ''), run = task?.runs.at(-1);
      requireThat(task?.project_id === id && !['cancelled','done'].includes(task.state) && (parent ||
        ['designer','developer'].includes(actor.role) && task.owner === actor.address && run?.state === 'running'
        && run.run_id === i.run_id && run.control_epoch === p.control_epoch && sameIdentity(run.member, actor)), 'research_scope');
    }
    row = { project_id: id, topic: i.topic, task_id: i.task_id, question: i.question, requester: actor,
      state: 'requested', revision: 0, requested_at: Date.now() };
  } else {
    requireThat(row?.project_id === id && row.revision === i.expected_revision, 'research_revision');
    if (command === 'research-start') {
      requireThat(row.state === 'requested' && b?.tokens && b.active < b.max_parallel && !b.unknown_cost, 'research_busy');
      requireThat(i.budget_revision === b.revision, 'research_revision');
      if (row.task_id) requireThat(!['cancelled', 'done'].includes(store.get('task', row.task_id)?.state), 'research_scope');
      requireThat(Array.isArray(i.sources) && i.sources.length && i.sources.length <= 20 && new Set(i.sources).size === i.sources.length
        && i.sources.every(s => name(s) && b.sources.includes(s)), 'research_scope');
      const limit = { tokens: i.tokens, seconds: i.seconds, tools: i.sources.length, cost_minor: i.cost_minor };
      requireThat(integer(limit.tokens, 1000000) && integer(limit.seconds, 480) && integer(limit.cost_minor)
        && fields.every(n => limit[n] <= b[n] - b.reserved[n] - b.spent[n]), 'research_budget');
      for (const n of fields) b.reserved[n] += limit[n];
      b.active++;
      const started_at = Date.now();
      Object.assign(row, { state: 'running', run_id: randomUUID(), started_at, expires_at: started_at + 1000 * limit.seconds,
        control_epoch: p.control_epoch, controller: actor, budget_revision: b.revision, sources: i.sources, limit });
    } else if (command === 'research-settle') {
      requireThat(row.state === 'running' && row.run_id === i.run_id && b?.revision === row.budget_revision
        && sameIdentity(row.controller, actor) && i.exited === true, 'research_binding');
      const usage = i.usage;
      const unknown = usage.usd === null || usage.tokens === null;
      requireThat(fields.every(n => Number.isSafeInteger(usage[n]) && usage[n] >= 0 || unknown && usage[n] === null && ['tokens','cost_minor'].includes(n))
        && (usage.usd === null ? usage.cost_minor === null : Number.isFinite(usage.usd) && usage.usd >= 0 && usage.cost_minor === Math.ceil(100 * usage.usd)), 'research_usage');
      const reason = unknown ? i.reason ?? 'usage_unknown' : p.paused || p.control_epoch !== row.control_epoch ? 'control_changed'
        : fields.some(n => usage[n] > row.limit[n]) ? 'budget_exceeded' : i.reason;
      if (!reason) {
        validateReport(i.report, row.sources);
        requireThat(integer(i.report_tokens, 2000) && usage.tokens > 0 && usage.tools === row.limit.tools
          && row.sources.every(s => /^[a-f0-9]{64}$/.test(i.hashes?.[s])), 'research_report');
        row.report = i.report;
        row.report_tokens = i.report_tokens;
        row.hashes = i.hashes;
        row.version = digest([row.run_id, row.report, row.hashes]);
      }
      for (const n of fields) if (usage[n] !== null) { b.reserved[n] -= row.limit[n]; b.spent[n] += usage[n]; }
      if (unknown) b.unknown_cost++; else b.active--;
      if (usage.usd !== null) b.observed_usd += usage.usd;
      Object.assign(row, { state: unknown ? 'unknown' : reason ? 'failed' : 'submitted', reason, usage, finished_at: Date.now() });
    } else {
      requireThat(command === 'research-review' && row.state === 'submitted' && row.run_id === i.run_id
        && ['accept', 'reject'].includes(i.result) && text(i.evidence, 1500), 'research_review');
      if (i.result === 'accept') {
        const dir = join(dirname(store.path), 'research', row.run_id);
        for (const source of row.report.evidence) {
          const bytes = readFileSync(join(dir, `source-${source}.txt`));
          requireThat(createHash('sha256').update(bytes).digest('hex') === row.hashes[source], 'research_evidence');
        }
      }
      row.state = i.result === 'accept' ? 'accepted' : 'rejected';
      row.review = { reviewer: actor.address, result: i.result, evidence: i.evidence, version: row.version, at: Date.now() };
    }
    if (command !== 'research-review') store.put('research-budget', id, b);
  }
  row.revision++;
  store.put('research', k, row);
  store.event(command, { ...i, source: `research:${row.topic}:${row.run_id ?? 'request'}` }, null, p);
  return publicTopic(row);
}
