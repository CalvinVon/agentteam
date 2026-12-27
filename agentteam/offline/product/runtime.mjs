import { Server } from 'node:http';
import { verifyRuntime } from './version.mjs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { takeoverWithInstances } from './ready/instance-pool.mjs';
import { createManagedCodexHost } from './ready/host.mjs';
import { verifyArtifact } from './task-runtime/contracts.mjs';
import { TaskStore, digest, requireThat, sameIdentity } from './task-runtime/store.mjs';
import { checkFiles, checkGeneration, reviewSnapshot, reviewIdentity, withReviewMaterial, bindSubmission, seatKind as kind } from './project.mjs';
export { createProject, projectGeneration } from './project.mjs';

// Private launch capability. Only the controller supplies a fresh listener, never a URL or port.
const mounts = new WeakMap();
async function prepareInbox(server) {
  requireThat(server instanceof Server && !server.listening, 'invalid_listener');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { address, port } = server.address();
  requireThat(address === '127.0.0.1' && Number.isInteger(port) && port > 0, 'invalid_listener');
  const mount = Object.freeze({});
  mounts.set(mount, { server, port, attemptId: randomUUID(), callId: 'call_' + randomUUID() });
  return mount;
}

export function takeInboxMount(mount) {
  const launch = mounts.get(mount);
  requireThat(launch && launch.server.listening, 'invalid_mount');
  mounts.delete(mount);
  return launch;
}

function live(s) {
  const { closed, started } = s.instance.lifecycle;
  requireThat(!s.ending && !closed && started === 'matched', 'not_ready');
  if (s.worker) requireThat(s.worker.connected && s.worker.exitCode === null && !s.worker.stdin.destroyed
    && !s.worker.stdout.destroyed, 'gateway_closed');
}

async function current(s) {
  live(s);
  requireThat(!s.permitted, 'spent');
  const result = await s.instance.status(s.ref);
  live(s);
  requireThat(result.ready, 'not_ready');
}

// Trusted controller only. No caller-defined storage, hooks or host adapters.
export async function createRuntime(options) {
  return startRuntime(options);
}

// Separate opt-in for one local read. Slot selects a mount, never an authorization.
export async function createInboxRuntime(options, server, slot) {
  requireThat(Number.isSafeInteger(slot) && slot >= 0, 'invalid_slot');
  return startRuntime(options, { server, slot });
}

async function startRuntime(options, local) {
  verifyRuntime();
  const { project, expectedGeneration } = options ?? {};
  requireThat(project && Number.isSafeInteger(expectedGeneration) && Object.keys(options).length === 2, 'reopen_options');
  const ticket = Object.freeze({ ...project });
  const lease = await takeoverWithInstances(ticket, expectedGeneration);
  const { projectId, root, path, generation, roster, stamp, lockId, vault } = lease;
  const sessions = [];
  let tail = Promise.resolve(), closing, listener;
  // M1 reads a quiescent snapshot. Never overlap a seat write with another seat's read.
  function serial(fn) {
    const operation = tail.then(fn);
    tail = operation.catch(() => {});
    return operation;
  }
  function database(write, fn) {
    checkFiles(lease);
    const db = TaskStore.openExisting(path, { offlineSnapshot: !write });
    try { return fn(db, checkGeneration(db, lease)); } finally { db.close(); }
  }
  function check(s, writer) {
    live(s);
    verifyRuntime();
    const verify = (db, p) => {
      const seat = db.get(kind, projectId + ':' + s.ref.address);
      requireThat(p.control_epoch === s.ref.controlEpoch && !db.liveBinding(p, s.actor)
        && !p.member_holds?.some(row => sameIdentity(row.member, s.actor))
        && seat?.state === 'connected' && seat.id === projectId + ':' + s.ref.address
        && seat.revoke_hash === digest(s.revoke) && seat.grant_id === s.grant_id && seat.pid === s.worker.pid
        && seat.issuer_pid === process.pid && seat.instance_hash === s.instanceHash
        && seat.project_id === projectId && seat.control_epoch === p.control_epoch
        && digest(seat.member) === digest(s.actor) && digest(seat.native) === digest(s.ref), 'binding_invalid');
    };
    if (!writer) return database(false, verify);
    checkFiles(lease);
    verify(writer, checkGeneration(writer, lease));
  }

  // Persist only binding metadata. No task, recipient or previous attempt is rewritten.
  function changeSeat(s, state) {
    return database(true, db => {
      const id = projectId + ':' + s.ref.address;
      db.db.exec('BEGIN IMMEDIATE');
      checkGeneration(db, lease);
      const prior = db.get(kind, id);
      let grant;
      if (state === 'offered') {
        const history = prior ? [...prior.history, prior.native] : [];
        requireThat(!history.some(ref => ref.threadId === s.ref.threadId || ref.sessionId === s.ref.sessionId),
          'native_reused');
        requireThat(!prior || prior.state === 'disconnected', 'join_conflict');
        const pid = s.worker.pid;
        requireThat(Number.isSafeInteger(pid) && pid > 1 && !db.all(kind).some(row =>
          row.pid === pid && ['offered', 'connected'].includes(row.state)), 'join_conflict');
        const instance = { projectId, vault, stamp, lockId, roster, generation, issuer: process.pid,
          native: s.ref, nonce: randomBytes(32).toString('hex') };
        const grant_id = randomUUID(), revoke = randomBytes(32).toString('hex');
        db.put(kind, id, { id, project_id: projectId, member: s.actor, state, grant_id, pid,
          issuer_pid: process.pid, control_epoch: s.ref.controlEpoch, native: s.ref, history,
          instance_hash: digest(instance), revoke_hash: digest(revoke), expires_at: Date.now() + 30000 });
        grant = { instance, grant_id, revoke };
      } else {
        requireThat(prior?.grant_id === s.grant_id && prior.issuer_pid === process.pid
          && prior.revoke_hash === digest(s.revoke) && digest(prior.native) === digest(s.ref)
          && ['offered', 'connected'].includes(prior.state), 'binding_invalid');
        db.put(kind, id, { ...prior, state });
      }
      db.db.exec('COMMIT');
      return grant;
    });
  }

  function end(s, cause) {
    if (s.ending) return s.ending;
    const native = s.host.close();
    // Seal immediately, then drain any in-flight CLI before revocation.
    s.ending = serial(async () => {
      let gateway = null, revoked = false, disconnected = false, transitionFailed = false;
      if (s.worker) {
        s.worker.stdin.end();
        if (s.worker.connected) s.worker.disconnect();
        const kill = setTimeout(() => s.worker.kill('SIGKILL'), 6500);
        gateway = await s.exited;
        clearTimeout(kill);
      }
      if (s.grant_id) {
        try {
          const state = cause === 'revoked' ? 'revoked' : 'disconnected';
          changeSeat(s, state);
          revoked = state === 'revoked';
          disconnected = !revoked;
        } catch { transitionFailed = true; }
      }
      const cleanup = await native;
      return { address: s.ref.address, cause, revoked, disconnected, transitionFailed, gateway, cleanup };
    });
    return s.ending;
  }
  function close() {
    return closing ??= Promise.all(sessions.map(s => end(s, 'closed'))).then(receipts => {
      if (listener?.listening) {
        listener.close();
        listener.closeAllConnections();
      }
      lease.release();
      return { receipts, retained: true, generation, recovery: lease.pool.recovery };
    });
  }
  function lost(s, reason) {
    end(s, reason);
    if (sessions.every(item => item.ending)) close();
  }

  async function bind(s) {
    await current(s);
    verifyRuntime();
    const worker = s.worker = fork(new URL('./gateway.mjs', import.meta.url), [],
      { cwd: root, env: { HOME: root, TMPDIR: root }, silent: true, execArgv: ['--no-warnings'] });
    // Node 24 can omit ChildProcess.close after parent-side IPC disconnect.
    // Wait for the OS exit and all three pipe closures independently.
    const exit = new Promise(resolve => {
      worker.once('exit', (code, signal) => resolve({ code, signal }));
      worker.once('error', () => { if (!worker.pid) resolve({ error: 'spawn_failed' }); });
    });
    const pipes = [worker.stdin, worker.stdout, worker.stderr].map(stream =>
      new Promise(resolve => stream.once('close', resolve)));
    s.exited = Promise.all([exit, ...pipes]).then(([result]) => ({ ...result, pipesClosed: true }));
    worker.stderr.resume();
    worker.stdin.on('error', () => worker.kill());
    worker.on('error', () => worker.kill());
    s.lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
    const { instance, grant_id, revoke } = changeSeat(s, 'offered');
    Object.assign(s, { grant_id, revoke, instanceHash: digest(instance) });
    const ack = once(worker, 'message', { signal: AbortSignal.timeout(7000) });
    worker.send({ project_id: projectId, instance, grant_id });
    const reply = await Promise.race([ack, s.exited]);
    requireThat(reply[0] === 'connected', 'join_failed');
    await current(s);
    check(s);
  }

  try {
    if (local) requireThat(local.slot < lease.testers.length, 'invalid_slot');
    for (const actor of lease.testers) {
      const mount = local?.slot === sessions.length ? await prepareInbox(local.server) : undefined;
      if (mount) listener = local.server;
      const { instance, host } = await createManagedCodexHost({ pool: lease.pool, mount });
      const ref = Object.freeze({ ...instance.identity, address: actor.address, generation: randomUUID(), controlEpoch: 0,
        controllerGeneration: generation });
      const s = { instance, host, ref, actor };
      sessions.push(s);
      const until = performance.now() + 4000;
      while (!instance.lifecycle.closed && instance.lifecycle.started === 'unobserved' && performance.now() < until)
        await delay(10);
      live(s);
    }
    for (const s of sessions) await bind(s);
    for (const s of sessions) check(s);
    for (const s of sessions) {
      s.instance.closed.then(() => lost(s, 'disconnected'));
      s.worker.once('disconnect', () => lost(s, 'gateway_closed'));
    }
  } catch (error) {
    error.controllerCleanup = await close();
    throw error;
  }

  function lookup(ref) {
    const s = sessions.find(item => item.ref === ref);
    requireThat(s, 'identity_mismatch');
    return s;
  }

  async function readGateway(s) {
    s.worker.stdin.write('inbox\n');
    // Never attribute a late response to the next query.
    const timeout = setTimeout(() => s.worker.kill('SIGKILL'), 7000);
    let reply;
    try { reply = await s.lines.next(); } finally { clearTimeout(timeout); }
    requireThat(!reply.done, 'gateway_closed');
    const result = JSON.parse(reply.value);
    requireThat(result.executable === false && Array.isArray(result.candidates)
      && Array.isArray(result.obligations), 'inbox_unavailable');
    return { candidates: result.candidates, obligations: result.obligations, executable: false };
  }

  function permitInbox(ref) {
    const s = lookup(ref);
    live(s);
    requireThat(s.instance.inboxControls && !s.permitted, 'not_permitted');
    s.permitted = true;
    serial(() => s.instance.runInbox({
      path, ref, grant_id:s.grant_id, instanceHash:s.instanceHash,
      check:writer => check(s, writer), inbox:() => readGateway(s),
    }));
    return s.instance.inboxControls;
  }

  async function readCurrentInbox(s) {
    check(s);
    await current(s);
    check(s);
    const result = await readGateway(s);
    await current(s);
    check(s);
    return result;
  }

  function open(ref) {
    const s = lookup(ref);
    live(s);
    return Object.freeze({
      async inbox(...args) {
        requireThat(!args.length, 'unsupported_request');
        return serial(() => readCurrentInbox(s));
      },
    });
  }

  // Only the trusted adapter gets the seat ref. Members get this separate
  // channel. One fresh list per seat, one attempt per list, no wire tokens.
  function openReviewChoice(ref, ...extra) {
    requireThat(!extra.length, 'unsupported_request');
    const s = lookup(ref);
    live(s);
    const channel = Object.freeze({
      list: (...args) => request(false, args),
      choose: (...args) => request(true, args),
    });
    function request(select, args) {
      return serial(async () => {
        const batch = s.choices;
        s.choices = undefined;
        const [choice] = args;
        const expected = select && batch?.channel === channel && batch.rows.get(choice);
        requireThat(select ? args.length === 1 && expected : !args.length, 'review_reread_required');
        const { obligations } = await readCurrentInbox(s);
        const rows = new Map();
        database(false, (db, project) => {
          for (const row of obligations) {
            if (row.action !== 'review' || row.state !== 'queued' || !row.candidate || row.material !== 'verified'
              || (select && row.delivery_id !== choice.delivery_id)) continue;
            const snapshot = reviewSnapshot(db, project, s.actor, row);
            if (!snapshot) continue;
            const { task_id, delivery_id, version, revision } = row;
            rows.set(Object.freeze({ task_id, delivery_id, version, revision }), snapshot);
          }
        });
        check(s);
        if (!select) {
          s.choices = { channel, rows };
          return Object.freeze([...rows.keys()]);
        }
        requireThat(rows.size === 1 && rows.values().next().value === expected, 'review_reread_required');
        return Object.freeze({ ...choice, action: 'review', state: 'queued', file_identity: 'verified',
          material: 'verified', missing: 'native_member_input', intent_proven: false, executable: false });
      }).catch(() => { throw new Error('review_reread_required'); });
    }
    return channel;
  }

  // These are controller-local roster references, never native or member channels.
  const existingSeats = Object.freeze(lease.existing.map(actor => Object.freeze({
    project_id: projectId, seat_id: digest([projectId, roster, actor]), address: actor.address,
    role: actor.role, harness: actor.harness, generation, control_epoch: lease.controlEpoch,
  })));
  const invitations = 'local-read-invitation';
  const scope = 'read_my_inbox';
  let clockOrigin = 0;
  function invitation(action, ref, args) {
    return serial(() => {
      requireThat(!closing, 'controller_closed');
      const index = existingSeats.indexOf(ref);
      requireThat(index >= 0, 'identity_mismatch');
      const actor = lease.existing[index];
      const [id, ttl] = args;
      const write = action !== 'status';
      requireThat(args.length === (action === 'issue' ? 2 : write ? 1 : 0), 'unsupported_request');
      if (action === 'issue') {
        requireThat(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)
          && Number.isSafeInteger(ttl) && ttl > 0 && ttl <= 86400000, 'invalid_invitation');
      }
      verifyRuntime();
      return database(write, (db, project) => {
        if (write) db.db.exec('BEGIN IMMEDIATE');
        const p = write ? checkGeneration(db, lease) : project;
        requireThat(!db.get(kind, projectId + ':' + actor.address) && !db.liveBinding(p, actor)
          && !p.member_holds?.some(h => sameIdentity(h.member, actor)), 'binding_invalid');
        // A backward wall-clock adjustment must neither revive nor prolong an invitation.
        const elapsed = Math.floor(performance.now());
        clockOrigin = Math.max(clockOrigin, Date.now() - elapsed);
        const now = clockOrigin + elapsed;
        const rows = db.all(invitations);
        requireThat(rows.every(row => row.project_id === projectId && row.control_epoch === p.control_epoch
          && existingSeats.some(seat => seat.seat_id === row.seat_id) && row.scope === scope
          && Number.isSafeInteger(row.generation) && row.generation > 0 && row.generation <= generation),
          'invitation_invalid');
        const history = rows.filter(row => row.seat_id === ref.seat_id).sort((a, b) => a.issued_at - b.issued_at);
        function view(row) {
          const state = row.revoked_at !== null ? 'revoked'
            : row.generation !== generation ? 'superseded'
            : now >= row.expires_at ? 'expired' : 'pending_pairing';
          return Object.freeze({ ...row, state });
        }
        if (!write) return Object.freeze({
          seat: ref, joined: false, connected: false, granted: false, native_verified: false, accepted: false,
          history: Object.freeze(history.map(view)),
        });
        let row;
        if (action === 'issue') {
          // Project-wide request identity survives lost receipts and controller turnover.
          row = rows.find(item => item.operation_id === id);
          if (row) {
            requireThat(row.seat_id === ref.seat_id && row.expires_at - row.issued_at === ttl, 'operation_conflict');
          } else {
            requireThat(!history.some(item => view(item).state === 'pending_pairing'), 'invitation_pending');
            row = { project_id: projectId, seat_id: ref.seat_id, control_epoch: p.control_epoch, generation,
              scope, operation_id: id, invitation_id: randomUUID(), issued_at: now, expires_at: now + ttl, revoked_at: null };
            db.put(invitations, id, row);
          }
        } else {
          row = history.find(item => item.invitation_id === id);
          requireThat(row, 'invitation_unknown');
          if (view(row).state === 'pending_pairing') {
            row.revoked_at = now;
            db.put(invitations, row.operation_id, row);
          }
        }
        db.db.exec('COMMIT');
        return view(row);
      });
    });
  }

  // An explicit controller submission records supplied offline work. No host execution or QA result.
  function submitReview(ref, input) {
    const s = lookup(ref);
    const { operation_id, goal, acceptance, content } = input ?? {};
    requireThat(typeof operation_id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(operation_id),
      'invalid_operation_id');
    requireThat(Object.keys(input).length === 4 && [goal, acceptance, content].every(
      field => typeof field === 'string' && field.trim() && field.isWellFormed()), 'invalid_submission');
    return serial(async () => {
      check(s);
      await current(s);
      check(s);
      return database(true, (db, p) => {
        const [parent, author] = p.members;
        requireThat(!p.member_holds?.some(h => sameIdentity(h.member, parent) || sameIdentity(h.member, author)),
          'topology_mismatch');
        const { key, sha256, fingerprint } = reviewIdentity(projectId, s.actor, { operation_id, goal, acceptance, content });
        return withReviewMaterial(db, root, key, fingerprint, content, (task_id, prior) => db.executeTransaction(run => {
          const artifact = task_id + '.txt';
          const execute = (command, actor, expected_revision, fields) => run(command, {
            project_id: projectId, operation_id: key + ':' + command, task_id, actor, control_epoch: p.control_epoch,
            expected_revision, ...fields,
          });
          const task = execute('create', parent, 0, { goal, acceptance: [acceptance], source: 'local:submission',
            resources: [artifact], owner: author.address, reviewer: s.actor.address, next_action: 'Record supplied work' });
          const work = execute('claim', author, task.revision, {});
          const delivered = execute('deliver', author, work.revision, { run_id: work.current_run_id, artifact,
            sha256, version: 'v1', check: 'sha256:' + sha256, remaining: ['Independent review pending'] });
          // On replay the operation log returns historical results without re-reading the bytes.
          if (prior) {
            requireThat(digest(prior) === digest(delivered), 'delivery_unavailable');
            verifyArtifact(prior, prior.artifacts.at(-1));
          }
          const row = db.all('delivery').find(d => d.task_id === task_id && d.action === 'review');
          requireThat(delivered.state === 'review' && row?.event_id === key + ':deliver'
            && row.state === 'queued' && sameIdentity(row.recipient, s.actor),
            'delivery_unavailable');
          if (!prior) bindSubmission(db, ticket, key, row.delivery_id);
          return { task_id, delivery_id: row.delivery_id };
        }));
      });
    });
  }

  return Object.freeze({
    ...(local ? { permitInbox } : {}),
    ...(!local && existingSeats.length ? {
      existingSeats,
      inviteReadOnly: (ref, ...args) => invitation('issue', ref, args),
      invitationStatus: (ref, ...args) => invitation('status', ref, args),
      revokeInvitation: (ref, ...args) => invitation('revoke', ref, args),
    } : {}),
    sessions: Object.freeze(sessions.map(s => s.ref)), generation, open, openReviewChoice, submitReview,
    revoke: ref => end(lookup(ref), 'revoked'),
    closed(ref) {
      const s = lookup(ref);
      return s.instance.closed.then(() => s.ending);
    },
    close,
  });
}
