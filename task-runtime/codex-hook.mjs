#!/usr/bin/env node
import { readFileSync, appendFileSync, mkdirSync, chmodSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname } from 'node:path';

const lifecycle = new Set(['show', 'context', 'claim', 'deliver', 'review', 'constraint', 'pause', 'resume', 'cancel', 'enable', 'disable', 'activate', 'restore-parent', 'handoff', 'recover', 'operation', 'coverage', 'wait', 'satisfy', 'coordinate', 'progress', 'end', 'create', 'redeliver', 'issue-observe', 'graph-set', 'decision-submit', 'decision-consume', 'exception-list', 'assign', 'input-await', 'input-approve', 'result-confirm']);
const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
export function lifecycleCommand(command, cli, database, session_id, pid, project_id) {
  if (typeof command !== 'string') return false;
  const prefix = `node ${quote(cli)} `;
  if (!command.startsWith(prefix)) return false;
  const suffix = command.slice(prefix.length), match = /^([a-z]+(?:-[a-z]+)*) /.exec(suffix);
  if (!match || !lifecycle.has(match[1])) return false;
  const tail = `${match[1]} --db ${quote(database)} --request `;
  if (!suffix.startsWith(tail)) return false;
  const encoded = suffix.slice(tail.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return false;
  try {
    const request = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return request.project_id === project_id && request.native_session_id === session_id && request.native_pid === pid;
  } catch { return false; }
}

export function codexHook(event, audit) {
  const database = process.env.HERDR_TASK_DB, project_id = process.env.HERDR_TASK_PROJECT;
  if (!database || !project_id) return {};
  if (!event.session_id) throw new Error('Managed Codex event is missing its native session');
  const live = JSON.parse(execFileSync('hc', ['get', process.env.HC_TERMINAL_ID], { encoding: 'utf8', timeout: 2000 }));
  const native_pid = live.foreground?.pid;
  let ancestor = process.ppid;
  for (let depth = 0; ancestor > 1 && ancestor !== native_pid && depth < 8; depth++) {
    ancestor = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(ancestor)], { encoding: 'utf8', timeout: 1000 }).trim());
  }
  if (ancestor !== native_pid || live.status?.app !== 'codex') throw new Error('Hook producer is not a descendant of the foreground Codex');
  audit?.({ phase: 'identity', native_pid });
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const invoke = (command, fields = {}) => {
    const result = spawnSync(process.execPath, [cli, command, '--db', database], { encoding: 'utf8', timeout: 2500,
      input: JSON.stringify({ ...fields, project_id, operation_id: randomUUID(), native_session_id: event.session_id, native_pid }) });
    if (result.error || result.status !== 0) throw new Error(result.error?.message ?? result.stderr.trim());
    return JSON.parse(result.stdout);
  };
  const source = `codex:${event.transcript_path ?? event.session_id}#${event.hook_event_name}:${event.turn_id ?? 'session'}`;
  if (event.hook_event_name === 'PreToolUse') {
    const exception = event.tool_name === 'Bash' && lifecycleCommand(event.tool_input?.command, cli, database, event.session_id, native_pid, project_id);
    const admission = exception ? null : invoke('gate', { tool: event.tool_name });
    audit?.({ phase: 'gate', native_pid, route: exception ? 'lifecycle' : 'business', admission });
    return {};
  }
  const kinds = { SessionStart: 'session_start', UserPromptSubmit: 'prompt', Stop: 'agent_end', Interrupt: 'agent_end', PostCompact: 'compact', SessionEnd: 'session_shutdown' };
  const kind = kinds[event.hook_event_name];
  if (!kind) throw new Error(`Unsupported hook ${event.hook_event_name}`);
  invoke('native', { kind, source, session_file: event.transcript_path, model: event.model,
    text: event.prompt, input_source: 'native hook; human/Core attribution unknown', stop_reason: event.hook_event_name === 'Stop' ? 'stop' : event.hook_event_name === 'Interrupt' ? 'aborted' : undefined });
  if (event.hook_event_name === 'SessionStart') return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
    `Persistent task project ${project_id}; native session ${event.session_id}, pid ${native_pid}. Claim before business tools. Lifecycle commands use exactly: node ${quote(cli)} COMMAND --db ${quote(database)} --request BASE64URL_JSON. JSON must include project_id, native_session_id, native_pid and exact command revision/epoch/IDs. Controls remain authoritative; hook coverage is incomplete and automatic continuation is OFF.` } };
  return {};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let event;
  const invocation_id = randomUUID(), hook_path = fileURLToPath(import.meta.url);
  const hook_sha256 = createHash('sha256').update(readFileSync(hook_path)).digest('hex');
  const audit = fields => {
    const entry = { invocation_id, hook_path, hook_sha256, hook_pid: process.pid, hook_ppid: process.ppid,
      project_id: process.env.HERDR_TASK_PROJECT ?? null, terminal: process.env.HC_TERMINAL_ID ?? null,
      session_id: event?.session_id ?? null, turn_id: event?.turn_id ?? null, tool_use_id: event?.tool_use_id ?? null,
      hook_event_name: event?.hook_event_name ?? null, tool_name: event?.tool_name ?? null, at: Date.now(), ...fields };
    const line = `${JSON.stringify(entry)}\n`, database = process.env.HERDR_TASK_DB;
    if (database) {
      mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
      appendFileSync(`${database}.codex-hooks.jsonl`, line, { mode: 0o600, flush: true });
      chmodSync(`${database}.codex-hooks.jsonl`, 0o600);
    } else process.stderr.write(line);
  };
  try {
    event = JSON.parse(readFileSync(0, 'utf8'));
    audit({ phase: 'start' });
    const response = codexHook(event, audit), output = JSON.stringify(response);
    audit({ phase: 'result', decision: 'no_override', output_sha256: createHash('sha256').update(output).digest('hex') });
    console.log(output);
  } catch (error) {
    const response = event?.hook_event_name === 'PreToolUse'
      ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `TASK_RUNTIME_GATE: ${error.message}` } } : null;
    const output = response ? JSON.stringify(response) : null;
    try { audit({ phase: 'result', decision: response ? 'deny' : 'error', reason: error.message,
      output_sha256: output ? createHash('sha256').update(output).digest('hex') : null }); }
    catch (auditError) { process.stderr.write(`TASK_RUNTIME_AUDIT_ERROR ${invocation_id}: ${auditError.message}\n`); }
    if (output) console.log(output);
    else { console.error(error.message); process.exitCode = 2; }
  }
}
