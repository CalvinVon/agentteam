import { createHash } from 'node:crypto';

export const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const safeName = s => typeof s === 'string' && /^[\w./:-]{1,100}$/u.test(s) ? s : 'unknown';
const parse = text => { try { return typeof text === 'string' ? JSON.parse(text) : text; } catch { return null; } };
const textOf = value => typeof value === 'string' ? value : Array.isArray(value) ? value.filter(x => x?.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n') : '';
const time = value => finite(value) ? value : typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

// Only a complete, literal, single hc send command can prove one attempt.
export function sends(command) {
  if (typeof command !== 'string' || !/\bhc\s+send\b/u.test(command)) return { targets: [], candidate: false };
  const tokens = [], re = /\s*(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s'"`$;&|<>()[\]{}]+))/gy;
  let pos = 0, match;
  while (pos < command.length) {
    re.lastIndex = pos;
    match = re.exec(command);
    if (!match) { if (!command.slice(pos).trim()) break; return { targets: [], candidate: true }; }
    if (match[1] !== undefined && /(?<!\\)[$`]/u.test(match[1])) return { targets: [], candidate: true };
    tokens.push(match[1] ?? match[2] ?? match[3]); pos = re.lastIndex;
  }
  if (tokens[0] !== 'hc' || tokens[1] !== 'send') return { targets: [], candidate: true };
  const rest = tokens.slice(2);
  while (rest[0] === '--wait' || rest[0] === '--json') rest.shift();
  if (rest.length !== 2 || !/^(?:[\w.-]+\/)?t[a-z0-9]+$/u.test(rest[0])) return { targets: [], candidate: true };
  return { targets: [rest[0]], candidate: false };
}
function evalSends(code) {
  if (typeof code !== 'string' || !/\bhc\s+send\b/u.test(code)) return { targets: [], candidate: false };
  // shortcut: only one literal tool.bash command is classified; scripts/loops need a parser before widening support.
  const match = /^\s*(?:await\s+)?tool\.bash\(\{\s*command\s*:\s*("(?:\\.|[^"\\])*")\s*\}\)\s*;?\s*$/su.exec(code);
  return match ? sends(parse(match[1])) : { targets: [], candidate: true };
}
function resultFacts(value, failed) {
  let result = parse(textOf(value)) ?? (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
  for (let i = 0; i < 4 && result && typeof result === 'object'; i++) {
    if (Number.isSafeInteger(result.turn) && result.turn >= 0) return { accepted: true, started: typeof result.started === 'boolean' ? result.started : null, turn: result.turn, status: ['idle', 'working', 'done', 'blocked', 'error'].includes(result.status) ? result.status : null };
    result = parse(result.stdout ?? result.output ?? result.result ?? result.data);
  }
  return { accepted: failed ? false : null, started: null, turn: null, status: null };
}
function answerFacts(value, failed) {
  const result = parse(textOf(value)) ?? value;
  if (result && typeof result === 'object') {
    if (result.cancelled === true || result.canceled === true || result.status === 'cancelled' || result.status === 'canceled') return { status: 'cancelled' };
    if (!failed && (result.answers && typeof result.answers === 'object' || result.submitted === true)) return { status: 'answered' };
    if (!failed && !Array.isArray(result) && !result.error) return { status: 'unknown', fieldKeys: Object.keys(result).map(hash) };
  }
  return { status: 'unknown' };
}
function questionFacts(tool, args) {
  if (['ask', 'question', 'request_user_input', 'request_user_input_async'].includes(tool)) {
    let count = null, fieldKeys = [];
    if (Array.isArray(args.questions)) count = args.questions.length;
    if (typeof args.html === 'string') {
      const names = [...args.html.matchAll(/<(?:input|select|textarea)\b[^>]*\bname\s*=\s*["']([^"']+)["']/giu)].map(x => x[1]);
      count = new Set(names).size;
      fieldKeys = [...new Set(names)].map(hash);
    }
    return { count, approval: false, fieldKeys };
  }
  if (['approval', 'request_approval'].includes(tool)) return { count: 1, approval: true };
  return null;
}

export function normalize(record, source, ref, observedAt = Date.now()) {
  if (source.format === 'task-runtime') {
    if (record.type !== 'task_projection') return [];
    const state = (value, allowed) => allowed.includes(value) ? value : 'unknown';
    const id = value => typeof value === 'string' && /^[\w.:-]{1,100}$/u.test(value) ? value : null;
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const data = { task_id: id(record.task_id), project_id: id(record.project_id), revision: count(record.revision), control_epoch: count(record.control_epoch),
      projection_version: count(record.projection_version),
      responsible: id(record.responsible), executor: id(record.executor),
      execution: state(record.execution, ['executing', 'waiting', 'stopped', 'unknown']),
      execution_gap: !Array.isArray(record.execution_runs) || record.execution_runs.some(r => !r || !id(r.run_id) || !id(r.member) || !id(r.evidence_ref) || !finite(r.observed_at)),
      execution_runs: (Array.isArray(record.execution_runs) ? record.execution_runs : []).filter(r => r && id(r.run_id) && id(r.member)).map(r => ({ run_id: id(r.run_id), member: id(r.member), state: state(r.state, ['executing', 'waiting', 'stopped', 'unknown']), capacity_held: r.capacity_held === true,
        evidence_ref: id(r.evidence_ref), observed_at: finite(r.observed_at) ? r.observed_at : null, reason: state(r.reason, ['cancel_pending','operation_unknown','tool_pending','executing','waiting','stopped','unknown']) })),
      reservation_active: typeof record.reservation_active === 'boolean' ? record.reservation_active : null,
      capacity_held: typeof record.capacity_held === 'boolean' ? record.capacity_held : null,
      capacity_reason: state(record.capacity_reason, ['cancel_pending', 'operation_unknown', 'tool_pending', 'executing', 'reservation', 'unknown']),
      state: state(record.state, ['ready', 'active', 'waiting', 'needs_coordination', 'review', 'done', 'cancelled']), paused: record.paused === true,
      owner: id(record.owner), next_owner: id(record.next_owner), next: state(record.next, ['complete', 'review', 'dependency', 'reconcile', 'work']),
      version: id(record.version), artifact_ref: id(record.artifact_ref), input_coverage: state(record.input_coverage, ['complete', 'unknown']),
      acceptance: (record.acceptance ?? []).slice(0, 200).map(a => ({ id: id(a.id), covered: a.covered === true })),
      run: record.run ? { run_id: id(record.run.run_id), owner: id(record.run.owner), state: state(record.run.state, ['running', 'waiting', 'completed', 'interrupted', 'user_stopped', 'failed', 'unknown']) } : null,
      deliveries: (record.deliveries ?? []).slice(-200).map(d => ({ delivery_id: id(d.delivery_id), state: state(d.state, ['queued', 'dispatching', 'host_accepted', 'claimed', 'fulfilled', 'held', 'failed', 'unknown', 'superseded']), action: state(d.action, ['review', 'repair', 'continue', 'reconcile', 'dependency', 'dependency_resolved']), recipient: id(d.recipient), revision: count(d.revision) })),
      waiting: (record.waiting ?? []).slice(0, 200).map(d => ({ id: id(d.id), kind: state(d.kind, ['question','dependency']), provider: id(d.provider), condition_ref: id(d.condition_ref), version: id(d.version), delivery_id: id(d.delivery_id),
        health: d.health ? { reason: state(d.health.reason, ['identity_changed','provider_unavailable','source_unavailable']), owner: id(d.health.owner), at: count(d.health.at) } : null })),
      continuations: count(record.continuations), coordinated: record.coordinated === true };
    const eventKey = [source.id, record.event_id, record.task_id];
    if (ref.generation > 0) eventKey.push(ref.generation);
    return [{ id: hash(eventKey), source: source.id, team: source.team, terminal: id(record.owner), identity: id(record.identity), session: id(record.session), role: id(record.role), at: finite(record.at) ? record.at : observedAt, observedAt, kind: 'persistent-task', link: null, data, evidence: { source: source.id, ...ref, digest: hash(record), source_ref: id(record.source_ref) } }];
  }
  const at = time(record.timestamp ?? record.at);
  const timestamp = at ?? observedAt;
  const session = source.session ?? (record.type === 'session' || record.type === 'session_meta' ? safeName(record.id ?? record.payload?.id) : null);
  const base = {
    source: source.id, team: source.team, session, terminal: source.terminal ?? null,
    identity: source.identity ?? null, role: source.role && timestamp >= (source.roleFrom ?? 0) && timestamp <= (source.roleTo ?? Infinity) ? source.role : null,
    at: timestamp, observedAt, evidence: { ...ref, source: source.id, digest: hash(record) },
  };
  const out = [];
  const recordId = record.id ?? `fingerprint:${hash(record)}`;
  const emit = (kind, key, data, link = null) => out.push({ ...base, id: hash([source.id, session, kind, key]), kind, link, data });
  const gap = code => emit('coverage', `${recordId}:${code}`, { code });
  const call = (id, rawTool, args) => {
    if (typeof id !== 'string' || !id) { gap('call-without-native-id'); return; }
    const tool = safeName(typeof rawTool === 'string' ? rawTool.replace(/^functions\./u, '') : 'unknown');
    const link = hash([source.id, session, String(id)]);
    emit('action', id, { tool }, link);
    const parsed = parse(args) ?? {};
    const send = tool === 'bash' || tool === 'exec_command' ? sends(parsed.command ?? parsed.cmd) : tool === 'eval' ? evalSends(parsed.code) : { targets: [], candidate: false };
    for (const [index, target] of send.targets.entries()) emit('send', `${id}:${index}`, { target, classification: 'unclassified' }, link);
    if (send.candidate) emit('candidate', id, { code: 'dynamic-or-unsupported-send', count: null }, link);
    const question = questionFacts(tool, parsed);
    if (question) emit('question', id, question, link);
    if (tool === 'todo' && ['init', 'append', 'done', 'start', 'rm', 'drop'].includes(parsed.op)) {
      const initial = Array.isArray(parsed.list) && parsed.list.length ? parsed.list.flatMap(phase => Array.isArray(phase?.items) ? phase.items : []) : Array.isArray(parsed.items) ? parsed.items : [];
      const items = parsed.op === 'init' ? initial : parsed.op === 'append' ? parsed.items ?? [] : Array.isArray(parsed.task) ? parsed.task : [parsed.task];
      emit('task', id, { operation: parsed.op, keys: Array.isArray(items) ? items.filter(item => typeof item === 'string').map(hash) : [] }, link);
    }
  };
  const result = (id, value, failed, details) => {
    if (typeof id !== 'string' || !id) { gap('result-without-native-id'); return; }
    const link = hash([source.id, session, String(id)]);
    const payload = details?.wallTimeNoticeEmitted === true ? textOf(value).replace(/\n{2,}Wall time: \d+(?:\.\d+)? seconds\s*$/u, '') : value;
    emit('result', id, { ...resultFacts(payload, failed), toolSucceeded: failed === true ? false : failed === false ? true : null }, link);
    emit('answer', id, answerFacts(payload, failed), link);
  };
  const usage = (key, raw, stream, mode) => {
    if (!raw || typeof raw !== 'object') return;
    const total = raw.totalTokens ?? raw.total_tokens ?? (finite(raw.input) && finite(raw.output) ? raw.input + raw.output + (raw.cacheRead ?? 0) + (raw.cacheWrite ?? 0) : finite(raw.input_tokens) && finite(raw.output_tokens) ? raw.input_tokens + raw.output_tokens : null);
    if (!finite(total)) { gap('usage-total-unavailable'); return; }
    const cost = source.format === 'omp' && finite(raw.cost?.total) ? raw.cost.total : null;
    emit('usage', key, { total, stream, mode, cost });
  };
  if (source.format === 'omp') {
    const m = record.message;
    if (m?.role === 'assistant') {
      for (const part of Array.isArray(m.content) ? m.content : []) if (part?.type === 'toolCall') call(part.id, part.name ?? '', part.arguments);
      usage(recordId, m.usage, 'primary', 'single');
    }
    if (m?.role === 'toolResult') result(m.toolCallId, m.content, m.isError, m.details);
    if (record.type === 'tool_execution_start') call(record.toolCallId, record.toolName ?? '', record.args);
    if (record.type === 'tool_execution_end') result(record.toolCallId, record.result, record.isError, record.details);
    if (record.type === 'model_usage') usage(recordId, record.usage, `auxiliary:${safeName(record.purpose ?? 'unknown')}`, 'single');
    if (m?.role === 'user') {
      const matches = [...textOf(m.content).matchAll(/<hc\s+from=["']([^"']+)["'][^>]*>/gu)];
      if (matches.length) emit('received', recordId, { sender: /^[\w/-]+$/u.test(matches[0][1].split(' ')[0]) ? matches[0][1].split(' ')[0] : null, linked: false });
    }
  } else if (source.format === 'codex') {
    const p = record.payload ?? {};
    if (record.type === 'response_item' && p.type === 'function_call') call(p.call_id, p.name ?? '', p.arguments);
    if (record.type === 'response_item' && p.type === 'function_call_output') result(p.call_id, p.output, p.is_error);
    if (record.type === 'response_item' && typeof p.type === 'string' && p.type.includes('tool_call') && !['function_call', 'function_call_output'].includes(p.type)) gap('unsupported-codex-tool-type');
    if (record.type === 'event_msg' && p.type === 'token_count') {
      const info = p.info;
      if (info?.total_token_usage) usage(recordId, info.total_token_usage, 'primary', 'cumulative');
      else if (info?.last_token_usage) { usage(recordId, info.last_token_usage, 'single-unreconciled', 'single'); gap('codex-single-usage-overlap-unknown'); }
    }
    if (record.type === 'event_msg' && /approval|request_user_input/u.test(p.type ?? '')) gap('codex-host-question-event-unsupported');
  }
  if (out.length && at === null) gap('missing-occurrence-time');
  if (out.length && !record.id && !['session', 'session_meta'].includes(record.type)) gap('content-fingerprint-identity-ambiguous');
  return out;
}

export function diagnostic(source, code, ref = {}, observedAt = Date.now()) {
  return { id: hash([source.id, 'coverage', code, ref.generation ?? 0, ref.offset ?? 0]), source: source.id, team: source.team, session: source.session ?? null, terminal: source.terminal ?? null, role: null, at: observedAt, observedAt, kind: 'coverage', link: null, data: { code }, evidence: { source: source.id, ...ref } };
}
