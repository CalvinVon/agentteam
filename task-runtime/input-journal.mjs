import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const valid = (ok, reason) => { if (!ok) throw Object.assign(new Error(`input_journal: ${reason}`), { code: 'input_journal' }); };
export const inputJournalPath = (database, project_id, session) => `${database}.input-${hash([project_id, session])}.json`;

export function validateInputEvents(events, session) {
  valid(Array.isArray(events), 'pending inputs must be an array');
  for (const event of events) {
    valid(event && typeof event.session === 'string' && event.session.length && (session === undefined || event.session === session), 'session mismatch');
    const fields = event.fields;
    valid(fields && ['input', 'prompt'].includes(fields.kind)
      && ['operation_id', 'source', 'text'].every(key => typeof fields[key] === 'string')
      && fields.operation_id.length && fields.source.length
      && (fields.input_source === undefined || typeof fields.input_source === 'string')
      && (fields.captured == null || (Object.keys(fields.captured).length === 2
        && ['task_id','run_id'].every(key => typeof fields.captured[key] === 'string' && fields.captured[key].length)))
      && Object.keys(fields).every(key => ['operation_id', 'kind', 'source', 'text', 'input_source', 'captured'].includes(key)), 'invalid raw input fields');
  }
  return events;
}

export function readInputJournal(path, session) {
  return validateInputEvents(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [], session);
}

export function inputSnapshot(project, events, origin = null) {
  const snapshot = { version: 1, project_id: project.project_id, revision: project.revision, control_epoch: project.control_epoch, origin,
    events: validateInputEvents(events) };
  return { ...snapshot, sha256: hash(snapshot) };
}

export function validateInputSnapshot(snapshot, project) {
  valid(snapshot && snapshot.version === 1 && snapshot.project_id === project.project_id, 'snapshot project/version mismatch');
  valid(Number.isSafeInteger(snapshot.revision) && snapshot.revision > 0 && Number.isSafeInteger(snapshot.control_epoch) && snapshot.control_epoch >= 0, 'invalid snapshot revision/epoch');
  validateInputEvents(snapshot.events);
  const { sha256, ...body } = snapshot;
  valid(hash(body) === sha256, 'snapshot checksum mismatch');
  return snapshot;
}

export function signalInputApproval(database) {
  const target = `${database}.input-approval-event`, temporary = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, '', { mode: 0o600 });
    renameSync(temporary, target);
  } finally { rmSync(temporary, { force: true }); }
}

export function awaitInputApproval(database, { timeout_ms, signal, readStatus, cancel }) {
  return new Promise((resolve, reject) => {
    const name = basename(database);
    let watcher, finished = false;
    const finish = (error, result) => {
      finished = true;
      watcher?.close();
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (error) { reject(error); return; }
      resolve(result);
    };
    const stop = (reason, error = new Error(`input_await: ${reason}`)) => {
      if (finished) return;
      try { cancel(reason); } catch (failure) { error = new AggregateError([error, failure], `${error.message}; cancellation could not be recorded`); }
      finish(error);
    };
    const abort = () => stop('cancelled');
    const check = () => {
      if (finished) return;
      try {
        const status = readStatus();
        if (status.state === 'approved') finish(null, status);
        else if (status.state !== 'pending') stop(status.state);
      } catch (error) { stop('invalidated', error); }
    };
    const timer = setTimeout(() => stop('expired'), timeout_ms);
    try {
      watcher = watch(dirname(database), (_event, file) => {
        if (!file || file === `${name}.input-approval-event` || file.startsWith(`${name}.input-`) && file.endsWith('.json')) check();
      });
      watcher.on('error', error => stop('disconnected', error));
    } catch (error) { stop('disconnected', error); return; }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else check();
  });
}
