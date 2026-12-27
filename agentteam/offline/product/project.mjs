import { release, verifyRuntime } from './version.mjs';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inboxMaterial } from './task-runtime/inbox-material.mjs';
import { digest, requireThat, TaskStore } from './task-runtime/store.mjs';

export const seatKind = 'local-inbox-seat';
const control = 'local-inbox-controller';
const source = 'local:private-inbox/1';
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function location(projectId, vault) {
  requireThat(typeof projectId === 'string' && /^m35_[0-9a-f-]{36}$/.test(projectId) && hex(vault), 'wrong_project');
  const root = join(import.meta.dirname, '.private-' + vault);
  return { projectId, vault, root, path: join(root, 'tasks.sqlite'), lock: join(root, 'controller.lock') };
}

function privateFile(path, directory = false, code = 'wrong_project') {
  const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  requireThat(stat && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)
    && !(stat.mode & 0o077n) && stat.uid === BigInt(process.getuid()), code);
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

function files(loc) {
  return digest([release, loc.projectId, privateFile(loc.root, true), privateFile(loc.path)]);
}

// A controller ticket is kept outside the project and never enters the member channel.
export function createProject(options) {
  verifyRuntime();
  const { parent, author, reviewers } = options ?? {};
  const reserved = Object.hasOwn(options ?? {}, 'existingClaudeReviewers');
  const existing = reserved ? options.existingClaudeReviewers : [];
  requireThat(Array.isArray(reviewers) && reviewers.length && Array.isArray(existing)
    && Object.keys(options).length === (reserved ? 4 : 3), 'invalid_members');
  const addresses = [parent, author, ...reviewers, ...existing];
  requireThat(new Set(addresses).size === addresses.length && addresses.every(a =>
    typeof a === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(a)), 'invalid_members');
  const projectId = 'm35_' + randomUUID(), key = randomBytes(32).toString('hex');
  const loc = location(projectId, digest([projectId, key]));
  const members = addresses.map((address, i) => ({
    machine: 'local', core_id: projectId, address, created_ms: Date.now() + i,
    role: ['pm', 'developer'][i] ?? 'tester', harness: i < 2 ? 'omp' : i < reviewers.length + 2 ? 'codex' : 'claude-code',
    session_id: 'logical-' + randomUUID(),
  }));
  mkdirSync(loc.root, { mode: 0o700 });
  try {
    const db = new TaskStore(loc.path);
    const roster = digest(members);
    try {
      requireThat(db.db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode === 'delete', 'journal_mode');
      db.execute('init', { project_id: projectId, team_id: projectId, actor: members[0], parent: members[0],
        members, repo: loc.root, source, mode: 'offline', operation_id: 'init', control_epoch: 0 });
      db.put(control, projectId, { project_id: projectId, generation: 0, roster, release });
      scope(db, { ...loc, roster });
    } finally { db.close(); }
    writeFileSync(loc.lock, digest([control, files(loc), roster, key]), { mode: 0o600, flag: 'wx' });
    return Object.freeze({ projectId, key, roster });
  } catch (error) {
    rmSync(loc.root, { recursive: true, force: true });
    throw error;
  }
}

function scope(db, { projectId, root, roster }) {
  const row = db.get(control, projectId), p = db.get('project', projectId);
  requireThat(db.schema_version === 2 && row?.project_id === projectId && row.release === release
    && Number.isSafeInteger(row.generation) && row.generation >= 0 && row.roster === roster
    && db.all('project').length === 1 && p?.project_id === projectId && p.team_id === projectId
    && p.source === source && p.repo === root && p.mode === 'offline' && p.enabled === false
    && !Object.hasOwn(p, 'file_access') && p.control_epoch === 0 && p.paused === false
    && digest(p.members) === roster && digest(p.parent) === digest(p.members[0]), 'wrong_project');
  return { p, row };
}

function acquire(ticket) {
  verifyRuntime();
  const { projectId, key, roster } = ticket ?? {};
  requireThat(hex(key) && hex(roster) && Object.keys(ticket).length === 3, 'wrong_project');
  const loc = location(projectId, digest([projectId, key]));
  const stamp = files(loc), lockId = privateFile(loc.lock);
  let fd;
  try {
    // Darwin O_EXLOCK, not inherited across exec.
    fd = openSync(loc.lock, 0x20 | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    requireThat(readFileSync(fd, 'utf8') === digest([control, stamp, roster, key]), 'wrong_project');
    return { ...loc, roster, stamp, lockId, release: () => closeSync(fd) };
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    requireThat(error.code !== 'EAGAIN', 'controller_busy');
    throw error;
  }
}

function controllerStore(path, snapshot = false) {
  // Only the ticket holder under O_EXLOCK may let SQLite recover its DELETE journal.
  requireThat(['-wal', '-shm'].every(ext => !lstatSync(path + ext, { throwIfNoEntry: false })),
    'snapshot_unavailable');
  const journal = lstatSync(path + '-journal', { throwIfNoEntry: false });
  if (journal) privateFile(path + '-journal');
  return TaskStore.openExisting(path, { offlineSnapshot: snapshot && !journal });
}

export function projectGeneration(ticket) {
  const lease = acquire(ticket);
  try {
    const db = controllerStore(lease.path, true);
    try { return scope(db, lease).row.generation; } finally { db.close(); }
  } finally { lease.release(); }
}

// Both sides derive the only possible location. The IPC descriptor contains no controller key.
export function checkFiles({ projectId, vault, stamp, lockId }) {
  const loc = location(projectId, vault);
  requireThat(files(loc) === stamp && privateFile(loc.lock) === lockId, 'wrong_project');
  return loc;
}

export function checkGeneration(db, lease) {
  const { row, p } = scope(db, lease);
  requireThat(row.generation === lease.generation, 'stale_generation');
  return p;
}

// Only the request digest and file identity survive a failed submission. No business result here.
const materialKind = 'local-review-material';
function materialPath(root, id) {
  requireThat(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id), 'artifact_changed');
  return join(root, id + '.txt');
}

// The private inbox has already scoped the row. Bind it to this installation's
// original deliver receipt and file, independently of the candidate flag.
export function reviewSnapshot(db, project, actor, row) {
  const d = db.get('delivery', row.delivery_id), task = db.get('task', row.task_id);
  if (d?.action !== 'review' || d.fulfillment || d.delivery_id !== row.delivery_id
    || d.task_id !== row.task_id || d.version !== row.version || d.revision !== row.revision
    || digest(d.recipient) !== digest(actor) || !db.inboxCurrent(project, task, d, actor)
    || d.delivery_id !== digest([d.event_id, actor, 'review', d.version])) return;
  const key = /^([a-f0-9]{64}):deliver$/.exec(d.event_id)?.[1];
  if (!key) return;
  const original = db.get(materialKind, key), artifact = task.artifacts.at(-1);
  const receipt = db.db.prepare('SELECT result FROM operations WHERE id=?').get(d.event_id);
  const event = db.db.prepare('SELECT body FROM events WHERE id=?').get(d.event_id);
  if (!receipt || receipt.result !== JSON.stringify(task) || !event || original?.id !== task.task_id
    || original.fingerprint !== digest([actor, task.goal, task.acceptance[0], artifact.sha256])) return;
  const source = JSON.parse(event.body);
  if (source.kind !== 'deliver' || source.event_id !== d.event_id || source.task_id !== task.task_id
    || source.project_id !== project.project_id || source.control_epoch !== d.control_epoch
    || source.run_id !== task.current_run_id || source.revision !== d.revision
    || source.actor.address !== d.sender || digest(source.actor) !== digest(project.members[1])) return;
  const path = materialPath(project.repo, original.id);
  if (artifact.reference?.path !== path) return;
  try {
    if (privateFile(path, false, 'artifact_changed') !== original.stamp
      || inboxMaterial(db, project, task, d).material !== 'verified'
      || privateFile(path, false, 'artifact_changed') !== original.stamp) return;
  } catch (error) {
    if (error.syscall || error.code === 'artifact_changed') return;
    throw error;
  }
  return digest([d, task, original, source]);
}

export function reviewIdentity(projectId, actor, { operation_id, goal, acceptance, content }) {
  const key = digest(['local:submission', projectId, operation_id]);
  const sha256 = createHash('sha256').update(content).digest('hex');
  return { key, sha256, fingerprint: digest([actor, goal, acceptance, sha256]) };
}

// Bind the original transaction in the existing material row, before COMMIT.
// Cover raw receipt fingerprints/results, event sequence/bodies and exact records.
// Never renew this proof on replay. It is not a substitute for checking live bytes.
function proof(db, ticket, key, { id, stamp, fingerprint }, delivery) {
  const transaction = db.db.prepare(`SELECT o.id, o.fingerprint, o.result, e.seq, e.body
    FROM operations o JOIN events e ON e.id=o.id WHERE o.id IN (?,?,?) ORDER BY e.seq`)
    .all(key + ':create', key + ':claim', key + ':deliver');
  const record = db.db.prepare('SELECT body FROM records WHERE kind=? AND id=?');
  const task = record.get('task', id), handoff = record.get('delivery', delivery);
  const reservation = record.get('reservation', ticket.projectId + ':' + id);
  requireThat(transaction.length === 3 && task && handoff && reservation, 'reconciliation_required');
  return createHmac('sha256', ticket.key).update(JSON.stringify([
    'local:submission/1', release, ticket.projectId, ticket.roster, key, id, stamp, fingerprint,
    transaction, task.body, delivery, handoff.body, reservation.body,
  ])).digest('hex');
}

export function bindSubmission(db, ticket, key, delivery) {
  const material = db.get(materialKind, key);
  db.put(materialKind, key, { ...material, proof: proof(db, ticket, key, material, delivery) });
}

// Check every registration against its own original transaction. proof() uses
// indexed keys and binds the raw receipts, ordered events, task, reservation
// and handoff bodies. Consume each key once so no stray row can be masked.
function checkedSubmission(db, ticket, p, names, selected) {
  const reviewers = new Map(p.members.slice(2).map(m => [m.address, m]));
  const files = new Set(names);
  const tasks = new Set(), reservations = new Set(), deliveries = new Set();
  const steps = new Set(['init']);
  let match;
  for (const { id: key, body } of db.db.prepare('SELECT id,body FROM records WHERE kind=?').iterate(materialKind)) {
    const m = JSON.parse(body);
    requireThat(hex(key) && JSON.stringify(m) === body && Object.keys(m).length === 4
      && hex(m.proof) && hex(m.fingerprint) && files.delete(m.id + '.txt'), 'reconciliation_required');
    const task = db.get('task', m.id), reviewer = reviewers.get(task?.reviewer);
    const delivery = digest([key + ':deliver', reviewer, 'review', 'v1']);
    requireThat(reviewer?.harness === 'codex' && task.task_id === m.id && task.project_id === p.project_id
      && m.proof === proof(db, ticket, key, m, delivery)
      && privateFile(materialPath(p.repo, m.id), false, 'reconciliation_required') === m.stamp,
      'reconciliation_required');
    tasks.add(m.id);
    reservations.add(p.project_id + ':' + m.id);
    deliveries.add(delivery);
    for (const step of ['create', 'claim', 'deliver']) steps.add(key + ':' + step);
    if (key === selected) match = m;
  }

  function exact(rows, expected) {
    for (const { id } of rows) requireThat(expected.delete(id), 'reconciliation_required');
    requireThat(!expected.size, 'reconciliation_required');
  }
  const keys = db.db.prepare('SELECT id FROM records WHERE kind=?');
  exact(keys.iterate('task'), tasks);
  exact(keys.iterate('reservation'), reservations);
  exact(keys.iterate('delivery'), deliveries);
  exact(db.db.prepare('SELECT id FROM operations').iterate(), new Set(steps));
  exact(db.db.prepare('SELECT id FROM events').iterate(), steps);
  requireThat(files.size === 2 && files.has('tasks.sqlite') && files.has('controller.lock'),
    'reconciliation_required');
  return match;
}

// Only the original offline controller writes this private database. There is
// no native transport or RPC work in a controller submission.
function checkOrigin(db, p) {
  const init = db.db.prepare("SELECT fingerprint,result FROM operations WHERE id='init'").get();
  requireThat(init?.result === JSON.stringify(p), 'reconciliation_required');
  requireThat(init.fingerprint === digest(['init', { project_id: p.project_id, team_id: p.team_id,
    actor: p.parent, parent: p.parent, members: p.members, repo: p.repo, source, mode: p.mode,
    operation_id: 'init', control_epoch: p.control_epoch }]), 'reconciliation_required');
  // init is the sole event outside the submission proofs.
  const first = db.db.prepare("SELECT body FROM events WHERE seq=1 AND id='init'").get();
  const event = first && JSON.parse(first.body);
  requireThat(event?.event_id === 'init' && event.kind === 'init' && event.project_id === p.project_id
    && event.task_id === null && event.run_id === null && event.control_epoch === p.control_epoch
    && digest(event.actor) === digest(p.parent) && event.source === source && event.revision === p.revision
    && Number.isSafeInteger(event.occurred_at) && Array.isArray(event.public) && !event.public.length
    && Object.keys(event).length === 11 && JSON.stringify(event) === first.body,
    'reconciliation_required');
  requireThat(!db.db.prepare(`SELECT 1 FROM records WHERE kind IS NULL OR kind NOT IN
    ('project', ?, ?, ?, 'local-read-invitation', 'task', 'reservation', 'delivery') LIMIT 1`)
    .get(control, seatKind, materialKind), 'reconciliation_required');
}

function checkRecipient(db, p, generation, recipient) {
  const expected = new Map();
  for (const member of p.members.slice(2)) {
    if (member.harness !== 'codex') continue;
    requireThat(member.role === 'tester' && !p.member_holds?.some(h => h.member.address === member.address),
      'reconciliation_required');
    expected.set(p.project_id + ':' + member.address, member);
  }
  const actor = expected.get(p.project_id + ':' + recipient);
  requireThat(actor, 'reconciliation_required');

  // checkOrigin already excludes native and RPC bindings. Each managed seat
  // must account for its own SQL key and its full sequence of disconnected grants.
  const uuid = value => typeof value === 'string'
    && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
  const sessions = new Set(), threads = new Set(), connections = new Set();
  for (const { id, body } of db.db.prepare('SELECT id,body FROM records WHERE kind=?').iterate(seatKind)) {
    const member = expected.get(id), seat = JSON.parse(body);
    requireThat(generation > 0 && member && seat.id === id && seat.state === 'disconnected'
      && seat.project_id === p.project_id && seat.control_epoch === p.control_epoch
      && digest(seat.member) === digest(member) && uuid(seat.grant_id)
      && hex(seat.instance_hash) && hex(seat.revoke_hash)
      && [seat.pid, seat.issuer_pid, seat.expires_at].every(value => Number.isSafeInteger(value) && value > 1)
      && Array.isArray(seat.history) && seat.history.length === generation - 1,
      'reconciliation_required');
    expected.delete(id);
    // A native thread and its session may have the same ID. Compare like fields only.
    for (const [i, ref] of [...seat.history, seat.native].entries()) {
      requireThat(ref?.address === member.address && ref.controlEpoch === p.control_epoch
        && ref.controllerGeneration === i + 1 && uuid(ref.generation)
        && uuid(ref.sessionId) && uuid(ref.threadId) && uuid(ref.connectionId)
        && !sessions.has(ref.sessionId) && !threads.has(ref.threadId) && !connections.has(ref.connectionId),
        'reconciliation_required');
      sessions.add(ref.sessionId);
      threads.add(ref.threadId);
      connections.add(ref.connectionId);
    }
  }
  requireThat(!generation || !expected.size, 'reconciliation_required');
  return actor;
}

function inspectSubmission(db, lease, ticket, recipient, input, names) {
  const { p, row } = scope(db, lease);
  checkOrigin(db, p);
  const actor = checkRecipient(db, p, row.generation, recipient);
  requireThat(row.generation > 0 || names.length === 2, 'reconciliation_required');
  const { key, fingerprint } = reviewIdentity(p.project_id, actor, input);
  const material = checkedSubmission(db, ticket, p, names, key);
  if (!material) return { status: 'saved_only', executable: false };
  const task_id = material.id, event_id = key + ':deliver';
  const delivery_id = digest([event_id, actor, 'review', 'v1']);
  const d = db.get('delivery', delivery_id);
  requireThat(material.fingerprint === fingerprint && d?.task_id === task_id
    && d.event_id === event_id && d.delivery_id === delivery_id && reviewSnapshot(db, p, actor, d),
    'reconciliation_required');
  return { status: 'submitted', task_id, delivery_id, task_state: 'review', delivery_state: 'queued', executable: false };
}

export function submissionStatus(ticket, recipient, input) {
  const lease = acquire(ticket);
  try {
    // Never call controllerStore here, even for a snapshot: it may recover a journal.
    const names = readdirSync(lease.root).sort();
    requireThat(names.every(n => n === 'controller.lock' || n === 'tasks.sqlite' || /^[a-f0-9-]{36}\.txt$/.test(n)),
      'snapshot_unavailable');
    checkFiles(lease);
    const db = TaskStore.openExisting(lease.path, { offlineSnapshot: true });
    try {
      const result = inspectSubmission(db, lease, ticket, recipient, input, names);
      checkFiles(lease);
      requireThat(digest(readdirSync(lease.root).sort()) === digest(names), 'snapshot_unavailable');
      return result;
    } finally { db.close(); }
  } finally { lease.release(); }
}

function discardUncommitted(db, root, { id, stamp }) {
  if (!stamp || db.get('task', id)) return;
  const path = materialPath(root, id);
  if (lstatSync(path, { throwIfNoEntry: false }) && privateFile(path) === stamp) unlinkSync(path);
}

export function withReviewMaterial(db, root, key, fingerprint, content, submit) {
  const prior = db.get(materialKind, key);
  if (!prior) db.put(materialKind, key, { fingerprint });
  else requireThat(prior.fingerprint === fingerprint, 'operation_conflict');
  if (prior?.stamp) {
    const task = db.get('task', prior.id);
    if (task) {
      const path = materialPath(root, prior.id);
      requireThat(privateFile(path, false, 'artifact_changed') === prior.stamp, 'artifact_changed');
      return submit(prior.id, task);
    }
    discardUncommitted(db, root, prior);
  }
  // A stop before the stamp is durable can leave only an unbound empty file.
  // Never guess ownership or reuse its path on retry.
  const id = randomUUID(), path = materialPath(root, id);
  closeSync(openSync(path, 'wx', 0o600));
  const material = { id, fingerprint, stamp: privateFile(path) };
  try {
    db.put(materialKind, key, material);
    writeFileSync(path, content, { flag: constants.O_WRONLY | constants.O_NOFOLLOW, flush: true });
    requireThat(privateFile(path) === material.stamp, 'artifact_changed');
    return submit(id, null);
  } catch (error) {
    // COMMIT may have succeeded even when its caller observed an exception.
    if (!db.db.isTransaction) discardUncommitted(db, root, material);
    throw error;
  }
}

export function takeover(ticket, expectedGeneration) {
  const lease = acquire(ticket);
  try {
    const db = controllerStore(lease.path);
    try {
      db.db.exec('BEGIN IMMEDIATE');
      const { p, row } = scope(db, lease);
      requireThat(row.generation === expectedGeneration, 'stale_generation');
      const testers = [], existing = [];
      for (const actor of p.members.slice(2)) {
        const id = p.project_id + ':' + actor.address;
        const seat = db.get(seatKind, id);
        if (actor.harness === 'claude-code') {
          requireThat(!seat && !db.liveBinding(p, actor), 'binding_invalid');
          existing.push(actor);
          continue;
        }
        requireThat(actor.harness === 'codex', 'binding_invalid');
        if (seat) {
          requireThat(seat.id === id && seat.project_id === p.project_id && seat.control_epoch === p.control_epoch
            && digest(seat.member) === digest(actor) && seat.native?.address === actor.address
            && seat.native.controllerGeneration <= row.generation && Array.isArray(seat.history)
            && ['connected', 'offered', 'disconnected', 'revoked'].includes(seat.state), 'binding_invalid');
          if (seat.state === 'revoked') continue;
          if (seat.state !== 'disconnected') {
            // Only possible after issuer death. Seal the prior grant before opening any native pipe.
            seat.state = 'disconnected';
            db.put(seatKind, id, seat);
          }
        }
        requireThat(!db.liveBinding(p, actor) && !p.member_holds?.some(h => h.member.address === actor.address), 'binding_invalid');
        testers.push(actor);
      }
      requireThat(testers.length, 'all_revoked');
      for (const material of db.all(materialKind)) discardUncommitted(db, lease.root, material);
      row.generation++;
      db.put(control, p.project_id, row);
      db.db.exec('COMMIT');
      return { ...lease, generation: row.generation, testers, existing, controlEpoch: p.control_epoch };
    } finally { db.close(); }
  } catch (error) {
    lease.release();
    throw error;
  }
}
