import { verifyRuntime } from '../version.mjs';
import { readFileSync, statSync } from 'node:fs';
import { checkFiles, checkGeneration, seatKind } from '../project.mjs';
import { digest, hasSidecars, requireThat, sameIdentity, TaskStore } from './store.mjs';
import { inboxView } from './task-read.mjs';

function snapshotStamp(path) {
  const file = statSync(path, { bigint: true });
  requireThat(file.isFile() && file.nlink === 1n && !hasSidecars(path), 'snapshot_unavailable');
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join('/');
}

async function runJoin() {
  const [command, flag, path, ...extra] = process.argv.slice(2);
  requireThat(process.connected && ['join-created', 'join-inbox'].includes(command)
    && flag === '--db' && !extra.length, 'join_scope');
  const proof = await new Promise(resolve => {
    setTimeout(() => resolve(null), 2000).unref();
    process.once('message', resolve);
    process.once('disconnect', () => resolve(null));
  });
  if (process.connected) process.disconnect();
  const input = JSON.parse(readFileSync(0, 'utf8'));
  requireThat(proof && input?.project_id === proof.projectId && typeof input.grant_id === 'string'
    && Object.keys(input).length === 2 && checkFiles(proof).path === path, 'join_scope');
  const joining = command === 'join-created';
  function check(db) {
    const project = checkGeneration(db, { ...proof, root: checkFiles(proof).root });
    const row = db.get(seatKind, project.project_id + ':' + proof.native.address);
    requireThat(row && row.grant_id === input.grant_id && row.pid === process.ppid && row.issuer_pid === proof.issuer
      && row.project_id === project.project_id && row.control_epoch === project.control_epoch
      && row.instance_hash === digest(proof) && digest(row.native) === digest(proof.native)
      && row.native.controllerGeneration === proof.generation && row.native.controlEpoch === project.control_epoch
      && row.state === (joining ? 'offered' : 'connected') && (!joining || row.expires_at > Date.now()), 'binding_invalid');
    const actor = db.member(project, row.member);
    requireThat(actor.role === 'tester' && actor.address === row.native.address && actor.machine === 'local'
      && actor.harness === 'codex' && digest(actor) === digest(row.member) && !db.liveBinding(project, actor)
      && !project.member_holds?.some(h => sameIdentity(h.member, actor)), 'join_identity');
    return { project, actor, row };
  }
  const stamp = snapshotStamp(path);
  const snapshot = TaskStore.openExisting(path, { offlineSnapshot: true });
  try {
    const { project, actor } = check(snapshot);
    if (!joining) {
      const view = inboxView(snapshot, project, actor);
      // Keep workflow metadata. Free-form next actions can contain private handoff text.
      for (const candidate of view.candidates) delete candidate.next_action;
      return view;
    }
  } finally {
    snapshot.close();
    requireThat(snapshotStamp(path) === stamp, 'snapshot_unavailable');
    verifyRuntime();
  }
  const db = TaskStore.openExisting(path);
  try {
    db.db.exec('BEGIN IMMEDIATE');
    const { row } = check(db);
    db.put(seatKind, row.id, { ...row, state: 'connected' });
    db.db.exec('COMMIT');
    return { state: 'connected' };
  } finally { db.close(); }
}

try { console.log(JSON.stringify(await runJoin())); }
catch { process.exitCode = 1; }
