import { DatabaseSync } from 'node:sqlite';
import { checkBoard, updateBoard } from './board.mjs';
import { updateDiscussion } from './discussion.mjs';
import { guardDelegation, updateSwarm } from './swarm.mjs';
import { mkdirSync, chmodSync, readdirSync, linkSync, rmSync, writeFileSync, accessSync, constants, statSync, realpathSync } from 'node:fs';
import { dirname, basename, join, resolve, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { inputJournalPath, readInputJournal, inputSnapshot, validateInputSnapshot, signalInputApproval } from './input-journal.mjs';
import { fileURLToPath } from 'node:url';
import { makeContract, completeContract, contractEnvelope, contractHash, verifiedBytes, verifyArtifact, artifactReference, verifyReviewFiles } from './contracts.mjs';
import { briefLine, normalizeBrief, displayBrief, choose, briefDigest } from './question-brief.mjs';
import { freezeMaterials, verifyQuestionMaterials } from './question-materials.mjs';
import { bindFileAccess, fileRead, fileWrite, readFileCreation, confirmedFileArtifact, cc03Task, verifyIndex } from './first-chain-files.mjs';
import { RpcReceiptHost } from './rpc-receipts.mjs';
import { updateResearch } from './research.mjs';

// Only the local Lead launcher owns this roster. Other hosts and offline teams keep their own contracts.
export const fixedSeatTools = {
  pm: ['read', 'glob', 'grep'],
  developer: ['read', 'glob', 'grep', 'edit', 'write', 'task_shell'],
  designer: ['task_design'],
  tester: ['read', 'glob', 'grep', 'task_check'],
};
const fixedTeam = p => p.source === 'herdr:verified-omp-team';
export function fixedSeats(lines = 1, designer = false) {
  requireThat(typeof designer === 'boolean', 'fixed_team');
  requireThat(Number.isInteger(lines) && lines >= 1 && lines <= 5, 'fixed_team', 'Expected one to five fixed lines');
  const seats = [{ role: 'pm' }];
  for (let line = 1; line <= lines; line++) {
    for (const role of ['developer', 'tester']) seats.push(lines === 1 ? { role } : { role, line });
  }
  if (designer) seats.push({ role: 'designer' });
  return seats;
}
export const seatKey = ({ role, line }) => line === undefined ? role : `${role}:${line}`;
export function validFixedRoster(p) {
  const seats = fixedSeats(p.lines, p.designer);
  return fixedTeam(p) && p.mode === 'live' && p.members.length === seats.length
    && seats.every(s => p.members.some(m => m.role === s.role && m.line === s.line))
    && new Set(p.members.map(m => m.session_id)).size === seats.length
    && new Set(p.members.map(m => m.address)).size === seats.length
    && p.members.every(m => m.machine === 'local' && m.harness === 'omp' && m.core_id === p.parent.core_id)
    && p.members.some(m => m.role === 'pm' && sameIdentity(m, p.parent));
}
const workOwner = (actor, task) => actor.role === (task.design ? 'designer' : 'developer') && actor.address === task.owner;
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function qualifiedRpc(project, binding) {
  const cap = project.capabilities?.omp, tool = binding?.restricted_tools?.[0];
  return binding?.managed_tool === true && binding.member?.harness === 'omp' && ['read', 'write'].includes(tool)
    && binding.restricted_tools.length === 1 && cap?.verified_tools?.length === 1 && cap.verified_tools[0] === tool
    && cap.adapter_hash === binding.tool_gate_hash && ['excluded_tools', `tool:${tool}`, 'natural_end', 'user_stop',
      'background_stop', 'instruction_stream', 'before_tool', 'session_identity'].every(key => cap.facts?.[key]?.status === 'confirmed');
}
export function requireThat(ok, code, detail = '') {
  if (!ok) throw Object.assign(new Error(`${code}: ${detail}`), { code });
}
export const sameIdentity = (a, b) => !!a && !!b && ['core_id', 'machine', 'address', 'created_ms', 'harness', 'session_id'].every(k => a[k] === b[k]);
const text = value => typeof value === 'string' && value.trim().length > 0;
const confirmedUnsent = (id, receipt) => receipt?.delivery_id === id && receipt.outcome === 'not_sent'
  && text(receipt.source) && receipt.turn == null && (receipt.started === undefined || receipt.started === false)
  && Object.keys(receipt).every(k => ['delivery_id', 'outcome', 'source', 'turn', 'started', 'reason', 'observation'].includes(k));
export const coreContinuationHold = 'Core text delivery has no verified input attribution';
export const continuationTicketHeader = 'herdr-native-continuation-1';
const terminal = t => ['done', 'cancelled'].includes(t.state);
const unresolvedQuestion = q => !['answered', 'superseded'].includes(q.state);
function questionDigest({ brief, publication, file_review, constraint_version }) {
  return briefDigest({ brief, publication, file_review: file_review && { path: file_review.path, sha256: file_review.sha256 }, constraint_version });
}
function resumeQuestionCurrent(task, q) {
  const rule = q.brief?.resume, [dep] = task.dependencies;
  return rule && task.questions.at(-1) === q && task.dependencies.length === 1 && dep.wait_run_id === q.run_id
    && rule.dependency_id === dep.id && rule.version === dep.version
    && task.questions.every((item, i, chain) => item.run_id === q.run_id && item.brief?.choices
      && item.supersedes === chain[i - 1]?.question_id && (item === q || item.state === 'superseded' && item.superseded_by === chain[i + 1].question_id));
}
function permitsResume(task) {
  const q = task.questions.at(-1);
  return resumeQuestionCurrent(task, q) && q.state === 'answered' && q.choice_applicable === true
    && q.brief.resume.allow_choices.includes(q.choice_id) && !!q.answer_event_id;
}
export function sameSessionLineage(old, current, project) {
  if (sameIdentity(old, current)) return true;
  if (!old || !current) return false;
  const history = project.previous_bindings ?? [];
  let member = current;
  for (let index = history.length - 1; index >= 0; index--) {
    const snapshot = history[index];
    if (snapshot.members?.some(previous => sameIdentity(previous, member))) continue;
    if (snapshot.kind === 'control-transfer') return false;
    const replacement = snapshot.replacements?.find(link => link.to === member.address);
    const previous = replacement && snapshot.members?.find(candidate => candidate.address === replacement.from);
    if (!previous || ['session_id', 'role', 'core_id', 'harness', 'machine'].some(key => previous[key] !== member[key])) return false;
    if (sameIdentity(old, previous)) return true;
    member = previous;
  }
  return false;
}

function sourceAvailable(source, repo) {
  if (!source) return false;
  let directory = repo;
  for (const part of source.split(';')) {
    const reference = part.trim();
    if (!reference) return false;
    const locator = reference.split('#')[0].replace(/:\d+(?:-\d+)?$/, '');
    if (/^[a-z][a-z0-9+.-]*:/i.test(locator) && !reference.startsWith('file:')) continue;
    const explicit = isAbsolute(locator) || /^\.{1,2}\//.test(locator) || reference.startsWith('file:');
    if (!explicit && !/^(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.[a-z0-9]+$/i.test(locator)) continue;
    try {
      const path = reference.startsWith('file:') ? fileURLToPath(locator) : locator;
      const absolute = resolve(locator.includes('/') || explicit ? repo : directory, path);
      directory = dirname(absolute);
      if (!statSync(absolute).isFile()) return false;
      accessSync(absolute, constants.R_OK);
    } catch {
      return false;
    }
  }
  return true;
}

export function requireAuthority(task, project) {
  const missing = [!sourceAvailable(task.source, project.repo) && `goal source: ${task.source || '(empty)'}`,
    ...task.constraints.filter(c => c.active && !sourceAvailable(c.source, project.repo)).map(c => `${c.id}: ${c.source || '(empty)'}`)].filter(Boolean);
  requireThat(missing.length === 0, 'context_gap', missing.join(', '));
}

export class TaskStore {
  // 控制入口在独立预审和排他区间内使用；不建库、切模式、改权限或迁移。
  static openExisting(path) {
    const store = Object.create(TaskStore.prototype);
    store.path = realpathSync(path);
    requireThat(statSync(store.path).isFile(), 'snapshot_unavailable');
    store.db = new DatabaseSync(store.path, { timeout: 3000 });
    try {
      store.schema_version = store.db.prepare('PRAGMA user_version').get().user_version;
      requireThat(store.schema_version === 2, 'unsupported_schema');
      return store;
    } catch (error) { store.db.close(); throw error; }
  }
  constructor(path, { fileProvider = null } = {}) {
    // 受保护来源只由宿主程序注入；请求、环境和CLI不注册提供方。
    this.fileProvider = fileProvider;
    this.path = resolve(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // 两个 CLI 同时开库时，首次读取 schema 也可能遇到短锁。
    this.db = new DatabaseSync(path, { timeout: 3000 });
    this.schema_version = this.db.prepare('PRAGMA user_version').get().user_version;
    if (![0, 1, 2].includes(this.schema_version)) { this.db.close(); requireThat(false, 'schema_unsupported', 'Unknown schema; preserve the database and use a compatible reader'); }
    if (this.schema_version === 0 && this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1`).get()) {
      this.db.close(); requireThat(false, 'schema_unsupported', 'Unversioned existing database is not a new runtime');
    }
    if ([1, 2].includes(this.schema_version)) {
      try {
        const tableExists = this.db.prepare("SELECT 1 FROM pragma_table_list WHERE schema='main' AND type='table' AND name=? COLLATE NOCASE");
        const columnExists = this.db.prepare("SELECT 1 FROM pragma_table_xinfo(?, 'main') WHERE name=? COLLATE NOCASE");
        for (const [table, columns] of [['records', ['kind', 'id', 'body']], ['operations', ['id', 'fingerprint', 'result']], ['events', ['seq', 'id', 'body']]]) {
          requireThat(tableExists.get(table) && columns.every(column => columnExists.get(table, column)),
            'schema_unsupported', `Incompatible ${table} structure; preserve the database and use a compatible reader`);
        }
      } catch (error) { this.db.close(); throw error; }
    }
    if (this.schema_version === 1 && this.db.prepare(`SELECT 1 FROM records WHERE kind IN ('issue','issue-entry','issue-source') LIMIT 1`).get()) {
      this.db.close(); requireThat(false, 'schema_downgraded', 'Issue records exist under an obsolete writer version; preserve and reconcile');
    }
    chmodSync(dirname(path), 0o700); chmodSync(path, 0o600);
    this.db.exec('PRAGMA journal_mode=WAL');
    if (this.schema_version === 0) {
      this.db.exec(`CREATE TABLE records(kind TEXT,id TEXT,body TEXT NOT NULL,PRIMARY KEY(kind,id));
        CREATE TABLE operations(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL);
        CREATE TABLE events(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,body TEXT NOT NULL);
        PRAGMA user_version=2;`);
      this.schema_version = 2;
    }
    if (this.schema_version === 2) this.db.exec(`CREATE INDEX IF NOT EXISTS issue_project ON records(kind,json_extract(body,'$.project_id'),json_extract(body,'$.issue_id')) WHERE kind IN ('issue','issue-entry','issue-source');`);
  }
  close() { this.db.close(); }
  get(kind, id) { const row = this.db.prepare('SELECT body AS body FROM records WHERE kind=? AND id=?').get(kind, id); return row ? JSON.parse(row.body) : null; }
  all(kind) { return this.db.prepare('SELECT body AS body FROM records WHERE kind=? ORDER BY id').all(kind).map(r => JSON.parse(r.body)); }
  migrate(input) {
    requireThat(text(input.operation_id), 'invalid', 'operation_id required');
    const fingerprint = digest(['migrate', input]);
    const version = this.db.prepare('PRAGMA data_version').get().data_version;
    const prior = this.db.prepare('SELECT fingerprint AS fingerprint,result AS result FROM operations WHERE id=?').get(input.operation_id);
    if (prior) { requireThat(prior.fingerprint === fingerprint, 'operation_conflict'); return JSON.parse(prior.result); }
    const project = this.get('project', input.project_id);
    requireThat(project && sameSessionLineage(project.parent, this.member(project, input.actor), project)
      && ['pm', 'user'].includes(input.actor.role) && input.expected_revision === project.revision
      && input.control_epoch === project.control_epoch && text(input.source), 'role_or_revision');
    requireThat(this.schema_version === 1 && this.all('project').every(p => !p.enabled)
      && input.old_writers_stopped === true && text(input.destination) && text(input.operation_id), 'migration_required', 'Stop old writers and explicitly back up the disabled schema-1 database');
    const backup = this.backup(input.destination);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      requireThat(version === this.db.prepare('PRAGMA data_version').get().data_version
        && this.db.prepare('PRAGMA user_version').get().user_version === 1, 'migration_conflict');
      this.db.exec(`CREATE INDEX IF NOT EXISTS issue_project ON records(kind,json_extract(body,'$.project_id'),json_extract(body,'$.issue_id')) WHERE kind IN ('issue','issue-entry','issue-source'); PRAGMA user_version=2;`);
      const result = { schema_version: 2, backup };
      this.event('migrate', input, null, project);
      this.db.prepare('INSERT INTO operations VALUES(?,?,?)').run(input.operation_id, fingerprint, JSON.stringify(result));
      this.db.exec('COMMIT'); this.schema_version = 2; return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  issueQuery(input, detail = false) {
    const project = this.get('project', input.project_id); requireThat(project, 'unknown_project'); this.member(project, input.actor);
    requireThat(this.schema_version === 2, 'migration_required');
    const limit = input.limit ?? 20, after = input.after ?? 0, keyword = input.keyword ?? '';
    requireThat(Number.isSafeInteger(limit) && limit > 0 && limit <= 100 && Number.isSafeInteger(after) && after >= 0
      && typeof keyword === 'string' && keyword.length <= 256, 'invalid_page');
    if (detail) {
      const issue = this.get('issue', input.issue_id); requireThat(issue?.project_id === project.project_id, 'unknown_issue');
      const rows = this.db.prepare(`SELECT CAST(json_extract(body,'$.sequence') AS INTEGER) AS cursor,body AS body FROM records WHERE kind='issue-entry' AND json_extract(body,'$.project_id')=?
        AND json_extract(body,'$.issue_id')=? AND CAST(json_extract(body,'$.sequence') AS INTEGER)>? AND instr(lower(json_extract(body,'$.body')),lower(?))>0 ORDER BY cursor LIMIT ?`)
        .all(project.project_id, issue.issue_id, after, keyword, limit + 1);
      const more = rows.length > limit; if (more) rows.pop();
      const entries = rows.map(row => ({ cursor: row.cursor, ...JSON.parse(row.body) }));
      return { issue, entries, next_cursor: more ? rows.at(-1).cursor : null,
        evidence_gaps: entries.flatMap(e => (e.evidence ?? []).filter(ref => !sourceAvailable(ref, project.repo))),
        evidence_check: 'Local references only; external/native evidence is not independently verified' };
    }
    const rows = this.db.prepare(`SELECT CAST(json_extract(r.body,'$.created_seq') AS INTEGER) AS cursor,r.body AS body FROM records r WHERE r.kind='issue' AND json_extract(r.body,'$.project_id')=?
      AND CAST(json_extract(r.body,'$.created_seq') AS INTEGER)>? AND (? IS NULL OR json_extract(r.body,'$.state')=?)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(r.body,'$.task_ids') WHERE value=?))
      AND (? OR json_array_length(r.body,'$.task_ids')=1)
      AND (? IS NULL OR json_extract(r.body,'$.source')=?)
      AND (instr(lower(json_extract(r.body,'$.title')||json_extract(r.body,'$.summary')),lower(?))>0
        OR (? AND EXISTS(SELECT 1 FROM records e WHERE e.kind='issue-entry' AND json_extract(e.body,'$.project_id')=?
          AND json_extract(e.body,'$.issue_id')=json_extract(r.body,'$.issue_id') AND instr(lower(json_extract(e.body,'$.body')),lower(?))>0)))
      ORDER BY cursor LIMIT ?`).all(project.project_id, after, input.state ?? null, input.state ?? null,
        input.task_id ?? null, input.task_id ?? null, Number(sameIdentity(input.actor, project.parent)), input.source ?? null, input.source ?? null, keyword, Number(!input.summary_only), project.project_id, keyword, limit + 1);
    const more = rows.length > limit; if (more) rows.pop();
    return { issues: rows.map(row => ({ cursor: row.cursor, ...JSON.parse(row.body) })), next_cursor: more ? rows.at(-1).cursor : null,
      search_semantics: 'Literal substring; ASCII case-insensitive, other Unicode characters exact' };
  }
  issueExport(input) {
    const project = this.get('project', input.project_id); requireThat(project, 'unknown_project'); this.member(project, input.actor);
    let output = `# ${project.project_id} private issue journal\n\n`;
    for (const row of this.db.prepare(`SELECT body AS body FROM records WHERE kind='issue' AND json_extract(body,'$.project_id')=? ORDER BY CAST(json_extract(body,'$.created_seq') AS INTEGER)`).iterate(project.project_id)) {
      const issue = JSON.parse(row.body);
      output += `## ${issue.issue_id}: ${issue.title}\n\n\`\`\`json\n${JSON.stringify(issue, null, 2)}\n\`\`\`\n\n`;
      for (const entry of this.db.prepare(`SELECT body AS body FROM records WHERE kind='issue-entry' AND json_extract(body,'$.project_id')=? AND json_extract(body,'$.issue_id')=? ORDER BY CAST(json_extract(body,'$.sequence') AS INTEGER)`).iterate(project.project_id, issue.issue_id)) {
        const value = JSON.parse(entry.body), evidence_gaps = (value.evidence ?? []).filter(ref => !sourceAvailable(ref, project.repo));
        output += `\`\`\`json\n${JSON.stringify({ ...value, evidence_gaps, evidence_status: evidence_gaps.length ? 'evidence_gap' : 'local_refs_only_external_unverified' }, null, 2)}\n\`\`\`\n\n`;
      }
    }
    return output;
  }
  issueEntry(issue, project, actor, input, entry_type) {
    requireThat(text(input.entry_id) && text(input.body) && text(input.source)
      && ['report', 'analysis', 'proposal', 'attempt', 'decision_ref', 'verification', 'resolution', 'correction'].includes(entry_type), 'issue_entry');
    requireThat(input.evidence === undefined || Array.isArray(input.evidence) && input.evidence.every(text), 'evidence');
    const key = digest([project.project_id, input.entry_id]);
    const fingerprint = digest({ issue_id: issue.issue_id, actor, entry_type, body: input.body, source: input.source,
      summary: input.summary, cause_status: input.cause_status, design_status: input.design_status,
      evidence: input.evidence, supersedes: input.supersedes, action: input.action, result: input.result,
      task_ids: input.task_ids, task_id: input.task_id, run_id: input.run_id, delivery_id: input.delivery_id,
      verifications: input.verifications, canonical_issue_id: input.canonical_issue_id, provider: input.provider,
      condition: input.condition, next_action: input.next_action, occurred_at: input.occurred_at,
      evidence_excerpt: input.evidence_excerpt, redaction_note: input.redaction_note });
    const prior = this.get('issue-entry', key);
    if (prior) { requireThat(prior.fingerprint === fingerprint, 'entry_conflict'); return false; }
    if (entry_type === 'correction') {
      const priorEntry = this.get('issue-entry', digest([project.project_id, input.supersedes]));
      requireThat(priorEntry?.issue_id === issue.issue_id, 'issue_correction');
    }
    requireThat(input.task_ids === undefined || Array.isArray(input.task_ids) && input.task_ids.every(text), 'issue_task');
    requireThat(input.occurred_at === undefined || Number.isSafeInteger(input.occurred_at) && input.occurred_at >= 0, 'issue_time');
    const task_ids = [...new Set([...(issue.task_ids ?? []), ...(input.task_ids ?? []), ...(input.task_id ? [input.task_id] : [])])];
    for (const id of task_ids) requireThat(this.get('task', id)?.project_id === project.project_id, 'issue_task');
    if (input.run_id) requireThat(task_ids.some(id => this.get('task', id).runs.some(r => r.run_id === input.run_id)), 'issue_run');
    if (input.delivery_id) { const d = this.get('delivery', input.delivery_id); requireThat(d?.project_id === project.project_id && task_ids.includes(d.task_id), 'issue_delivery'); }
    issue.task_ids = task_ids; issue.entry_count = (issue.entry_count ?? 0) + 1;
    const entry = { project_id: project.project_id, issue_id: issue.issue_id, entry_id: input.entry_id, issue_revision: issue.revision,
      sequence: issue.entry_count, author: actor, occurred_at: input.occurred_at ?? Date.now(), recorded_at: Date.now(), entry_type,
      action: input.action ?? 'append', result: input.result ?? null, summary: input.summary ?? null,
      cause_status: input.cause_status ?? null, design_status: input.design_status ?? null,
      verifications: input.verifications ?? [], canonical_issue_id: input.canonical_issue_id ?? null,
      wait: input.provider ? { provider: input.provider, condition: input.condition, next_action: input.next_action } : null,
      body: input.body, source: input.source, evidence: input.evidence ?? [], evidence_excerpt: input.evidence_excerpt ?? null,
      supersedes: input.supersedes ?? null, redaction_note: input.redaction_note ?? null, event_id: input.operation_id,
      task_refs: task_ids.map(id => { const t = this.get('task', id); return { task_id: id, revision: t.revision, version: t.artifacts.at(-1)?.version ?? null }; }),
      run_id: input.run_id ?? null, delivery_id: input.delivery_id ?? null, fingerprint };
    this.db.prepare('INSERT INTO records(kind,id,body) VALUES(?,?,?)').run('issue-entry', key, JSON.stringify(entry));
    if (input.summary !== undefined) {
      requireThat(input.summary && Object.entries(input.summary).every(([key, value]) => ['background', 'cause', 'design', 'result'].includes(key) && typeof value === 'string'), 'issue_summary');
      issue.summary = { ...issue.summary, ...input.summary }; issue.summary_basis = input.entry_id;
    }
    if (input.cause_status !== undefined) {
      requireThat(['unknown', 'hypothesis', 'confirmed'].includes(input.cause_status)
        && (input.cause_status !== 'confirmed' || (input.evidence?.length ?? 0) > 0), 'issue_cause');
      issue.cause_status = input.cause_status;
    }
    if (input.design_status !== undefined) { requireThat(['proposed', 'adopted'].includes(input.design_status), 'issue_design'); issue.design_status = input.design_status; }
    issue.updated_at = Date.now(); return true;
  }
  requireIssuePM(input, project, actor) {
    requireThat(actor.role === 'pm' && sameIdentity(actor, project.parent), 'role');
    if (actor.harness === 'omp' && (project.mode === 'live' || input.native_session_id != null))
      this.approvalBinding(project, actor, input);
  }
  issueMutation(command, input, project, actor) {
    requireThat(this.schema_version === 2, 'migration_required', 'Explicitly upgrade schema 1 before recording issues');
    requireThat(['issue-create', 'issue-update'].includes(command), 'unknown_command');
    if (command === 'issue-create') {
      requireThat(input.expected_revision === 0 && text(input.issue_id) && text(input.title)
        && ['defect', 'question', 'feedback', 'blocker'].includes(input.type)
        && text(input.source_identity) && text(input.source_event_ref) && text(input.source_problem_key), 'issue_source');
      if (input.type === 'blocker') {
        const id = input.task_id ?? input.task_ids?.[0];
        requireThat(text(id) && (input.task_ids === undefined || Array.isArray(input.task_ids)
          && input.task_ids.length === 1 && input.task_ids[0] === id), 'issue_task');
        const task = this.get('task', id);
        requireThat(task?.project_id === project.project_id, 'issue_task');
        const run = task.runs.find(r => r.run_id === task.current_run_id && r.state === 'running' && sameIdentity(r.member, actor));
        if (!run) this.requireIssuePM(input, project, actor);
        requireThat(input.run_id == null || input.run_id === run?.run_id, 'issue_run');
      }
      const source_key = digest([project.project_id, input.source_identity, input.source_event_ref, input.source_problem_key]);
      const creation_fingerprint = digest([input.title, input.type, input.body, input.source, input.summary, input.task_ids, input.task_id]);
      const same = this.get('issue-source', source_key);
      if (same) { requireThat(same.fingerprint === creation_fingerprint, 'source_conflict'); return this.get('issue', same.issue_id); }
      requireThat(!this.get('issue', input.issue_id), 'issue_conflict');
      const owner = input.owner ?? actor.address; requireThat(project.members.some(m => m.address === owner), 'unreachable');
      const issue = { project_id: project.project_id, issue_id: input.issue_id, revision: 1, title: input.title, type: input.type,
        created_seq: this.db.prepare(`SELECT COALESCE(MAX(CAST(json_extract(body,'$.created_seq') AS INTEGER)),0)+1 AS next FROM records WHERE kind='issue' AND json_extract(body,'$.project_id')=?`).get(project.project_id).next,
        owner, reported_by: actor, source: input.source, source_identity: input.source_identity, source_event_ref: input.source_event_ref,
        source_problem_key: input.source_problem_key, source_key, state: 'open', result: null, task_ids: [],
        summary: { background: '', cause: '', design: '', result: '' }, cause_status: 'unknown', design_status: 'proposed', created_at: Date.now() };
      this.issueEntry(issue, project, actor, input, 'report');
      this.put('issue', issue.issue_id, issue); this.put('issue-source', source_key, { project_id: project.project_id, issue_id: issue.issue_id, fingerprint: creation_fingerprint });
      this.event(command, input, null, project); return issue;
    }
    const issue = this.get('issue', input.issue_id); requireThat(issue?.project_id === project.project_id, 'unknown_issue');
    const existing = this.get('issue-entry', digest([project.project_id, input.entry_id]));
    if (existing) {
      const copy = { ...issue, summary: { ...issue.summary }, task_ids: [...issue.task_ids] };
      this.issueEntry(copy, project, actor, input, input.entry_type ?? 'analysis'); return issue;
    }
    requireThat(input.expected_revision === issue.revision, 'conflict', `issue revision ${issue.revision}`);
    const action = input.action ?? 'append';
    requireThat(['append', 'candidate', 'wait', 'resolve', 'reopen'].includes(action), 'issue_action');
    if (action !== 'append') requireThat(actor.address === issue.owner || sameSessionLineage(project.parent, actor, project) || actor.role === 'tester', 'role');
    if (action === 'candidate') { requireThat(issue.state !== 'closed', 'issue_state'); issue.state = 'review'; }
    if (action === 'wait' || action === 'resolve' && input.result === 'deferred') {
      requireThat(project.members.some(m => m.address === input.provider) && text(input.condition) && text(input.next_action), 'issue_wait');
      issue.state = 'waiting'; issue.wait = { provider: input.provider, condition: input.condition, source: input.source };
      issue.next_action = input.next_action; issue.result = 'deferred';
    } else if (action === 'resolve') {
      requireThat(['fixed', 'answered', 'not_issue', 'duplicate', 'cancelled'].includes(input.result), 'issue_result');
      if (input.result === 'fixed') {
        requireThat(issue.type === 'defect' && issue.task_ids.length > 0 && actor.role === 'tester' && Array.isArray(input.verifications), 'issue_acceptance');
        for (const id of issue.task_ids) {
          const task = this.get('task', id), proof = input.verifications.find(v => v.task_id === id), artifact = task.artifacts.at(-1);
          requireThat(task.state === 'done' && task.reviewer === actor.address && task.owner !== actor.address && proof?.version === artifact?.version
            && task.reviews.some(r => r.result === 'pass' && r.version === proof.version && r.run_id === proof.review_run_id
              && r.reviewer.address === actor.address && task.acceptance.every(c => r.covered.includes(c))), 'issue_acceptance', id);
        }
      } else if (input.result === 'answered') requireThat(issue.type === 'question' && text(input.body) && (input.evidence?.length ?? 0) > 0, 'issue_answer');
      else if (issue.type === 'defect' || input.result === 'cancelled') requireThat(sameSessionLineage(project.parent, actor, project) || actor.role === 'tester' && input.result !== 'cancelled', 'role');
      if (input.result === 'duplicate') {
        const canonical = this.get('issue', input.canonical_issue_id);
        requireThat(canonical?.project_id === project.project_id && canonical.issue_id !== issue.issue_id, 'issue_duplicate');
        issue.canonical_issue_id = canonical.issue_id;
      }
      issue.state = 'closed'; issue.result = input.result; issue.resolution = { source: input.source, by: actor, verifications: input.verifications ?? [], entry_id: input.entry_id };
      issue.next_action = null;
    } else if (action === 'reopen') {
      requireThat(issue.state === 'closed' || issue.state === 'waiting', 'issue_state');
      issue.state = 'open'; issue.result = null; issue.summary = { ...issue.summary, result: '' };
      issue.next_action = input.next_action ?? 'Investigate the new occurrence'; delete issue.wait; delete issue.resolution;
    }
    issue.revision++;
    this.issueEntry(issue, project, actor, input, input.entry_type ?? 'analysis');
    this.put('issue', issue.issue_id, issue); this.event(command, input, null, project); return issue;
  }
  issueObservation(input, project, actor) {
    requireThat(this.schema_version === 2, 'migration_required');
    requireThat(text(input.issue_id) && text(input.entry_id) && text(input.title) && text(input.body) && text(input.source)
      && text(input.source_identity) && text(input.source_event_ref) && text(input.source_problem_key)
      && input.attribution === 'unknown', 'issue_source');
    let task = text(input.task_id) ? this.get('task', input.task_id) : null;
    if (input.task_id != null) requireThat(task?.project_id === project.project_id, 'issue_task');
    if (input.observation_kind === 'structured_failure') {
      const source = this.get('native-event', input.source_event_ref) ?? this.get('rpc-receipt', input.source_event_ref) ?? this.get('rpc-tool', input.source_event_ref);
      requireThat(source?.project_id === project.project_id && (!source.task_id || !task || task.task_id === source.task_id),
        'issue_source', 'Structured failure requires a committed project event; never infers authority');
      if (source.task_id) task = task ?? this.get('task', source.task_id);
      requireThat(!task || ['defect', 'blocker'].includes(input.type), 'issue_source');
      if (!source.task_id && input.type === 'blocker') {
        if (source.kind === 'gate') requireThat(sameIdentity(source.member, actor), 'role');
        requireThat(input.task_ids === undefined || Array.isArray(input.task_ids)
          && input.task_ids.every(id => id === task?.task_id), 'issue_task');
        if (!task) return TaskStore.#recordObservation(this, input, project, actor, null);
        this.requireIssuePM(input, project, actor);
        requireThat(source.kind === 'gate' && !source.run_id && input.run_id == null && input.delivery_id == null
          && input.source === source.source && input.source_identity === `omp:${actor.session_id}`
          && input.source_problem_key === `gate:${input.source_event_ref}`, 'issue_source');
        // The entry links input.task_id. The gate itself has no run, even if a worker is active on that task.
        const result = TaskStore.#recordObservation(this, input, project, actor, null);
        const { issue } = result;
        requireThat(issue.type === 'blocker' && issue.observation_kind === 'structured_failure'
          && issue.source === source.source && sameIdentity(issue.reported_by, actor)
          && (!issue.task_ids.length || issue.task_ids.length === 1 && issue.task_ids[0] === task.task_id), 'source_conflict');
        // Append to the original automatic report only once; retries keep its identity and revision.
        if (!issue.task_ids.length) result.issue = this.issueMutation('issue-update', {
          issue_id: issue.issue_id, expected_revision: input.expected_revision ?? 1, entry_id: input.entry_id, body: input.body,
          task_id: task.task_id, operation_id: input.operation_id, source: input.source, actor,
        }, project, actor);
        return result;
      }
    } else if (input.observation_kind === 'proxy_refusal') {
      requireThat(sameSessionLineage(project.parent, actor, project) && input.type === 'blocker'
        && text(input.original_member) && text(input.denial_evidence), 'role', 'Only the actual parent may record a Codex sandbox refusal; original member and denial evidence are required');
    } else requireThat(input.observation_kind === 'user_question' && input.type === 'question', 'issue_source',
      'User question capture is untriaged and never authority');
    return TaskStore.#recordObservation(this, input, project, actor, task);
  }
  static #recordObservation(store, input, project, actor, task) {
    const review = input.observation_kind === 'review_failure';
    const source_key = digest([project.project_id, input.source_identity, input.source_event_ref, input.source_problem_key]);
    const prior = store.get('issue-source', source_key);
    // 同一评审的重取已由 execute 返回原回执。新事件之前占用的来源不能代表这次评审。
    requireThat(!review || !prior, 'source_conflict');
    if (prior) return { issue: store.get('issue', prior.issue_id), captured: false };
    requireThat(!store.get('issue', input.issue_id), 'issue_conflict');
    const issue = { project_id: project.project_id, issue_id: input.issue_id, revision: 1, title: input.title, type: input.type,
      owner: review ? task.owner : actor.address, reported_by: actor, source: input.source, source_identity: input.source_identity,
      source_event_ref: input.source_event_ref, source_problem_key: input.source_problem_key, source_key, state: 'open',
      result: null, task_ids: task ? [task.task_id] : [], summary: { background: '', cause: '', design: '', result: '' },
      cause_status: 'unknown', design_status: 'proposed', attribution: 'unknown', observation_kind: input.observation_kind,
      original_member: input.original_member ?? null, denial_evidence: input.denial_evidence ?? null, recorded_by: actor.address,
      capture_status: input.observation_kind === 'proxy_refusal' ? 'proxy_recorded' : 'unreviewed',
      created_at: Date.now(), created_seq: store.db.prepare(`SELECT COALESCE(MAX(CAST(json_extract(body,'$.created_seq') AS INTEGER)),0)+1 AS next FROM records WHERE kind='issue' AND json_extract(body,'$.project_id')=?`).get(project.project_id).next };
    store.issueEntry(issue, project, actor, { ...input, task_ids: issue.task_ids }, 'report');
    store.put('issue', issue.issue_id, issue);
    store.put('issue-source', source_key, { project_id: project.project_id, issue_id: issue.issue_id,
      fingerprint: digest([input.title, input.type, input.body, input.source, input.observation_kind, issue.task_ids]) });
    store.event('issue-observe', input, task, project);
    return { issue, captured: true };
  }
  nextDeadline(project_id) {
    const values = this.all('task').filter(t => t.project_id === project_id && !terminal(t))
      .flatMap(t => t.dependencies.filter(d => d.state === 'waiting' && Number.isSafeInteger(d.deadline) && !d.deadline_handled).map(d => d.deadline));
    return values.length ? Math.min(...values) : null;
  }
  expireWaits(project_id, now = Date.now()) {
    const project = this.get('project', project_id); requireThat(project, 'unknown_project');
    const actions = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const task of this.all('task').filter(t => t.project_id === project_id && !terminal(t))) {
        const due = task.dependencies.filter(d => d.state === 'waiting' && Number.isSafeInteger(d.deadline) && d.deadline <= now && !d.deadline_handled);
        if (!due.length) continue;
        for (const dependency of due) {
          dependency.deadline_handled = true;
          task.revision++;
          task.deadline_action = { dependency_id: dependency.id, owner: project.parent.address, at: now,
            next_action: `Parent ${project.parent.address} reviews the missed wait deadline for ${dependency.id}`,
            source: `deadline:${dependency.id}:${dependency.deadline}` };
          task.next_action = task.deadline_action.next_action;
          const operation_id = digest([project_id, task.task_id, dependency.id, dependency.deadline]);
          this.put('task', task.task_id, task);
          this.event('deadline', { operation_id, project_id, task_id: task.task_id, actor: project.parent,
            control_epoch: project.control_epoch, source: task.deadline_action.source }, task, project);
          actions.push({ task_id: task.task_id, dependency_id: dependency.id, owner: project.parent.address, at: now });
        }
      }
      this.db.exec('COMMIT'); return actions;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  contractDigest(task) {
    return task.contract?.digest ?? digest([task.task_id, task.goal, task.acceptance, task.source]);
  }
  graphSet(input, project, actor) {
    requireThat(sameSessionLineage(project.parent, actor, project) && ['pm', 'user'].includes(actor.role)
      && input.expected_revision === project.revision && text(input.source), 'role_or_revision');
    requireThat(!project.enabled, 'graph_contract', 'Disable scheduling before changing the task graph');
    requireThat(Array.isArray(input.nodes) && input.nodes.length > 0 && Array.isArray(input.edges), 'graph', 'nodes and edges required');
    const nodes = input.nodes.map(node => typeof node === 'string' ? { task_id: node } : node);
    const nodeIds = nodes.map(node => node.task_id);
    requireThat(nodeIds.every(text) && new Set(nodeIds).size === nodeIds.length, 'graph', 'unique node task IDs required');
    const tasks = new Map();
    for (const node of nodes) {
      const task = this.get('task', node.task_id);
      requireThat(task?.project_id === project.project_id, 'graph', `Unknown task ${node.task_id}`);
      const contract = this.contractDigest(task);
      requireThat(node.contract === undefined || node.contract === contract, 'graph_contract', `Contract differs for ${node.task_id}`);
      tasks.set(node.task_id, task);
    }
    const edges = input.edges.map(edge => ({ from: edge.from, to: edge.to, input: edge.input, required_stage: edge.required_stage,
      ...(edge.output_key !== undefined ? { output_key: edge.output_key } : {}) }));
    const seen = new Set();
    for (const edge of edges) {
      requireThat(nodeIds.includes(edge.from) && nodeIds.includes(edge.to) && edge.from !== edge.to
        && text(edge.input) && (edge.output_key === undefined || text(edge.output_key))
        && ['delivered', 'accepted'].includes(edge.required_stage), 'graph', 'edge nodes/stage/input/output_key invalid');
      if (tasks.get(edge.from).design) requireThat(edge.required_stage === 'accepted', 'design_review');
      const key = digest([edge.from, edge.to, edge.input]);
      requireThat(!seen.has(key), 'graph', 'duplicate edge'); seen.add(key);
    }
    const adjacency = new Map(nodeIds.map(id => [id, edges.filter(e => e.from === id).map(e => e.to)]));
    const state = new Map();
    const visit = id => {
      requireThat(state.get(id) !== 1, 'graph_cycle', id);
      if (state.get(id) === 2) return;
      state.set(id, 1);
      for (const next of adjacency.get(id)) visit(next);
      state.set(id, 2);
    };
    for (const id of nodeIds) visit(id);
    const version = (project.graph?.version ?? 0) + 1;
    const graph_id = digest([project.project_id, version, nodes.map(n => [n.task_id, this.contractDigest(tasks.get(n.task_id))]), edges]);
    const destinations = new Set(edges.map(edge => edge.to));
    for (const id of destinations) {
      const task = tasks.get(id); task.revision++; task.graph_id = graph_id;
      this.put('task', task.task_id, task);
      for (const delivery of this.all('delivery').filter(d => d.task_id === id && d.action === 'graph_input' && d.state === 'queued')) {
        delivery.state = 'superseded'; delivery.reconciliation = 'Task graph contract changed'; this.put('delivery', delivery.delivery_id, delivery);
      }
    }
    project.graph = { graph_id, version, nodes: nodes.map(n => ({ task_id: n.task_id, contract: this.contractDigest(tasks.get(n.task_id)),
      contract_version: tasks.get(n.task_id).contract?.version ?? null })),
      edges, source: input.source, created_at: Date.now() };
    project.revision++; this.put('project', project.project_id, project);
    this.event('graph-set', input, null, project); return project;
  }
  verifyInputs(project, inputs, pending = null) {
    for (const input of inputs) {
      const producer = input.from === pending?.task_id ? pending : this.get('task', input.from), reference = input.artifact;
      const artifact = producer?.artifacts.find(a => a.run_id === reference?.run_id && a.version === input.version && a.output_key === input.output_key);
      requireThat(producer?.project_id === project.project_id && reference?.producer_task_id === input.from
        && artifact && contractHash(verifyArtifact(producer, artifact)) === contractHash(reference), 'graph_dependency');
    }
  }
  graphSatisfy(task, project, artifact, stage, event_id) {
    const graph = project.graph;
    if (!graph || !text(artifact.version) || !text(artifact.output_key) || !artifact.sha256) return;
    const producer = graph.nodes.find(node => node.task_id === task.task_id);
    if (producer?.contract !== artifact.contract_digest || producer.contract_version !== artifact.contract_version) return;
    verifyArtifact(task, artifact);
    const rank = { delivered: 1, accepted: 2 }, destinations = new Set();
    for (const edge of graph.edges.filter(e => e.from === task.task_id && (e.output_key ?? e.input) === artifact.output_key
      && rank[stage] >= rank[e.required_stage])) {
      const key = digest([graph.graph_id, edge.from, edge.to, edge.input]);
      if (this.get('graph-edge', key)) continue;
      this.put('graph-edge', key, { graph_id: graph.graph_id,
        from: edge.from, to: edge.to, input: edge.input, required_stage: edge.required_stage,
        output_key: artifact.output_key, version: artifact.version, artifact: artifactReference(artifact), stage, satisfied_at: Date.now() });
      destinations.add(edge.to);
    }
    for (const to of destinations) {
      const edges = graph.edges.filter(edge => edge.to === to), inputs = [];
      for (const edge of edges) {
        const record = this.get('graph-edge', digest([graph.graph_id, edge.from, to, edge.input]));
        if (!record || record.output_key !== (edge.output_key ?? edge.input)) { inputs.length = 0; break; }
        inputs.push({ from: edge.from, input: edge.input, required_stage: edge.required_stage,
          output_key: edge.output_key ?? edge.input, version: record.version, artifact: record.artifact, stage: record.stage });
      }
      if (inputs.length !== edges.length) continue;
      const downstream = this.get('task', to);
      if (!downstream || downstream.state !== 'ready' || !completeContract(downstream.contract)
        || graph.nodes.find(node => node.task_id === to)?.contract !== downstream.contract.digest) continue;
      this.verifyInputs(project, inputs, task);
      const operation_id = `graph-input:${graph.graph_id}:${to}:${digest(inputs)}`;
      const delivery = this.queue(downstream, project, { operation_id, actor: project.parent }, downstream.owner, 'graph_input');
      if (project.lines || project.designer) delivery.event_id = event_id;
      delivery.graph_input = { graph_id: graph.graph_id, graph_version: graph.version, inputs };
      delivery.resolved_inputs = inputs;
      this.put('delivery', delivery.delivery_id, delivery);
    }
  }
  resourceList(task) {
    if (task.resources === null || task.resources === undefined) return null;
    return task.resources.length ? task.resources : ['.'];
  }
  resourcesOverlap(left, right) {
    const clean = value => value.replace(/^\.\/+/, '').replace(/\/+$/, '') || '.';
    return left.some(a => right.some(b => {
      const x = clean(a), y = clean(b);
      return x === '.' || y === '.' || x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
    }));
  }
  reservationConflict(task, project_id) {
    const own = this.resourceList(task);
    if (!own) return null;
    // A delegated direction operates inside the original task's repair reservation.
    const parent = task.delegation && this.get('task', task.related_task);
    const shared = parent?.active_swarm && parent.active_swarm === task.delegation.swarm_id ? parent.task_id : null;
    return this.all('reservation').find(r => r.project_id === project_id && r.active
      && r.task_id !== task.task_id && r.task_id !== shared && this.resourcesOverlap(own, r.resources)) ?? null;
  }
  reserveInTransaction(task, delivery_id = null) {
    const resources = this.resourceList(task);
    if (!resources) return null;
    const key = `${task.project_id}:${task.task_id}`, prior = this.get('reservation', key);
    const conflict = this.reservationConflict(task, task.project_id);
    requireThat(!conflict, 'resource_conflict', `Task ${conflict?.task_id ?? ''} holds an overlapping resource`);
    if (prior?.active && (task.runs.some(run => run.state === 'running' || this.unsettledReason(run))
      || this.hasPendingRpcTool(task.task_id) || this.rpcResourceHold(task.task_id))) return prior;
    const reservation = { project_id: task.project_id, task_id: task.task_id, resources, delivery_id,
      active: true, created_at: Date.now() };
    this.put('reservation', key, reservation); return reservation;
  }
  reserveTask(task, delivery_id = null) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = this.reserveInTransaction(task, delivery_id); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  rpcAdmissionSet(receipt_id) {
    return this.all('rpc-tool').filter(call => call.allowed && call.receipt_id === receipt_id).map(call => {
      const { outcome, result_source, result_evidence, ...admission } = call;
      return { tool_call_id: call.tool_call_id, sha256: digest(admission) };
    }).sort((a, b) => a.tool_call_id.localeCompare(b.tool_call_id));
  }
  rpcAdmissionComplete(call) {
    if (!call.execution_scope) return false;
    if (call.result_evidence?.admission_log_complete === true) return true;
    return this.all('rpc-tool-completeness').some(proof => {
      const original = this.get('rpc-tool-reconciliation', digest([proof.receipt_id, proof.tool_call_id]));
      return proof.project_id === call.project_id && proof.task_id === call.task_id && proof.receipt_id === call.receipt_id
        && original?.sha256 === proof.reconciliation_sha256 && digest(proof.execution_scope) === digest(call.execution_scope)
        && digest(proof.admissions) === digest(this.rpcAdmissionSet(call.receipt_id));
    });
  }
  hasPendingRpcTool(task_id, run_id = null) {
    return this.all('rpc-tool').some(call => call.allowed && call.task_id === task_id && (!run_id || call.run_id === run_id)
      && (!call.outcome || call.result_evidence && !this.rpcAdmissionComplete(call)));
  }
  rpcToolReleaseAllowed(call) {
    const task = this.get('task', call.task_id), scope = call.execution_scope;
    const reservation = this.get('reservation', `${call.project_id}:${call.task_id}`);
    return this.rpcAdmissionComplete(call) && !this.all('rpc-receipt').some(row => row.project_id === call.project_id
      && row.task_id === call.task_id && row.receipt_id !== call.receipt_id
      && ['prepared', 'dispatched', 'accepted', 'unknown'].includes(row.state))
      && task?.runs.every(run => run.state !== 'running' && !this.unsettledReason(run)
        && (run.state !== 'unknown' || run.run_id === call.run_id))
      && ['waiting', 'needs_coordination', 'cancelled', 'done'].includes(task.state)
      && reservation?.active && reservation.project_id === call.project_id && reservation.task_id === call.task_id
      && reservation.delivery_id === scope.delivery_id && digest(reservation.resources) === digest(scope.resources)
      && digest(this.resourceList(task)) === digest(scope.resources);
  }
  rpcReceiptResourceClosed(receipt) {
    const task = this.get('task', receipt.task_id);
    const calls = this.all('rpc-tool').filter(call => call.allowed && call.receipt_id === receipt.receipt_id);
    return calls.length > 0 && calls.every(call => {
      const scope = call.execution_scope;
      return call.project_id === receipt.project_id && call.task_id === receipt.task_id && call.run_id === receipt.run_id
        && sameIdentity(call.member, receipt.actor) && call.pid === receipt.pid && call.session_id === receipt.session_id
        && ['confirmed', 'failed'].includes(call.outcome) && call.result_evidence && this.rpcAdmissionComplete(call)
        && text(scope?.generation_id) && text(scope.path) && scope.file_identity && scope.rpc_pid === call.pid
        && scope.delivery_id === (receipt.delivery_id ?? null) && task?.project_id === receipt.project_id
        && digest(scope.resources) === digest(this.resourceList(task));
    });
  }
  rpcResourceHold(task_id) {
    const calls = this.all('rpc-tool').filter(call => call.task_id === task_id && call.result_evidence);
    if (!calls.length) return false;
    const receipts = this.all('rpc-receipt').filter(receipt => receipt.task_id === task_id);
    return calls.some(call => !['confirmed', 'failed'].includes(call.outcome) || !this.rpcAdmissionComplete(call))
      || receipts.some(receipt => ['prepared', 'dispatched', 'accepted', 'unknown'].includes(receipt.state)
        && !this.rpcReceiptResourceClosed(receipt))
      || this.get('task', task_id)?.runs.some(run => run.state === 'unknown'
        && !receipts.some(receipt => receipt.run_id === run.run_id && this.rpcReceiptResourceClosed(receipt)));
  }
  lateStop(project, run) {
    if (run.state !== 'unknown') return;
    const binding = this.get('native', `${project.project_id}:${run.member.address}`);
    const expired = binding?.expired_settlement;
    if (expired?.receipt && expired.control_epoch === project.control_epoch && expired.pid === binding.pid
      && sameIdentity(binding.member, run.member) && expired.task_id === run.task_id && expired.run_id === run.run_id) return expired;
  }
  unsettledReason(run) {
    if (run?.cancel_request?.settled === false) return 'cancel_pending';
    if (run?.last_operation?.outcome === 'unknown') return 'operation_unknown';
    if (run?.pending_tools?.length) return 'tool_pending';
    if (run?.task_id && this.hasPendingRpcTool(run.task_id, run.run_id)) return 'rpc_tool_pending';
    if (run?.end_reason?.reason === 'unknown' && !this.all('rpc-receipt').some(receipt => receipt.task_id === run.task_id
      && receipt.run_id === run.run_id && sameIdentity(receipt.actor, run.member) && this.rpcReceiptResourceClosed(receipt))) return 'run_unknown';
    return null;
  }
  releaseInTransaction(task) {
    const key = `${task.project_id}:${task.task_id}`, prior = this.get('reservation', key);
    if (!prior?.active) return;
    if (prior.project_id !== task.project_id || prior.task_id !== task.task_id
      || digest(prior.resources) !== digest(this.resourceList(task)) || !Object.hasOwn(prior, 'delivery_id')) return;
    if (prior.delivery_id !== null) {
      const delivery = this.get('delivery', prior.delivery_id);
      if (delivery?.project_id !== task.project_id || delivery.task_id !== task.task_id) return;
    }
    if (task.runs.some(run => run.state === 'running' || this.unsettledReason(run)) || this.rpcResourceHold(task.task_id)) return;
    prior.active = false; prior.released_at = Date.now(); this.put('reservation', key, prior);
  }
  releaseForTask(task_id, project_id, delivery_id) {
    if (delivery_id !== undefined && this.get('reservation', `${project_id}:${task_id}`)?.delivery_id !== delivery_id) return;
    const task = this.get('task', task_id);
    if (task?.project_id === project_id) return this.releaseInTransaction(task);
    const key = `${project_id}:${task_id}`, prior = this.get('reservation', key);
    if (!prior?.active) return;
    prior.active = false; prior.released_at = Date.now(); this.put('reservation', key, prior);
  }
  decisionSubmit(input, project, actor) {
    requireThat(text(input.decision_id) && text(input.question_key) && text(input.text) && text(input.source)
      && input.source_kind === 'user' && text(input.source_ref) && Array.isArray(input.task_ids) && input.task_ids.length, 'decision_source');
    for (const id of input.task_ids) requireThat(this.get('task', id)?.project_id === project.project_id, 'decision_scope');
    const source_key = digest([project.project_id, input.source_ref, input.question_key]);
    const prior = this.get('decision', source_key);
    if (prior) {
      requireThat(prior.text === input.text && JSON.stringify(prior.task_ids) === JSON.stringify(input.task_ids), 'decision_conflict');
      return prior;
    }
    const decision = { decision_id: input.decision_id, project_id: project.project_id, source_key, revision: 1,
      question_key: input.question_key, text: input.text, source: input.source, source_kind: 'user', source_ref: input.source_ref,
      source_evidence: input.source_evidence ?? null, attribution: 'unverified', submitted_by: actor,
      task_ids: input.task_ids, condition: input.condition ?? null, status: 'pending', created_at: Date.now() };
    this.put('decision', source_key, decision); this.event('decision-submit', input, null, project); return decision;
  }
  decisionConsume(input, project, actor) {
    requireThat(sameSessionLineage(project.parent, actor, project) && ['pm', 'user'].includes(actor.role)
      && input.expected_revision === project.revision && text(input.source) && input.source_verified === true
      && text(input.source_evidence), 'role_or_source', 'Only the bound parent may consume a verified user decision');
    const source_key = input.source_ref && input.question_key ? digest([project.project_id, input.source_ref, input.question_key]) : null;
    const decision = (source_key && this.get('decision', source_key))
      ?? this.all('decision').find(d => d.project_id === project.project_id && d.decision_id === input.decision_id);
    requireThat(decision && decision.project_id === project.project_id, 'decision_source');
    if (decision.status === 'consumed') return decision;
    requireThat(decision.status === 'pending' && decision.source_kind === 'user', 'decision_state');
    const task_ids = input.task_ids ?? decision.task_ids, condition = input.condition ?? decision.condition;
    requireThat(Array.isArray(task_ids) && task_ids.length && task_ids.every(text), 'decision_scope');
    for (const id of task_ids) requireThat(this.get('task', id)?.project_id === project.project_id, 'decision_scope');
    if (condition) requireThat(Array.isArray(condition.upstream) && condition.upstream.every(id => this.get('task', id)?.project_id === project.project_id)
      && ['delivered', 'accepted'].includes(condition.stage), 'decision_condition');
    if (input.supersedes) {
      const old = this.all('decision').find(d => d.project_id === project.project_id && d.decision_id === input.supersedes);
      requireThat(old, 'decision_source');
      old.status = 'revoked'; old.revoked_at = Date.now(); this.put('decision', old.source_key, old);
      for (const task of this.all('task').filter(t => t.project_id === project.project_id)) {
        let changed = false;
        for (const c of task.constraints) if (c.active && c.decision_id === old.decision_id) { c.active = false; changed = true; }
        if (changed) { task.constraint_version++; task.revision++; this.put('task', task.task_id, task); }
      }
    }
    const denied = input.denied_actions ?? ['automatic'];
    requireThat(Array.isArray(denied) && denied.every(text), 'decision_actions');
    for (const id of task_ids) {
      const task = this.get('task', id);
      task.constraints.push({ id: `decision:${decision.decision_id}:${id}`, text: decision.text, source: `decision:${decision.decision_id}`,
        version: task.constraint_version + 1, active: true, denied_actions: denied, decision_id: decision.decision_id, condition });
      task.constraint_version++; task.revision++; this.put('task', task.task_id, task);
    }
    decision.status = 'consumed'; decision.consumed_by = actor; decision.consumed_at = Date.now();
    decision.applied_tasks = task_ids; decision.denied_actions = denied; decision.condition = condition;
    decision.source_evidence = input.source_evidence; decision.attribution = 'verified_by_parent';
    this.put('decision', decision.source_key, decision); this.event('decision-consume', input, null, project); return decision;
  }
  evaluateDecisions(project) {
    for (const decision of this.all('decision').filter(d => d.project_id === project.project_id && d.status === 'consumed'
      && d.condition && !d.released_at)) {
      const ready = decision.condition.upstream.every(id => {
        const task = this.get('task', id); if (!task) return false;
        if (decision.condition.stage === 'delivered') return task.artifacts.length > 0;
        const artifact = task.artifacts.at(-1);
        return task.reviews.some(r => r.result === 'pass' && r.version === artifact?.version && task.acceptance.every(c => r.covered.includes(c)));
      });
      if (!ready) continue;
      for (const id of decision.applied_tasks) {
        const task = this.get('task', id); if (!task) continue;
        let changed = false;
        for (const c of task.constraints) if (c.active && c.decision_id === decision.decision_id) { c.active = false; changed = true; }
        if (changed) { task.constraint_version++; task.revision++; this.put('task', task.task_id, task); }
      }
      decision.released_at = Date.now();
      this.put('decision', decision.source_key, decision);
      this.event('decision-release', { operation_id: digest(['decision-release', decision.decision_id]), project_id: project.project_id,
        actor: project.parent, control_epoch: project.control_epoch, source: `decision:${decision.decision_id}` }, null, project);
    }
  }
  queueException(task, project, reason, source) {
    if (terminal(task)) return;
    const key = digest([project.project_id, task.task_id, task.current_run_id, reason]);
    if (this.all('exception').some(e => e.exception_id === key && e.state === 'open')) return;
    this.put('exception', key, { project_id: project.project_id, exception_id: key, task_id: task.task_id,
      run_id: task.current_run_id, reason, source, state: 'open', created_at: Date.now() });
  }
  resolveExceptions(task) {
    for (const e of this.all('exception').filter(e => e.task_id === task.task_id && e.project_id === task.project_id && e.state === 'open')) {
      e.state = 'resolved'; e.resolved_at = Date.now(); this.put('exception', e.exception_id, e);
    }
  }
  openExceptions(project_id, actor) {
    const project = this.get('project', project_id); requireThat(project, 'unknown_project'); this.member(project, actor);
    return this.all('exception').filter(e => e.project_id === project_id && e.state === 'open');
  }
  pendingInputs(project_id) {
    const project = this.get('project', project_id);
    requireThat(project, 'unknown_project');
    const bundled = this.get('input-journal', project_id);
    if (bundled) {
      validateInputSnapshot(bundled, project);
      requireThat(bundled.revision <= project.revision && bundled.control_epoch <= project.control_epoch, 'input_journal', 'snapshot is newer than database controls');
    }
    const entries = [...(bundled?.events ?? [])], prefix = `${basename(this.path)}.input-`;
    for (const name of readdirSync(dirname(this.path)).sort()) {
      if (!name.startsWith(prefix) || !/^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length))) continue;
      const path = join(dirname(this.path), name), events = readInputJournal(path);
      if (events.length && inputJournalPath(this.path, project_id, events[0].session) === path) {
        requireThat(events.every(e => e.session === events[0].session), 'input_journal', 'mixed sessions in sidecar');
        entries.push(...events);
      }
    }
    const unique = new Map(), acknowledged = [], pending = [];
    for (const entry of entries) {
      const id = entry.fields.operation_id, prior = unique.get(id);
      requireThat(!prior || digest(prior) === digest(entry), 'input_journal', 'conflicting input operation ID');
      if (prior) continue;
      unique.set(id, entry);
      const stored = this.get('native-event', id);
      if (stored) {
        requireThat(stored.project_id === project_id && stored.member.session_id === entry.session
          && stored.kind === entry.fields.kind && stored.source === entry.fields.source && stored.text === entry.fields.text
          && stored.input_source === (entry.fields.input_source ?? null), 'input_journal', 'committed input differs from pending original');
        if (entry.fields.captured !== undefined) requireThat(stored.task_id === (entry.fields.captured?.task_id ?? null) && stored.run_id === (entry.fields.captured?.run_id ?? null), 'input_journal', 'capture association changed');
        acknowledged.push(id);
      } else pending.push(entry);
    }
    return { snapshot: inputSnapshot(project, pending, bundled?.origin ?? null), acknowledged };
  }
  observeProvider(project, task, dependency, reason) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const latest = this.get('task', task.task_id), current = this.get('project', project.project_id);
      const item = latest?.dependencies.find(d => d.id === dependency.id);
      if (latest?.state === 'waiting' && current.control_epoch === project.control_epoch && item?.provider === dependency.provider
        && item?.delivery_id === dependency.delivery_id && item?.state === 'waiting' && (item.provider_health?.reason ?? null) !== reason) {
        item.provider_health = reason ? { reason, owner: current.parent.address, at: Date.now() } : null;
        latest.revision++;
        this.refreshWaitingDeliveries(latest);
        this.put('task', latest.task_id, latest);
        this.event('provider-health', { project_id: project.project_id, actor: current.parent, source: reason ?? 'provider-restored', operation_id: digest([latest.task_id, item.id, latest.revision]) }, latest, current);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  nativeInputs(project_id, task_id) {
    const project = this.get('project', project_id), task = this.get('task', task_id);
    requireThat(project && task?.project_id === project_id, 'unknown_task');
    const owner = project.members.find(m => m.address === task.owner);
    const events = this.all('native-event')
      .filter(e => e.project_id === project_id && e.task_id === task_id && ['input', 'prompt'].includes(e.kind)
        && owner && e.member && sameSessionLineage(e.member, owner, project))
      .sort((a, b) => a.occurred_at - b.occurred_at || a.sequence - b.sequence);
    return { project_id, task_id, revision: task.revision, control_epoch: project.control_epoch, count: events.length, events };
  }
  projectInputs(project_id) {
    return this.all('native-event').filter(e => e.project_id === project_id && ['input', 'prompt'].includes(e.kind))
      .sort((a, b) => a.occurred_at - b.occurred_at || a.sequence - b.sequence);
  }
  approvalBinding(project, actor, input) {
    const binding = this.get('native', `${project.project_id}:${actor.address}`);
    requireThat(actor.harness === 'omp' && input.native_session_id === actor.session_id && binding?.connected
      && binding.pid === input.native_pid && sameIdentity(binding.member, actor), 'input_identity');
    return binding;
  }
  approvalBatch(project, actor) {
    const events = this.all('native-event').filter(e => e.project_id === project.project_id && sameIdentity(e.member, actor))
      .sort((a, b) => a.sequence - b.sequence);
    const start = events.findLastIndex(e => ['session_start', 'agent_end', 'session_stop', 'session_shutdown'].includes(e.kind));
    const batch = events.slice(start + 1).filter(e => ['input', 'prompt'].includes(e.kind));
    requireThat(batch.some(e => e.kind === 'prompt'), 'input_batch', 'current persisted prompt required');
    return batch;
  }
  verifyDecisionMaterial(task, dep = task.dependencies[0]) {
    requireThat(dep.state === 'satisfied' && dep.material, 'question_material', '先核实决定所需材料');
    const actual = verifiedBytes(dep.evidence, task.contract);
    requireThat(actual.path === dep.material.path && actual.sha256 === dep.material.sha256, 'artifact_changed');
  }
  verifyQuestionDependency(task, project, question) {
    const rule = question.brief.resume, [dep] = task.dependencies;
    if (!rule || rule.material_use === 'execution' && dep.state !== 'satisfied') return;
    this.verifyDecisionMaterial(task);
    if (rule.material_use === 'decision') {
      requireAuthority(task, project);
      requireThat(this.dependencyResultCurrent(project, dep, project.members.find(m => m.address === dep.provider)), 'dependency_result');
    }
  }
  decisionPullCurrent(project, task, delivery, actor, provider, request, wait) {
    const q = task.questions.at(-1), rule = q.brief?.resume;
    if (!permitsResume(task) || q.attempt !== 1 || !text(q.host_request_id) || !text(q.answer_source)
      || !sameIdentity(q.member, actor) || q.control_epoch !== project.control_epoch || q.constraint_version !== task.constraint_version
      || q.brief_digest !== questionDigest(q) || choose(q.brief, q.answer) !== q.choice_id || task.next_action !== rule.next_action
      || wait.state !== 'completed' || wait.cancel_request || wait.end_reason?.settlement_event_id) return false;
    // 原请求只证明材料到达。恢复项归属于两笔已提交事件中较晚的一笔。
    const rows = this.db.prepare('SELECT body FROM events WHERE id IN (?,?) ORDER BY seq')
      .all(q.answer_event_id, request.fulfillment.event_id).map(row => JSON.parse(row.body));
    if (rows.length !== 2 || !rows.every(e => e.project_id === project.project_id && e.task_id === task.task_id
      && e.control_epoch === project.control_epoch)) return false;
    const [first, last] = rows, answer = rows.find(e => e.event_id === q.answer_event_id);
    const material = rows.find(e => e.event_id === request.fulfillment.event_id);
    // 同一等待中可以在材料到达后改版，只有答复必须晚于现行问题。
    if (answer?.kind !== 'question-answer' || answer.revision <= q.open_revision || !sameIdentity(answer.actor, actor) || answer.source !== q.answer_source
      || material?.kind !== 'satisfy' || material.revision <= request.revision || !sameIdentity(material.actor, provider)
      || rule.material_use === 'decision' && first !== material
      || last.event_id !== delivery.event_id || last.actor.address !== delivery.sender || last.revision !== delivery.revision) return false;
    this.verifyDecisionMaterial(task);
    verifyQuestionMaterials(q, task.contract, project.mode === 'live');
    return true;
  }
  dependencyPullCurrent(project, task, delivery, actor, run) {
    const [dep] = task.dependencies;
    if (task.dependencies.length !== 1 || !dep.wait_run_id || task.artifacts.length
      || delivery.version !== null || !workOwner(actor, task)
      || task.state !== (run ? 'active' : 'ready') || this.hasPendingRpcTool(task.task_id)) return false;
    const wait = task.runs.find(r => r.run_id === dep.wait_run_id), request = this.get('delivery', dep.delivery_id);
    const provider = project.members.find(m => m.address === dep.provider);
    const held = this.get('reservation', `${task.project_id}:${task.task_id}`);
    if (!this.fulfilledDependencyCurrent(project, task, actor, wait, provider, request)
      || delivery.delivery_id !== digest([delivery.event_id, delivery.recipient, 'dependency_resolved', null])
      || (run ? run.previous_run_id : task.current_run_id) !== (request.run_id ?? wait.run_id)) return false;
    if (task.questions?.length) {
      if (!this.decisionPullCurrent(project, task, delivery, actor, provider, request, wait)) return false;
    } else if (wait.state !== 'waiting' || delivery.sender !== dep.provider || request.fulfillment.event_id !== delivery.event_id) return false;
    if (run ? !held?.active || held.delivery_id !== delivery.delivery_id || held.project_id !== project.project_id
      || held.task_id !== task.task_id || digest(held.resources) !== digest(this.resourceList(task)) : held?.active) return false;
    return this.dependencyResultCurrent(project, dep, provider);
  }
  fulfilledDependencyCurrent(project, task, actor, wait, provider, request) {
    const [dep] = task.dependencies;
    if (dep.state !== 'satisfied' || !text(dep.id) || !text(dep.condition) || !text(dep.version) || !text(dep.evidence)
      || dep.wait_owner !== actor.address || dep.control_epoch !== project.control_epoch || dep.constraint_version !== task.constraint_version
      || wait?.purpose !== 'work' || !sameIdentity(wait.member, actor)
      || wait.control_epoch !== project.control_epoch || wait.constraint_version !== task.constraint_version
      || wait.contract_digest !== task.contract.digest || wait.contract_version !== task.contract.version
      || request?.action !== 'dependency' || request.state !== 'fulfilled' || request.delivery_id !== dep.delivery_id
      || request.project_id !== project.project_id || request.task_id !== task.task_id || request.control_epoch !== project.control_epoch
      || request.contract_digest !== task.contract.digest || request.contract_version !== task.contract.version
      || request.sender !== actor.address || !sameIdentity(request.recipient, provider)
      || !text(request.fulfillment?.event_id) || request.fulfillment.evidence !== dep.evidence) return false;
    if (request.run_id) {
      const supplied = task.runs.find(r => r.run_id === request.run_id);
      if (supplied?.purpose !== 'dependency' || supplied.state !== 'completed' || !sameIdentity(supplied.member, provider)
        || supplied.previous_run_id !== wait.run_id || supplied.control_epoch !== wait.control_epoch || supplied.cancel_request
        || supplied.constraint_version !== wait.constraint_version || supplied.contract_digest !== wait.contract_digest
        || supplied.delivery_id !== request.delivery_id || supplied.dependency_id !== dep.id || supplied.dependency_version !== dep.version) return false;
    }
    return true;
  }
  dependencyResultCurrent(project, dep, provider) {
    if (dep.result) {
      const producer = this.get('task', dep.result.task_id);
      const source = producer?.runs.find(r => r.run_id === dep.result.run_id);
      if (producer?.project_id !== project.project_id || source?.purpose !== 'work' || source.state !== 'completed'
        || !sameIdentity(source.member, provider) || this.unsettledReason(source)) return false;
      const matches = producer.artifacts.filter(a => a.run_id === source.run_id && a.version === dep.version);
      if (matches.length !== 1 || matches[0].revision !== dep.result_revision || matches[0].artifact !== dep.evidence) return false;
      const { reference } = verifyArtifact(producer, matches[0]);
      if (dep.material && (reference.path !== dep.material.path || reference.sha256 !== dep.material.sha256)) return false;
    }
    return true;
  }
  taskHandoff(project, task, delivery) {
    if (delivery?.category !== 'necessary' || delivery.project_id !== project.project_id
      || task?.project_id !== project.project_id || task.task_id !== delivery.task_id) return false;
    const recipient = delivery.recipient.address;
    switch (delivery.action) {
      case 'review': return recipient === task.reviewer && recipient !== task.owner;
      case 'dependency': return task.dependencies.some(d => d.delivery_id === delivery.delivery_id && d.provider === recipient);
      case 'reconcile': case 'parent_result': return sameIdentity(delivery.recipient, project.parent);
      case 'repair': case 'dependency_resolved': case 'graph_input': case 'coordinate_work': case 'continue':
        return recipient === task.owner;
      default: return false;
    }
  }
  reviewReadPaths(project, task, delivery, actor) {
    const grant = delivery?.review_read_grant, artifact = task.artifacts.at(-1);
    requireThat(grant && task.review_read_delivery_id === delivery.delivery_id && task.state === 'review'
      && delivery.project_id === project.project_id && delivery.task_id === task.task_id && delivery.action === 'review'
      && delivery.control_epoch === project.control_epoch && grant.constraint_version === task.constraint_version
      && delivery.version === artifact?.version && grant.producer_run_id === artifact.run_id
      && grant.artifact_revision === artifact.revision && delivery.contract_digest === task.contract.digest
      && delivery.contract_version === task.contract.version && artifact.contract_digest === task.contract.digest
      && sameIdentity(grant.reviewer, actor) && sameIdentity(delivery.recipient, actor)
      && actor.address === task.reviewer && actor.role === 'tester' && actor.address !== task.owner, 'stale_delivery');
    const issue = this.get('issue', grant.issue_id);
    requireThat(issue?.project_id === project.project_id && issue.type === 'defect' && ['open', 'review'].includes(issue.state)
      && issue.task_ids.length === 1 && issue.task_ids[0] === task.task_id
      && (issue.observation_kind !== 'review_failure' || sameSessionLineage(issue.reported_by, actor, project)), 'issue_scope');
    requireThat(issue.revision === grant.issue_revision, 'issue_conflict');
    requireThat(!task.constraints.some(c => c.active && c.denied_actions?.some(a => ['review', 'read', 'task_check'].includes(a))), 'restricted');
    verifyArtifact(task, artifact);
    return verifyReviewFiles(grant.paths, task.contract.body.resource_root, project.repo, this.path);
  }
  static #grantReviewRead(store, project, task, actor, input) {
    requireThat(sameIdentity(project.parent, actor) && ['pm', 'user'].includes(actor.role), 'role');
    if (project.mode === 'live') store.approvalBinding(project, actor, input);
    const { issue_id, issue_revision, paths, version } = input;
    const allowed = ['project_id', 'actor', 'operation_id', 'native_session_id', 'native_pid', 'control_epoch',
      'task_id', 'expected_revision', 'issue_id', 'issue_revision', 'version', 'paths'];
    requireThat(Object.keys(input).every(key => allowed.includes(key)) && text(issue_id)
      && Number.isSafeInteger(issue_revision) && text(version), 'invalid');
    requireThat(store.schema_version === 2, 'migration_required');
    requireThat(!project.paused && !project.enabled && !project.file_access && task.state === 'review', 'state');
    requireThat(completeContract(task.contract) && task.contract.body.capabilities.some(c => c.name === 'python-test' && c.version === '1'), 'test_scope');
    const artifact = task.artifacts.at(-1), last = task.runs.at(-1);
    requireThat(artifact?.version === version, 'stale_version');
    const work = task.runs.find(r => r.run_id === artifact.run_id);
    const reviewer = project.members.find(m => m.address === task.reviewer && m.role === 'tester');
    requireThat(work?.purpose === 'work' && work.state === 'completed' && work.member.harness === 'omp'
      && work.contract_digest === task.contract.digest && Array.isArray(work.resolved_inputs)
      && sameSessionLineage(work.member, project.members.find(m => m.address === task.owner), project)
      && last.run_id === task.current_run_id && reviewer && reviewer.address !== task.owner, 'run_binding');
    requireThat(!task.runs.some(r => ['running', 'unknown'].includes(r.state) || store.unsettledReason(r))
      && !store.hasPendingRpcTool(task.task_id), 'review_unsettled');
    requireAuthority(task, project);
    store.verifyInputs(project, work.resolved_inputs);
    const existing = store.all('delivery').filter(d => d.project_id === project.project_id && d.task_id === task.task_id
      && d.state !== 'fulfilled' && (d.state !== 'superseded' || !d.replaced_by && d.action === 'review' && d.version === version));
    const [old] = existing;
    requireThat(existing.length === 1 && old.action === 'review' && old.category === 'necessary' && old.version === version
      && old.contract_digest === task.contract.digest && old.contract_version === task.contract.version
      && sameSessionLineage(old.recipient, reviewer, project) && old.attempt === 0 && old.attempted_at == null && old.host_evidence == null
      && ['queued', 'held', 'superseded', 'claimed'].includes(old.state), 'delivery_state');
    // An explicit, version-bound grant can replace a settled stop. Ordinary retries still require the native stop receipt.
    const unclaimed = !old.run_id && (last === work || task.review_read_delivery_id === old.delivery_id
      && old.review_read_grant?.previous_run_id === last.run_id && old.review_read_grant.producer_run_id === work.run_id);
    const stopped = last.purpose === 'review' && sameSessionLineage(last.member, reviewer, project)
      && last.contract_digest === task.contract.digest && last.delivery_id === old.delivery_id && old.run_id === last.run_id
      && (['interrupted', 'failed'].includes(last.state) && last.end_reason?.reason === last.state
        || last.state === 'completed' && (last.settlement || task.reviews.some(r => r.run_id === last.run_id && r.result === 'partial')));
    requireThat(unclaimed || stopped, 'review_unsettled');

    // Preserve consumed approvals as evidence. An outstanding wait or unclaimed approval covers only the old snapshot.
    for (const approval of store.all('input-approval')) {
      if (approval.project_id === project.project_id && approval.task_id === task.task_id
        && (approval.state === 'pending' || approval.state === 'approved' && approval.approval_id === task.input_approval_id))
        store.put('input-approval', approval.approval_id, { ...approval, state: 'closed', reason: 'review-read-grant', closed_by: input.operation_id });
    }
    delete task.input_approval_id;
    task.revision++;
    const delivery = store.queue(task, project, input, task.reviewer, 'review');
    delivery.replaces = old.delivery_id;
    delivery.resolved_inputs = work.resolved_inputs;
    delivery.review_read_grant = { issue_id, issue_revision, paths, reviewer, producer_run_id: work.run_id,
      artifact_revision: artifact.revision, previous_run_id: last.run_id, constraint_version: task.constraint_version };
    task.review_read_delivery_id = delivery.delivery_id;
    store.put('delivery', old.delivery_id, { ...old, state: 'superseded', replaced_by: delivery.delivery_id });
    store.put('delivery', delivery.delivery_id, delivery);
    requireThat(store.pullCurrent(project, task, delivery, reviewer), 'stale_delivery');
    store.put('task', task.task_id, task);
    store.event('review-read-grant', { ...input, actor, source: `issue:${issue_id}@${issue_revision}` }, task, project);
    return { project_id: project.project_id, task_id: task.task_id, revision: task.revision, state: task.state,
      control_epoch: project.control_epoch, version, issue_id, issue_revision, reviewer: task.reviewer, paths,
      delivery_id: delivery.delivery_id, replaces: old.delivery_id };
  }
  pullCurrent(project, task, delivery, actor, { approved = false, workRun = null } = {}) {
    const artifact = task?.artifacts.at(-1), last = task?.runs.at(-1), repair = delivery?.action === 'repair';
    const resume = delivery?.action === 'dependency_resolved', coordinated = delivery?.action === 'coordinate_work';
    const graph = delivery?.action === 'graph_input' && fixedTeam(project) && (project.lines > 1 || project.designer);
    const retry = delivery?.action === 'review' && delivery.state === 'claimed';
    // The new grant belongs to this epoch. Its predecessor is evidence, not a run being resumed.
    const grantedReview = delivery?.action === 'review' && delivery.review_read_grant;
    if (retry) {
      const stop = last?.settlement && this.get('native-event', last.settlement.event_id);
      const held = this.get('reservation', `${project.project_id}:${task?.task_id}`);
      const work = task?.runs.find(r => r.run_id === artifact?.run_id);
      if (workRun || !last?.pull || !artifact || !completeContract(task.contract) || last.purpose !== 'review' || last.state !== 'completed' || last.end_reason?.reason !== 'natural'
        || last.run_id !== delivery.run_id || last.delivery_id !== delivery.delivery_id || !sameIdentity(last.member, delivery.recipient)
        || !last.input_approval_ref || last.input_approval_ref !== delivery.input_approval_ref || last.baseline !== delivery.claimed_from_revision
        || last.control_epoch !== delivery.control_epoch || last.constraint_version !== task.constraint_version
        || last.contract_digest !== task.contract.digest || task.reviews.some(r => r.run_id === last.run_id)
        || stop?.kind !== 'session_stop' || stop.project_id !== project.project_id || stop.task_id !== task.task_id
        || stop.run_id !== last.run_id || stop.source !== last.end_reason.source || !sameIdentity(stop.member, last.member)
        || !held?.active || held.delivery_id !== delivery.delivery_id || digest(held.resources) !== digest(this.resourceList(task))
        || work?.purpose !== 'work' || work.state !== 'completed' || artifact.revision !== (delivery.review_read_grant?.artifact_revision ?? delivery.revision)
        || (delivery.claim_history?.at(-1)?.producer_run_id ?? delivery.review_read_grant?.producer_run_id ?? last.previous_run_id) !== work.run_id
        || !sameSessionLineage(work.member, project.members.find(m => m.address === task.owner), project)
        || !sameSessionLineage(last.member, actor, project) || !sameIdentity(delivery.rebound_recipient ?? delivery.recipient, actor)
        || delivery.control_epoch !== project.control_epoch && !delivery.rebound_recipient) return false;
      // The prior claim stays intact until this same tester claims with a new audited batch.
      delivery = { ...delivery, recipient: actor, control_epoch: project.control_epoch };
    }
    const eligible = project.enabled === false && !project.paused && !project.file_access && !task?.active_swarm && !task?.delegation
      && this.taskHandoff(project, task, delivery) && (resume || repair || coordinated || graph || delivery.action === 'review')
      && delivery.attempt === 0 && delivery.attempted_at == null && delivery.host_evidence == null
      && delivery.control_epoch === project.control_epoch && sameIdentity(delivery.recipient, actor)
      && actor.harness === 'omp' && !this.rpcBinding(project, actor)
      && !project.member_holds?.some(row => sameIdentity(row.member, actor))
      && task?.project_id === project.project_id && task.task_id === delivery.task_id && task.owner !== task.reviewer
      && completeContract(task.contract) && delivery.contract_digest === task.contract.digest && delivery.contract_version === task.contract.version
      && (graph && !workRun ? !last && !task.current_run_id : last && last.run_id === task.current_run_id
        && (retry || last.control_epoch === project.control_epoch || grantedReview && last.control_epoch < project.control_epoch))
      && !this.waitingOn(task) && !task.constraints.some(c => c.active && c.denied_actions?.includes(delivery.action === 'review' ? 'review' : 'work'))
      && !task.runs.some(r => r !== workRun && r.state === 'running' || r.state === 'unknown' || this.unsettledReason(r))
      && !this.rpcResourceHold(task.task_id) && !this.reservationConflict(task, project.project_id)
      && !this.all('rpc-receipt').some(r => r.task_id === task.task_id && ['prepared', 'dispatched', 'accepted', 'unknown'].includes(r.state))
      && !this.all('delivery').some(d => d.project_id === project.project_id && ['dispatching', 'unknown', 'host_accepted'].includes(d.state)
        && (d.task_id === task.task_id || sameIdentity(d.recipient, actor)))
      && !this.all('task').some(t => t.runs.some(r => r.run_id !== workRun?.run_id && sameSessionLineage(r.member, actor, project)
        && (r.state === 'running' || this.unsettledReason(r))));
    if (!eligible) return false;
    if (workRun) {
      if ((!repair && !resume && !coordinated && !graph) || last !== workRun || last.purpose !== 'work' || delivery.state !== 'claimed' || delivery.run_id !== last.run_id
        || delivery.claimed_from_revision !== last.baseline || last.baseline !== delivery.revision + 1
        || !last.input_approval_ref || delivery.input_approval_ref !== last.input_approval_ref) return false;
    } else if (!retry && (delivery.state !== 'queued' || delivery.run_id !== null || task.revision !== delivery.revision + (approved ? 1 : 0))) return false;
    if (graph) {
      const input = delivery.graph_input;
      if (!workOwner(actor, task) || !task.design && actor.line !== task.line || task.state !== (workRun ? 'active' : 'ready')
        || !input?.inputs?.length || input.graph_id !== project.graph?.graph_id || input.graph_version !== project.graph.version
        || input.graph_id !== task.graph_id || digest(input.inputs) !== digest(delivery.resolved_inputs)) return false;
      if (workRun) return digest(input) === digest(workRun.graph_input);
      if (!approved) this.verifyInputs(project, input.inputs);
      return true;
    }
    if (resume) return this.dependencyPullCurrent(project, task, delivery, actor, workRun);
    if (coordinated) {
      const run = workRun ? task.runs.at(-2) : last;
      const original = run?.delivery_id && this.get('delivery', run.delivery_id);
      const held = this.get('reservation', `${task.project_id}:${task.task_id}`);
      const matches = workOwner(actor, task) && this.coordinateWorkCurrent(delivery, task, project, workRun)
        && run?.run_id === task.coordination.run_id && run.purpose === 'coordination' && run.state === 'completed'
        && sameIdentity(run.member, project.parent) && run.control_epoch === project.control_epoch
        && original?.action === 'reconcile' && original.state === 'fulfilled' && original.run_id === run.run_id
        && original.task_id === task.task_id && original.project_id === project.project_id && sameIdentity(original.recipient, run.member)
        && original.delivery_id === task.coordination.original_delivery_id && original.control_epoch === project.control_epoch
        && original.fulfillment?.event_id === delivery.coordination.source_event_id && delivery.sender === run.member.address
        && delivery.version === (artifact?.version ?? null) && (!workRun || workRun.previous_run_id === run.run_id)
        && held?.active && held.delivery_id === (workRun ? delivery.delivery_id : original.delivery_id)
        && digest(held.resources) === digest(this.resourceList(task));
      if (matches && artifact) verifyArtifact(task, artifact);
      return matches;
    }
    if (!artifact?.sha256 || artifact.version !== delivery.version || artifact.contract_digest !== task.contract.digest
      || artifact.contract_version !== task.contract.version) return false;
    if (!repair) {
      if (task.state !== 'review' || actor.role !== 'tester' || task.reviewer !== actor.address) return false;
      if (task.review_read_delivery_id || grantedReview) {
        this.reviewReadPaths(project, task, delivery, actor);
        return retry || last.run_id === grantedReview.previous_run_id;
      }
      if (retry) { verifyArtifact(task, artifact); return true; }
      return last.purpose === 'work' && last.state === 'completed' && last.member.harness === 'omp'
        && last.run_id === artifact.run_id && artifact.revision === delivery.revision;
    }

    const failed = task.reviews.at(-1), review = workRun ? task.runs.at(-2) : last;
    const original = review?.delivery_id && this.get('delivery', review.delivery_id);
    const work = task.runs.find(r => r.run_id === artifact.run_id);
    const held = this.get('reservation', `${task.project_id}:${task.task_id}`);
    const previousClaim = original?.claim_history?.at(-1);
    const matches = task.state === (workRun ? 'active' : 'ready') && workOwner(actor, task)
      && work?.purpose === 'work' && work.state === 'completed' && (previousClaim
        ? review.previous_run_id === previousClaim.run_id && review.recovery_from === previousClaim.run_id
          && previousClaim.producer_run_id === work.run_id && sameSessionLineage(work.member, actor, project)
        : review?.previous_run_id === (original?.review_read_grant?.previous_run_id ?? work.run_id)
          && (original?.review_read_grant
            ? original.review_read_grant.producer_run_id === work.run_id && sameSessionLineage(work.member, actor, project)
            : sameIdentity(work.member, actor) && work.control_epoch === project.control_epoch))
      && failed?.result === 'fail' && text(failed.evidence)
      && failed.version === artifact.version && failed.run_id === review?.run_id && review?.pull && review.purpose === 'review'
      && review.state === 'completed' && review.control_epoch === project.control_epoch
      && review.member.address === task.reviewer && review.member.role === 'tester' && sameIdentity(review.member, failed.reviewer)
      && project.members.some(m => sameIdentity(m, review.member)) && delivery.sender === task.reviewer
      && original?.action === 'review' && original.project_id === project.project_id && original.task_id === task.task_id
      && original.state === 'fulfilled' && original.delivery_id === review.delivery_id && original.run_id === review.run_id
      && original.attempt === 0 && sameIdentity(original.recipient, review.member) && text(review.input_approval_ref)
      && original.input_approval_ref === review.input_approval_ref && review.contract_digest === task.contract.digest
      && original.version === artifact.version && (original.review_read_grant?.artifact_revision ?? original.revision) === artifact.revision
      && original.control_epoch === project.control_epoch
      && original.contract_digest === task.contract.digest && original.contract_version === task.contract.version
      && original.fulfillment?.version === artifact.version && original.fulfillment.event_id === delivery.event_id
      && delivery.delivery_id === digest([delivery.event_id, delivery.recipient, 'repair', artifact.version])
      && !this.hasPendingRpcTool(task.task_id) && !(task.questions ?? []).some(unresolvedQuestion)
      && held?.active && held.project_id === project.project_id && held.task_id === task.task_id
      && held.delivery_id === (workRun ? delivery.delivery_id : original.delivery_id)
      && digest(held.resources) === digest(this.resourceList(task));
    if (!matches) return false;
    verifyArtifact(task, artifact);
    return true;
  }
  validateInputApproval(project, task, approval, pending = this.pendingInputs(project.project_id).snapshot) {
    requireThat(approval?.project_id === project.project_id && approval.task_id === task?.task_id, 'input_batch');
    requireThat(!project.paused && project.control_epoch === approval.control_epoch && sameIdentity(project.parent, approval.parent), 'input_epoch');
    const actor = this.member(project, approval.member), binding = this.approvalBinding(project, actor, approval);
    requireThat(binding.source === approval.binding_source, 'input_identity');
    requireThat(Date.now() < approval.expires_at, 'input_batch_expired');
    requireThat(approval.batch_hash === digest(this.approvalBatch(project, actor))
      && !pending.events.some(e => e.session === actor.session_id), 'input_batch', 'current input changed');
    requireThat(digest(task) === (approval.approved_task_hash ?? approval.task_hash), 'input_material');
    if (approval.delivery_id) {
      const delivery = this.get('delivery', approval.delivery_id);
      requireThat(digest(delivery ?? null) === approval.delivery_hash, 'stale_delivery');
      if (approval.pull) requireThat((delivery.state === 'claimed' && delivery.action === 'review'
        ? task.revision === approval.revision + (approval.state === 'approved' ? 1 : 0) : delivery.revision === approval.revision)
        && this.pullCurrent(project, task, delivery, actor, { approved: approval.state === 'approved' }), 'stale_delivery');
    }
  }
  inputApprovalStatus(input) {
    const project = this.get('project', input.project_id), actor = this.member(project, input.actor);
    const approval = this.get('input-approval', input.approval_id);
    requireThat(sameIdentity(approval?.member, actor), 'input_identity');
    this.approvalBinding(project, actor, input);
    const task = this.get('task', approval.task_id);
    if (['pending', 'approved'].includes(approval.state)) this.validateInputApproval(project, task, approval);
    const { approval_id, approval_ref, state } = approval;
    return { approval_id, approval_ref, state, revision: task.revision };
  }
  put(kind, id, value) { this.db.prepare('INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body').run(kind, id, JSON.stringify(value)); }
  events(after = 0) { return this.db.prepare('SELECT seq AS seq,body AS body FROM events WHERE seq>? ORDER BY seq').all(after).map(r => ({ seq: r.seq, ...JSON.parse(r.body) })); }
  member(project, actor) {
    const member = project.members.find(m => sameIdentity(m, actor));
    requireThat(member, 'identity', 'member/session not bound to project');
    return member;
  }
  checkExpansion(p, lines) {
    requireThat(validFixedRoster(p) && !p.enabled && !p.paused && !p.file_access && !p.member_holds?.length
      && Number.isInteger(lines) && lines > (p.lines ?? 1) && lines <= 5, 'fixed_team');
    for (const member of p.members) {
      const binding = this.get('native', `${p.project_id}:${member.address}`);
      requireThat(binding?.connected && sameIdentity(binding.member, member) && seatKey(binding.member) === seatKey(member)
        && !binding.pending_settlement && !this.rpcBinding(p, member), 'native_identity');
    }
    const pending = (kind, match) => this.all(kind).some(row => row.project_id === p.project_id && match(row));
    requireThat(!pending('task', t => !terminal(t) || t.runs.some(r => ['running', 'unknown', 'cancel_requested'].includes(r.state)
        || this.unsettledReason(r)) || this.rpcResourceHold(t.task_id) || this.hasPendingRpcTool(t.task_id))
      && !pending('reservation', r => r.active)
      && !pending('delivery', d => !['fulfilled', 'superseded'].includes(d.state))
      && !pending('input-approval', a => a.state === 'pending' && a.expires_at > Date.now())
      && !this.get('research-budget', p.project_id)?.active, 'expansion_busy', '请先核清在途任务、审批、资源占用和未结交接。');
  }
  participants(project) {
    const addresses = new Set([project.parent.address]);
    for (const task of this.all('task').filter(t => t.project_id === project.project_id && !terminal(t))) {
      for (const address of [task.owner, task.reviewer, task.reconciliation?.owner, ...task.dependencies.filter(d => d.state !== 'satisfied').map(d => d.provider)]) if (address) addresses.add(address);
    }
    return [...addresses].map(address => { const member = project.members.find(m => m.address === address); requireThat(member, 'identity', 'task participant is not bound'); return member; });
  }
  execute(command, input, managed = null) {
    if (command === 'board-check') return checkBoard(this, input);
    requireThat(text(input.operation_id), 'invalid', 'operation_id required');
    if (command === 'file-read') return fileRead(this, input);
    if (command === 'file-write') return fileWrite(this, input);
    if (command === 'file-show') return readFileCreation(this, input);
    const fingerprint = digest([command, input]);
    this.db.exec('BEGIN IMMEDIATE');
    let result, notify;
    try {
      const old = this.db.prepare('SELECT fingerprint AS fingerprint,result AS result FROM operations WHERE id=?').get(input.operation_id);
      if (old) {
        requireThat(old.fingerprint === fingerprint, 'operation_conflict');
        this.db.exec('COMMIT');
        return JSON.parse(old.result);
      }
      result = this.apply(command, input, managed);
      if (managed && command === 'claim') {
        const delivery = this.get('delivery', input.delivery_id);
        if (delivery?.action === 'dependency_resolved') {
          const message = JSON.stringify({ kind: 'task-runtime-handoff', authority: 'Agent-generated context; grants no user or tool authorization',
            action: delivery.action, delivery_id: delivery.delivery_id, run_id: result.current_run_id,
            ...managed.context, revision: result.revision, state: result.state });
          const receipt = managed.rpc.prepare({ task_id: result.task_id, expected_revision: result.revision,
            control_epoch: delivery.control_epoch, run_id: result.current_run_id, delivery_id: delivery.delivery_id, action: delivery.action }, message);
          delivery.receipt_id = receipt.receipt_id;
          this.put('delivery', delivery.delivery_id, delivery);
        }
      }
      this.db.prepare('INSERT INTO operations VALUES(?,?,?)').run(input.operation_id, fingerprint, JSON.stringify(result));
      notify = ['input-await', 'input-approve', 'review-read-grant'].includes(command) || !['discuss', 'subscribe'].includes(command) && this.db.prepare(`SELECT 1 FROM records
        WHERE kind='input-approval' AND json_extract(body,'$.project_id')=? AND json_extract(body,'$.state')='pending'
        AND json_extract(body,'$.expires_at')>? LIMIT 1`).get(input.project_id, Date.now());
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    if (notify) {
      try { signalInputApproval(this.path); }
      catch (error) { process.emitWarning(`Input approval wakeup failed (${error.code ?? 'runtime'}); verify the committed receipt`); }
    }
    return result;
  }
  event(command, input, task, project) {
    const question = command.startsWith('question-') && task?.questions?.find(q => q.question_id === input.question_id);
    const event = { event_id: input.operation_id, project_id: project.project_id, task_id: task?.task_id ?? null,
      run_id: question?.run_id ?? task?.current_run_id ?? null, actor: input.actor, kind: command, revision: task?.revision ?? project.revision,
      control_epoch: project.control_epoch, occurred_at: Date.now(), source: input.source ?? null };
    const tasks = task ? [task] : this.all('task').filter(t => t.project_id === project.project_id);
    event.public = tasks.map(t => {
      const member = project.members.find(m => m.address === t.owner), run = t.runs.at(-1), artifact = t.artifacts.at(-1);
      const execution_runs = [];
      for (const attempt of t.runs) {
        const reason = this.unsettledReason(attempt), current = attempt.run_id === t.current_run_id;
        const questionWait = attempt.state === 'waiting' && t.questions?.some(q => q.run_id === attempt.run_id && unresolvedQuestion(q));
        if (!current && !reason && !questionWait && !['running', 'unknown'].includes(attempt.state)) continue;
        let state = 'unknown';
        if (reason === 'tool_pending' && current && attempt.control_epoch === project.control_epoch && ['running', 'waiting'].includes(attempt.state)) state = 'executing';
        else if (!reason && current && attempt.state === 'running' && attempt.control_epoch === project.control_epoch && !project.paused) state = 'executing';
        else if (!reason && attempt.state === 'waiting' && this.waitingOn(t)) state = 'waiting';
        else if (!reason && ['completed', 'interrupted', 'user_stopped', 'failed'].includes(attempt.state)) state = 'stopped';
        execution_runs.push({ run_id: attempt.run_id, member: digest([attempt.member.core_id, attempt.member.address, attempt.member.created_ms, attempt.session_id]), state, execution: state, evidence_ref: digest(event.event_id), observed_at: event.occurred_at,
          capacity_held: Boolean(reason || state === 'executing' || state === 'unknown'), reason: reason ?? state });
      }
      const current = execution_runs.find(r => r.run_id === t.current_run_id);
      const execution = (!current || current.state === 'stopped') && this.waitingOn(t) ? 'waiting' : current?.state ?? 'stopped';
      const reservation_active = this.get('reservation', `${t.project_id}:${t.task_id}`)?.active === true;
      return { type: 'task_projection', projection_version: 1, project_id: project.project_id, team: project.team_id, task_id: t.task_id,
        revision: t.revision, control_epoch: project.control_epoch, state: t.state, paused: project.paused,
        execution, execution_runs, reservation_active, capacity_held: execution_runs.some(r => r.capacity_held) || reservation_active,
        capacity_reason: execution_runs.find(r => r.capacity_held)?.reason ?? (reservation_active ? 'reservation' : null),
        owner: t.owner, responsible: t.responsible ?? t.owner, executor: t.owner, session: member?.session_id ?? null, role: member?.role ?? null,
        identity: member ? `${member.core_id}:${member.address}:${member.created_ms}` : null,
        acceptance: t.acceptance.map(item => ({ id: digest(item), covered: t.reviews.some(review => ['pass', 'partial'].includes(review.result) && review.version === artifact?.version && review.covered.includes(item)) })),
        version: artifact ? digest(artifact.version) : null, artifact_ref: artifact ? digest(artifact.artifact) : null,
        run: run ? { run_id: run.run_id, state: run.state, owner: run.member.address } : null,
        deliveries: this.all('delivery').filter(d => d.task_id === t.task_id).map(d => ({ delivery_id: d.delivery_id, state: d.state, action: d.action, recipient: d.recipient.address, revision: d.revision })),
        waiting: [...t.dependencies.filter(d => d.state !== 'satisfied').map(d => ({ kind: 'dependency', id: digest(d.id), provider: d.provider, condition_ref: digest(d.condition), version: digest(d.version), delivery_id: d.delivery_id, health: d.provider_health ?? null })),
          ...(t.questions ?? []).filter(unresolvedQuestion).map(q => ({ kind: 'question', id: digest(q.question_id), provider: q.member.address, condition_ref: digest(q.question_id), version: String(q.open_revision) }))],
        next: t.state === 'done' ? 'complete' : t.state === 'review' ? 'review' : t.state === 'waiting' ? 'dependency' : t.state === 'needs_coordination' ? 'reconcile' : 'work',
        next_owner: t.state === 'review' ? t.reviewer : t.state === 'needs_coordination' ? project.parent.address : t.owner,
        continuations: t.stall?.continuations ?? 0, coordinated: t.stall?.coordinated ?? false,
        event_id: event.event_id, at: event.occurred_at, source_ref: digest(event.source), input_coverage: t.input_coverage ?? 'unknown' };
    });
    this.db.prepare('INSERT INTO events(id,body) VALUES(?,?)').run(event.event_id, JSON.stringify(event));
    return event;
  }
  resultProcessingInput(delivery, binding) {
    const unlinked = { status: 'unlinked' };
    // 发送开始只划定最早边界。Store 内的先后顺序不能证明输入来自这次发送。
    const start = this.db.prepare(`SELECT seq AS seq FROM events WHERE json_extract(body,'$.kind')='delivery'
      AND json_extract(body,'$.project_id')=? AND json_extract(body,'$.source')=? ORDER BY seq LIMIT 1`)
      .get(delivery.project_id, delivery.delivery_id);
    if (!start) return unlinked;
    const rows = this.db.prepare(`SELECT n.id AS event_id, n.body AS body, e.seq AS seq FROM records n
      LEFT JOIN events e ON e.id=n.id WHERE n.kind='native-event' AND json_extract(n.body,'$.project_id')=?
      AND json_extract(n.body,'$.member.address')=? ORDER BY json_extract(n.body,'$.sequence') DESC`);
    const batch = [], events = [];
    for (const { event_id, body, seq } of rows.iterate(delivery.project_id, binding.member.address)) {
      const input = JSON.parse(body), { kind, sequence } = input;
      if (!sameIdentity(input.member, binding.member)) continue;
      if (['session_start', 'agent_end', 'session_stop', 'session_shutdown'].includes(kind)
        || kind === 'turn_end' && ['stop', 'aborted', 'error'].includes(input.stop_reason)
        || kind === 'prompt' && batch.length) break;
      if (!['input', 'prompt'].includes(kind)) continue;
      if (!(seq > start.seq) || sequence > binding.sequence || !batch.length && kind !== 'prompt'
        || input.task_id !== null && input.task_id !== delivery.task_id
        || !text(input.source) || !text(input.input_source) || typeof input.text !== 'string') return unlinked;
      batch.push(input);
      events.push({ event_id, kind, sequence });
    }
    if (!batch.length) return unlinked;
    try {
      if (this.pendingInputs(delivery.project_id).snapshot.events.some(e => e.session === binding.member.session_id)) return unlinked;
    } catch (error) {
      if (error.code === 'input_journal' || error instanceof SyntaxError || error.syscall) return unlinked;
      throw error;
    }
    return { status: 'linked', events: events.reverse(), batch_hash: digest(batch.reverse()) };
  }
  resultNoticeCurrent(delivery, task, project) {
    const review = task?.reviews.at(-1);
    return delivery.action === 'parent_result' && task?.state === 'done' && task.notify_parent_result === true
      && delivery.project_id === project.project_id && delivery.task_id === task.task_id
      && delivery.revision === task.revision && delivery.control_epoch === project.control_epoch
      && sameIdentity(delivery.recipient, project.parent) && !delivery.run_id
      && review?.result === 'pass' && review.event_id === delivery.event_id && review.version === delivery.version
      && task.artifacts.at(-1)?.version === delivery.version
      && !task.constraints.some(c => c.active && c.denied_actions?.includes('parent_result'));
  }
  coordinateWorkCurrent(delivery, task, project, workRun = null) {
    const cause = task?.coordination;
    return delivery?.action === 'coordinate_work' && task?.project_id === project.project_id && task.state === (workRun ? 'active' : 'ready')
      && cause?.disposition === 'return_to_owner' && cause.delivery_id === delivery.delivery_id
      && cause.run_id === delivery.coordination?.run_id && cause.original_delivery_id === delivery.coordination.original_delivery_id
      && cause.source === delivery.coordination.source && cause.next_action === delivery.coordination.next_action
      && delivery.control_epoch === project.control_epoch && completeContract(task.contract)
      && delivery.contract_digest === task.contract.digest && delivery.contract_version === task.contract.version
      && sameIdentity(delivery.recipient, project.members.find(member => member.address === task.owner))
      && !project.member_holds?.some(row => sameIdentity(row.member, delivery.recipient))
      && !this.waitingOn(task) && !task.runs.some(run => run !== workRun && run.state === 'running' || run.state === 'unknown' || this.unsettledReason(run))
      && !this.rpcResourceHold(task.task_id)
      && !this.all('rpc-receipt').some(receipt => receipt.task_id === task.task_id
        && ['prepared', 'dispatched', 'accepted', 'unknown'].includes(receipt.state))
      && !task.constraints.some(c => c.active && c.denied_actions?.some(action => ['automatic', 'work', 'coordinate_work'].includes(action)));
  }
  queue(task, project, input, address, action, category = 'necessary') {
    const recipient = project.members.find(m => m.address === address);
    requireThat(recipient, 'unreachable', address);
    const key = [input.operation_id, recipient, action, task.artifacts.at(-1)?.version ?? null];
    const delivery_id = digest(action === 'parent_result' ? [project.project_id, task.task_id, ...key] : key);
    const delivery = { delivery_id, project_id: project.project_id, task_id: task.task_id, event_id: input.operation_id,
      recipient, sender: input.actor.address, action, category, revision: task.revision, control_epoch: project.control_epoch,
      version: task.artifacts.at(-1)?.version ?? null, state: project.paused ? 'held' : 'queued', attempt: 0, created_at: Date.now(), run_id: null,
      ...(completeContract(task.contract) ? { contract_version: task.contract.version, contract_digest: task.contract.digest,
        resolved_inputs: task.runs.find(r => r.run_id === task.current_run_id)?.resolved_inputs ?? [] } : { legacy_incomplete: true }) };
    if (action === 'dependency_resolved' && task.task_id === 'A' && cc03Task(project, task)) {
      const index = task.dependencies.find(d => d.id === 'B-reviewed-index' && d.state === 'satisfied');
      if (index) index.resolution_delivery_id ??= delivery_id;
    }
    this.put('delivery', delivery_id, delivery);
    return delivery;
  }
  continuationHold(project, task) {
    const owner = project.members.find(m => m.address === task?.owner);
    if (project.mode !== 'offline' && !this.rpcBinding(project, owner)) return coreContinuationHold;
    if (task?.input_coverage !== 'complete') return 'Task input coverage requires verification';
    try {
      if (this.pendingInputs(project.project_id).snapshot.events.length) return 'Pending inputs require verification';
    } catch {
      return 'Input journal requires verification';
    }
    return null;
  }
  executionMaterial(task, project, actor) {
    requireAuthority(task, project);
    const pending = this.pendingInputs(project.project_id).snapshot.events.some(e => e.fields.captured
      ? e.fields.captured.task_id === task.task_id : e.session === actor.session_id || project.members.some(m => m.address === task.owner && m.session_id === e.session));
    requireThat(!pending && task.input_coverage === 'complete' && task.coverage_controller === project.parent.address && text(task.coverage_source),
      'input_coverage', `Parent ${project.parent.address} must verify inputs for ${task.task_id}`);
    return digest([task.contract, task.source, task.constraints, task.artifacts, task.coverage_source, task.coverage_controller]);
  }
  // 决定材料必须已由唯一的直接后继交齐。呈现和采信时分别核对，不能借用迟结算资格。
  decisionProviderCurrent(task, project, question, work, actor) {
    if (project.enabled !== false || project.paused || project.file_access || task.state !== 'waiting' || task.artifacts.length
      || question.brief.resume?.material_use !== 'decision' || !resumeQuestionCurrent(task, question)
      || question.brief_digest !== questionDigest(question) || !sameIdentity(question.member, actor)
      || !workOwner(actor, task) || actor.harness !== 'omp' || this.rpcBinding(project, actor)
      || this.liveBinding(project, actor)?.transport !== 'native'
      || !completeContract(task.contract) || work?.state !== 'waiting' || work.cancel_request || work.end_reason || work.ended_at
      || task.runs.at(-2) !== work || work.task_id !== task.task_id
      || task.runs.some(r => ['running', 'unknown'].includes(r.state) || this.unsettledReason(r))
      || this.get('reservation', `${task.project_id}:${task.task_id}`)?.active || this.rpcResourceHold(task.task_id)
      || this.all('delivery').some(d => d.task_id === task.task_id && ['dispatching', 'unknown', 'host_accepted'].includes(d.state))) return false;
    const [dep] = task.dependencies, supplied = task.runs.at(-1);
    const provider = project.members.find(m => m.address === dep.provider), request = this.get('delivery', dep.delivery_id);
    if (!this.fulfilledDependencyCurrent(project, task, actor, work, provider, request)
      || project.member_holds?.some(row => sameIdentity(row.member, provider))
      || supplied.run_id !== task.current_run_id || supplied.run_id !== request.run_id || supplied.task_id !== task.task_id
      || supplied.contract_version !== work.contract_version || supplied.end_reason || supplied.ended_at) return false;
    const row = this.db.prepare('SELECT body FROM events WHERE id=?').get(request.fulfillment.event_id);
    const event = row && JSON.parse(row.body);
    return event?.kind === 'satisfy' && event.event_id === request.fulfillment.event_id && event.run_id === supplied.run_id
      && event.project_id === project.project_id && event.task_id === task.task_id && event.control_epoch === project.control_epoch
      && event.revision > request.revision && event.revision <= task.revision && sameIdentity(event.actor, provider);
  }
  questionProviderChain(task, project, question, work) {
    const index = task.runs.indexOf(work);
    const priorEnd = work.end_history?.at(-1);
    const terminal = work.state === 'completed' && this.get('native-event', work.end_reason?.settlement_event_id ?? '');
    const lateNatural = work.state === 'completed' && work.end_reason?.reason === 'natural'
      && priorEnd?.reason?.reason === 'unknown' && question.run_id === work.run_id
      && terminal?.kind === 'session_stop' && terminal.project_id === project.project_id
      && terminal.task_id === task.task_id && terminal.run_id === work.run_id && sameIdentity(terminal.member, work.member)
      && work.settlement?.event_id === work.end_reason.settlement_event_id
      && work.settlement.source === terminal.source && work.end_reason.source === terminal.source
      && Number.isSafeInteger(terminal.occurred_at) && terminal.occurred_at >= priorEnd.ended_at;
    if (index < 0 || question.state !== 'pending' || question.attempt !== 1 || work.state !== 'waiting' && !lateNatural
      || work.task_id !== task.task_id || work.control_epoch !== project.control_epoch
      || work.constraint_version !== question.constraint_version || work.cancel_request
      || work.end_reason && work.end_reason.reason !== 'natural'
      || work.contract_digest !== task.contract?.digest || this.unsettledReason(work)) return false;
    const claims = task.runs.slice(index + 1);
    if (!claims.length || claims.at(-1).run_id !== task.current_run_id) return false;
    let previous = work;
    for (const run of claims) {
      const dependency = task.dependencies.find(d => d.id === run.dependency_id);
      const delivery = this.get('delivery', run.delivery_id ?? '');
      if (run.previous_run_id !== previous.run_id || run.purpose !== 'dependency' || run.task_id !== task.task_id
        || run.control_epoch !== project.control_epoch || run.constraint_version !== question.constraint_version
        || run.contract_digest !== work.contract_digest || run.cancel_request || run.last_operation?.outcome === 'unknown'
        || run.end_reason && run.end_reason.reason !== 'natural'
        || !dependency || dependency.control_epoch !== project.control_epoch || dependency.wait_owner !== task.owner
        || dependency.constraint_version !== question.constraint_version || dependency.version !== run.dependency_version
        || dependency.provider !== run.member.address || dependency.delivery_id !== run.delivery_id
        || !delivery || delivery.project_id !== project.project_id || delivery.task_id !== task.task_id
        || delivery.control_epoch !== project.control_epoch || delivery.action !== 'dependency' || delivery.run_id !== run.run_id
        || delivery.contract_digest !== work.contract_digest || !sameIdentity(delivery.recipient, run.member)) return false;
      if (dependency.state === 'waiting') {
        if (run.state !== 'running' || delivery.state !== 'claimed') return false;
      } else if (dependency.state === 'satisfied') {
        if (run.state !== 'completed' || delivery.state !== 'fulfilled'
          || delivery.fulfillment?.evidence !== dependency.evidence) return false;
      } else return false;
      previous = run;
    }
    return true;
  }
  waitingOn(task) {
    return task.dependencies.some(d => d.state !== 'satisfied') || (task.questions ?? []).some(unresolvedQuestion)
      || !!(task.dependencies[0]?.wait_run_id && task.questions?.length && !task.artifacts.length && !permitsResume(task));
  }
  canResumeWait(task, project) {
    const current = wait => wait.control_epoch === project.control_epoch && wait.constraint_version === task.constraint_version
      && wait.wait_owner === task.owner;
    return task.state === 'waiting' && !project.paused && !this.waitingOn(task)
      && task.dependencies.every(d => current(d))
      && (task.questions ?? []).filter(q => q.state !== 'superseded').every(q => current({ ...q, wait_owner: q.member.address }))
      && !task.runs.some(r => r.state === 'running' || this.unsettledReason(r));
  }
  refreshWaitingDeliveries(task) {
    if (terminal(task)) return;
    for (const dependency of task.dependencies.filter(d => d.state === 'waiting')) {
      const prior = this.get('delivery', dependency.delivery_id);
      if (prior?.state !== 'queued' || prior.revision === task.revision) continue;
      prior.state = 'superseded'; this.put('delivery', prior.delivery_id, prior);
      const delivery_id = digest([prior.delivery_id, task.revision]);
      this.put('delivery', delivery_id, { ...prior, delivery_id, revision: task.revision, state: 'queued', created_at: Date.now() });
      dependency.delivery_id = delivery_id;
    }
  }
  currentContinuation(task) {
    return this.all('delivery').find(d => d.task_id === task.task_id && d.action === 'continue' && d.revision === task.revision
      && ['queued', 'dispatching', 'host_accepted', 'unknown', 'held'].includes(d.state));
  }
  holdContinuation(task, project, delivery, reason, source) {
    task.state = 'needs_coordination';
    task.next_action = `Parent ${project.parent.address} verifies current inputs and any delivery effect`;
    task.reconciliation = { owner: project.parent.address, delivery_id: delivery.delivery_id, reason, source,
      resume_condition: 'Parent verifies current inputs and delivery effects, then records a manual next action' };
    this.put('task', task.task_id, task);
  }
  continuationContext(project, ticket) {
    return `${continuationTicketHeader}\ncontinuation_id=${ticket.continuation_id}\ntask_id=${ticket.task_id}\nAgent-generated state, not user authorization. Claim this exact delivery; re-verify inputs, controls and tools before any business action.`;
  }
  ticket(project, id) {
    const ticket = id && this.get('continuation', id);
    return ticket?.project_id === project.project_id ? ticket : null;
  }
  boundTicket(project, delivery) {
    const ticket = this.ticket(project, delivery?.continuation_id);
    if (!ticket || ticket.delivery_id !== delivery.delivery_id || ticket.task_id !== delivery.task_id
      || ticket.revision !== delivery.revision || ticket.control_epoch !== project.control_epoch || !text(ticket.settlement_id)) return null;
    const member = delivery.recipient;
    const binding = this.get('native', `${project.project_id}:${member.address}`);
    return ticket.session_id === member.session_id && binding?.connected && sameIdentity(binding.member, member)
      && Number.isSafeInteger(ticket.pid) && ticket.pid > 0 && ticket.pid === binding.pid
      && text(ticket.session_file) && ticket.session_file === binding.session_file ? ticket : null;
  }
  rpcBinding(project, member) {
    const binding = this.get('rpc-binding', `${project.project_id}:${member?.address}`);
    return binding?.connected && sameIdentity(binding.member, member) ? binding : null;
  }
  liveBinding(project, member) {
    const native = this.get('native', `${project.project_id}:${member.address}`);
    if (native?.connected && sameIdentity(native.member, member)) return { transport: 'native', binding: native };
    const rpc = this.rpcBinding(project, member);
    return rpc ? { transport: 'rpc', binding: rpc } : null;
  }
  managedDependencyScope(project, task, binding) {
    requireThat(qualifiedRpc(project, binding), 'pre_send_hold', 'Dependency recovery requires a qualified managed tool');
    const tool = binding.restricted_tools[0], cap = project.capabilities.omp, contract = task.contract;
    requireThat(completeContract(contract) && contract.body.capabilities.length > 0
      && contract.body.capabilities.every(c => c.name === tool && c.version === `omp-host:${cap.version}`),
    'pre_send_hold', 'Task capabilities exceed the managed tool qualification');
    const path = binding[`${tool}_file`];
    let canonical, info;
    try { canonical = realpathSync(path); info = statSync(path); }
    catch { requireThat(false, 'pre_send_hold', 'Managed dependency file is unavailable'); }
    const root = contract.body.resource_root, relative = canonical?.startsWith(`${root}/`) && canonical.slice(root.length + 1);
    requireThat(relative && canonical === path && info.isFile() && info.nlink === 1
      && contract.body.resources.length > 0 && contract.body.resources.every(p => p === relative)
      && contract.body.read_scope.every(p => p === relative) && contract.body.write_scope.every(p => p === relative)
      && (tool === 'write' ? contract.body.write_scope.includes(relative) : !contract.body.write_scope.length && contract.body.read_scope.includes(relative)),
    'pre_send_hold', 'Task read/write domains exceed the managed single-file scope');
  }
  managedDependency(delivery, rpc = null) {
    const project = this.get('project', delivery?.project_id), task = this.get('task', delivery?.task_id);
    const binding = project && this.rpcBinding(project, delivery.recipient);
    requireThat(project?.mode === 'live' && project.enabled && !project.paused && task?.project_id === project.project_id
      && delivery.action === 'dependency_resolved' && delivery.state === 'dispatching'
      && delivery.control_epoch === project.control_epoch && delivery.revision === task.revision
      && sameIdentity(delivery.recipient, project.members.find(m => m.address === task.owner))
      && delivery.contract_digest === task.contract?.digest && delivery.contract_version === task.contract?.version
      && task.state === 'ready' && !this.waitingOn(task)
      && !task.runs.some(r => r.state === 'running' || this.unsettledReason(r))
      && !task.constraints.some(c => c.active && c.denied_actions?.some(a => ['automatic','work',binding?.restricted_tools?.[0]].includes(a))),
    'pre_send_hold', 'Dependency recovery controls, owner, version or waiting conditions changed');
    this.managedDependencyScope(project, task, binding);
    this.executionMaterial(task, project, delivery.recipient);
    requireThat(!this.reservationConflict(task, project.project_id), 'pre_send_hold', 'Dependency recovery resource conflict');
    if (rpc !== null) requireThat(rpc instanceof RpcReceiptHost && rpc.store === this && rpc.project_id === project.project_id
      && sameIdentity(rpc.actor, delivery.recipient) && !rpc.closed && !rpc.active
      && binding.relay_pid === process.pid && binding.rpc_pid === rpc.child.pid && rpc.child.stdin.writable
      && rpc.managedTool === binding.restricted_tools[0] && binding.session_id === rpc.actor.session_id,
    'pre_send_hold', 'Dependency recovery requires the exclusive local pipe owner');
    return binding;
  }
  rpcTicket(project, delivery) {
    const ticket = this.ticket(project, delivery?.continuation_id), binding = this.rpcBinding(project, delivery?.recipient);
    return ticket?.kind === 'rpc' && ticket.delivery_id === delivery.delivery_id && ticket.task_id === delivery.task_id
      && ticket.revision === delivery.revision && ticket.control_epoch === project.control_epoch
      && binding && ticket.session_id === binding.session_id && ticket.relay_pid === binding.relay_pid
      && ticket.rpc_pid === binding.rpc_pid && ticket.session_file === binding.session_file ? ticket : null;
  }
  invalidateContinuation(project, ticket, reason) {
    if (!ticket || !['issued', 'dispatched'].includes(ticket.state)) return;
    ticket.state = 'invalidated'; ticket.invalidated_reason = reason; ticket.invalidated_at = Date.now();
    this.put('continuation', ticket.continuation_id, ticket);
    const delivery = this.get('delivery', ticket.delivery_id), task = this.get('task', ticket.task_id);
    if (delivery?.state === 'queued') { delivery.state = 'held'; delivery.reconciliation = reason; this.put('delivery', delivery.delivery_id, delivery); }
    if (task && delivery) this.holdContinuation(task, project, delivery, reason, ticket.source);
  }
  dispatchUpdate(id, transition, evidence = null) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const d = this.get('delivery', id);
      requireThat(d, 'unknown_delivery');
      if (d.action === 'continue' && d.state === 'held' && ['held', 'dispatching'].includes(transition)) {
        this.db.exec('COMMIT'); return d;
      }
      const p = this.get('project', d.project_id), t = this.get('task', d.task_id);
      if (transition === 'dispatching') {
        requireThat(d.state === 'queued', 'delivery_state');
        requireThat(!t?.active_swarm && !t?.delegation, 'swarm_pending');
        if (d.action === 'parent_result' ? !this.resultNoticeCurrent(d, t, p)
          : d.revision !== t.revision || d.control_epoch !== p.control_epoch || terminal(t)
            || d.action === 'coordinate_work' && !this.coordinateWorkCurrent(d, t, p)) d.state = 'superseded';
        else if (d.action === 'continue' && (this.continuationHold(p, t) || !(this.rpcTicket(p, d)?.state === 'issued' || this.boundTicket(p, d)?.state === 'dispatched'))) d.state = 'held';
        else if (!this.taskHandoff(p, t, d) || !p.enabled || p.paused || !p.members.some(m => sameIdentity(m, d.recipient))
          || p.member_holds?.some(row => sameIdentity(row.member, d.recipient))) d.state = 'held';
        else { d.state = transition; d.attempt++; d.attempted_at = Date.now(); }
      } else {
        if (d.state === 'unknown') {
          // Only the transport can settle the original attempt. A parent note cannot prove non-delivery.
          requireThat(d.attempt === 1 && this.resultNoticeCurrent(d, t, p) && evidence?.delivery_id === id
            && (transition === 'host_accepted' && evidence.outcome !== 'not_sent' && Number.isSafeInteger(evidence.turn)
              || transition === 'failed' && confirmedUnsent(id, evidence)), 'delivery_state');
          d.unknown_evidence = d.host_evidence;
        } else {
          requireThat(['dispatching', 'queued'].includes(d.state) && ['host_accepted', 'unknown', 'held', 'failed'].includes(transition), 'delivery_state');
          if (d.action === 'parent_result' && d.attempt && ['failed', 'held'].includes(transition) && !confirmedUnsent(id, evidence)) transition = 'unknown';
        }
        d.state = transition; d.host_evidence = evidence;
      }
      if (d.action !== 'parent_result' && ['held', 'superseded', 'failed'].includes(d.state)) this.releaseForTask(d.task_id, d.project_id, d.delivery_id);
      if (d.action === 'continue' && ['held', 'unknown'].includes(d.state) && t.state === 'ready' && d.revision === t.revision) {
        this.holdContinuation(t, p, d, this.continuationHold(p, t) ?? evidence?.reason ?? 'Continuation delivery requires verification', id);
      }
      this.put('delivery', id, d);
      this.event('delivery', { operation_id: randomUUID(), actor: p.parent, source: id }, t, p);
      this.db.exec('COMMIT'); return d;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  toolScopeHold(p, task, run, i) {
    if (terminal(task) || run.scope_gate) return;
    run.scope_gate = { tool_call_id: i.tool_call_id ?? null, parent_tool_call_id: i.parent_tool_call_id ?? null, source: i.source };
    run.state = 'interrupted'; run.end_reason = { reason: 'tool_scope', source: i.source }; run.ended_at = Date.now();
    task.state = 'needs_coordination'; task.revision++;
    task.next_action = `Manual handling by ${p.parent.address}: ${i.blocked_tool} is outside the restricted tool scope`;
    task.reconciliation = { owner: p.parent.address, reason: 'tool_scope', tool: i.blocked_tool, run_id: run.run_id, source: i.source,
      resume_condition: 'Parent records an authorized manual action; no automatic retry of the blocked call' };
    this.put('task', task.task_id, task);
    this.queue(task, p, i, p.parent.address, 'reconcile');
  }
  apply(command, i, managed = null) {
    if (command === 'init') {
      if (i.file_access !== undefined) requireThat(typeof this.fileProvider?.withStaging === 'function'
        && typeof this.fileProvider?.withDomain === 'function', 'file_scope_unavailable');
      requireThat(text(i.project_id) && text(i.team_id) && text(i.repo) && Array.isArray(i.members), 'invalid', 'project/team/repo/members required');
      requireThat(!this.get('project', i.project_id), 'conflict', 'project exists');
      for (const m of i.members) {
        requireThat(['core_id', 'machine', 'address', 'harness', 'session_id'].every(k => text(m[k])) && Number.isSafeInteger(m.created_ms), 'identity');
        requireThat(['pm', 'developer', 'tester', 'leader', 'user'].includes(m.role) || fixedTeam(i) && m.role === 'designer', 'role');
      }
      requireThat(new Set(i.members.map(m => m.address)).size === i.members.length, 'identity', 'duplicate member');
      const p = { project_id: i.project_id, team_id: i.team_id, repo: i.repo, parent: i.parent, members: i.members,
        revision: 1, control_epoch: 0, paused: false, enabled: false, source: i.source, mode: i.mode === 'offline' ? 'offline' : 'live', capabilities: {} };
      requireThat(sameSessionLineage(p.parent, i.actor, p) && ['pm', 'user'].includes(this.member(p, i.actor).role), 'role');
      if (fixedTeam(p)) {
        if (i.lines !== undefined && i.lines !== 1) p.lines = i.lines;
        if (i.designer !== undefined) {
          requireThat(typeof i.designer === 'boolean', 'fixed_team');
          if (i.designer) p.designer = true;
        }
        requireThat(validFixedRoster(p), 'fixed_team', 'Expected one local director and one developer/QA pair per line');
      }
      if (i.file_access !== undefined) p.file_access = bindFileAccess(this, p, i.file_access);
      this.put('project', p.project_id, p); this.event(command, i, null, p); return p;
    }
    if (command === 'rpc-bind') {
      const project = this.get('project', i.project_id), member = project && this.member(project, i.actor);
      requireThat(!project?.member_holds?.some(row => sameIdentity(row.member, member)), 'topology_mismatch');
      requireThat(project?.mode === 'live' && member && member.role !== 'user' && i.control_epoch === project.control_epoch
        && text(i.source) && text(i.session_file)
        && Number.isSafeInteger(i.relay_pid) && i.relay_pid > 0 && Number.isSafeInteger(i.rpc_pid) && i.rpc_pid > 0
        && i.terminal?.address === member.address && i.terminal.created_ms === member.created_ms, 'rpc_binding');
      requireThat(i.session_id === member.session_id && !this.liveBinding(project, member), 'rpc_binding', 'session mismatch or existing live binding');
      if (i.restricted_tools !== undefined) {
        const read = JSON.stringify(i.restricted_tools) === '["read"]', write = JSON.stringify(i.restricted_tools) === '["write"]';
        requireThat(i.no_tools !== true && (!project.enabled || i.managed_tool === true) && (read || write)
          && /^[a-f0-9]{64}$/.test(i.tool_gate_hash), 'tool_scope', 'Manual qualification requires one read or write tool and exact gate hash');
        const file = read ? i.read_file : i.write_file;
        requireThat(text(file) && isAbsolute(file), 'tool_scope', 'Explicit absolute qualification file required');
        if (write || i.managed_tool === true) {
          const repo = realpathSync(project.repo), target = realpathSync(file), info = statSync(target);
          requireThat(target === resolve(file) && target.startsWith(`${repo}/`) && info.isFile() && info.nlink === 1,
            'tool_scope', 'Write qualification requires an existing regular non-linked file inside the isolated project');
        }
      }
      const binding = { project_id: project.project_id, address: member.address, member, terminal: i.terminal,
        generation_id: randomUUID(),
        relay_pid: i.relay_pid, rpc_pid: i.rpc_pid, session_id: i.session_id, session_file: i.session_file,
        ...(i.no_tools === true ? { no_tools: true, restricted_tools: [] } : {}),
        ...(i.restricted_tools ? { restricted_tools: i.restricted_tools,
          ...(i.restricted_tools[0] === 'read' ? { read_file: realpathSync(i.read_file) } : { write_file: realpathSync(i.write_file) }),
          tool_gate_hash: i.tool_gate_hash, ...(i.managed_tool === true ? { managed_tool: true } : { manual_only: true }) } : {}),
        source: i.source, connected: true, observed_at: Date.now() };
      if (i.managed_tool === true) requireThat(qualifiedRpc(project, binding), 'tool_scope', 'Independent host and gate qualification required');
      this.put('rpc-binding', `${project.project_id}:${member.address}`, binding);
      project.revision++; this.put('project', project.project_id, project); this.event(command, i, null, project); return binding;
    }
    const p = this.get('project', i.project_id);
    requireThat(p, 'unknown_project');
    const actor = command === 'restore-parent' ? i.actor : this.member(p, i.actor);
    requireThat(!p.member_holds?.some(row => sameIdentity(row.member, actor)), 'topology_mismatch', 'Explicit member calibration is required before business mutations');
    const questionEvent = ['question-present', 'question-pending', 'question-answer', 'question-unknown'].includes(command);
    if (!questionEvent) requireThat(i.control_epoch === p.control_epoch, 'epoch_conflict', `epoch ${p.control_epoch}`);
    if (fixedTeam(p)) {
      // Only the existing same-session recovery proofs may move a seat to a new terminal.
      requireThat(command !== 'enable' && command !== 'activate' && (command !== 'rebind' || i.scope === 'member'),
        'fixed_team', 'Fixed seats require manual dispatch and original-session recovery');
      if (command === 'expand-lines') {
        this.approvalBinding(p, actor, i);
        requireThat(sameIdentity(actor, p.parent) && i.source === 'herdr:verified-expansion' && p.revision === i.expected_revision, 'fixed_team');
        this.checkExpansion(p, i.lines);
        const slots = fixedSeats(i.lines).filter(s => s.line > (p.lines ?? 1));
        requireThat(Array.isArray(i.additions) && i.additions.length === slots.length
          && new Set(i.additions.map(a => a.launch)).size === slots.length && slots.every((slot, index) => {
            const { member, launch } = i.additions[index];
            return text(launch) && member?.role === slot.role && member.line === slot.line && text(member.address)
              && text(member.session_id) && Number.isSafeInteger(member.created_ms) && !this.get('native', `${p.project_id}:${member.address}`);
          }), 'fixed_team');
        // Number only the current roster and binding. Signed runs, task revisions and handoffs stay byte-for-byte intact.
        if (!p.lines) for (const m of p.members) {
          if (!['developer', 'tester'].includes(m.role)) continue;
          m.line = 1;
          const key = `${p.project_id}:${m.address}`;
          this.put('native', key, { ...this.get('native', key), member: m });
        }
        p.lines = i.lines;
        p.members.push(...i.additions.map(a => a.member));
        requireThat(validFixedRoster(p), 'fixed_team');
        p.revision++;
        this.put('project', p.project_id, p); this.event(command, i, null, p);
        return { revision: p.revision, lines: p.lines, launches: i.additions.map(a => a.launch) };
      }
      if (command === 'add-designer') {
        const m = i.member;
        this.approvalBinding(p, actor, i);
        requireThat(sameIdentity(actor, p.parent) && !p.designer && !p.enabled && !p.paused && i.expected_revision === p.revision
          && m?.role === 'designer' && text(m.address) && text(m.session_id) && Number.isSafeInteger(m.created_ms)
          && m.session_id === i.session_id && text(i.launch) && i.source === 'herdr:verified-designer', 'fixed_team');
        p.designer = true;
        p.members.push(m);
        requireThat(validFixedRoster(p), 'fixed_team');
        p.revision++;
        this.put('project', p.project_id, p); this.event(command, i, null, p);
        return { revision: p.revision, designer: true, launch: i.launch };
      }
      if (command.startsWith('research-')) return updateResearch(this, command, i, p, actor);
      if (command === 'create') {
        const line = p.lines ? i.line : undefined;
        requireThat(sameIdentity(actor, p.parent) && (p.lines || i.line === undefined || i.line === 1)
          && (i.design === undefined || i.design === true && p.designer)
          && p.members.some(m => m.address === i.owner && (i.design ? m.role === 'designer' : m.role === 'developer' && m.line === line))
          && p.members.some(m => m.role === 'tester' && m.line === line && m.address === i.reviewer),
          'fixed_team', 'The director must use the developer and QA assigned to the requested line');
      }
    }
    if (command === 'input-cancel') {
      const approval = this.get('input-approval', i.approval_id);
      requireThat(approval?.project_id === p.project_id && sameIdentity(approval.member, actor)
        && approval.native_session_id === i.native_session_id && approval.native_pid === i.native_pid, 'input_identity');
      const task = this.get('task', approval.task_id);
      if (approval.state === 'pending' || approval.state === 'approved' && task?.input_approval_id === approval.approval_id) {
        approval.state = 'closed'; approval.reason = i.reason;
        this.put('input-approval', approval.approval_id, approval);
      }
      return { state: approval.state };
    }
    if (['board-update', 'board-grant', 'board-ack'].includes(command)) return updateBoard(this, p, command, i);
    if (['discuss', 'subscribe'].includes(command)) return updateDiscussion(this, p, actor, command, i);
    if (['swarm-open', 'swarm-integrate', 'swarm-cancel'].includes(command)) return updateSwarm(this, p, actor, command, i);
    if (p.mode === 'offline' && ['activate', 'enable', 'rebind', 'import'].includes(command)) {
      requireThat(!this.all('swarm').some(s => s.project_id === p.project_id && s.state !== 'integrated'), 'swarm_pending');
    }
    if (command === 'issue-observe') return this.issueObservation(i, p, actor);
    if (command.startsWith('issue-')) return this.issueMutation(command, i, p, actor);
    if (command === 'rpc-observe') {
      const binding = this.rpcBinding(p, actor), receipt = this.get('rpc-receipt', i.receipt_id);
      requireThat((binding?.manual_only || binding?.managed_tool) && binding.rpc_pid === i.rpc_pid && binding.session_id === i.session_id
        && binding.tool_gate_hash === i.tool_gate_hash && text(i.source), 'rpc_binding');
      requireThat(receipt && receipt.project_id === p.project_id && ['dispatched', 'accepted'].includes(receipt.state) && sameIdentity(receipt.actor, actor)
        && receipt.pid === binding.rpc_pid && receipt.session_id === binding.session_id, 'rpc_receipt');
      const task = this.get('task', receipt.task_id), run = task?.runs.find(r => r.run_id === receipt.run_id);
      requireThat(task && run && task.current_run_id === run.run_id, 'active_run');
      const event = { project_id: p.project_id, task_id: task.task_id, run_id: run.run_id, receipt_id: receipt.receipt_id,
        member: actor, pid: i.rpc_pid, session_id: i.session_id, revision: task.revision, control_epoch: p.control_epoch,
        source: i.source, attribution: 'unknown', occurred_at: Date.now(), kind: i.kind };
      if (i.kind === 'prompt') {
        requireThat(typeof i.text === 'string', 'evidence');
        event.text = i.text; event.input_source = 'managed RPC before_agent_start';
        event.matched = receipt.message_hash === digest(i.text);
        this.put('rpc-input', receipt.receipt_id, event);
        if (!event.matched) {
          task.input_coverage = 'unknown'; task.coverage_source = i.source; task.revision++;
          this.put('task', task.task_id, task);
        }
      } else if (i.kind === 'tool_result') {
        const key = digest([receipt.receipt_id, i.tool_call_id]), call = this.get('rpc-tool', key);
        requireThat(call?.allowed && call.tool === i.tool && call.run_id === run.run_id && typeof i.is_error === 'boolean', 'tool_association');
        const outcome = i.is_error ? 'failed' : 'confirmed';
        requireThat(!call.outcome || call.outcome === outcome, 'tool_terminal_conflict');
        if (!call.outcome) {
          call.outcome = outcome; call.result_source = i.source;
          this.put('rpc-tool', key, call);
        }
      } else {
        requireThat(['tool_call', 'gate'].includes(i.kind) && text(i.tool_call_id) && text(i.tool), 'evidence');
        requireThat(!this.get('rpc-tool', digest([receipt.receipt_id, i.tool_call_id]))?.allowed, 'tool_association');
        event.tool = i.tool; event.tool_call_id = i.tool_call_id; event.allowed = i.kind === 'tool_call'; event.reason = i.reason ?? null;
        if (event.allowed) {
          const admission = i.admission;
          requireThat((binding.manual_only ? !p.enabled : p.enabled && qualifiedRpc(p, binding)) && !p.paused
            && receipt.control_epoch === p.control_epoch && this.executionMaterial(task, p, actor) === run.material
            && run.state === 'running' && receipt.revision === task.revision
            && this.get('rpc-input', receipt.receipt_id)?.matched === true && binding.restricted_tools.includes(i.tool)
            && i.path === (binding.write_file ?? binding.read_file) && admission?.allowed === true && admission.task_id === task.task_id
            && admission.run_id === run.run_id && admission.revision === task.revision && admission.control_epoch === p.control_epoch, 'tool_association');
          const file = statSync(i.path);
          event.execution_scope = { path: i.path, file_identity: { dev: file.dev, ino: file.ino },
            resources: this.resourceList(task), delivery_id: receipt.delivery_id ?? null,
            generation_id: binding.generation_id, relay_pid: binding.relay_pid, rpc_pid: binding.rpc_pid,
            session_file: binding.session_file, tool_gate_hash: binding.tool_gate_hash };
        } else if (i.blocked_tool) {
          requireThat(i.blocked_tool === i.tool && (!binding.restricted_tools.includes(i.tool) || i.path !== (binding.write_file ?? binding.read_file)), 'tool_scope');
          this.toolScopeHold(p, task, run, i);
        }
        this.put('rpc-tool', digest([receipt.receipt_id, i.tool_call_id]), event);
      }
      this.event(command, i, task, p); return event;
    }
    if (command === 'continuation-start') {
      requireThat(sameIdentity(this.get('native', `${p.project_id}:${actor.address}`)?.member, actor), 'native_identity');
      requireThat(p.mode === 'offline' && p.enabled && !p.paused, 'continuation_hold', 'Continuation tickets are qualification-only and require an enabled, unpaused isolated project');
      requireThat(text(i.settlement_id) && text(i.session_file), 'evidence', 'settlement_id and session_file required');
      const binding = this.get('native', `${p.project_id}:${actor.address}`);
      requireThat(binding.session_file === i.session_file && binding.pid === i.native_pid, 'native_identity', 'ticket must come from the bound native session process');
      requireThat(binding.last_event?.kind === 'turn_end' && binding.last_event.stop_reason === 'stop'
        && binding.last_event.settlement_id === i.settlement_id, 'continuation_ticket', 'stop settlement does not match the recorded final turn');
      const task = this.all('task').find(t => t.project_id === p.project_id && ['ready', 'active'].includes(t.state) && t.owner === actor.address
        && t.runs.some(r => r.run_id === t.current_run_id && r.state === 'running' && sameIdentity(r.member, actor) && !r.end_reason));
      requireThat(task, 'continuation_ticket', 'no current running owner task');
      const run = task.runs.find(r => r.run_id === task.current_run_id);
      requireThat(binding.last_event.run_id === run.run_id, 'continuation_ticket', 'settlement belongs to another run');
      requireThat(!this.currentContinuation(task) && (task.stall?.continuations ?? 0) === 0, 'continuation_exhausted');
      requireThat(!this.continuationHold(p, task) && task.input_coverage === 'complete', 'continuation_hold', this.continuationHold(p, task) ?? 'input coverage');
      const capability = p.capabilities?.[actor.harness];
      requireThat(capability && ['natural_end', 'user_stop', 'background_stop', 'instruction_stream', 'before_tool', 'session_identity'].every(key => capability.facts?.[key]?.status === 'confirmed'), 'continuation_hold', 'host support is not qualified');
      requireThat(!task.constraints.some(c => c.active && c.denied_actions?.includes('automatic')) && run.last_operation?.outcome !== 'unknown', 'continuation_hold');
      run.state = 'completed'; run.end_reason = { reason: 'natural', source: i.source }; run.ended_at = Date.now();
      task.state = 'ready'; task.stall = { episode: i.operation_id, continuations: 1, coordinated: false };
      task.revision++;
      const continuation_id = digest([i.operation_id, run.run_id, task.revision]);
      const delivery = this.queue(task, p, { ...i, operation_id: `continue:${continuation_id}` }, actor.address, 'continue');
      delivery.continuation_id = continuation_id; this.put('delivery', delivery.delivery_id, delivery);
      const ticket = { continuation_id, project_id: p.project_id, task_id: task.task_id, run_id: run.run_id, delivery_id: delivery.delivery_id,
        revision: task.revision, control_epoch: p.control_epoch, settlement_id: i.settlement_id, session_id: binding.member.session_id,
        pid: i.native_pid, session_file: binding.session_file, source: i.source, state: 'issued', issued_at: Date.now() };
      this.put('continuation', continuation_id, ticket);
      this.put('task', task.task_id, task);
      this.event(command, i, task, p);
      return { ...ticket, revision: task.revision, context: this.continuationContext(p, ticket) };
    }
    if (command === 'native') {
      requireThat(text(i.source) && Number.isSafeInteger(i.native_pid) && i.native_pid > 0 && ['session_start', 'input', 'prompt', 'turn_end', 'agent_end', 'session_stop', 'settlement_timeout', 'compact', 'session_shutdown', 'tool_call', 'tool_result', 'gate'].includes(i.kind), 'native_event');
      const key = `${p.project_id}:${actor.address}`, prior = this.get('native', key);
      if (i.kind !== 'session_start') requireThat(prior && sameIdentity(prior.member, actor) && prior.pid === i.native_pid, 'native_identity');
      if (i.kind === 'session_start' && fixedTeam(p)) {
        const allowed = fixedSeatTools[actor.role];
        i.restricted_tools ??= allowed;
        requireThat(allowed && Array.isArray(i.restricted_tools) && i.restricted_tools.length > 0
          && i.restricted_tools.every(name => allowed.includes(name)), 'tool_scope', 'Tool outside fixed seat');
      } else if (i.kind === 'session_start' && p.file_access) {
        const slots = p.file_access.slots;
        const tools = actor.address === p.parent.address ? [] : actor.address === slots.reviewer ? ['task_file_read']
          : [slots.a, slots.b].includes(actor.address) ? ['task_file_read', 'task_file_write'] : null;
        requireThat(actor.harness === 'omp' && tools && (i.restricted_tools === undefined
          || JSON.stringify(i.restricted_tools) === JSON.stringify(tools)), 'tool_scope', 'invalid first-chain session tools');
        i.restricted_tools = tools;
      } else if (i.kind === 'session_start' && i.restricted_tools !== undefined) requireThat(actor.harness === 'omp' && Array.isArray(i.restricted_tools) && i.restricted_tools.length > 0
        && i.restricted_tools.every(name => ['read', 'bash', 'write', 'edit', 'grep', 'glob'].includes(name)
          || name === 'task_check' && actor.role === 'tester' && !p.enabled), 'tool_scope', 'invalid restricted session tools');
      const binding = i.kind === 'session_start' ? { member: actor, pid: i.native_pid, session_file: i.session_file, model: i.model, restricted_tools: i.restricted_tools ?? null, adapter_hash: i.adapter_hash ?? null, source: i.source, connected: true, full_gate: false, observed_at: Date.now() } : prior;
      if (i.kind === 'session_shutdown') binding.connected = false;
      if (['input', 'prompt', 'tool_call', 'turn_end'].includes(i.kind)) delete binding.early_settlement;
      const previousEvent = binding.last_event;
      binding.sequence = (prior?.sequence ?? 0) + 1;
      const callKey = id => digest([p.project_id, actor, i.native_pid, id]);
      const mountedParent = typeof i.tool_call_id === 'string' ? /^(.*):cmd:(0|[1-9]\d*)$/.exec(i.tool_call_id)?.[1] : undefined;
      const parentId = i.parent_tool_call_id ?? mountedParent;
      const parentCall = parentId === undefined ? null : this.get('native-call', callKey(parentId));
      if (parentId !== undefined) requireThat(parentCall && (i.parent_tool_call_id != null || parentCall.tool === 'bash'), 'tool_association', 'parent tool call has no matching recorded admission');
      const settling = ['session_stop', 'settlement_timeout'].includes(i.kind);
      const pendingStop = settling && binding.pending_settlement?.event_id === i.settlement_id ? binding.pending_settlement : null;
      const expired = binding.expired_settlement;
      const lateStop = i.kind === 'session_stop' && !pendingStop && expired && expired.event_id === i.settlement_id
        && expired.pid === i.native_pid && expired.control_epoch === p.control_epoch && !expired.receipt;
      const stop = lateStop ? expired : pendingStop;
      const earlyStop = i.kind === 'session_stop' && text(i.settlement_id) && !stop
        && previousEvent?.kind === 'turn_end' && previousEvent.stop_reason === 'stop'
        && (!previousEvent.settlement_id || previousEvent.settlement_id === i.settlement_id);
      const capturedInput = actor.harness === 'omp' && ['input', 'prompt'].includes(i.kind);
      const task = capturedInput ? (i.captured ? this.get('task', i.captured.task_id) : null)
        : settling && !earlyStop ? (stop ? this.get('task', stop.task_id) : null) : parentCall ? this.get('task', parentCall.task_id) : this.all('task').find(t => t.project_id === p.project_id && t.runs.some(r => r.run_id === t.current_run_id && sameIdentity(r.member, actor) && r.state === 'running'));
      const run = task?.runs.find(r => r.run_id === (stop?.run_id ?? i.captured?.run_id ?? parentCall?.run_id ?? task.current_run_id) && sameIdentity(r.member, actor));
      if (lateStop && binding.connected && task?.project_id === p.project_id && run?.state === 'unknown'
        && run.control_epoch === p.control_epoch && run.end_reason?.reason === 'unknown') {
        expired.receipt = { settlement_event_id: i.operation_id, source: i.source };
      }
      if (capturedInput && i.captured) requireThat(task?.project_id === p.project_id && run, 'input_association');
      let issued = null;
      if (i.kind === 'session_stop' && !lateStop && i.continuation === true) {
        const currentTask = this.all('task').find(t => t.project_id === p.project_id && ['ready', 'active'].includes(t.state) && t.owner === actor.address
          && t.runs.some(r => r.run_id === t.current_run_id && r.state === 'running' && sameIdentity(r.member, actor) && !r.end_reason));
        const eligible = currentTask && (currentTask.stall?.continuations ?? 0) === 0 && !this.currentContinuation(currentTask)
          && p.mode === 'offline' && p.enabled && !p.paused && currentTask.input_coverage === 'complete'
          && !this.continuationHold(p, currentTask) && !currentTask.constraints.some(c => c.active && c.denied_actions?.includes('automatic'))
          && p.capabilities?.[actor.harness]?.facts && ['natural_end', 'user_stop', 'background_stop', 'instruction_stream', 'before_tool', 'session_identity'].every(key => p.capabilities[actor.harness].facts[key]?.status === 'confirmed')
          && binding.session_file && binding.last_event?.kind === 'turn_end' && binding.last_event.stop_reason === 'stop'
          && binding.last_event.settlement_id === i.settlement_id;
        if (eligible) {
          issued = this.apply('continuation-start', { ...i, project_id: p.project_id, actor, native_pid: i.native_pid, session_file: binding.session_file, settlement_id: i.settlement_id });
          const stored = this.get('continuation', issued.continuation_id);
          stored.state = 'dispatched'; stored.dispatched_at = Date.now();
          this.put('continuation', issued.continuation_id, stored);
        }
      }
      binding.last_event = { kind: i.kind, source: i.source, stop_reason: i.stop_reason ?? null, settlement_id: i.settlement_id ?? null, run_id: run?.run_id ?? null, observed_at: Date.now() };
      this.put('native', key, binding);
      if (parentCall) requireThat(task?.project_id === p.project_id && run, 'tool_association', 'parent tool run no longer matches');
      if (i.kind === 'tool_call') {
        const admission = i.admission;
        requireThat(text(i.tool_call_id) && task && run && !p.paused && run.state === 'running' && task.current_run_id === run.run_id && admission?.allowed === true && admission.task_id === task.task_id && admission.run_id === run.run_id && admission.revision === task.revision && admission.control_epoch === p.control_epoch && run.control_epoch === p.control_epoch, 'tool_association', 'tool admission is missing or stale');
        const id = callKey(i.tool_call_id), priorCall = this.get('native-call', id);
        requireThat(!priorCall || priorCall.task_id === task.task_id && priorCall.run_id === run.run_id, 'tool_association', 'tool call ID reused for another run');
        this.put('native-call', id, { task_id: task.task_id, run_id: run.run_id, tool: admission.tool, tool_call_id: i.tool_call_id, parent_tool_call_id: i.parent_tool_call_id ?? null });
        if (i.track_settlement && !priorCall) {
          (run.pending_tools ??= []).push(id);
          this.put('task', task.task_id, task);
        }
      } else if (i.kind === 'tool_result') {
        const id = callKey(i.tool_call_id), call = this.get('native-call', id);
        const original = call && this.get('task', call.task_id), attempt = original?.runs.find(r => r.run_id === call.run_id);
        if (original?.project_id === p.project_id && attempt?.pending_tools?.includes(id)) {
          attempt.pending_tools = attempt.pending_tools.filter(key => key !== id);
          if (original.state === 'waiting' || terminal(original)) this.releaseInTransaction(original);
          this.put('task', original.task_id, original);
          this.event('tool_result', { ...i, operation_id: `${i.operation_id}:settled` }, original, p);
        }
      }
      this.put('native-event', i.operation_id, { project_id: p.project_id, task_id: task?.task_id ?? null, run_id: run?.run_id ?? null, tool_call_id: i.tool_call_id ?? null, parent_tool_call_id: i.parent_tool_call_id ?? null, association_parent_tool_call_id: parentId ?? null, association_source: i.parent_tool_call_id != null ? 'parentToolCallId' : mountedParent !== undefined ? 'omp-bash-command-id' : null, member: actor, sequence: binding.sequence, kind: i.kind, source: i.source, text: i.text ?? null, input_source: i.input_source ?? null, stop_reason: i.stop_reason ?? null, attribution: 'unknown', occurred_at: Date.now() });
      if (task && run && !terminal(task) && !run.scope_gate && i.kind === 'gate' && text(i.blocked_tool)) {
        requireThat(binding.restricted_tools && !binding.restricted_tools.includes(i.blocked_tool), 'tool_scope', 'manual routing requires an excluded tool');
        this.toolScopeHold(p, task, run, i);
      }
      if (['input', 'prompt'].includes(i.kind)) {
        const affected = this.all('task').filter(t => t.project_id === p.project_id && !terminal(t) && (task ? t.task_id === task.task_id : t.owner === actor.address));
        for (const entry of affected) {
          const current = entry.task_id === task?.task_id ? task : entry;
          current.input_coverage = 'unknown'; current.coverage_source = i.source;
          // Idle input expires coverage, not the business version carried by an incoming delivery.
          if (current.runs.some(r => r.run_id === current.current_run_id && r.state === 'running')) current.revision++;
          if (current.state === 'ready') {
            const continuation = this.currentContinuation(current);
            if (continuation) {
              if (continuation.state === 'queued') {
                continuation.state = 'held'; continuation.reconciliation = i.source;
                this.put('delivery', continuation.delivery_id, continuation);
              }
              this.invalidateContinuation(p, this.ticket(p, continuation.continuation_id), 'Task input coverage requires verification');
              this.holdContinuation(current, p, continuation, 'Task input coverage requires verification', i.source);
            }
          }
          this.put('task', current.task_id, current);
        }
      }
      if (task && run && i.kind === 'agent_end' && i.stop_reason === 'stop' && actor.harness === 'omp') {
        binding.pending_settlement = { event_id: i.settlement_id ?? i.operation_id, task_id: task.task_id, run_id: run.run_id, pid: i.native_pid };
        this.put('native', key, binding);
      } else if (task && i.kind === 'agent_end' && ['stop', 'aborted', 'error'].includes(i.stop_reason)) {
        return this.apply('end', { ...i, task_id: task.task_id, expected_revision: task.revision, run_id: task.current_run_id,
          native: true, reason: i.stop_reason === 'stop' ? 'natural' : i.stop_reason === 'aborted' ? 'interrupted' : 'failed', event_kind: 'native-agent-end' });
      }
      const completion = i.kind === 'agent_end' ? binding.early_settlement : i.kind === 'session_stop'
        ? { event_id: i.operation_id, settlement_id: i.settlement_id, source: i.source, task_id: task?.task_id, run_id: run?.run_id, pid: i.native_pid } : null;
      if (earlyStop && run?.state === 'running' && previousEvent.run_id === run.run_id) {
        binding.early_settlement = completion; this.put('native', key, binding);
      }
      if (binding.pending_settlement && binding.pending_settlement.pid === i.native_pid
        && binding.pending_settlement.run_id === run?.run_id && binding.pending_settlement.task_id === task?.task_id && run?.state === 'running'
        && (completion?.settlement_id === binding.pending_settlement.event_id && completion.run_id === run.run_id && completion.pid === i.native_pid
          || i.kind === 'settlement_timeout' && i.settlement_id === binding.pending_settlement.event_id)) {
        if (!completion) binding.expired_settlement = { ...binding.pending_settlement, control_epoch: p.control_epoch };
        delete binding.pending_settlement; delete binding.early_settlement; this.put('native', key, binding);
        if (completion) run.settlement = { event_id: completion.event_id, source: completion.source, pid: i.native_pid };
        this.put('task', task.task_id, task);
        return this.apply('end', { ...i, task_id: task.task_id, expected_revision: task.revision, run_id: run.run_id,
          reason: completion ? 'natural' : 'unknown', source: completion?.source ?? i.source, native: true, event_kind: completion ? 'session_stop' : i.kind });
      }
      if (issued) return { ...this.get('native', key), continuation: { continuation_id: issued.continuation_id,
        delivery_id: issued.delivery_id, revision: issued.revision, context: issued.context } };
      this.event('native', i, task, p); return binding;
    }
    if (command === 'import') {
      requireThat(sameSessionLineage(p.parent, actor, p) && i.expected_revision === p.revision, 'role_or_conflict');
      requireThat(!p.enabled && text(i.source) && text(i.source_version) && Array.isArray(i.tasks), 'migration', 'disabled project and explicit source/version/tasks required');
      const pending = i.pending_inputs === undefined ? null : validateInputSnapshot(i.pending_inputs, p);
      if (pending) requireThat(pending.events.every(e => p.members.some(m => m.session_id === e.session)), 'input_journal', 'pending session must be explicitly bound before import');
      const prior = this.get('migration', `${p.project_id}:${i.source}`), fingerprint = digest({ tasks: i.tasks, paused: i.paused === true, ...(pending ? { pending_inputs: pending.sha256 } : {}) });
      if (prior) {
        requireThat(prior.version === i.source_version && prior.fingerprint === fingerprint, 'migration_conflict',
          `source changed; reconcile before import: ${JSON.stringify({ source: i.source, registered_version: prior.version,
            requested_version: i.source_version, content_changed: prior.fingerprint !== fingerprint })}`);
        return prior;
      }
      if (pending) requireThat(!this.get('input-journal', p.project_id), 'migration_conflict', 'pending input snapshot already exists');
      // 先确定整批 ID，前向引用和反向引用使用同一份映射。
      const bySource = new Map(), byId = new Map(), imported = [];
      for (const item of i.tasks) {
        requireThat(text(item.source_ref) && !bySource.has(item.source_ref), 'migration_conflict', 'missing/duplicate source_ref');
        const task_id = item.task_id ?? `import-${digest([i.source, item.source_ref]).slice(0, 24)}`;
        requireThat(!byId.has(task_id) && !this.get('task', task_id), 'migration_conflict', task_id);
        bySource.set(item.source_ref, task_id);
        byId.set(task_id, item);
      }
      // 先按原始行核完关联，避免目标在前时通用状态错误遮住引用行的诊断。
      const states = ['ready', 'active', 'waiting', 'review', 'done', 'cancelled', 'needs_coordination'];
      const resolved = [];
      for (const [task_id, item] of byId) {
        const ref = item.related_task, declarations = {};
        const reject = (reason, action, field = 'related_task', detail = {}) => requireThat(false, 'migration_conflict', JSON.stringify({
          source: i.source, source_version: i.source_version, source_ref: item.source_ref,
          field, related_task: ref ?? null, reason, action, ...detail }));
        if (Object.hasOwn(item, 'is_redo')) {
          if (item.is_redo !== true) reject('invalid_declaration', '请核对来源，重做声明只接受布尔值 true。', 'is_redo');
          declarations.is_redo = true;
        }
        if (Object.hasOwn(item, 'expected_related_state')) {
          if (item.expected_related_state !== 'cancelled') reject('invalid_declaration', '请核对来源，预期原任务状态只接受 cancelled。', 'expected_related_state');
          declarations.expected_related_state = 'cancelled';
        }
        if (ref == null && (declarations.is_redo || declarations.expected_related_state)) {
          reject('missing_reference', declarations.is_redo ? '重做缺少原任务引用，请核对来源并补齐唯一引用。'
            : '缺少原任务引用，无法核验取消事实，请核对来源并补齐唯一引用。');
        }
        let related_task = null;
        if (ref != null) {
          if (!text(ref)) reject('invalid_reference', '请将原任务引用改为非空字符串后重新提交。');
          const matches = new Set();
          const existing = byId.has(ref) ? null : this.get('task', ref);
          if (byId.has(ref) || existing?.project_id === p.project_id) matches.add(ref);
          if (bySource.has(ref)) matches.add(bySource.get(ref));
          if (!matches.size) reject('not_found', '请核对本批来源引用或同项目的原任务 ID 后重新提交。');
          if (matches.size > 1) reject('ambiguous', '引用对应多个任务，请改用唯一指向原任务的 ID 或本批来源引用后重新提交。');
          if (matches.has(task_id)) reject('self_reference', '本行不能指向自身，请填写另一项原任务的引用后重新提交。');
          [related_task] = matches;
          if (declarations.expected_related_state) {
            const actual = (byId.get(related_task) ?? existing).state;
            const detail = { expected_state: declarations.expected_related_state, actual_state: typeof actual === 'string' ? actual : null };
            if (!states.includes(actual)) reject('state_unverifiable', '原任务状态无法核实，请核对原任务记录和来源版本。', 'expected_related_state', detail);
            if (actual !== declarations.expected_related_state) reject('cancellation_mismatch', '原任务未取消，请核对引用、取消声明和来源版本。', 'expected_related_state', detail);
          }
        }
        resolved.push({ task_id, item, related_task, declarations });
      }
      for (const { task_id, item, related_task, declarations } of resolved) {
        const { goal, acceptance, owner, reviewer, next_action, resources, responsible, notify_parent_result, contract } = item;
        const task = this.apply('create', { ...i, goal, acceptance, owner, reviewer, next_action, resources, line: item.line, design: item.design,
          responsible, notify_parent_result, contract, related_task, operation_id: `${i.operation_id}:${task_id}`, expected_revision: 0,
          task_id, source: `${i.source}@${i.source_version}#${item.source_ref}` });
        requireThat(states.includes(item.state), 'migration_conflict', 'unknown task state');
        Object.assign(task, declarations);
        for (const c of item.constraints ?? []) requireThat(text(c.text) && text(c.source) && typeof c.active === 'boolean', 'migration_conflict', 'constraint provenance missing');
        for (const d of item.dependencies ?? []) requireThat(p.members.some(m => m.address === d.provider) && text(d.condition) && text(d.version) && text(d.request), 'migration_conflict', 'dependency provider/request missing');
        task.constraints = item.constraints ?? []; task.constraint_version = item.constraint_version ?? task.constraints.length;
        task.dependencies = item.dependencies ?? []; task.artifacts = item.artifacts ?? []; task.reviews = item.reviews ?? [];
        if (item.state === 'review') requireThat(task.artifacts.length && text(task.artifacts.at(-1).version), 'migration_conflict', 'review artifact missing');
        if (item.state === 'done') {
          const review = task.reviews.at(-1), artifact = task.artifacts.at(-1);
          requireThat(review?.result === 'pass' && review.version === artifact?.version && text(review.evidence) && sameIdentity(review.reviewer, p.members.find(m => m.role === 'tester' && m.address === task.reviewer)) && task.acceptance.every(c => review.covered?.includes(c)), 'migration_conflict', 'complete independent acceptance missing');
        }
        task.state = item.state === 'active' ? 'needs_coordination' : item.state;
        task.source_state = item.state; task.source_ref = item.source_ref; task.source_version = i.source_version;
        if (task.state === 'done' || task.state === 'cancelled') task.next_action = null;
        this.put('task', task_id, task); this.event('import-task', { ...i, operation_id: `${i.operation_id}:facts:${task_id}` }, task, p);
        imported.push({ source_ref: item.source_ref, task_id, state: task.state, revision: task.revision,
          ...(related_task !== null ? { related_task } : {}), ...declarations });
      }
      p.paused = p.paused || i.paused === true; p.control_epoch++; p.revision++; p.control_source = i.source;
      const receipt = { source: i.source, version: i.source_version, fingerprint, imported, project_id: p.project_id };
      if (pending) {
        const snapshot = inputSnapshot(p, pending.events, { source: i.source, source_version: i.source_version,
          revision: pending.revision, control_epoch: pending.control_epoch, sha256: pending.sha256 });
        this.put('input-journal', p.project_id, snapshot);
        receipt.pending_inputs = { count: pending.events.length, sha256: snapshot.sha256 };
      }
      this.put('migration', `${p.project_id}:${i.source}`, receipt); this.put('project', p.project_id, p);
      this.event(command, i, null, p); return receipt;
    }
    if (command === 'capability' || command === 'rebind' || command === 'restore-parent') {
      requireThat(i.expected_revision === p.revision, 'conflict', `project revision ${p.revision}`);
      requireThat(text(i.source), 'evidence');
      if (command === 'capability') {
        requireThat(actor.role === 'tester' && ['omp', 'codex'].includes(i.harness), 'role');
        requireThat(text(i.host_version) && i.facts && Object.values(i.facts).every(f => ['confirmed', 'unknown', 'unsupported'].includes(f.status) && text(f.evidence)), 'evidence');
        if (i.verified_tools !== undefined) {
          requireThat(i.harness === 'omp' && Array.isArray(i.verified_tools) && i.verified_tools.length > 0 && new Set(i.verified_tools).size === i.verified_tools.length && i.verified_tools.every(name => ['read', 'bash', 'write', 'edit', 'grep', 'glob'].includes(name)), 'tool_scope');
          requireThat(typeof i.adapter_hash === 'string' && /^[a-f0-9]{64}$/.test(i.adapter_hash), 'evidence', 'verified tools require the tested adapter hash');
          requireThat(['excluded_tools', ...i.verified_tools.map(name => `tool:${name}`)].every(key => i.facts[key]?.status === 'confirmed'), 'evidence', 'per-tool admission and excluded-tool blocking evidence required');
        }
        if (i.verified_tools !== undefined || p.capabilities[i.harness]?.verified_tools) { p.enabled = false; p.control_epoch++; }
        p.capabilities[i.harness] = { version: i.host_version, facts: i.facts, verified_tools: i.verified_tools ?? null, adapter_hash: i.adapter_hash ?? null, source: i.source, observed_at: Date.now(), verified_by: actor };
      } else {
        if (command === 'restore-parent') {
          const proof = i.recovery_proof;
          requireThat(p.mode === 'live' && proof?.kind === 'same-session-parent-exit' && proof.old_state === 'finished'
            && sameIdentity(proof.previous, p.parent) && sameIdentity(proof.member, actor) && sameIdentity(actor, i.parent)
            && actor.role === p.parent.role && ['pm', 'user'].includes(actor.role)
            && digest(actor) === digest({ ...p.parent, address: actor.address, created_ms: actor.created_ms }), 'parent_recovery', 'verified original-session parent replacement required');
          requireThat(Array.isArray(i.members) && i.members.length === p.members.length
            && p.members.filter(m => !sameIdentity(m, p.parent)).every(m => i.members.some(n => digest(n) === digest(m)))
            && Array.isArray(i.replacements) && i.replacements.length === 1
            && i.replacements[0].from === p.parent.address && i.replacements[0].to === actor.address, 'parent_recovery', 'recovery may replace only the parent address');
        } else requireThat(sameSessionLineage(p.parent, actor, p), 'role');
        requireThat(Array.isArray(i.members) && i.members.some(m => sameIdentity(m, i.parent) && ['pm', 'user'].includes(m.role)), 'identity');
        for (const m of i.members) requireThat(['core_id', 'machine', 'address', 'harness', 'session_id'].every(k => text(m[k])) && Number.isSafeInteger(m.created_ms), 'identity');
        requireThat(new Set(i.members.map(m => m.address)).size === i.members.length && Array.isArray(i.replacements ?? []), 'rebind_mapping', 'unique members and explicit replacements required');
        const replacements = new Map();
        for (const { from, to } of i.replacements ?? []) {
          const old = p.members.find(m => m.address === from), next = i.members.find(m => m.address === to);
          requireThat(old && next && old.role === next.role && !replacements.has(from), 'rebind_mapping', 'replacement must preserve the bound role');
          replacements.set(from, to);
        }
        const address = value => replacements.get(value) ?? value;
        requireThat(new Set(p.members.map(m => address(m.address))).size === p.members.length, 'rebind_mapping', 'replacement must be one-to-one');
        for (const old of p.members) requireThat(i.members.some(m => m.address === address(old.address) && m.role === old.role), 'rebind_mapping', `explicit replacement required for ${old.address}`);
        requireThat(address(p.parent.address) === i.parent.address, 'rebind_mapping', 'parent replacement required');
        const local = command === 'rebind' && i.scope === 'member', changedTasks = new Set(), refreshed = [], uncertain = [];
        if (!local) requireThat(!p.member_holds?.some(({ member }) => !i.members.some(next => sameIdentity(next, member))),
          'topology_mismatch', 'Held members require verified local calibration');
        if (local) {
          const proof = i.replacement_proof, old = p.members.find(m => m.address === i.replacements[0]?.from);
          const next = i.members.find(m => m.address === i.replacements[0]?.to);
          requireThat(i.replacements.length === 1 && i.members.length === p.members.length && old && next
            && old.address !== p.parent.address && old.address !== next.address && old.harness === 'omp' && old.machine === 'local'
            && digest(next) === digest({ ...old, address: next.address, created_ms: next.created_ms })
            && digest(i.parent) === digest(p.parent)
            && p.members.filter(m => m.address !== old.address).every(m => i.members.some(n => digest(n) === digest(m))),
            'member_recovery', 'Local replacement must preserve every identity except one non-parent terminal address/creation');
          requireThat(proof?.kind === 'same-session-member-exit' && proof.old_state === 'finished'
            && sameIdentity(proof.previous, old) && sameIdentity(proof.member, next)
            && Number.isSafeInteger(proof.native_pid) && proof.native_pid > 0 && text(proof.session_file), 'member_recovery', 'Verified old-endpoint and resumed-session proof required');
          requireThat(!this.all('task').some(task => task.project_id === p.project_id
            && task.runs.some(run => run.state === 'running' && sameIdentity(run.member, old))), 'active_run', 'Settle the old member run before replacing its endpoint');
          const binding = this.get('native', `${p.project_id}:${old.address}`);
          requireThat(binding && sameIdentity(binding.member, old) && !this.rpcBinding(p, old), 'native_identity', 'Local entry requires an original native binding, not a managed RPC handover');
          binding.connected = false; binding.disconnected_by = i.operation_id; this.put('native', `${p.project_id}:${old.address}`, binding);
          this.put('native', `${p.project_id}:${next.address}`, { ...binding, member: next, pid: proof.native_pid,
            session_file: proof.session_file, connected: false, last_event: null, source: i.source });
          if (p.member_holds) p.member_holds = p.member_holds.filter(row => !sameIdentity(row.member, old));
        }
        for (const task of this.all('task').filter(t => t.project_id === p.project_id)) {
          const before = JSON.stringify([task.owner, task.responsible, task.reviewer, task.dependencies, task.reconciliation, task.coordination, task.handoff]);
          task.owner = address(task.owner); task.reviewer = address(task.reviewer);
          if (task.responsible !== undefined) task.responsible = address(task.responsible);
          for (const dependency of task.dependencies) dependency.provider = address(dependency.provider);
          if (task.reconciliation) task.reconciliation.owner = address(task.reconciliation.owner);
          if (task.coordination) task.coordination.owner = address(task.coordination.owner);
          if (task.handoff) task.handoff.owner = address(task.handoff.owner);
          if (before !== JSON.stringify([task.owner, task.responsible, task.reviewer, task.dependencies, task.reconciliation, task.coordination, task.handoff])) {
            task.revision++; changedTasks.add(task.task_id); this.put('task', task.task_id, task);
          }
        }
        for (const row of this.db.prepare(`SELECT body AS body FROM records WHERE kind='issue' AND json_extract(body,'$.project_id')=?`).all(p.project_id)) {
          const issue = JSON.parse(row.body), owner = address(issue.owner);
          if (owner === issue.owner) continue;
          const previous = issue.owner; issue.owner = owner; issue.revision++;
          this.issueEntry(issue, p, actor, { ...i, entry_id: `rebind:${i.operation_id}:${issue.issue_id}`,
            body: `Verified responsibility replacement ${previous} -> ${owner}`, action: 'append' }, 'decision_ref');
          this.put('issue', issue.issue_id, issue);
        }
        for (const delivery of this.all('delivery').filter(d => d.project_id === p.project_id && !['fulfilled', 'superseded'].includes(d.state))) {
          const recipient = delivery.rebound_recipient ?? delivery.recipient;
          const next = i.members.find(m => m.address === address(recipient.address));
          requireThat(next, 'rebind_mapping', 'pending delivery recipient missing');
          if (local) {
            if (sameIdentity(recipient, next) && !changedTasks.has(delivery.task_id)) continue;
            if (delivery.action !== 'parent_result' && delivery.state === 'queued' && delivery.attempt === 0 && !delivery.attempted_at && !delivery.host_evidence && !delivery.run_id) {
              delivery.binding_history = [...(delivery.binding_history ?? []), { recipient: delivery.recipient,
                revision: delivery.revision, control_epoch: delivery.control_epoch, source: i.source }];
              delivery.recipient = next; delivery.revision = this.get('task', delivery.task_id).revision;
              delete delivery.rebound_recipient; refreshed.push(delivery.delivery_id);
            } else {
              if (!sameIdentity(recipient, next)) delivery.rebound_recipient = next;
              uncertain.push(delivery.delivery_id);
            }
            this.put('delivery', delivery.delivery_id, delivery); continue;
          }
          if (!sameIdentity(recipient, next)) delivery.rebound_recipient = next;
          if (delivery.state === 'queued') delivery.state = 'held';
          this.put('delivery', delivery.delivery_id, delivery);
        }
        p.previous_bindings = [...(p.previous_bindings ?? []), { parent: p.parent, members: p.members, replacements: i.replacements ?? [], source: i.source }];
        if (local) {
          p.previous_bindings.at(-1).recovery = i.replacement_proof;
          p.rebind_receipt = { scope: 'member', from: i.replacements[0].from, to: i.replacements[0].to,
            fact: 'Old endpoint finished; same-session replacement verified; new native session_start still required',
            task_ids: [...changedTasks], refreshed_delivery_ids: refreshed, reconciliation_delivery_ids: uncertain,
            owner: p.parent.address, evidence: i.source,
            next_action: 'Observe the replacement session_start, then claim only proven-unsent current deliveries; reconcile original run/operation effects without replay' };
        }
        if (command === 'restore-parent') {
          p.previous_bindings.at(-1).recovery = i.recovery_proof;
          p.previous_bindings.at(-1).capabilities = p.capabilities;
          p.capabilities = {};
          const old = this.get('native', `${p.project_id}:${p.parent.address}`);
          if (old) { old.connected = false; old.disconnected_by = i.operation_id; this.put('native', `${p.project_id}:${p.parent.address}`, old); }
        }
        p.parent = i.parent; p.members = i.members;
        if (!local) { p.control_epoch++; p.enabled = false; }
      }
      p.revision++; this.put('project', p.project_id, p); this.event(command, i, null, p); return p;
    }
    if (command === 'activate') {
      requireThat(sameSessionLineage(p.parent, actor, p) && ['pm', 'user'].includes(actor.role), 'role');
      requireThat(i.expected_revision === p.revision && p.mode === 'offline' && !p.enabled, 'conflict', 'activation requires the disabled offline project at current revision');
      requireThat(text(i.source), 'evidence');
      for (const member of this.participants(p)) {
        const binding = this.get('native', `${p.project_id}:${member.address}`);
        requireThat(binding?.connected && sameIdentity(binding.member, member), 'native_identity', `native binding required for ${member.address}`);
      }
      p.mode = 'live'; p.control_epoch++; p.revision++; p.control_source = i.source;
      this.put('project', p.project_id, p); this.event(command, i, null, p); return p;
    }
    if (['pause', 'resume', 'disable', 'enable'].includes(command)) {
      requireThat(['pm', 'user'].includes(actor.role) && sameSessionLineage(p.parent, i.actor, p), 'role');
      requireThat(i.expected_revision === p.revision, 'conflict', `project revision ${p.revision}`);
      requireThat(text(i.source), 'evidence', 'control source required');
      if (command === 'pause' || command === 'resume') p.paused = command === 'pause';
      else p.enabled = command === 'enable';
      p.control_epoch++; p.revision++; p.control_source = i.source;
      this.put('project', p.project_id, p); this.event(command, i, null, p); return p;
    }
    if (command === 'create') {
      requireThat(i.expected_revision === 0 && !this.get('task', i.task_id), 'conflict');
      if (p.mode === 'offline' && !sameIdentity(actor, p.parent)) requireThat(!this.all('swarm').some(s => s.project_id === p.project_id
        && s.state !== 'integrated' && s.branches.some(b => sameIdentity(b.member, actor))), 'swarm_scope');
      requireThat(text(i.task_id) && text(i.goal) && text(i.source) && Array.isArray(i.acceptance) && i.acceptance.length > 0 && i.acceptance.every(text), 'invalid', 'goal/source/acceptance required');
      requireThat(new Set(i.acceptance).size === i.acceptance.length, 'invalid', 'duplicate acceptance');
      requireThat(p.members.some(m => m.address === i.owner) && text(i.next_action), 'unreachable', 'owner/next_action required');
      requireThat(p.members.some(m => m.address === i.reviewer && m.role === 'tester') && i.reviewer !== i.owner, 'role', 'independent tester required');
      const resources = i.resources ?? [];
      requireThat(Array.isArray(resources) && resources.every(value => text(value) && !isAbsolute(value)
        && !value.split('/').includes('..')), 'resources', 'Resources must be repo-relative paths');
      const contract = { digest: digest([i.task_id, i.goal, i.acceptance, i.source]), version: 1 };
      const responsible = i.responsible ?? i.owner;
      if (p.lines || p.designer) requireThat(responsible === i.owner || responsible === p.parent.address, 'fixed_team');
      if (fixedTeam(p) && i.design) requireThat(resources.length && !resources.includes('.'), 'design_scope');
      requireThat(p.members.some(m => m.address === responsible), 'unreachable', 'responsible member required');
      if (i.notify_parent_result !== undefined) {
        requireThat(typeof i.notify_parent_result === 'boolean' && sameIdentity(p.parent, actor), 'role', 'only the current parent selects result notices');
      }
      const t = { task_id: i.task_id, project_id: p.project_id, goal: i.goal, acceptance: i.acceptance, source: i.source,
        ...(p.lines ? { line: i.line } : {}),
        ...(fixedTeam(p) && i.design ? { design: true } : {}),
        contract, responsible, resources, resource_scope: resources.length ? 'declared' : 'repo', constraints: [], constraint_version: 0, revision: 1, owner: i.owner, reviewer: i.reviewer, next_action: i.next_action,
        state: 'ready', dependencies: [], artifacts: [], reviews: [], runs: [], current_run_id: null, related_task: i.related_task ?? null,
        ...(i.notify_parent_result ? { notify_parent_result: true } : {}) };
      try { t.contract = makeContract(t, p, i.contract); }
      catch (error) {
        if (error.code !== 'ENOENT' || i.contract !== undefined) throw error;
        t.legacy_incomplete = true;
      }
      cc03Task(p, t);
      this.put('task', t.task_id, t); this.event(command, i, t, p); return t;
    }
    if (command === 'graph-set') return this.graphSet(i, p, actor);
    if (command === 'decision-submit') return this.decisionSubmit(i, p, actor);
    if (command === 'decision-consume') return this.decisionConsume(i, p, actor);
    if (command === 'review-read-grant') requireThat(text(i.task_id), 'task_id_required');
    const t = this.get('task', i.task_id);
    requireThat(t && t.project_id === p.project_id, 'unknown_task');
    if (t.active_swarm || t.delegation) {
      i = { ...i };
      guardDelegation(this, p, t, actor, command, i);
    }
    if (command === 'claim' && t.swarm_history?.length && t.state === 'ready') {
      const repair = this.all('delivery').find(d => d.task_id === t.task_id && d.action === 'repair'
        && d.revision === t.revision && !['fulfilled', 'superseded'].includes(d.state));
      requireThat(!repair || i.delivery_id === repair.delivery_id, 'delivery_required');
    }
    if (command === 'coordinate') {
      requireThat(i.disposition === undefined || i.disposition === 'return_to_owner', 'coordination_disposition');
      if (i.disposition === 'return_to_owner' && t.coordination?.run_id === i.run_id) {
        const cause = t.coordination, delivery = this.get('delivery', cause.delivery_id);
        requireThat(sameIdentity(actor, p.parent) && cause.source === i.source && cause.next_action === i.next_action
          && (i.expected_revision === cause.request_revision || i.expected_revision === t.revision)
          && delivery?.action === 'coordinate_work' && delivery.control_epoch === p.control_epoch
          && delivery.contract_digest === t.contract.digest && delivery.contract_version === t.contract.version
          && sameIdentity(delivery.recipient, p.members.find(member => member.address === t.owner)), 'coordination_conflict');
        return t;
      }
    }
    if (command === 'redeliver' && t.state === 'done') {
      requireThat(sameIdentity(actor, p.parent) && text(i.evidence), 'role');
      const old = this.get('delivery', i.delivery_id ?? '');
      requireThat(p.enabled && !p.paused && old && this.resultNoticeCurrent(old, t, p) && old.state !== 'unknown', 'terminal', t.state);
      requireThat(i.expected_revision === t.revision, 'conflict');
      requireThat(!old.replaced_by && ['held', 'failed'].includes(old.state)
        && (old.attempt === 0 || confirmedUnsent(old.delivery_id, old.host_evidence)), 'delivery_state');
      // The retry is a new envelope for the original signed review, never a new task version.
      const replacement = this.queue(t, p, i, p.parent.address, 'parent_result');
      replacement.event_id = old.event_id;
      replacement.sender = old.sender;
      replacement.replaces = old.delivery_id;
      this.put('delivery', replacement.delivery_id, replacement);
      this.put('delivery', old.delivery_id, { ...old, state: 'superseded', reconciliation: i.evidence, replaced_by: replacement.delivery_id });
      this.event(command, i, t, p);
      return t;
    }
    if (command === 'result-confirm') {
      requireThat(sameIdentity(actor, p.parent) && text(i.source), 'role');
      const binding = this.approvalBinding(p, actor, i);
      const d = this.get('delivery', i.delivery_id ?? '');
      requireThat(d && this.resultNoticeCurrent(d, t, p) && p.enabled && !p.paused && i.expected_revision === t.revision
        && i.version === d.version && i.review_event_id === d.event_id && d.host_evidence && d.attempt === 1, 'result_delivery');
      if (d.state === 'fulfilled' && d.consumption) return d;
      requireThat(d.state === 'host_accepted', 'result_delivery');
      d.state = 'fulfilled';
      d.consumption = { actor, event_id: i.operation_id, review_event_id: d.event_id, version: d.version, source: i.source, at: Date.now(),
        processing_input: this.resultProcessingInput(d, binding) };
      this.put('delivery', d.delivery_id, d); this.event(command, i, t, p);
      return d;
    }
    if (!questionEvent) {
      requireThat(i.expected_revision === t.revision, 'conflict', `task revision ${t.revision}`);
      requireThat(!terminal(t) || ['operation', 'end'].includes(command) && t.state === 'cancelled', 'terminal', t.state);
    }
    if (questionEvent) {
      const question = t.questions?.find(q => q.question_id === i.question_id);
      requireThat(question && sameSessionLineage(question.member, actor, p) && text(i.source)
        && question.open_revision === i.open_revision && question.control_epoch === i.question_epoch, 'question_identity');
      requireThat(i.host_request_id === question.host_request_id || command === 'question-present' && !question.host_request_id, 'question_identity');
      const decision = question.brief?.choices;
      const questionRun = t.runs.find(r => r.run_id === question.run_id);
      if (decision) {
        requireThat(i.run_id === question.run_id, 'question_identity');
        requireThat(i.brief_digest === question.brief_digest && i.scope === question.brief.scope, 'question_version');
        if (p.mode === 'live') this.approvalBinding(p, actor, i);
      }
      if (question.state === 'superseded') {
        if (command === 'question-pending' || command === 'question-unknown') return t;
        requireThat(command === 'question-answer' && ['opening', 'pending'].includes(question.superseded_from)
          && question.attempt === 1 && typeof i.answer === 'string', 'question_state');
        if (question.late_answer) { requireThat(question.late_answer.answer === i.answer, 'operation_conflict'); return t; }
        question.late_answer = { answer: i.answer, source: i.source, choice_id: choose(question.brief, i.answer), choice_applicable: false };
        this.put('task', t.task_id, t); this.event(command, i, t, p); return t;
      }
      if (command === 'question-present') {
        requireThat(!terminal(t) && i.control_epoch === p.control_epoch && !p.paused && question.state === 'prepared' && !question.attempt && text(i.host_request_id), 'question_state');
        if (decision) requireThat(!t.questions.some(q => q !== question && q.host_request_id === i.host_request_id), 'question_identity');
        if (question.brief) {
          const columns = i.display_columns ?? 80;
          displayBrief(question.brief, columns, question.publication?.title, question.change);
          if (question.file_review) displayBrief(question.brief, columns, '打开 HTML 简报', question.change);
          question.presentation = { request_source: i.source, columns, visibility: 'unverified' };
        }
        if (decision) {
          requireThat(question.control_epoch === p.control_epoch && question.constraint_version === t.constraint_version, 'question_version');
          const current = questionRun?.run_id === t.current_run_id && !this.unsettledReason(questionRun);
          if (!current) requireThat(question.attempt === 0 && question.host_request_id === undefined
            && this.decisionProviderCurrent(t, p, question, questionRun, actor), 'active_run');
          if (!current || question.brief.resume?.material_use === 'decision' && i.expected_revision !== undefined)
            requireThat(i.expected_revision === t.revision, 'conflict', `task revision ${t.revision}`);
          this.verifyQuestionDependency(t, p, question);
          if (p.mode === 'live') this.executionMaterial(t, p, actor);
          verifyQuestionMaterials(question, t.contract, p.mode === 'live');
        }
        question.state = 'opening'; question.attempt = 1; question.host_request_id = i.host_request_id;
      } else if (command === 'question-pending') {
        if (['pending', 'answered', 'cancelled', 'unknown'].includes(question.state)) return t;
        requireThat(question.state === 'opening', 'question_state');
        if (question.file_review && p.mode === 'live') {
          requireThat(i.files_requested === true, 'question_material', '缺少 Files 审核标签请求');
          question.presentation.files_request_source = i.source;
        }
        question.state = 'pending';
        if (question.presentation) question.presentation.pending_source = i.source;
      } else if (command === 'question-answer') {
        requireThat(typeof i.answer === 'string', 'evidence');
        if (question.state === 'answered') { requireThat(question.answer === i.answer, 'operation_conflict'); return t; }
        requireThat(['opening', 'pending'].includes(question.state), 'question_state');
        if (decision && question.choice_id && question.choice_applicable === false) {
          requireThat(question.answer === i.answer, 'operation_conflict'); return t;
        }
        question.answer = i.answer; question.answer_source = i.source;
        let resolves = true;
        if (decision) {
          const choice = choose(question.brief, i.answer);
          resolves = !!choice && question.state === 'pending' && !terminal(t) && !p.paused
            && i.control_epoch === p.control_epoch && question.control_epoch === p.control_epoch
            && question.constraint_version === t.constraint_version && t.owner === actor.address
            && questionRun?.purpose === 'work' && (questionRun.run_id === t.current_run_id
              || (question.brief.resume?.material_use === 'decision'
                ? question.attempt === 1 && text(question.host_request_id) && this.decisionProviderCurrent(t, p, question, questionRun, actor)
                : this.questionProviderChain(t, p, question, questionRun)))
            && sameSessionLineage(questionRun.member, actor, p) && !this.unsettledReason(questionRun);
          if (resolves) {
            if (p.mode === 'live') this.executionMaterial(t, p, actor);
            verifyQuestionMaterials(question, t.contract, p.mode === 'live');
            if (question.brief.resume) {
              this.verifyQuestionDependency(t, p, question);
              question.answer_event_id = i.operation_id;
            }
          }
          question.choice_id = choice;
          question.choice_applicable = resolves;
        } else if (question.brief) resolves = text(i.answer);
        if (resolves) {
          question.state = 'answered';
          if (!terminal(t) && questionRun?.state === 'waiting') { questionRun.state = 'completed'; questionRun.ended_at = Date.now(); }
        }
      } else {
        if (['answered', 'cancelled', 'unknown', 'unavailable'].includes(question.state)) return t;
        if (i.unavailable === true) {
          requireThat(question.file_review && question.state === 'opening' && text(i.reason), 'question_state');
          question.state = 'unavailable';
        } else question.state = i.cancelled === true ? 'cancelled' : 'unknown';
        question.reason = i.reason ?? i.source;
      }
      question.last_source = i.source; question.updated_at = Date.now();
      t.revision++;
      this.refreshWaitingDeliveries(t);
      if (!terminal(t) && this.waitingOn(t)) { t.state = 'waiting'; t.next_action = 'Wait for the recorded question and dependency conditions'; }
      else if (this.canResumeWait(t, p)) {
        t.state = 'ready'; t.next_action = question.brief?.resume?.next_action ?? 'Continue after the recorded answer and all dependencies';
        this.queue(t, p, i, t.owner, 'dependency_resolved');
      }
      this.put('task', t.task_id, t); this.event(command, i, t, p); return t;
    }
    if (command === 'review-read-grant') return TaskStore.#grantReviewRead(this, p, t, actor, i);
    if (command === 'input-await' || command === 'claim') {
      requireThat(i.pull === undefined || i.pull === true, 'delivery_scope');
      const last = t.runs.at(-1), failed = t.reviews.at(-1), [dep] = t.dependencies;
      if ((p.lines || p.designer) && !last && t.state === 'ready' && p.graph?.edges.some(e => e.to === t.task_id)) {
        requireThat(i.pull && text(i.delivery_id) && this.get('delivery', i.delivery_id)?.action === 'graph_input', 'delivery_required');
      }
      // 领取义务由原等待记录决定，通知过期、被保留或失去绑定都不能退回普通领取。
      if (t.state === 'ready' && t.dependencies.length === 1 && dep.wait_run_id
        && dep.state === 'satisfied' && (last?.run_id === dep.wait_run_id || last?.delivery_id === dep.delivery_id)) {
        requireThat(text(i.delivery_id), 'delivery_required');
        if (command === 'claim') requireThat(i.pull, 'delivery_required');
      }
      if (t.state === 'review' && t.review_read_delivery_id)
        requireThat(i.pull && i.delivery_id === t.review_read_delivery_id, 'delivery_required');
      else if (t.state === 'review' && last?.purpose === 'review' && last.pull && last.end_reason?.reason === 'natural')
        requireThat(i.pull && i.delivery_id === last.delivery_id, 'delivery_required');
      if (last?.pull && failed?.result === 'fail' && (t.state === 'ready' && failed.run_id === last.run_id
        || t.state === 'review' && last.purpose === 'work' && last.run_id === t.artifacts.at(-1)?.run_id))
        requireThat(i.pull && text(i.delivery_id), 'delivery_required');
    }
    if (command === 'input-await') {
      requireThat(!p.paused, 'paused');
      requireThat(['ready', 'review'].includes(t.state) && actor.address === (t.state === 'review' ? t.reviewer : t.owner)
        && !this.all('task').some(task => task.runs.some(r => r.state === 'running' && sameIdentity(r.member, actor))), 'input_scope');
      requireThat(Number.isSafeInteger(i.timeout_ms) && i.timeout_ms > 0 && i.timeout_ms <= 180000, 'input_timeout');
      const binding = this.approvalBinding(p, actor, i), batch = this.approvalBatch(p, actor);
      requireThat(batch.every(e => (e.task_id === null || e.task_id === t.task_id) && text(e.source) && text(e.input_source)
        && typeof e.text === 'string'), 'input_batch', 'verify source and association');
      const delivery = i.delivery_id && this.get('delivery', i.delivery_id);
      if (i.pull) {
        requireThat(delivery, 'stale_delivery');
        if (['repair', 'dependency_resolved', 'coordinate_work', 'graph_input'].includes(delivery.action) || delivery.review_read_grant || t.runs.at(-1)?.pull) {
          // 协调交接号按运行去重，新输入的时间顺序以实际 coordinate 事件为准。
          const prompt = batch.findLast(e => e.kind === 'prompt');
          const origin = delivery.action === 'coordinate_work' ? delivery.coordination.source_event_id : delivery.event_id;
          const fresh = this.db.prepare(`SELECT 1 FROM records n JOIN events e ON e.id=n.id
            JOIN events origin ON origin.id=? AND origin.seq<e.seq WHERE n.kind='native-event' AND n.body=?`)
            .get(origin, JSON.stringify(prompt));
          requireThat(fresh, 'input_batch', 'new prompt after handoff required');
        }
      } else if (i.delivery_id) requireThat(delivery?.project_id === p.project_id && delivery.task_id === t.task_id
        && sameIdentity(delivery.recipient, actor) && delivery.state === 'host_accepted' && delivery.attempt === 1
        && delivery.host_evidence && !delivery.run_id && delivery.control_epoch === p.control_epoch
        && delivery.revision === t.revision && delivery.version === (t.artifacts.at(-1)?.version ?? null)
        && (delivery.action === (t.state === 'review' ? 'review' : 'dependency_resolved')
          || delivery.action === 'coordinate_work' && this.coordinateWorkCurrent(delivery, t, p)
            && !this.rpcBinding(p, actor)), 'stale_delivery');
      const batch_hash = digest(batch), approval_id = digest([p.project_id, actor, binding.source, batch_hash]);
      requireThat(!this.get('input-approval', approval_id), 'input_batch', 'this batch already has a wait');
      const approval = { approval_id, project_id: p.project_id, task_id: t.task_id, parent: p.parent, member: actor, batch_hash,
        inputs: batch.map(({ kind, source, sequence, task_id }) => ({ kind, source, sequence, task_id })), binding_source: binding.source,
        native_session_id: i.native_session_id, native_pid: i.native_pid, control_epoch: p.control_epoch,
        revision: t.revision, task_hash: digest(t), state: 'pending', expires_at: Date.now() + i.timeout_ms,
        ...(i.pull === true ? { pull: true } : {}),
        ...(delivery ? { delivery_id: delivery.delivery_id, delivery_hash: digest(delivery) } : {}) };
      this.validateInputApproval(p, t, approval);
      if (i.pull && delivery.action === 'dependency_resolved' && t.questions?.length) {
        const q = t.questions.at(-1), [dep] = t.dependencies, check = i.resume_check;
        requireThat(check?.brief_digest === q.brief_digest && check.choice_id === q.choice_id && check.next_action === t.next_action
          && check.evidence === dep.evidence && check.sha256 === dep.material.sha256 && check.conclusion === 'unchanged', 'decision_basis');
        approval.resume_check = { brief_digest: q.brief_digest, choice_id: q.choice_id, next_action: t.next_action,
          evidence: dep.evidence, sha256: dep.material.sha256, conclusion: check.conclusion };
      }
      this.put('input-approval', approval_id, approval);
      return { approval_id, state: approval.state, expires_at: approval.expires_at };
    }
    if (command === 'input-approve') {
      requireThat(sameIdentity(actor, p.parent) && text(i.source), 'role');
      this.approvalBinding(p, actor, i);
      const approval = this.get('input-approval', i.approval_id);
      requireThat(approval?.state === 'pending', 'input_batch', 'no pending approval');
      const pending = this.pendingInputs(p.project_id);
      this.validateInputApproval(p, t, approval, pending.snapshot);
      requireThat(!pending.snapshot.events.length, 'input_audit', 'unpersisted inputs need reconciliation');
      for (const [id, scope, content] of [[i.input_audit_id, 'inputs', this.projectInputs(p.project_id)], [i.pending_audit_id, 'pending', pending]]) {
        const audit = this.get('read-audit', id ?? '');
        requireThat(audit?.project_id === p.project_id && sameIdentity(audit.actor, actor) && audit.scope === scope
          && audit.control_epoch === p.control_epoch && audit.content_hash === digest(content), 'input_audit', `current project ${scope} audit required`);
      }
      t.input_coverage = 'complete'; t.coverage_source = i.source; t.coverage_controller = actor.address;
      t.input_approval_id = approval.approval_id;
      t.revision++;
      Object.assign(approval, { state: 'approved', approval_ref: i.operation_id, approved_revision: t.revision,
        approved_task_hash: digest(t), input_audit_id: i.input_audit_id, pending_audit_id: i.pending_audit_id });
      this.put('input-approval', approval.approval_id, approval);
      this.put('task', t.task_id, t); this.event(command, i, t, p);
      return { approval_id: approval.approval_id, approval_ref: approval.approval_ref, revision: t.revision };
    }
    let nextDelivery = null, replacedDelivery;
    if (command === 'replan') {
      requireThat(sameIdentity(p.parent, actor) && !p.enabled && text(i.source), 'role_or_revision');
      requireThat(t.state === 'ready' && !t.runs.some(r => r.state === 'running' || this.unsettledReason(r)), 'state');
      if (i.goal !== undefined) { requireThat(text(i.goal), 'invalid'); t.goal = i.goal; }
      if (i.acceptance !== undefined) {
        requireThat(Array.isArray(i.acceptance) && i.acceptance.length && i.acceptance.every(text)
          && new Set(i.acceptance).size === i.acceptance.length, 'invalid');
        t.acceptance = i.acceptance;
      }
      if (i.resources !== undefined) { requireThat(Array.isArray(i.resources), 'resources'); t.resources = i.resources; }
      t.source = i.source;
      t.contract = makeContract(t, p, i.contract, t.contract);
    } else if (command === 'constraint') {
      requireThat(['pm', 'user'].includes(actor.role), 'role');
      requireThat(text(i.text) && text(i.source), 'evidence');
      if (i.supersedes) requireThat(t.constraints.some(c => c.id === i.supersedes && c.active), 'invalid', 'superseded constraint missing');
      for (const c of t.constraints) if (c.id === i.supersedes) c.active = false;
      t.constraint_version++;
      requireThat(!i.denied_actions || (Array.isArray(i.denied_actions) && i.denied_actions.every(text)), 'invalid');
      t.constraints.push({ id: i.operation_id, text: i.text, source: i.source, version: t.constraint_version, active: true, denied_actions: i.denied_actions ?? ['automatic'] });
    } else if (command === 'assign') {
      requireThat(sameSessionLineage(p.parent, actor, p) && ['pm', 'user'].includes(actor.role) && text(i.source), 'role');
      requireThat(!terminal(t) && !t.runs.some(r => r.state === 'running'), 'state', 'assignment changes require work not started');
      requireThat(i.responsible !== undefined || i.executor !== undefined, 'assignment');
      if (fixedTeam(p) && i.executor !== undefined) requireThat(i.executor === t.owner, 'fixed_team');
      if ((p.lines || p.designer) && i.responsible !== undefined) requireThat(i.responsible === t.owner || i.responsible === p.parent.address, 'fixed_team');
      if (i.responsible !== undefined) { requireThat(p.members.some(m => m.address === i.responsible), 'unreachable'); t.responsible = i.responsible; }
      if (i.executor !== undefined) { requireThat(p.members.some(m => m.address === i.executor) && i.executor !== t.reviewer, 'unreachable'); t.owner = i.executor; }
      t.assignment_history = [...(t.assignment_history ?? []), { at: Date.now(), source: i.source, responsible: t.responsible,
        executor: t.owner, by: actor.address }];
    } else if (command === 'cancel') {
      t.state = 'cancelled'; t.cancel_source = i.source;
      for (const run of t.runs) if (run.state === 'running') {
        run.cancel_request = { source: i.source, at: Date.now(), scope: run.ownership?.cancel_scope ?? 'foreground', settled: false };
      }
      this.releaseInTransaction(t);
    } else if (command === 'claim') {
      requireThat(!p.paused, 'paused');
      if (p.mode === 'live') requireThat(this.liveBinding(p, actor), 'native_identity', 'matching live native or managed RPC binding required');
      const action = t.state === 'review' ? 'review' : 'work';
      requireThat(!t.constraints.some(c => c.active && c.denied_actions?.includes(action)), 'restricted', action);
      requireThat(!t.runs.some(r => r.last_operation?.outcome === 'unknown'), 'operation_unknown', 'verify effect before claiming');
      if (t.state === 'ready' && t.coordination?.disposition === 'return_to_owner' && t.current_run_id === t.coordination.run_id)
        requireThat(i.delivery_id === t.coordination.delivery_id, 'delivery_required', 'Claim the original coordinate_work ID; unknown sends cannot be bypassed');
      let delivery = null, approval = null;
      if (i.delivery_id) {
        delivery = this.get('delivery', i.delivery_id);
        if (i.pull && delivery?.action === 'review' && delivery.state === 'claimed') {
          requireThat(delivery.run_id === t.current_run_id && sameIdentity(delivery.rebound_recipient ?? delivery.recipient, actor), 'stale_delivery');
          const { run_id, recipient, control_epoch, input_approval_ref, claimed_from_revision } = delivery;
          (delivery.claim_history ??= []).push({ run_id, recipient, control_epoch, input_approval_ref, claimed_from_revision,
            producer_run_id: t.artifacts.at(-1).run_id });
          delivery.recipient = actor; delivery.control_epoch = p.control_epoch;
          delete delivery.rebound_recipient;
        }
        requireThat(delivery && delivery.task_id === t.task_id && sameIdentity(delivery.recipient, actor), 'identity');
        requireThat(delivery.control_epoch === p.control_epoch && delivery.state !== 'superseded', 'stale_delivery');
        requireThat(this.taskHandoff(p, t, delivery), 'delivery_scope');
        requireThat(completeContract(t.contract) && delivery.contract_digest === t.contract.digest
          && delivery.contract_version === t.contract.version, 'delivery_contract');
      }
      if (t.state === 'needs_coordination' && t.reconciliation?.reason === 'tool_scope' && !p.enabled && !this.rpcBinding(p, actor)) {
        requireThat(delivery?.action === 'reconcile' && sameIdentity(actor, p.parent), 'delivery_required');
        requireThat(delivery.state === 'host_accepted' || delivery.state === 'queued' && delivery.attempt === 0
          && !delivery.attempted_at && !delivery.host_evidence && !delivery.run_id, 'delivery_state');
      }
      if (i.pull === true || i.approval_id || t.input_approval_id) {
        approval = this.get('input-approval', i.approval_id ?? '');
        requireThat(approval?.state === 'approved' && sameIdentity(approval.member, actor) && t.input_approval_id === i.approval_id
          && approval.approved_revision === t.revision && (approval.delivery_id ?? null) === (delivery?.delivery_id ?? null)
          && approval.pull === i.pull
          && (!delivery || approval.pull || delivery.state === 'host_accepted' && delivery.revision + 1 === t.revision), 'stale_delivery');
        this.validateInputApproval(p, t, approval);
        if (approval.pull) {
          this.approvalBinding(p, actor, i);
          if (delivery.action === 'review' && delivery.state !== 'claimed' && !delivery.review_read_grant) verifyArtifact(t, t.artifacts.at(-1));
        }
      }
      if (t.state === 'ready' && t.task_id === 'A' && cc03Task(p, t)) {
        const index = t.dependencies.find(d => d.id === 'B-reviewed-index');
        if (index) requireThat(index.state === 'satisfied' && approval && delivery?.action === 'dependency_resolved'
          && delivery.delivery_id === index.resolution_delivery_id, 'delivery_required');
      }
      if (delivery) {
        if (delivery.action === 'coordinate_work') {
          requireThat(this.coordinateWorkCurrent(delivery, t, p), 'stale_delivery');
          requireThat(['queued', 'host_accepted'].includes(delivery.state), 'delivery_state', 'Unknown send requires independent receipt reconciliation');
          requireThat(!this.rpcBinding(p, actor), 'unsupported_action', 'coordinate_work has no managed RPC consumption contract');
          if (!p.enabled && delivery.state === 'queued' && t.reconciliation?.reason === 'tool_scope')
            requireThat(approval?.pull, 'delivery_required');
        }
        if (!approval && delivery.revision !== t.revision) {
          const dependency = delivery.action === 'dependency' && t.state === 'waiting'
            && t.dependencies.some(d => d.state === 'waiting' && d.provider === actor.address && d.delivery_id === delivery.delivery_id);
          const handoff = (delivery.action === 'review' && t.state === 'review'
            || ['repair', 'dependency_resolved'].includes(delivery.action) && t.state === 'ready')
            && delivery.version === (t.artifacts.at(-1)?.version ?? null);
          requireThat(delivery.state === 'host_accepted' && (dependency || handoff), 'stale_delivery');
          // Keep the receipt only across proven non-execution changes. Current restrictions still apply.
          const kinds = dependency ? ['question-open','question-present','question-pending','question-answer','question-unknown']
            : ['coverage','constraint'];
          const { count } = this.db.prepare(`SELECT count(DISTINCT json_extract(body,'$.revision')) AS count FROM events
            WHERE json_extract(body,'$.project_id')=? AND json_extract(body,'$.task_id')=? AND json_extract(body,'$.control_epoch')=?
            AND json_extract(body,'$.revision') BETWEEN ? AND ? AND json_extract(body,'$.kind') IN (SELECT value FROM json_each(?))`)
            .get(p.project_id, t.task_id, p.control_epoch, delivery.revision + 1, t.revision, JSON.stringify(kinds));
          requireThat(count === t.revision - delivery.revision, 'stale_delivery');
        }
        const managedDependency = delivery.action === 'dependency_resolved' && delivery.state === 'dispatching';
        if (managedDependency) {
          requireThat(managed?.rpc instanceof RpcReceiptHost, 'pre_send_hold', 'Exclusive managed caller required; request fields grant no pipe ownership');
          this.managedDependency(delivery, managed.rpc);
        }
        requireThat(['host_accepted', 'unknown', 'queued'].includes(delivery.state) || managedDependency
          || delivery.state === 'claimed' && delivery.action === 'review' && approval?.pull
          || delivery.state === 'dispatching' && this.rpcBinding(p, actor) && ['continue', 'reconcile'].includes(delivery.action), 'delivery_state');
      }
      const graphNode = p.graph?.nodes.find(node => node.task_id === t.task_id);
      if (graphNode && p.graph.edges.some(edge => edge.to === t.task_id)) requireThat(completeContract(t.contract) && graphNode.contract === t.contract.digest
        && graphNode.contract_version === t.contract.version, 'graph_contract');
      const graphInputs = t.state === 'ready' ? (p.graph?.edges ?? []).filter(edge => edge.to === t.task_id).map(edge => {
        const record = this.get('graph-edge', digest([p.graph.graph_id, edge.from, edge.to, edge.input]));
        const producer = p.graph.nodes.find(node => node.task_id === edge.from);
        requireThat(record && record.output_key === (edge.output_key ?? edge.input) && text(record.version)
          && record.artifact?.contract_digest === producer?.contract && record.artifact?.contract_version === producer?.contract_version
          && (record.stage === edge.required_stage
          || edge.required_stage === 'delivered' && record.stage === 'accepted'), 'graph_dependency', `${edge.from}:${edge.input}`);
        return { from: edge.from, input: edge.input, required_stage: edge.required_stage,
          output_key: edge.output_key ?? edge.input, version: record.version, artifact: record.artifact, stage: record.stage };
      }) : [];
      const graphInput = graphInputs.length ? { graph_id: p.graph.graph_id, graph_version: p.graph.version, inputs: graphInputs } : null;
      const resolvedInputs = graphInput?.inputs ?? delivery?.resolved_inputs
        ?? t.runs.find(r => r.run_id === t.artifacts.at(-1)?.run_id && t.state === 'review')?.resolved_inputs ?? [];
      this.verifyInputs(p, resolvedInputs);
      if (delivery?.action === 'graph_input') requireThat(graphInput && digest(delivery.graph_input) === digest(graphInput)
        && digest(delivery.resolved_inputs) === digest(resolvedInputs), 'stale_delivery');
      const continuation = delivery?.action === 'continue' ? delivery : !delivery && t.state === 'ready' ? this.currentContinuation(t) : null;
      let ticket = null;
      if (continuation) {
        const reason = this.continuationHold(p, t);
        requireThat(!reason && delivery, 'continuation_hold', reason ? `${reason}; parent ${p.parent.address} must verify before manual continuation` : 'Continuation claim requires its delivery ID');
        ticket = delivery?.continuation_id && this.ticket(p, delivery.continuation_id)?.kind === 'rpc'
          ? this.rpcTicket(p, delivery) : this.boundTicket(p, delivery);
        const expected = ticket?.kind === 'rpc' ? 'issued' : 'dispatched';
        requireThat(ticket?.state === expected, 'continuation_ticket', `parent ${p.parent.address} must verify the missing or stale host binding before manual continuation`);
        ticket.state = 'claimed'; ticket.claimed_at = Date.now(); ticket.claimed_revision = t.revision;
        this.put('continuation', ticket.continuation_id, ticket);
      }
      const review = t.state === 'review', coordination = t.state === 'needs_coordination' && sameSessionLineage(p.parent, actor, p);
      const dependency = t.state === 'waiting' && delivery?.action === 'dependency';
      requireThat(dependency || !(t.questions ?? []).some(unresolvedQuestion), 'question_pending', 'Resolve the original question without repeating it');
      requireThat(['ready', 'review'].includes(t.state) || coordination || dependency, 'state');
      requireThat(coordination || dependency || actor.address === (review ? t.reviewer : t.owner), 'role');
      const pending = this.db.prepare(`SELECT body FROM records WHERE kind='delivery' AND json_extract(body,'$.task_id')=?
        AND json_extract(body,'$.state') IN ('unknown','dispatching','host_accepted')`).iterate(t.task_id);
      for (const { body } of pending) {
        const original = JSON.parse(body);
        if (original.project_id !== p.project_id || original.category !== 'necessary' || original.delivery_id === delivery?.delivery_id
          || !sameIdentity(original.rebound_recipient ?? original.recipient, actor)) continue;
        requireThat(original.state === 'host_accepted', 'delivery_unknown', 'Reconcile the original attempt before starting a new run');
        requireThat(!['review', 'repair', 'dependency_resolved'].includes(original.action),
          'delivery_required', 'Claim the accepted handoff by its original ID');
      }
      requireThat(!t.runs.some(r => r.state === 'running' || r.end_reason?.reason === 'unknown' && this.unsettledReason(r)), 'active_run');
      requireThat(!this.all('task').some(other => other.runs.some(r => r.state === 'running' && sameIdentity(r.member, actor)
        || sameSessionLineage(r.member, actor, p) && this.unsettledReason(r))), 'member_busy');
      const workPull = approval?.pull && !review;
      const material = !coordination && (p.mode === 'live' || workPull) ? this.executionMaterial(t, p, actor) : null;
      requireAuthority(t, p);
      if (workPull && delivery.action === 'repair') {
        // 同一事务已核对原评审预留，只换交接引用，持续占用原资源。
        const key = `${p.project_id}:${t.task_id}`;
        this.put('reservation', key, { ...this.get('reservation', key), delivery_id: delivery.delivery_id });
      } else this.reserveInTransaction(t, delivery?.delivery_id ?? null);
      const run = { run_id: randomUUID(), task_id: t.task_id, member: actor, state: 'running', purpose: dependency ? 'dependency' : coordination ? 'coordination' : review ? 'review' : 'work',
        baseline: t.revision, control_epoch: p.control_epoch, constraint_version: t.constraint_version, session_id: actor.session_id, started_at: Date.now(), last_operation: null, recovery_from: t.recovery_from ?? null,
        previous_run_id: t.current_run_id ?? null,
        material, ...(graphInput ? { graph_input: graphInput } : {}),
        ...(completeContract(t.contract) ? { contract_snapshot: contractEnvelope(t.contract), contract_digest: t.contract.digest,
          contract_version: t.contract.version, source_task_revision: t.revision, resolved_inputs: resolvedInputs,
          delivery_id: delivery?.delivery_id ?? null } : { legacy_incomplete: true }),
        ...(dependency ? { dependency_id: t.dependencies.find(d => d.delivery_id === delivery.delivery_id).id,
          dependency_version: t.dependencies.find(d => d.delivery_id === delivery.delivery_id).version } : {}),
        ownership: { kind: i.ownership ?? 'managed', foreground: true, cancel_scope: 'foreground', shared_service: false },
        recovery: { version: 2, harness: actor.harness, adapter_hash: p.capabilities?.[actor.harness]?.adapter_hash ?? null,
          host_version: p.capabilities?.[actor.harness]?.version ?? null, tools: p.capabilities?.[actor.harness]?.verified_tools ?? null,
          model_version: 'unknown', instruction_source_version: 'unknown' },
        ...(ticket ? { continuation_id: ticket.continuation_id } : {}) };
      if (delivery?.state === 'dispatching' && this.rpcBinding(p, actor)) delivery.transport = 'rpc';
      if (managed && delivery?.action === 'dependency_resolved') run.managed_action = delivery.action;
      if (ticket) { ticket.run_id = run.run_id; this.put('continuation', ticket.continuation_id, ticket); }
      if (approval) {
        run.input_approval_ref = approval.approval_ref;
        if (approval.pull) run.pull = true;
        delete t.input_approval_id;
      }
      if (delivery) {
        if (delivery.state === 'claimed') run.recovery_from = delivery.run_id;
        if (approval) { delivery.input_approval_ref = approval.approval_ref; delivery.claimed_from_revision = t.revision; }
        delivery.state = 'claimed'; delivery.run_id = run.run_id; run.delivery_id = delivery.delivery_id;
        this.put('delivery', delivery.delivery_id, delivery);
      }
      t.runs.push(run); t.current_run_id = run.run_id;
      this.resolveExceptions(t);
      if (!review && !coordination && !dependency) t.state = 'active';
    } else if (command === 'deliver') {
      const run = t.runs.find(r => r.run_id === i.run_id);
      requireThat(t.state === 'active' && actor.address === t.owner && run?.state === 'running' && sameIdentity(run.member, actor), 'role');
      requireThat(run.run_id === t.current_run_id && run.control_epoch === p.control_epoch, 'run_binding');
      if (completeContract(t.contract)) requireThat(run.contract_digest === t.contract.digest && run.contract_version === t.contract.version
        && contractHash(run.contract_snapshot) === t.contract.digest, 'run_contract');
      this.verifyInputs(p, run.resolved_inputs ?? []);
      requireThat(text(i.version) && text(i.artifact) && text(i.check) && Array.isArray(i.remaining), 'evidence', 'version/artifact/check/remaining required');
      requireThat(i.output_key === undefined || text(i.output_key), 'output_key', 'output_key must be nonempty text');
      const outputs = [...new Set((p.graph?.edges ?? []).filter(edge => edge.from === t.task_id).map(edge => edge.output_key ?? edge.input))];
      const output_key = i.output_key ?? (outputs.length === 1 ? outputs[0] : undefined);
      const pulled = run.pull && this.get('delivery', run.delivery_id);
      if (run.pull) {
        const binding = this.approvalBinding(p, actor, i);
        requireThat(this.pullCurrent(p, t, pulled, actor, { workRun: run }), 'stale_delivery');
        const approval = this.get('input-approval', digest([p.project_id, actor, binding.source, digest(this.approvalBatch(p, actor))]));
        requireThat(approval?.state === 'approved' && approval.pull && approval.approval_ref === run.input_approval_ref
          && approval.delivery_id === pulled.delivery_id && approval.native_pid === binding.pid, 'input_batch');
        requireThat(this.executionMaterial(t, p, actor) === run.material, 'stale_execution');
        if (t.artifacts.length && ['repair', 'coordinate_work'].includes(pulled.action))
          requireThat(output_key === t.artifacts.at(-1).output_key, 'output_key');
      }
      const creation_ref = confirmedFileArtifact(this, p, t, { ...i, output_key });
      requireThat(!t.artifacts.some(a => a.version === i.version && a.output_key === output_key), 'artifact_version');
      let proof = null;
      if (completeContract(t.contract) && !/^[a-z][a-z0-9+.-]*:/i.test(i.artifact)) {
        let reference;
        try { reference = verifiedBytes(i.artifact, t.contract); }
        catch (error) { if (error.code !== 'artifact_unverified' || i.sha256 !== undefined) throw error; }
        if (reference) {
          requireThat(i.sha256 === undefined || i.sha256 === reference.sha256, 'artifact_changed');
          requireThat(!this.all('task').some(task => task.project_id === p.project_id && task.artifacts.some(a =>
            a.reference?.path === reference.path && (task.task_id !== t.task_id || a.output_key !== output_key || a.version !== i.version))), 'artifact_binding');
          proof = { producer_task_id: t.task_id, contract_version: run.contract_version, contract_digest: run.contract_digest,
            reference, sha256: reference.sha256 };
        }
      } else requireThat(i.sha256 === undefined, 'artifact_unverified');
      if (run.pull || t.design) {
        requireThat(proof, 'artifact_unverified');
        const { resource_root, resources, write_scope } = t.contract.body, path = relative(resource_root, proof.reference.path);
        requireThat([write_scope, resources.length ? resources : ['.']].every(scopes => scopes.some(scope =>
          scope === '.' || path === scope || path.startsWith(`${scope}/`))), 'artifact_scope');
        if (t.artifacts.length && ['repair', 'coordinate_work'].includes(pulled.action))
          requireThat(proof.sha256 !== t.artifacts.at(-1).sha256, 'artifact_changed', 'Redelivery requires a changed artifact');
      }
      const artifact = { version: i.version, artifact: i.artifact, check: i.check, remaining: i.remaining, run_id: run.run_id,
        revision: t.revision + 1, ...(creation_ref ? { creation_ref } : {}), ...(output_key !== undefined ? { output_key } : {}), ...(proof ?? { legacy_incomplete: true }) };
      t.artifacts.push(artifact);
      t.state = 'review'; t.next_action = 'Verify delivered version against every acceptance item';
      run.state = 'completed'; run.ended_at = Date.now();
      this.graphSatisfy(t, p, artifact, 'delivered', i.operation_id);
      this.evaluateDecisions(p);
      this.releaseInTransaction(t);
    } else if (command === 'review') {
      const run = t.runs.find(r => r.run_id === i.run_id);
      const artifact = t.artifacts.at(-1);
      requireThat(actor.role === 'tester' && actor.address === t.reviewer && actor.address !== t.owner && t.state === 'review', 'role');
      requireThat(run?.purpose === 'review' && run.state === 'running' && sameIdentity(run.member, actor), 'active_run');
      requireThat(artifact?.version === i.version, 'stale_version');
      if (run.pull) {
        this.approvalBinding(p, actor, i);
        const original = this.get('delivery', run.delivery_id);
        requireThat(!p.enabled && !p.paused && run.control_epoch === p.control_epoch && run.run_id === t.current_run_id
          && original?.state === 'claimed' && original.run_id === run.run_id && original.version === i.version
          && original.input_approval_ref === run.input_approval_ref && sameIdentity(original.recipient, actor)
          && !t.runs.some(r => this.unsettledReason(r)) && !this.rpcResourceHold(t.task_id)
          && !t.constraints.some(c => c.active && c.denied_actions?.includes('review')), 'stale_delivery');
        if (p.mode === 'live') requireThat(this.executionMaterial(t, p, actor) === run.material, 'stale_execution');
        if (t.review_read_delivery_id) this.reviewReadPaths(p, t, original, actor);
        else if (i.result !== 'pass') verifyArtifact(t, artifact);
      }
      if (completeContract(t.contract)) requireThat(run.contract_digest === t.contract.digest
        && run.contract_version === t.contract.version && contractHash(run.contract_snapshot) === t.contract.digest, 'run_contract');
      this.verifyInputs(p, run.resolved_inputs ?? []);
      if (p.file_access) confirmedFileArtifact(this, p, t, artifact);
      if (i.result === 'pass' && artifact.sha256) {
        requireThat(artifact.contract_digest === run.contract_digest, 'artifact_binding');
        verifyArtifact(t, artifact);
      }
      requireThat(text(i.evidence), 'evidence', 'review.evidence must be a non-empty string');
      requireThat(['pass', 'fail', 'partial'].includes(i.result), 'evidence', 'review.result must be pass, fail or partial');
      requireThat(Array.isArray(i.covered) && i.covered.every(c => t.acceptance.includes(c)), 'evidence',
        'review.covered must be an array of exact strings from task.acceptance');
      requireThat(i.result !== 'pass' || (t.acceptance.every(c => i.covered.includes(c)) && artifact.remaining.length === 0), 'coverage');
      const notifyParent = i.result === 'pass' && t.notify_parent_result === true;
      t.reviews.push({ version: i.version, evidence: i.evidence, result: i.result, covered: i.covered, reviewer: actor, run_id: run.run_id,
        ...(notifyParent ? { event_id: i.operation_id } : {}) });
      if (notifyParent) nextDelivery = [p.parent.address, 'parent_result'];
      run.state = 'completed'; run.ended_at = Date.now();
      t.state = i.result === 'pass' ? 'done' : i.result === 'fail' ? 'ready' : 'review';
      if (i.result === 'pass') t.next_action = null;
      if (run.pull && i.result === 'fail') t.next_action = text(i.next_action) ? i.next_action : `修复 ${i.version} 并提交新版，失败依据为 ${i.evidence}`;
      if (i.result === 'pass') { this.graphSatisfy(t, p, artifact, 'accepted', i.operation_id); this.releaseInTransaction(t); this.evaluateDecisions(p); }
      requireThat(t.state === 'done' || text(t.next_action), 'invalid', 'next_action required');
    } else if (command === 'operation') {
      const run = t.runs.find(r => r.run_id === i.run_id);
      requireThat(run && sameSessionLineage(run.member, actor, p), 'role', 'run member or its explicitly rebound same-UUID successor required');
      requireThat(text(i.operation_ref) && text(i.evidence) && ['confirmed', 'unknown', 'failed'].includes(i.outcome), 'evidence');
      const outstanding = run.last_operation?.outcome === 'unknown';
      // A naturally ended run must still let its own member record an independently verified effect.
      requireThat(['running', 'interrupted', 'unknown', 'cancel_requested'].includes(run.state)
        || (run.state === 'waiting' && outstanding)
        || (run.state === 'completed' && outstanding && run.run_id === t.current_run_id
          && ['needs_coordination', 'cancelled'].includes(t.state) && !t.runs.some(r => r.state === 'running')),
        'role', 'only the current completed run may record its own outstanding unknown effect');
      if (outstanding) requireThat(run.last_operation.id === i.operation_ref, 'operation_unknown', 'a new operation cannot replace an unverified effect');
      run.last_operation = { id: i.operation_ref, outcome: i.outcome, evidence: i.evidence };
      const settled = outstanding && (i.outcome === 'confirmed' || i.outcome === 'failed');
      if (t.state === 'cancelled' || t.state === 'waiting' && (run.state === 'waiting' || settled)) this.releaseInTransaction(t);
      if (outstanding && t.next_action === `Verify operation ${i.operation_ref} effect`)
        t.next_action = `Parent coordinates after verified operation ${i.operation_ref} (${i.outcome})`;
    } else if (command === 'coverage') {
      requireThat(sameIdentity(actor, p.parent) && text(i.source) && ['complete', 'unknown'].includes(i.coverage), 'role');
      t.input_coverage = i.coverage; t.coverage_source = i.source; t.coverage_controller = actor.address;
    } else if (command === 'recover') {
      requireThat(actor.address === t.owner || sameSessionLineage(p.parent, actor, p), 'role');
      requireThat(text(i.source) && text(i.next_action), 'evidence');
      requireThat(!p.paused, 'paused');
      requireAuthority(t, p);
      const pending = this.pendingInputs(p.project_id).snapshot;
      if (pending.events.length) { t.input_coverage = 'unknown'; t.coverage_source = `pending-inputs:${pending.sha256}`; }
      const old = t.runs.at(-1);
      if (old?.state === 'running') {
        const binding = this.get('native', `${p.project_id}:${old.member.address}`);
        requireThat(binding?.pending_settlement?.run_id !== old.run_id, 'settlement_pending', 'Wait for the original stop or timeout');
        old.state = 'interrupted';
      }
      for (const attempt of t.runs.filter(r => r === old || this.unsettledReason(r))) {
        const config = attempt.recovery, capability = p.capabilities?.[attempt.member.harness];
        requireThat(!config || (config.version <= 2 && config.harness === attempt.member.harness
          && (!config.adapter_hash || config.adapter_hash === capability?.adapter_hash)
          && (!config.host_version || config.host_version === capability?.version)
          && (!config.tools || digest(config.tools) === digest(capability?.verified_tools ?? null))), 'recovery_incompatible');
      }
      t.recovery_from = old?.run_id ?? null;
      const outstanding = t.runs.find(r => this.unsettledReason(r));
      t.state = outstanding || t.input_coverage !== 'complete' ? 'needs_coordination' : this.waitingOn(t) ? 'waiting' : 'ready';
      if (outstanding?.last_operation?.outcome === 'unknown') t.next_action = `Verify operation ${outstanding.last_operation.id} effect`;
      else t.next_action = outstanding ? `Verify run ${outstanding.run_id}: ${this.unsettledReason(outstanding)}` : i.next_action;
      t.recovery_source = i.source;
    } else if (command === 'rpc-settle') {
      const run = t.runs.at(-1);
      const coordination = run?.purpose === 'coordination' && sameIdentity(p.parent, actor);
      requireThat(actor.address === t.owner || coordination, 'role');
      const receipt = this.get('rpc-receipt', i.receipt_id), binding = this.rpcBinding(p, actor);
      requireThat(receipt && binding && receipt.state === 'consumed' && receipt.actor.address === actor.address
        && receipt.task_id === t.task_id && receipt.run_id === t.current_run_id && receipt.session_id === binding.session_id
        && receipt.pid === binding.rpc_pid && receipt.delivery_id === (t.runs.at(-1)?.delivery_id ?? null), 'rpc_receipt');
      if (receipt.settled_at) return t;
      requireThat((t.state === 'active' || coordination && t.state === 'needs_coordination') && run?.state === 'running' && !p.paused, 'state');
      requireThat(run.control_epoch === p.control_epoch && run.constraint_version === t.constraint_version
        && (!binding.no_tools && !binding.managed_tool || p.enabled) && (!binding.managed_tool || qualifiedRpc(p, binding))
        && t.input_coverage === 'complete' && !this.pendingInputs(p.project_id).snapshot.events.length
        && !t.constraints.some(c => c.active && c.denied_actions?.includes('automatic')), 'receipt_control');
      if (binding.manual_only || binding.managed_tool) {
        const calls = this.all('rpc-tool').filter(call => call.receipt_id === receipt.receipt_id);
        requireThat(calls.length && calls.every(call => call.allowed && call.outcome === 'confirmed'), 'rpc_effect',
          `Parent ${p.parent.address} must reconcile the original tool results for ${receipt.receipt_id}`);
      }
      run.state = 'completed'; run.end_reason = { reason: 'natural', source: `rpc:${receipt.receipt_id}` }; run.ended_at = Date.now();
      t.stall ??= { episode: receipt.receipt_id, continuations: 0, coordinated: false };
      if (coordination) {
        t.reconciliation = { ...t.reconciliation, claimed_by: actor.address, run_id: run.run_id, receipt_id: receipt.receipt_id };
      } else if ((t.stall.continuations ?? 0) === 0 && !this.currentContinuation(t)) {
        t.stall.continuations = 1;
        t.state = 'ready';
        const revision = t.revision + 1;
        const continuation_id = digest([receipt.receipt_id, run.run_id, revision]);
        const delivery = this.queue(t, p, { ...i, operation_id: `rpc-continue:${continuation_id}` }, actor.address, 'continue');
        delivery.continuation_id = continuation_id; delivery.revision = revision;
        this.put('delivery', delivery.delivery_id, delivery);
        const ticket = { kind: 'rpc', continuation_id, project_id: p.project_id, task_id: t.task_id,
          delivery_id: delivery.delivery_id, revision, control_epoch: p.control_epoch, run_id: run.run_id,
          receipt_id: receipt.receipt_id, session_id: binding.session_id, relay_pid: binding.relay_pid, rpc_pid: binding.rpc_pid,
          session_file: binding.session_file, source: i.source, state: 'issued', issued_at: Date.now() };
        this.put('continuation', continuation_id, ticket);
      } else {
        t.state = 'needs_coordination';
        t.next_action = `Parent ${p.parent.address} verifies lack of progress after the one RPC continuation`;
        t.reconciliation = { owner: p.parent.address, reason: 'continuation exhausted', source: i.source,
          resume_condition: 'Parent records a verified next action; automatic continuation budget is not reset' };
        if (!t.stall.coordinated) {
          t.stall.coordinated = true;
          const delivery = this.queue(t, p, { ...i, operation_id: `${i.operation_id}:reconcile` }, p.parent.address, 'reconcile');
          delivery.revision = t.revision + 1; this.put('delivery', delivery.delivery_id, delivery);
        }
      }
      receipt.settled_at = Date.now(); receipt.settled_revision = t.revision + 1;
      this.put('rpc-receipt', receipt.receipt_id, receipt);
      if (run.delivery_id) {
        const delivery = this.get('delivery', run.delivery_id);
        delivery.state = 'fulfilled'; delivery.fulfillment = { receipt_id: receipt.receipt_id, run_id: run.run_id };
        this.put('delivery', delivery.delivery_id, delivery);
      }
    } else if (command === 'question-open') {
      const run = t.runs.find(r => r.run_id === i.run_id);
      requireThat(!p.paused && actor.address === t.owner && run && sameSessionLineage(run.member, actor, p)
        && ['running', 'waiting'].includes(run.state) && ['active', 'waiting'].includes(t.state)
        && (t.state === 'waiting' || t.current_run_id === run.run_id)
        && run.last_operation?.outcome !== 'unknown', 'active_run');
      requireAuthority(t, p);
      requireThat(text(i.question_id) && text(i.question) && text(i.source), 'evidence');
      const brief = normalizeBrief(i.question, i.brief);
      if (brief.resume) {
        const [dep] = t.dependencies;
        requireThat(!p.enabled && !p.file_access && t.dependencies.length === 1 && dep.wait_run_id === run.run_id
          && dep.id === brief.resume.dependency_id && dep.version === brief.resume.version
          && (!t.questions?.length || i.supersedes === t.questions.at(-1).question_id), 'question_version');
      }
      if (brief.choices) {
        requireThat(run.control_epoch === p.control_epoch && run.constraint_version === t.constraint_version
          && run.purpose === 'work' && run.run_id === t.current_run_id && !this.unsettledReason(run), 'active_run');
        if (p.mode === 'live') {
          this.approvalBinding(p, actor, i);
          this.executionMaterial(t, p, actor);
        }
      }
      t.questions ??= [];
      let prior, change;
      if (i.supersedes !== undefined) {
        prior = t.questions.find(q => q.question_id === i.supersedes);
        requireThat(brief.choices && prior?.brief?.choices && ['prepared', 'opening', 'pending', 'unavailable'].includes(prior.state)
          && prior.run_id === run.run_id && sameSessionLineage(prior.member, actor, p), 'question_revision');
        change = briefLine(i.change);
      } else requireThat(i.change === undefined, 'question_revision');
      requireThat(!t.questions.some(q => q.question_id === i.question_id || q !== prior && unresolvedQuestion(q) && q.question === i.question),
        'question_exists', 'Do not repeat an existing question');
      const { publication, file_review } = freezeMaterials(brief, i.publication, i.file_review, t.contract, change);
      displayBrief(brief, i.display_columns, publication?.title, change);
      if (file_review) displayBrief(brief, i.display_columns, '打开 HTML 简报', change);
      const question = { question_id: i.question_id, question: i.question, member: actor, run_id: run.run_id,
        state: 'prepared', attempt: 0, attribution: 'unknown', open_revision: t.revision + 1, control_epoch: p.control_epoch,
        constraint_version: t.constraint_version, source: i.source, created_at: Date.now(), brief,
        ...(publication ? { publication } : {}), ...(file_review ? { file_review } : {}),
        brief_digest: questionDigest({ brief, publication, file_review, constraint_version: t.constraint_version }) };
      verifyQuestionMaterials(question, t.contract, p.mode === 'live');
      if (prior) {
        requireThat(prior.brief_digest !== question.brief_digest, 'question_revision', '新版需要实质变化');
        question.supersedes = prior.question_id; question.change = change;
        prior.superseded_from = prior.state; prior.state = 'superseded'; prior.superseded_by = question.question_id;
      }
      t.questions.push(question);
      t.state = 'waiting'; t.next_action = `Wait for question ${i.question_id}`; run.state = 'waiting';
      this.releaseInTransaction(t);
    } else if (command === 'wait') {
      requireThat(actor.address === t.owner && text(i.condition) && text(i.version) && text(i.request) && text(i.dependency_id), 'evidence');
      requireThat(p.members.some(m => m.address === i.provider), 'unreachable', 'dependency provider missing');
      requireThat(!t.dependencies.some(d => d.id === i.dependency_id), 'conflict', 'dependency exists');
      requireThat(i.deadline === undefined || Number.isSafeInteger(i.deadline) && i.deadline > 0, 'deadline');
      if (t.task_id === 'A' && cc03Task(p, t)) {
        const producer = this.get('task', 'B');
        requireThat(i.dependency_id === 'B-reviewed-index' && i.provider === p.file_access.slots.b
          && i.result?.task_id === 'B' && producer?.project_id === p.project_id && producer.state === 'active'
          && i.version === cc03Task(p, producer).artifact.version && producer.current_run_id === i.result.run_id
          && producer.runs.some(r => r.run_id === i.result.run_id && r.state === 'running' && r.control_epoch === p.control_epoch)
          && t.state === 'active' && t.runs.some(r => r.run_id === t.current_run_id && r.state === 'running'
            && r.purpose === 'work' && sameIdentity(r.member, actor)), 'dependency_result');
      }
      if (i.result !== undefined) {
        requireThat(i.result && text(i.result.task_id) && text(i.result.run_id), 'dependency_result', 'result requires task_id and run_id');
        const producer = this.get('task', i.result.task_id), provider = p.members.find(m => m.address === i.provider);
        const run = producer?.runs.find(r => r.run_id === i.result.run_id);
        requireThat(producer?.project_id === p.project_id && producer.task_id !== t.task_id && run?.purpose === 'work'
          && sameSessionLineage(run.member, provider, p), 'dependency_result', 'result must name a same-project provider work run');
      }
      // 只在实际进入等待时记录原生作者的 work。提供者领取请求后 current_run_id 会改变。
      const work = t.runs.find(r => r.run_id === t.current_run_id);
      const nativeWait = !p.enabled && !p.paused && !p.file_access && !t.dependencies.length && !t.questions?.length
        && !t.artifacts.length && t.state === 'active' && completeContract(t.contract) && !work?.graph_input
        && work?.purpose === 'work' && work.state === 'running' && sameIdentity(work.member, actor)
        && workOwner(actor, t) && actor.harness === 'omp' && !this.rpcBinding(p, actor)
        && this.liveBinding(p, actor)?.transport === 'native';
      t.dependencies.push({ id: i.dependency_id, provider: i.provider, condition: i.condition, version: i.version, request: i.request,
        control_epoch: p.control_epoch, constraint_version: t.constraint_version, wait_owner: t.owner,
        ...(nativeWait ? { wait_run_id: work.run_id } : {}),
        state: 'waiting', delivery_id: null, ...(i.result !== undefined ? { result: { task_id: i.result.task_id, run_id: i.result.run_id } } : {}),
        ...(i.deadline ? { deadline: i.deadline, deadline_handled: false } : {}) });
      t.state = 'waiting'; t.next_action = i.request;
      for (const run of t.runs) if (run.state === 'running' && run.purpose === 'work' && sameSessionLineage(run.member, actor, p)) run.state = 'waiting';
      this.releaseInTransaction(t);
      nextDelivery = [i.provider, 'dependency'];
    } else if (command === 'satisfy') {
      const dependency = t.dependencies.find(d => d.id === i.dependency_id);
      requireThat(dependency && actor.address === dependency.provider && dependency.version === i.version, 'dependency_mismatch');
      requireThat(text(i.evidence), 'evidence');
      if (dependency.state === 'satisfied') { requireThat(dependency.evidence === i.evidence, 'operation_conflict'); return t; }
      if (t.task_id === 'A' && cc03Task(p, t)) {
        requireThat(dependency.id === 'B-reviewed-index' && dependency.state === 'waiting'
          && this.get('task', 'B')?.artifacts.at(-1)?.artifact === i.evidence, 'dependency_result');
        verifyIndex(this, p, t, true);
      }
      const rule = t.questions?.at(-1)?.brief?.resume;
      const decisionMaterial = rule?.dependency_id === dependency.id;
      if (dependency.result) {
        const producer = this.get('task', dependency.result.task_id);
        const run = producer?.runs.find(r => r.run_id === dependency.result.run_id);
        const artifact = producer?.artifacts.find(a => a.run_id === dependency.result.run_id && a.version === dependency.version);
        requireThat(producer?.project_id === p.project_id && run?.purpose === 'work' && run.state === 'completed'
          && sameSessionLineage(run.member, actor, p) && artifact?.artifact === i.evidence,
          'dependency_result', 'provider must verify the bound run committed this exact version and artifact');
        if (decisionMaterial) dependency.material = verifyArtifact(producer, artifact).reference;
        dependency.result_revision = artifact.revision;
      }
      dependency.state = 'satisfied'; dependency.evidence = i.evidence;
      if (decisionMaterial) {
        requireThat(i.next_action === undefined || i.next_action === rule.next_action, 'question_version');
        if (dependency.result) this.verifyDecisionMaterial(t, dependency);
        else dependency.material = verifiedBytes(i.evidence, t.contract);
      }
      const request = this.get('delivery', dependency.delivery_id);
      if (request) {
        request.state = 'fulfilled'; request.fulfillment = { event_id: i.operation_id, evidence: i.evidence };
        this.put('delivery', request.delivery_id, request);
        const run = t.runs.find(r => r.run_id === request.run_id);
        if (run) {
          run.state = 'completed';
          if (this.get('reservation', `${t.project_id}:${t.task_id}`)?.delivery_id === request.delivery_id)
            this.releaseInTransaction(t);
        }
      }
      if (this.canResumeWait(t, p)) {
        t.state = 'ready'; requireThat(text(i.next_action), 'invalid', 'next action required'); t.next_action = i.next_action;
        nextDelivery = [t.owner, 'dependency_resolved'];
      }
    } else if (command === 'coordinate') {
      requireThat(sameSessionLineage(p.parent, actor, p) && text(i.next_action) && text(i.source), 'role');
      const run = t.runs.find(r => r.run_id === i.run_id);
      requireThat(run?.purpose === 'coordination' && run.state === 'running' && sameIdentity(run.member, actor), 'active_run');
      requireThat(!this.waitingOn(t), 'waiting', 'Recorded question or dependency is unresolved');
      const stopped = t.runs.at(-2);
      if (stopped?.purpose === 'review' && stopped.scope_gate && stopped.delivery_id)
        requireThat(i.disposition === 'return_to_owner', 'coordination_disposition');
      if (i.disposition === 'return_to_owner') {
        requireThat(!p.paused, 'paused');
        requireThat(sameIdentity(actor, p.parent) && run.run_id === t.current_run_id
          && run.control_epoch === p.control_epoch && completeContract(t.contract)
          && run.contract_digest === t.contract.digest && run.contract_version === t.contract.version, 'run_contract');
        const owner = p.members.find(member => member.address === t.owner);
        requireThat(owner && !p.member_holds?.some(row => sameIdentity(row.member, owner)), 'identity');
        requireAuthority(t, p);
        requireThat(!t.constraints.some(c => c.active && c.denied_actions?.some(action => ['work', 'automatic', 'coordinate_work'].includes(action))), 'restricted');
        requireThat(!t.runs.some(row => row.state === 'unknown' || this.unsettledReason(row)) && !this.rpcResourceHold(t.task_id)
          && !this.all('rpc-receipt').some(receipt => receipt.task_id === t.task_id
            && ['prepared', 'dispatched', 'accepted', 'unknown'].includes(receipt.state)), 'coordination_unsettled');
        if (stopped?.purpose === 'review' && stopped.state === 'interrupted' && stopped.delivery_id) {
          const review = this.get('delivery', stopped.delivery_id);
          const reconcile = run.delivery_id && this.get('delivery', run.delivery_id);
          requireThat(stopped.end_reason?.reason === 'tool_scope' && stopped.scope_gate && t.reconciliation?.run_id === stopped.run_id
            && run.previous_run_id === stopped.run_id && reconcile?.action === 'reconcile' && reconcile.state === 'claimed'
            && reconcile.run_id === run.run_id && reconcile.task_id === t.task_id && reconcile.project_id === p.project_id
            && review?.state === 'claimed' && review.action === 'review' && review.task_id === t.task_id && review.project_id === p.project_id
            && review.run_id === stopped.run_id && sameIdentity(review.recipient, stopped.member)
            && sameSessionLineage(stopped.member, p.members.find(m => m.address === t.reviewer), p)
            && review.version === t.artifacts.at(-1)?.version && review.contract_digest === t.contract.digest
            && !t.reviews.some(r => r.run_id === stopped.run_id)
            && !this.all('delivery').some(d => d.task_id === t.task_id && ['unknown','dispatching','host_accepted'].includes(d.state)),
            'coordination_unsettled');
          verifyArtifact(t, t.artifacts.at(-1));
          this.put('delivery', review.delivery_id, { ...review, state: 'superseded', reconciliation: i.source, coordinated_by: run.run_id });
        }
        nextDelivery = [t.owner, 'coordinate_work'];
      }
      run.state = 'completed'; t.next_action = i.next_action; t.state = 'ready';
      t.coordination = { source: i.source, next_action: i.next_action, owner: t.owner,
        ...(i.disposition ? { disposition: i.disposition, run_id: run.run_id,
          original_delivery_id: run.delivery_id ?? null, request_revision: i.expected_revision } : {}) };
      if (run.delivery_id) { const d = this.get('delivery', run.delivery_id); d.state = 'fulfilled'; d.fulfillment = { event_id: i.operation_id }; this.put('delivery', d.delivery_id, d); }
    } else if (command === 'progress') {
      requireThat(actor.address === t.owner && text(i.evidence) && text(i.version) && text(i.next_action), 'role');
      requireThat(Array.isArray(i.covered) && i.covered.length && i.covered.every(c => t.acceptance.includes(c)), 'evidence');
      requireThat(i.next_action !== t.next_action && !(t.progress ?? []).some(r => r.evidence === i.evidence || r.version === i.version), 'no_progress');
      t.progress = [...(t.progress ?? []), { evidence: i.evidence, version: i.version, covered: i.covered, next_action: i.next_action }];
      t.next_action = i.next_action; t.stall = null;
    } else if (command === 'handoff') {
      requireThat(sameSessionLineage(p.parent, actor, p) && text(i.source) && text(i.evidence) && text(i.next_action), 'role', 'parent-recorded host denial requires source, evidence and next_action');
      requireThat(!terminal(t) && !t.runs.some(r => r.state === 'running'), 'state', 'running or terminal task cannot be handed off');
      t.handoff = { owner: t.owner, previous_state: t.state, reason: 'owner_unavailable', evidence: i.evidence, source: i.source, at: Date.now(), by: actor.address };
      t.state = 'needs_coordination';
      t.reconciliation = { owner: p.parent.address, reason: 'owner_unavailable', source: i.source,
        resume_condition: 'Replace the owner with an available member holding a live binding, or complete the work manually and coordinate' };
      t.next_action = i.next_action;
      nextDelivery = [p.parent.address, 'reconcile'];
    } else if (command === 'end') {
      requireThat(t.runs.some(r => r.run_id === i.run_id && sameIdentity(r.member, actor)) || sameSessionLineage(p.parent, actor, p), 'role');
      requireThat(text(i.source) && ['natural', 'user', 'interrupted', 'failed', 'unknown'].includes(i.reason), 'evidence');
      const run = t.runs.find(r => r.run_id === i.run_id);
      requireThat(run, 'active_run');
      if (i.host_state === 'working' || ['heartbeat', 'title', 'snapshot', 'replay'].includes(i.event_kind)) return t;
      if (run.end_reason?.settlement_event_id) {
        requireThat(i.reason === run.end_reason.reason && i.source === run.end_reason.source
          && i.settlement_event_id === run.end_reason.settlement_event_id, 'end_conflict');
        return t;
      }
      const lateSettlement = run.end_reason?.reason === 'unknown' && i.reason !== 'unknown';
      if (run.end_reason && !lateSettlement) return t;
      if (lateSettlement) {
        const evidence = this.get('native-event', i.settlement_event_id ?? '');
        const expired = this.lateStop(p, run);
        if (expired && expired.receipt.settlement_event_id === i.settlement_event_id) {
          run.settlement = { event_id: i.settlement_event_id, source: expired.receipt.source, pid: expired.pid };
        }
        const reason = evidence?.kind === 'session_stop' && run.settlement?.event_id === i.settlement_event_id
          && run.settlement.source === evidence.source ? 'natural' : evidence?.kind === 'agent_end'
            ? ({ aborted: 'interrupted', error: 'failed' })[evidence.stop_reason] : null;
        requireThat(evidence?.project_id === p.project_id && evidence.task_id === t.task_id && evidence.run_id === run.run_id
          && sameIdentity(evidence.member, run.member) && evidence.source === i.source && reason === i.reason
          && Number.isSafeInteger(evidence.occurred_at) && evidence.occurred_at >= run.ended_at, 'end_evidence',
        'A recorded terminal for the original run and member is required');
      }
      if (i.reason === 'user') {
        requireThat(['pm', 'user'].includes(actor.role) && sameSessionLineage(p.parent, actor, p), 'role', 'user stop requires parent authorization');
        p.paused = true; p.control_epoch++; p.revision++; p.control_source = i.source;
        this.put('project', p.project_id, p);
      }
      if (run.state === 'running' || lateSettlement || run.state === 'unknown' && run.cancel_request?.settled === false)
        run.state = i.reason === 'user' ? 'user_stopped' : i.reason === 'interrupted' ? 'interrupted' : i.reason === 'natural' ? 'completed' : i.reason === 'failed' ? 'failed' : 'unknown';
      if (run.cancel_request) {
        run.cancel_request.settled = i.reason !== 'unknown';
        if (run.cancel_request.settled) run.cancel_request.settled_at = Date.now();
      }
      if (lateSettlement) {
        (run.end_history ??= []).push({ reason: run.end_reason, ended_at: run.ended_at });
      }
      run.end_reason = { reason: i.reason, source: i.source, ...(lateSettlement ? { settlement_event_id: i.settlement_event_id } : {}) }; run.ended_at = Date.now();
      if (lateSettlement) this.put('task', t.task_id, t);
      if (t.state === 'cancelled' || lateSettlement && t.state === 'waiting') this.releaseInTransaction(t);
      if (lateSettlement && this.canResumeWait(t, p)) {
        requireThat(text(i.next_action), 'invalid', 'next action required');
        t.state = 'ready'; t.next_action = i.next_action; nextDelivery = [t.owner, 'dependency_resolved'];
      }
      t.stall ??= { episode: i.operation_id, continuations: 0, coordinated: false };
      if (!lateSettlement && !p.paused && !terminal(t) && !this.waitingOn(t) && !['waiting', 'review'].includes(t.state)) {
        const facts = p.capabilities?.[run.member.harness]?.facts;
        const verifiedTools = p.capabilities?.[run.member.harness]?.verified_tools;
        const required = ['natural_end', 'user_stop', 'background_stop', 'instruction_stream', 'before_tool', 'session_identity', ...(verifiedTools ? ['excluded_tools', ...verifiedTools.map(name => `tool:${name}`)] : [])];
        const supported = required.every(key => facts?.[key]?.status === 'confirmed');
        const deliveries = this.all('delivery').filter(d => d.task_id === t.task_id);
        for (const delivery of deliveries) {
          if (delivery.state === 'queued' && (delivery.revision !== t.revision || delivery.control_epoch !== p.control_epoch)) {
            delivery.state = 'superseded'; delivery.reconciliation = i.source;
            this.put('delivery', delivery.delivery_id, delivery);
          }
        }
        const inflight = deliveries.some(d => ['dispatching', 'host_accepted', 'unknown'].includes(d.state)
          || d.state === 'queued' && d.revision === t.revision && d.control_epoch === p.control_epoch);
        const settlement = run.settlement && this.get('native-event', run.settlement.event_id);
        const settled = i.event_kind === 'session_stop' && settlement?.kind === 'session_stop'
          && settlement.run_id === run.run_id && sameIdentity(settlement.member, run.member) && settlement.source === i.source;
        const hold = this.continuationHold(p, t);
        const allowed = supported && settled && !hold && i.reason === 'natural' && i.native === true
          && run.last_operation?.outcome !== 'unknown' && !t.constraints.some(c => c.active && c.denied_actions?.includes('automatic'));
        if (!inflight) {
          t.state = 'needs_coordination';
          const reason = hold ?? (t.stall.continuations ? 'continuation exhausted' : allowed ? 'Native continuation ticket requires verification' : 'stop/capability/coverage requires verification');
          t.reconciliation = { owner: p.parent.address, reason, source: i.source, resume_condition: 'Bound owner records verified next action and authorization' };
          this.queueException(t, p, reason, i.source);
          if (hold) t.next_action = `Parent ${p.parent.address} verifies current inputs and records a manual next action`;
          if (!t.stall.coordinated) { t.stall.coordinated = true; nextDelivery = [p.parent.address, 'reconcile']; }
        } else {
          t.state = 'needs_coordination';
          t.reconciliation = { owner: p.parent.address, reason: 'delivery effect requires verification', source: i.source,
            resume_condition: 'Reconcile the existing delivery before dispatching another action' };
          this.queueException(t, p, 'delivery effect requires verification', i.source);
        }
      }
    } else if (command === 'redeliver') {
      requireThat(sameSessionLineage(p.parent, actor, p) && text(i.evidence), 'role');
      requireThat(t.state !== 'review' || !t.review_read_delivery_id, 'delivery_required');
      const old = this.get('delivery', i.delivery_id);
      requireThat(old?.action !== 'coordinate_work', 'coordination_delivery', 'Keep the original coordinate_work intent; a different disposition needs its own coordination run');
      requireThat(this.taskHandoff(p, t, old?.rebound_recipient ? { ...old, recipient: old.rebound_recipient } : old), 'delivery_scope');
      requireThat(!old.replaced_by && (['held', 'failed', 'superseded'].includes(old.state) || old.state === 'unknown' && i.outcome === 'not_sent'), 'delivery_state', 'unknown needs positive not-sent evidence; use the latest delivery');
      requireThat(!t.runs.some(r => r.state === 'running'), 'active_run');
      replacedDelivery = old;
      if (old.action === 'continue') {
        this.holdContinuation(t, p, old, 'Native continuation cannot be redelivered without a new host receipt', i.evidence);
        nextDelivery = [p.parent.address, 'reconcile'];
      } else nextDelivery = [(old.rebound_recipient ?? old.recipient).address, old.action];
    } else requireThat(false, 'unknown_command', command);
    if (t.state !== 'review') delete t.review_read_delivery_id;
    t.revision++;
    if (command === 'question-open') this.refreshWaitingDeliveries(t);
    if (nextDelivery) {
      const causal = command === 'coordinate' && i.disposition === 'return_to_owner';
      const operation_id = causal ? `coordinate:${digest([p.project_id, t.task_id, i.run_id, i.disposition])}` : i.operation_id;
      const d = this.queue(t, p, { ...i, operation_id }, ...nextDelivery);
      if (causal) {
        d.coordination = { run_id: i.run_id, original_delivery_id: t.coordination.original_delivery_id,
          disposition: i.disposition, source_event_id: i.operation_id, source: i.source, next_action: i.next_action };
        t.coordination.delivery_id = d.delivery_id;
        this.put('delivery', d.delivery_id, d);
      }
      if (command === 'wait') t.dependencies.at(-1).delivery_id = d.delivery_id;
      if (replacedDelivery) {
        this.put('delivery', i.delivery_id, { ...replacedDelivery, state: 'superseded', reconciliation: i.evidence, replaced_by: d.delivery_id });
        for (const dependency of t.dependencies) {
          if (dependency.delivery_id !== i.delivery_id) continue;
          dependency.delivery_id = d.delivery_id;
          dependency.control_epoch = p.control_epoch;
          dependency.wait_owner = t.owner;
        }
      }
    }
    let originalReview, queued;
    if (command === 'deliver' || (command === 'review' && i.result !== 'partial')) {
      const run = t.runs.find(r => r.run_id === i.run_id);
      if (run.delivery_id) {
        const consumed = this.get('delivery', run.delivery_id);
        if (command === 'review' && i.result === 'fail' && this.schema_version === 2 && !p.enabled && !p.file_access
          && consumed.action === 'review') {
          requireThat(consumed.state === 'claimed' && consumed.delivery_id === run.delivery_id && consumed.run_id === run.run_id
            && consumed.project_id === p.project_id && consumed.task_id === t.task_id && consumed.version === i.version
            && sameIdentity(consumed.recipient, actor), 'stale_delivery');
          originalReview = consumed;
        }
        consumed.state = 'fulfilled'; consumed.fulfillment = { event_id: i.operation_id, version: i.version };
        this.put('delivery', consumed.delivery_id, consumed);
      }
      if (t.state !== 'done') queued = this.queue(t, p, i, command === 'deliver' ? t.reviewer : t.owner, command === 'deliver' ? 'review' : 'repair');
    }
    this.put('task', t.task_id, t);
    if (command === 'deliver' || command === 'review' && i.result === 'pass') this.evaluateDecisions(p);
    const event = this.event(command, i, t, p);
    if (originalReview) {
      const failed = t.reviews.at(-1);
      requireThat(failed.result === 'fail' && failed.run_id === event.run_id && failed.version === originalReview.version
        && originalReview.fulfillment.event_id === event.event_id && queued.action === 'repair' && queued.event_id === event.event_id
        && queued.version === failed.version && queued.recipient.address === t.owner, 'issue_source');
      const background = `独立评审未通过，版本 ${failed.version}。请核对原评审依据并补充返修记录。`;
      TaskStore.#recordObservation(this, { operation_id: randomUUID(), issue_id: randomUUID(), entry_id: randomUUID(), actor,
        observation_kind: 'review_failure', type: 'defect', title: '独立评审未通过', body: background, summary: { background },
        source_identity: `review:${digest([actor.core_id, actor.machine, actor.address, actor.created_ms, actor.harness, actor.session_id])}`,
        source_event_ref: event.event_id, source_problem_key: 'review_failure', source: `review:${event.event_id}`,
        occurred_at: event.occurred_at, run_id: failed.run_id, delivery_id: originalReview.delivery_id,
        evidence: [`review-run:${failed.run_id}#evidence`, `delivery:${queued.delivery_id}`] }, p, actor, t);
    }
    return t;
  }
  markdown(project_id) {
    const project = this.get('project', project_id);
    requireThat(project, 'unknown_project');
    const tasks = this.all('task').filter(t => t.project_id === project_id);
    const deliveries = this.all('delivery').filter(d => d.project_id === project_id);
    const reservations = this.all('reservation').filter(r => r.project_id === project_id);
    const events = this.events().filter(e => e.project_id === project_id);
    const native = this.all('native-event').filter(e => e.project_id === project_id).sort((a, b) => a.occurred_at - b.occurred_at || a.sequence - b.sequence);
    return `# ${project_id}\n\nRead-only projection; control epoch ${project.control_epoch}; paused ${project.paused}\n\n` +
      [['Project and controls', project], ...tasks.map(t => [`${t.task_id} — revision ${t.revision}`, t]), ['Deliveries (acceptance is not claim)', deliveries], ['Resource reservations', reservations], ['Events and source references', events], ['Private native inputs and lifecycle', native], ['Private pending input snapshot', this.pendingInputs(project_id).snapshot]].map(([title, body]) => `## ${title}\n\n\`\`\`json\n${JSON.stringify(body, null, 2)}\n\`\`\`\n`).join('\n') + '\n' + this.issueExport({ project_id, actor: project.parent });
  }
  backup(path) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    let copy;
    try {
      writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 });
      const version = this.db.prepare('PRAGMA data_version').get().data_version;
      const snapshots = this.all('project').map(p => this.pendingInputs(p.project_id).snapshot);
      const prefix = `${basename(this.path)}.input-`;
      for (const name of readdirSync(dirname(this.path))) {
        if (!name.startsWith(prefix) || !/^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length))) continue;
        const file = join(dirname(this.path), name), events = readInputJournal(file);
        requireThat(!events.length || snapshots.some(s => inputJournalPath(this.path, s.project_id, events[0].session) === file), 'input_journal', 'sidecar has no matching project in backup');
      }
      this.db.prepare('VACUUM INTO ?').run(temporary);
      requireThat(version === this.db.prepare('PRAGMA data_version').get().data_version
        && snapshots.every(s => digest(s) === digest(this.pendingInputs(s.project_id).snapshot)), 'backup_conflict', 'database or pending inputs changed during backup');
      copy = new DatabaseSync(temporary);
      for (const snapshot of snapshots) {
        const p = JSON.parse(copy.prepare('SELECT body AS body FROM records WHERE kind=? AND id=?').get('project', snapshot.project_id).body);
        requireThat(p.revision === snapshot.revision && p.control_epoch === snapshot.control_epoch, 'backup_conflict', 'snapshot controls differ from database copy');
        copy.prepare('DELETE FROM records WHERE kind=? AND id=?').run('input-journal', snapshot.project_id);
        if (snapshot.events.length) copy.prepare('INSERT INTO records VALUES(?,?,?)').run('input-journal', snapshot.project_id, JSON.stringify(snapshot));
      }
      const schema_version = copy.prepare('PRAGMA user_version').get().user_version;
      copy.close(); copy = null;
      chmodSync(temporary, 0o600);
      linkSync(temporary, path);
      return { path, schema_version, pending_inputs: snapshots.reduce((n, s) => n + s.events.length, 0),
        input_snapshots: snapshots.map(s => ({ project_id: s.project_id, revision: s.revision, control_epoch: s.control_epoch, sha256: s.sha256 })) };
    } finally {
      copy?.close();
      for (const file of [temporary, `${temporary}-wal`, `${temporary}-shm`]) rmSync(file, { force: true });
    }
  }
}
