import { statSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { TaskStore, sameIdentity, requireThat } from './store.mjs';
import { withTaskSnapshot } from './task-reader.mjs';
import { strictJSON, canonicalJSON, controlDigest, verifyLeaderGrant } from './leader-grant.mjs';
import { handleMemberCalibration, calibrationHoldRef } from './member-calibration.mjs';
import { scopeRecords } from './control-records.mjs';

const records = store => store.db.prepare('SELECT kind,id,body FROM records ORDER BY kind,id').all().map(row => ({ ...row, body: JSON.parse(row.body) }));

// 由受保护来源在稳定、零写区间调用，和普通业务读取一样不授予访问权。
export function readControlSnapshot(identity, source, project_id, operation_id) {
  return withTaskSnapshot(identity, source, reader => ({
    project: reader.get('project', project_id), records: scopeRecords(reader.records(), project_id),
    pending: TaskStore.prototype.pendingInputs.call({ path: identity.realpath, get: reader.get.bind(reader) }, project_id),
    receipt: operation_id ? reader.operation(operation_id) : null,
  }));
}

function requestFingerprint(request) {
  const { grant, receipt_grant, ...business } = request;
  return controlDigest(business);
}
function validateRequest(request) {
  const common = ['v', 'command', 'project_id', 'grant'];
  const additional = {
    'leader-inspect': [], 'leader-receipt': ['operation_id'],
    'leader-offer': ['operation_id', 'mode', 'old_parent', 'new_parent', 'expected_revision', 'expected_epoch', 'member_plan', 'transfer_id', 'expires_at', 'proof_refs', 'preservation_ref', 'receipt_grant'],
    'leader-accept': ['operation_id', 'mode', 'old_parent', 'new_parent', 'expected_revision', 'expected_epoch', 'member_plan', 'transfer_id', 'proof_refs', 'preservation_ref', 'receipt_grant'],
  }[request?.command];
  requireThat(additional && request.v === 1 && typeof request.project_id === 'string' && /^[a-zA-Z0-9_-]+$/.test(request.project_id)
    && Object.keys(request).every(key => [...common, ...additional].includes(key)), 'denied');
  if (request.command === 'leader-receipt') requireThat(typeof request.operation_id === 'string' && request.operation_id, 'denied');
  if (request.mode === 'online') requireThat(typeof request.transfer_id === 'string' && request.transfer_id, 'denied');
}
function inspect(view) {
  const p = view.project;
  requireThat(p, 'snapshot_unavailable');
  const objects = kind => view.records.filter(row => row.kind === kind).map(row => row.body);
  return { project_id: p.project_id, parent: p.parent, members: p.members, revision: p.revision, epoch: p.control_epoch,
    enabled: p.enabled, paused: p.paused, member_holds: (p.member_holds ?? []).map(hold => ({ ...hold,
      ...(p.leader_transfer?.operation_id ? { hold_ref: calibrationHoldRef(p, hold) } : {}) })),
    bindings: [...objects('native'), ...objects('rpc-binding')].map(({ member, pid, connected, adapter_hash, restricted_tools }) => ({ member, pid, connected, adapter_hash, restricted_tools })),
    runs: objects('task').flatMap(task => task.runs.map(({ run_id, member, state, purpose, baseline, control_epoch, last_operation, pending_tools }) => ({
      task_id: task.task_id, run_id, member, state, purpose, baseline, control_epoch, ...(pending_tools ? { pending_tools } : {}),
      ...(last_operation ? { last_operation: { operation_ref: last_operation.operation_ref, outcome: last_operation.outcome, evidence: last_operation.evidence } } : {}),
    }))),
    deliveries: objects('delivery').map(({ delivery_id, task_id, recipient, state, action, revision, control_epoch, run_id, attempt }) => ({ delivery_id, task_id, recipient, state, action, revision, control_epoch, run_id, attempt })), reservations: objects('reservation'),
    pending_inputs: { sha256: view.pending.snapshot.sha256, entries: view.pending.snapshot.events.map(entry => ({ operation_id: entry.fields.operation_id, session: entry.session, sha256: controlDigest(entry) })) },
    coverage_gaps: ['Database snapshot does not independently establish current host leases or detached tool effects'], };
}
function checkedView(view, payload) {
  requireThat(view?.project?.project_id === payload.project_id && view.project.parent.core_id === payload.core_id
    && Array.isArray(view.records) && view.pending?.snapshot, 'snapshot_unavailable');
  return view;
}
function validatePlan(request, project, proof, view) {
  requireThat(Array.isArray(request.member_plan) && request.member_plan.length === project.members.length
    && controlDigest(request.member_plan) === proof.member_plan_sha256, 'unsafe_handoff');
  requireThat(!sameIdentity(request.new_parent, project.parent)
    && request.new_parent.address !== project.parent.address
    && !project.members.some(member => !sameIdentity(member, project.parent) && member.address === request.new_parent.address), 'unsafe_handoff');
  const keys = request.member_plan.map(entry => canonicalJSON(entry.old));
  requireThat(new Set(keys).size === keys.length && keys.every((key, n) => n === 0 || keys[n - 1] < key), 'unsafe_handoff');
  for (const old of project.members) {
    const entry = request.member_plan.find(row => sameIdentity(row.old, old));
    requireThat(entry && ['retain', 'rebind', 'hold'].includes(entry.action) && typeof entry.topology_ref === 'string'
      && Array.isArray(entry.task_ids) && Array.isArray(entry.delivery_ids), 'unsafe_handoff');
    const parent = sameIdentity(old, project.parent);
    const taskIds = view.records.filter(row => row.kind === 'task').map(row => row.body).filter(task => parent
      || [task.owner, task.responsible, task.reviewer, task.reconciliation?.owner, task.coordination?.owner, task.handoff?.owner].includes(old.address)
      || task.dependencies.some(dependency => dependency.provider === old.address)
      || task.runs.some(run => sameIdentity(run.member, old))).map(task => task.task_id).sort();
    const deliveryIds = view.records.filter(row => row.kind === 'delivery').map(row => row.body)
      .filter(delivery => parent || sameIdentity(delivery.recipient, old) || sameIdentity(delivery.rebound_recipient, old)).map(delivery => delivery.delivery_id).sort();
    requireThat(canonicalJSON(entry.task_ids) === canonicalJSON(taskIds) && canonicalJSON(entry.delivery_ids) === canonicalJSON(deliveryIds), 'unsafe_handoff');
    if (sameIdentity(old, project.parent)) {
      requireThat(entry.action === 'rebind' && sameIdentity(entry.target, request.new_parent), 'unsafe_handoff');
    } else if (entry.action === 'retain') {
      const topology = proof.members?.find(row => sameIdentity(row.member, old));
      requireThat(sameIdentity(entry.target, old) && topology?.parent === request.new_parent.address
        && topology.source === entry.topology_ref && topology.state === 'live', 'topology_mismatch');
    } else if (entry.action === 'hold') requireThat(entry.target === null || sameIdentity(entry.target, old), 'unsafe_handoff');
    else requireThat(false, 'unsafe_handoff', 'Non-parent rebind requires its separately verified migration entry');
  }
}
function checkProof(request, verified, view, proof, now) {
  const p = view.project;
  requireThat(proof && proof.request_sha256 === requestFingerprint(request)
    && proof.preservation_ref === request.preservation_ref
    && canonicalJSON(proof.proof_refs) === canonicalJSON(request.proof_refs)
    && proof.pending_sha256 === view.pending.snapshot.sha256
    && proof.effects === 'isolated' && proof.writers === 'fenced'
    && Number.isSafeInteger(proof.observed_at) && Number.isSafeInteger(proof.valid_until)
    && proof.observed_at <= now && proof.valid_until > now
    && sameIdentity(proof.old_parent, p.parent) && sameIdentity(proof.new_parent, request.new_parent), 'unsafe_handoff');
  requireThat(Array.isArray(request.proof_refs) && request.proof_refs.length > 0 && request.proof_refs.every(ref => typeof ref === 'string' && ref)
    && typeof request.preservation_ref === 'string' && request.preservation_ref, 'unsafe_handoff');
  if (request.mode === 'exited') requireThat(proof.old_state === 'finished' && proof.old_process === 'exited' && proof.old_lease === 'released', 'unsafe_handoff');
  else requireThat(proof.old_state === 'live' && proof.old_process === 'agent' && proof.old_lease === 'fenced', 'unsafe_handoff');
  requireThat(sameIdentity(verified.payload.old_parent, p.parent), 'stale_control');
  validatePlan(request, p, proof, view);
}
function receiptResult(row, project_id, operation_id) {
  requireThat((row?.result?.leader_control === 1 || row?.result?.member_calibration === 1) && row.result.project_id === project_id, 'receipt_not_found');
  const r = row.result;
  return { v: 1, status: 'accepted', code: 'ok', operation_id, receipt_ref: r.response.receipt_ref,
    recorded_command: r.command, revision: r.response.revision, epoch: r.response.epoch,
    ...(r.member_calibration === 1 ? { mode: r.response.mode } : {}) };
}

// 无生产 provider 的默认值保持关闭。注入点只供受保护宿主代码及隔离测试，不接受请求配置。
export async function handleLeaderRequest(raw, adapters = {}, expectedCommand) {
  let request, verified;
  const now = adapters.now ?? Date.now;
  try {
    request = strictJSON(raw);
    requireThat(expectedCommand === undefined || request.command === expectedCommand, 'denied');
    if (request.command === 'member-calibrate') return handleMemberCalibration(request, adapters);
    validateRequest(request);
    verified = await verifyLeaderGrant(request, adapters);
    requireThat(typeof adapters.snapshot?.read === 'function', 'snapshot_unavailable');
    const load = async () => checkedView(await adapters.snapshot.read(verified.payload.database_identity, request.project_id, request.operation_id), verified.payload);
    const view = await load();
    if (request.command === 'leader-inspect') return { v: 1, status: 'accepted', code: 'ok', revision: view.project.revision, epoch: view.project.control_epoch, snapshot: inspect(view) };
    if (request.command === 'leader-receipt') return receiptResult(view.receipt, request.project_id, request.operation_id);
    const replay = async receipt => {
      requireThat(receipt.result?.leader_control === 1 && receipt.result.project_id === request.project_id
        && receipt.fingerprint === requestFingerprint(request) && sameIdentity(receipt.result.subject, verified.subject), 'operation_conflict');
      requireThat(request.receipt_grant, 'denied');
      await verifyLeaderGrant({ v: 1, command: 'leader-receipt', project_id: request.project_id, grant: request.receipt_grant }, adapters);
      return receipt.result.response;
    };
    if (view.receipt) return await replay(view.receipt);
    requireThat(typeof adapters.authority.withFence === 'function', 'fence_unavailable');
    return await adapters.authority.withFence(verified, async () => {
      verified = await verifyLeaderGrant(request, adapters);
      const snapshot = await load();
      if (snapshot.receipt) return await replay(snapshot.receipt);
      requireThat(snapshot.project.revision === request.expected_revision && snapshot.project.control_epoch === request.expected_epoch
        && sameIdentity(snapshot.project.parent, request.old_parent), 'stale_control');
      requireThat(typeof adapters.host.handoff === 'function', 'unsafe_handoff');
      const proof = await adapters.host.handoff(request, snapshot);
      checkProof(request, verified, snapshot, proof, now());
      const proposing = request.command === 'leader-offer';
      const offer = request.mode === 'online'
        ? snapshot.records.find(row => row.kind === 'leader-offer' && row.id === request.transfer_id)?.body : undefined;
      if (proposing) {
        requireThat(Number.isSafeInteger(request.expires_at) && request.expires_at > now()
          && request.expires_at <= verified.payload.expires_at, 'denied');
        requireThat(!offer, 'operation_conflict');
      } else if (request.mode === 'online') {
        requireThat(offer?.epoch === snapshot.project.control_epoch && !offer.consumed && offer.expires_at > now()
          && sameIdentity(offer.old_parent, snapshot.project.parent) && sameIdentity(offer.new_parent, request.new_parent)
          && offer.member_plan_sha256 === verified.payload.member_plan_sha256, 'unsafe_handoff');
      }
      const target = verified.payload.database_identity, info = statSync(target.realpath);
      requireThat(realpathSync(target.realpath) === target.realpath && info.dev === target.dev && info.ino === target.ino, 'snapshot_unavailable');
      const store = TaskStore.openExisting(target.realpath);
      try {
        store.db.exec('BEGIN IMMEDIATE');
        try {
          const p = store.get('project', request.project_id);
          requireThat(p?.revision === request.expected_revision && p.control_epoch === request.expected_epoch && sameIdentity(p.parent, request.old_parent), 'stale_control');
          requireThat(controlDigest(scopeRecords(records(store), p.project_id)) === controlDigest(snapshot.records)
            && store.pendingInputs(p.project_id).snapshot.sha256 === snapshot.pending.snapshot.sha256, 'unsafe_handoff');
          requireThat(!store.db.prepare('SELECT 1 FROM operations WHERE id=?').get(request.operation_id), 'operation_conflict');
          const receipt_ref = `leader:${randomUUID()}`;
          let response;
          if (proposing) {
            requireThat(!store.get('leader-offer', request.transfer_id), 'operation_conflict');
            store.put('leader-offer', request.transfer_id, { project_id: p.project_id, transfer_id: request.transfer_id, old_parent: p.parent,
              new_parent: request.new_parent, epoch: p.control_epoch, member_plan_sha256: verified.payload.member_plan_sha256,
              expires_at: request.expires_at, consumed: false });
            p.revision++;
            response = { v: 1, status: 'accepted', code: 'ok', operation_id: request.operation_id, transfer_id: request.transfer_id, receipt_ref, revision: p.revision, epoch: p.control_epoch };
          } else {
            if (request.mode === 'online') {
              // 事务已核对提案与预审视图一致，随后一并提交消费记录。
              store.put('leader-offer', request.transfer_id, { ...offer, consumed: true, consumed_by: request.operation_id });
            }
            transfer(store, p, request, proof);
            response = { v: 1, status: 'accepted', code: 'ok', operation_id: request.operation_id, receipt_ref, revision: p.revision, epoch: p.control_epoch, enabled: false };
          }
          store.put('project', p.project_id, p);
          store.event(request.command, { ...request, actor: verified.subject, source: request.preservation_ref }, null, p);
          store.db.prepare('INSERT INTO operations VALUES(?,?,?)').run(request.operation_id, requestFingerprint(request), JSON.stringify({ leader_control: 1,
            project_id: p.project_id, command: request.command, subject: verified.subject, response, proof }));
          // 授权区间必须跨过此检查及 COMMIT；可能失效的快照提供方不可替代 withFence。
          await verifyLeaderGrant(request, adapters);
          const commitTime = now();
          requireThat(commitTime < proof.valid_until && (!offer || commitTime < offer.expires_at), 'unsafe_handoff');
          if (proposing) requireThat(commitTime < request.expires_at, 'expired');
          store.db.exec('COMMIT'); return response;
        } catch (error) { store.db.exec('ROLLBACK'); throw error; }
      } finally { store.close(); }
    });
  } catch (error) {
    const known = ['authority_unavailable', 'denied', 'revoked', 'expired', 'host_unsupported', 'identity_mismatch', 'topology_mismatch', 'snapshot_unavailable', 'unsupported_schema', 'fence_unavailable', 'unsafe_handoff', 'stale_control', 'operation_conflict', 'receipt_not_found'];
    return { v: 1, status: 'refused', code: known.includes(error.code) ? error.code : 'denied',
      ...(verified && ['leader-offer', 'leader-accept'].includes(request.command) ? { operation_id: request.operation_id } : {}) };
  }
}

function transfer(store, p, request, proof) {
  const old = p.parent, next = { ...request.new_parent, role: old.role, ...(old.cwd ? { cwd: old.cwd } : {}) };
  const address = value => value === old.address ? next.address : value;
  const affected_tasks = [];
  for (const task of store.all('task').filter(task => task.project_id === p.project_id)) {
    const before = canonicalJSON(task);
    for (const key of ['owner', 'responsible', 'reviewer']) if (task[key] !== undefined) task[key] = address(task[key]);
    for (const dependency of task.dependencies) dependency.provider = address(dependency.provider);
    for (const key of ['reconciliation', 'coordination', 'handoff']) if (task[key]) task[key].owner = address(task[key].owner);
    if (canonicalJSON(task) !== before) { task.revision++; store.put('task', task.task_id, task); affected_tasks.push(task.task_id); }
  }
  for (const issue of store.all('issue').filter(row => row.project_id === p.project_id && row.owner === old.address)) {
    issue.owner = next.address; issue.revision++; store.put('issue', issue.issue_id, issue);
  }
  for (const delivery of store.all('delivery').filter(row => row.project_id === p.project_id && !['fulfilled', 'superseded'].includes(row.state))) {
    const rebound = sameIdentity(delivery.rebound_recipient ?? delivery.recipient, old);
    const unsent = delivery.state === 'queued' && delivery.attempt === 0 && !delivery.attempted_at && !delivery.host_evidence && !delivery.run_id;
    if (rebound) delivery.rebound_recipient = next;
    if (unsent) delivery.state = 'held';
    if (rebound || unsent) store.put('delivery', delivery.delivery_id, delivery);
  }
  for (const kind of ['native', 'rpc-binding']) {
    const binding = store.get(kind, `${p.project_id}:${old.address}`);
    if (binding) { binding.connected = false; binding.disconnected_by = request.operation_id; store.put(kind, `${p.project_id}:${old.address}`, binding); }
  }
  p.previous_bindings = [...(p.previous_bindings ?? []), { kind: 'control-transfer', parent: old, members: p.members,
    replacements: [{ from: old.address, to: next.address }], capabilities: p.capabilities, source: request.preservation_ref }];
  p.parent = next; p.members = p.members.map(member => sameIdentity(member, old) ? next : member);
  p.member_holds = request.member_plan.filter(row => row.action === 'hold').map(row => ({ member: row.old, source: row.topology_ref,
    owner: next.address, next_action: 'Verify formal topology and member authentication before explicit calibration; do not revive historical runs' }));
  p.capabilities = {}; p.enabled = false; p.control_epoch++; p.revision++;
  p.leader_transfer = { operation_id: request.operation_id, mode: request.mode,
    affected_tasks: request.member_plan.find(row => sameIdentity(row.old, old)).task_ids, changed_current_refs: affected_tasks,
    member_plan: request.member_plan, preservation_ref: request.preservation_ref, proof_refs: proof.proof_refs };
}
