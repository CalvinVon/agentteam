import { realpathSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { TaskStore, sameIdentity, requireThat } from './store.mjs';
import { canonicalJSON, controlDigest, verifyLeaderGrant } from './leader-grant.mjs';
import { scopeRecords } from './control-records.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const fingerprint = ({ grant, receipt_grant, ...request }) => controlDigest(request);
export const calibrationHoldRef = (project, hold) => `hold:${controlDigest({ operation_id: project.leader_transfer.operation_id,
  control_epoch: project.control_epoch, hold })}`;

function validate(request) {
  const required = ['v', 'command', 'mode', 'project_id', 'operation_id', 'expected_revision', 'control_epoch',
    'old_member', 'new_member', 'hold_ref', 'member_consent_ref', 'topology_ref', 'host_proof_ref', 'source'];
  requireThat(request?.v === 1 && request.command === 'member-calibrate' && ['adopted', 'admit'].includes(request.mode)
    && required.every(key => Object.hasOwn(request, key))
    && Object.keys(request).every(key => [...required, 'grant', 'receipt_grant'].includes(key))
    && /^[a-zA-Z0-9_-]+$/.test(request.project_id)
    && ['operation_id', 'hold_ref', 'member_consent_ref', 'topology_ref', 'host_proof_ref', 'source'].every(key => text(request[key]))
    && Number.isSafeInteger(request.expected_revision) && request.expected_revision > 0
    && Number.isSafeInteger(request.control_epoch) && request.control_epoch >= 0, 'denied');
}
function checkedProject(view, request, verified) {
  const p = view?.project;
  requireThat(p?.project_id === request.project_id && Array.isArray(view.records) && view.pending?.snapshot, 'snapshot_unavailable');
  requireThat(sameIdentity(p.parent, verified.subject) && sameIdentity(p.parent, verified.payload.parent)
    && ['pm', 'user'].includes(p.parent.role), 'stale_control');
  requireThat(p.revision === request.expected_revision && p.control_epoch === request.control_epoch, 'stale_control');
  const old = p.members.find(member => sameIdentity(member, request.old_member));
  requireThat(old && canonicalJSON(old) === canonicalJSON(request.old_member) && !sameIdentity(old, p.parent), 'identity_mismatch');
  const hold = p.leader_transfer?.operation_id && p.member_holds?.find(row =>
    sameIdentity(row.member, old) && calibrationHoldRef(p, row) === request.hold_ref);
  requireThat(hold && hold.owner === p.parent.address, 'stale_control');
  const next = request.new_member;
  if (request.mode === 'adopted') requireThat(canonicalJSON(next) === canonicalJSON(old), 'identity_mismatch');
  else {
    const identityFields = ['machine', 'core_id', 'address', 'created_ms', 'harness', 'session_id'];
    const attributes = member => Object.fromEntries(Object.entries(member).filter(([key]) => !identityFields.includes(key)));
    requireThat(next && canonicalJSON(attributes(next)) === canonicalJSON(attributes(old))
      && ['machine', 'core_id', 'address', 'harness', 'session_id'].every(key => text(next[key]))
      && Number.isSafeInteger(next.created_ms) && next.created_ms >= 0 && next.core_id === p.parent.core_id
      && next.machine === p.parent.machine && ['omp', 'codex'].includes(next.harness)
      && !sameIdentity(old, next) && (next.session_id !== old.session_id || next.harness !== old.harness)
      && !p.members.some(member => member.address === next.address
        || member.machine === next.machine && member.core_id === next.core_id && member.harness === next.harness && member.session_id === next.session_id)
      && !view.records.some(row => ['native', 'rpc-binding'].includes(row.kind) && row.id === `${p.project_id}:${next.address}`), 'identity_mismatch');
  }
  return { p, old, hold };
}
function checkProof(request, verified, view, proof, now) {
  const { p, old } = checkedProject(view, request, verified), next = request.new_member;
  requireThat(proof?.writers_fenced === true, 'fence_unavailable');
  requireThat(proof.request_sha256 === fingerprint(request) && proof.hold_ref === request.hold_ref
    && proof.topology_ref === request.topology_ref && proof.host_proof_ref === request.host_proof_ref
    && sameIdentity(proof.parent, p.parent) && text(proof.parent_native_ref), 'identity_mismatch');
  const binding = view.records.find(row => row.kind === 'native' && row.id === `${p.project_id}:${p.parent.address}`)?.body;
  requireThat(binding?.connected && sameIdentity(binding.member, p.parent)
    && Number.isSafeInteger(proof.parent_pid) && proof.parent_pid > 0 && proof.parent_pid === binding.pid, 'identity_mismatch');
  requireThat(Number.isSafeInteger(proof.observed_at) && Number.isSafeInteger(proof.valid_until)
    && proof.observed_at <= now && proof.valid_until > now, 'denied');
  const consent = proof.consent;
  requireThat(consent && consent.project_id === p.project_id && sameIdentity(consent.parent, p.parent)
    && sameIdentity(consent.old_member, old) && sameIdentity(consent.new_member, next)
    && consent.mode === request.mode && consent.operation_id === request.operation_id && consent.control_epoch === p.control_epoch
    && consent.reference === request.member_consent_ref && text(consent.challenge)
    && Number.isSafeInteger(consent.expires_at) && consent.expires_at > now
    && Number.isSafeInteger(consent.native_pid) && consent.native_pid > 0
    && consent.created_ms === next.created_ms && consent.session_id === next.session_id
    && ['header_ref', 'lease_ref', 'validator_ref'].every(key => text(consent[key])) && consent.revoked !== true, 'identity_mismatch');
  const topology = proof.topology;
  requireThat(topology?.core_id === p.parent.core_id && next.core_id === p.parent.core_id
    && sameIdentity(topology.parent, p.parent) && sameIdentity(topology.member, next) && topology.direct === true, 'topology_mismatch');
  if (request.mode === 'adopted') requireThat(text(topology.adoption_ref) && sameIdentity(topology.previous, old), 'topology_mismatch');
  const allowed = p.capabilities?.[old.harness]?.verified_tools ?? [];
  const targetAllowed = p.capabilities?.[next.harness]?.verified_tools ?? [];
  requireThat(targetAllowed.every(tool => allowed.includes(tool))
    && Array.isArray(proof.tools) && proof.tools.every(tool => allowed.includes(tool) && targetAllowed.includes(tool)), 'denied');
}

// 仅宿主受信代码可传适配器。CLI 不登记生产提供方，不由证明引用装载代码或配置。
// withMemberCalibrationProof 须把本人同意/端点/拓扑/租约及排他事实保持到回调提交完成。
export async function handleMemberCalibration(request, adapters = {}) {
  let verified;
  const now = adapters.now ?? Date.now;
  try {
    validate(request);
    verified = await verifyLeaderGrant(request, adapters);
    requireThat(typeof adapters.snapshot?.read === 'function', 'snapshot_unavailable');
    const load = () => adapters.snapshot.read(verified.payload.database_identity, request.project_id, request.operation_id);
    const replay = async view => {
      const receipt = view.receipt;
      requireThat(receipt.result?.member_calibration === 1 && receipt.result.project_id === request.project_id
        && sameIdentity(receipt.result.subject, verified.subject) && receipt.fingerprint === fingerprint(request), 'operation_conflict');
      await verifyLeaderGrant({ v: 1, command: 'leader-receipt', project_id: request.project_id, grant: request.receipt_grant }, adapters);
      return receipt.result.response;
    };
    const first = await load();
    if (first.receipt) return await replay(first);
    checkedProject(first, request, verified);
    requireThat(typeof adapters.authority.withFence === 'function', 'fence_unavailable');
    requireThat(typeof adapters.host.withMemberCalibrationProof === 'function', 'host_unsupported');
    return await adapters.authority.withFence(verified, async () => {
      verified = await verifyLeaderGrant(request, adapters);
      const view = await load();
      if (view.receipt) return replay(view);
      checkedProject(view, request, verified);
      let open = true, called = false;
      try {
        const response = await adapters.host.withMemberCalibrationProof(request, view, async proof => {
          requireThat(open && !called, 'denied'); called = true;
          checkProof(request, verified, view, proof, now());
          const target = verified.payload.database_identity, info = statSync(target.realpath);
          requireThat(realpathSync(target.realpath) === target.realpath && target.dev === info.dev && target.ino === info.ino, 'snapshot_unavailable');
          const store = TaskStore.openExisting(target.realpath);
          try {
            store.db.exec('BEGIN IMMEDIATE');
            try {
              const p = store.get('project', request.project_id);
              const rows = store.db.prepare('SELECT kind,id,body FROM records ORDER BY kind,id').all().map(row => ({ ...row, body: JSON.parse(row.body) }));
              const current = { ...view, project: structuredClone(p), records: scopeRecords(rows, request.project_id) };
              checkedProject(current, request, verified);
              requireThat(controlDigest(current.records) === controlDigest(view.records)
                && store.pendingInputs(p.project_id).snapshot.sha256 === view.pending.snapshot.sha256, 'stale_control');
              requireThat(!store.db.prepare('SELECT 1 FROM operations WHERE id=?').get(request.operation_id), 'operation_conflict');
              const challengeKey = `${p.project_id}:${controlDigest(proof.consent.challenge)}`;
              requireThat(!store.get('member-calibration-challenge', challengeKey), 'identity_mismatch');
              if (request.mode === 'adopted') p.member_holds = p.member_holds.filter(row => calibrationHoldRef(p, row) !== request.hold_ref);
              else {
                p.members.push(request.new_member);
                for (const kind of ['native', 'rpc-binding']) {
                  const key = `${p.project_id}:${request.old_member.address}`, binding = store.get(kind, key);
                  if (binding) {
                    requireThat(sameIdentity(binding.member, request.old_member), 'identity_mismatch');
                    store.put(kind, key, { ...binding, connected: false, disconnected_by: request.operation_id });
                  }
                }
              }
              p.revision++;
              const result = { v: 1, status: 'accepted', operation_id: request.operation_id,
                receipt_ref: `member-calibrate:${randomUUID()}`, revision: p.revision, epoch: p.control_epoch, mode: request.mode };
              store.put('project', p.project_id, p);
              store.put('member-calibration-challenge', challengeKey, { project_id: p.project_id, operation_id: request.operation_id, reference: request.member_consent_ref });
              store.event('member-calibrate', { ...request, actor: verified.subject }, null, p);
              store.db.prepare('INSERT INTO operations VALUES(?,?,?)').run(request.operation_id, fingerprint(request), JSON.stringify({ member_calibration: 1,
                project_id: p.project_id, command: request.command, subject: verified.subject, response: result, proof }));
              await verifyLeaderGrant(request, adapters);
              checkProof(request, verified, current, proof, now());
              store.db.exec('COMMIT');
              return result;
            } catch (error) { store.db.exec('ROLLBACK'); throw error; }
          } finally { store.close(); }
        });
        requireThat(called, 'host_unsupported'); return response;
      } finally { open = false; }
    });
  } catch (error) {
    const known = ['authority_unavailable', 'snapshot_unavailable', 'unsupported_schema', 'host_unsupported', 'identity_mismatch',
      'topology_mismatch', 'fence_unavailable', 'stale_control', 'operation_conflict', 'denied', 'revoked', 'expired'];
    return { v: 1, status: 'refused', code: known.includes(error.code) ? error.code : 'denied' };
  }
}
