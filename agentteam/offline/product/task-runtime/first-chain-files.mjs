import { createHash } from 'node:crypto';
import { constants, lstatSync, openSync, fstatSync, closeSync, readSync, readFileSync, writeSync, fsyncSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkExecution } from './hosts.mjs';
import { sameIdentity } from './store.mjs';
import { completeContract, contractHash } from './contracts.mjs';

const policyBytes = readFileSync(new URL('./first-chain-files.spec.json', import.meta.url));
export const filePolicy = JSON.parse(policyBytes);
export const filePolicyHash = hash(policyBytes);
const cc03Bytes = readFileSync(new URL('./g234-cc03-files.spec.json', import.meta.url));
const cc03 = JSON.parse(cc03Bytes), cc03Hash = hash(cc03Bytes);
const policies = new Map([[filePolicy.version, filePolicy], [cc03.version, cc03]]);
demand(cc03.version === 'g234-cc03-files-v1' && filePolicy.version === 'first-chain-files-v1'
  && cc03.limit_bytes === filePolicy.limit_bytes
  && JSON.stringify(cc03.domain_requirements) === JSON.stringify(filePolicy.domain_requirements), 'file_policy_stale');

function boundPolicy(project) {
  const binding = project.file_access, policy = policies.get(binding?.version);
  demand(policy && binding.policy_sha256 === (policy === cc03 ? cc03Hash : filePolicyHash)
    && binding.base_spec_sha256 === policy.base_spec_sha256 && binding.frozen_input_candidate === policy.frozen_input_candidate,
    'file_policy_stale');
  return policy;
}
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function demand(ok, code, stage = 'pre_io') {
  if (!ok) throw Object.assign(new Error(code), { code, layer: 'policy', stage });
}
function identity(info) { return { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs }; }
function sameObject(a, b) { return a && b && a.dev === b.dev && a.ino === b.ino; }
function regular(info) { demand(info.isFile() && info.nlink === 1, 'file_alias_denied'); }
function pathIn(root, path) {
  demand(typeof path === 'string' && path && !isAbsolute(path) && !path.includes('\\')
    && path.split('/').every(part => part && part !== '.' && part !== '..'), 'file_request');
  const target = resolve(root, path);
  demand(relative(root, target) === path, 'file_request');
  return target;
}
function text(bytes) {
  demand(bytes.length <= filePolicy.limit_bytes, 'file_size');
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw Object.assign(new Error('file_utf8'), { code: 'file_utf8', layer: 'policy', stage: 'pre_io' }); }
}
function directories(root, paths) {
  const names = new Set(['']);
  for (const path of paths) {
    let parent = dirname(path);
    while (parent !== '.') { names.add(parent); parent = dirname(parent); }
  }
  return [...names].sort().map(path => {
    const info = lstatSync(path ? pathIn(root, path) : root);
    demand(info.isDirectory() && !info.isSymbolicLink(), 'file_alias_denied');
    return { path, dev: info.dev, ino: info.ino };
  });
}
function checkDirectories(binding) {
  for (const expected of binding.directories) {
    const info = lstatSync(expected.path ? pathIn(binding.root, expected.path) : binding.root);
    demand(info.isDirectory() && !info.isSymbolicLink() && sameObject(info, expected), 'file_object_changed');
  }
}
// Node的末级NOFOLLOW不能保护祖先目录；真正的持续稳定性必须由受保护域提供方证明。
function readObject(root, entry, binding = null) {
  if (binding) checkDirectories(binding);
  const path = pathIn(root, entry.path), before = lstatSync(path);
  regular(before);
  if (entry.object) demand(sameObject(before, entry.object), 'file_object_changed');
  demand(before.size <= filePolicy.limit_bytes, 'file_size');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd); regular(opened);
    demand(sameObject(opened, before) && (!entry.object || sameObject(opened, entry.object)), 'file_object_changed', 'post_open');
    const buffer = Buffer.alloc(filePolicy.limit_bytes + 1);
    let length = 0, n;
    while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += n;
    const bytes = buffer.subarray(0, length), after = fstatSync(fd);
    demand(length <= filePolicy.limit_bytes && length === opened.size, 'file_size', 'post_open');
    demand(sameObject(opened, after) && opened.size === after.size && opened.mtimeMs === after.mtimeMs
      && opened.ctimeMs === after.ctimeMs, 'file_object_changed', 'post_open');
    if (entry.sha256) demand(hash(bytes) === entry.sha256 && length === entry.bytes, 'file_object_changed', 'post_open');
    if (binding) checkDirectories(binding);
    return { bytes, object: identity(after) };
  } finally { closeSync(fd); }
}
function withDomain(store, binding, use) {
  const provider = store.fileProvider;
  demand(typeof provider?.withDomain === 'function', 'file_scope_unavailable');
  let called = false;
  const result = provider.withDomain(binding, domain => {
    demand(!called, 'file_scope_unavailable'); called = true;
    demand(domain && domain.root === binding.root && typeof domain.reference === 'string' && domain.reference
      && typeof domain.generation === 'string' && domain.generation && domain.expires_at > Date.now()
      && filePolicy.domain_requirements.every(key => domain[key] === true)
      && (!binding.domain || domain.reference === binding.domain.reference && domain.generation === binding.domain.generation), 'file_scope_unavailable');
    return use(domain);
  });
  demand(called && !result?.then, 'file_scope_unavailable');
  return result;
}
export function bindFileAccess(store, project, request) {
  const selected = request?.policy_version === cc03.version;
  demand(request?.slots && Object.keys(request).sort().join(',') === (selected ? 'policy_version,slots' : 'slots'), 'file_request');
  const policy = selected ? cc03 : filePolicy;
  const slots = request.slots;
  demand(Object.keys(slots).sort().join(',') === 'a,b,reviewer', 'file_request');
  const seats = [project.parent.address, slots.a, slots.b, slots.reviewer];
  demand(new Set(seats).size === 4 && ['a', 'b'].every(key => project.members.some(m => m.address === slots[key] && m.role === 'developer'))
    && project.members.some(m => m.address === slots.reviewer && m.role === 'tester'), 'file_role');
  demand(typeof store.fileProvider?.withStaging === 'function', 'file_scope_unavailable');
  let called = false;
  const result = store.fileProvider.withStaging(project, stage => {
    demand(!called, 'file_scope_unavailable'); called = true;
    demand(stage?.root === resolve(project.repo) && typeof stage.reference === 'string' && stage.reference, 'file_scope_unavailable');
    return withDomain(store, { root: stage.root }, domain => {
      const binding = { version: policy.version, policy_sha256: selected ? cc03Hash : filePolicyHash, root: stage.root,
        base_spec_sha256: policy.base_spec_sha256, frozen_input_candidate: policy.frozen_input_candidate,
        slots, members: project.members, parent: project.parent, staging_ref: stage.reference, domain: { reference: domain.reference, generation: domain.generation },
        directories: directories(stage.root, [...policy.inputs.map(row => row.path), policy.receipt.path,
          ...policy.tasks.map(task => task.artifact.path)]) };
      binding.inputs = policy.inputs.map(row => {
        const actual = readObject(binding.root, row, binding);
        if (row.projection === 'text') text(actual.bytes);
        return { ...row, object: actual.object };
      });
      const receipt = readObject(binding.root, policy.receipt, binding), receiptText = text(receipt.bytes);
      let parsed;
      try { parsed = JSON.parse(receiptText); } catch { demand(false, 'file_staging'); }
      demand(parsed.source === stage.reference && Array.isArray(parsed.files) && parsed.files.length === binding.inputs.length, 'file_staging');
      const byKey = new Map(parsed.files.map(row => [row.file_key, row]));
      demand(byKey.size === binding.inputs.length && binding.inputs.every(row => {
        const claim = byKey.get(row.key);
        return claim?.path === row.path && claim.bytes === row.bytes && claim.sha256 === row.sha256;
      }), 'file_staging');
      binding.inputs.push({ ...policy.receipt, projection: 'text', bytes: receipt.bytes.length,
        sha256: hash(receipt.bytes), object: receipt.object });
      return binding;
    });
  });
  demand(called && !result?.then, 'file_scope_unavailable');
  return result;
}

function transaction(store, use) {
  store.db.exec('BEGIN IMMEDIATE');
  try { const result = use(); store.db.exec('COMMIT'); return result; }
  catch (error) { store.db.exec('ROLLBACK'); throw error; }
}
function projectBinding(store, input) {
  const project = store.get('project', input.project_id);
  demand(project, 'file_policy_unbound');
  const actor = store.member(project, input.actor), binding = project.file_access;
  const policy = boundPolicy(project);
  demand(binding.root === resolve(project.repo) && sameIdentity(binding.parent, project.parent)
    && binding.members.some(member => sameIdentity(member, actor)), 'file_policy_stale');
  return { project, actor, binding, policy };
}
function authorize(store, input, write = false) {
  const state = projectBinding(store, input), { project, actor, binding } = state;
  const slot = Object.keys(binding.slots).find(key => binding.slots[key] === actor.address);
  demand(slot && (!write || ['a', 'b'].includes(slot)), write ? 'file_write_denied' : 'file_read_denied');
  const gate = checkExecution(store, project.project_id, actor, write ? 'task_file_write' : 'task_file_read');
  const task = store.get('task', gate.task_id), spec = state.policy.tasks.find(spec => spec.task_id === task.task_id);
  demand(spec && task.owner === binding.slots[spec.owner_slot] && task.reviewer === binding.slots.reviewer
    && (slot === 'reviewer' ? actor.address === task.reviewer : actor.address === task.owner), 'file_role');
  const run = task.runs.find(run => run.run_id === gate.run_id);
  demand(run.purpose === (slot === 'reviewer' ? 'review' : 'work') && run.contract_digest === task.contract.digest
    && run.contract_version === task.contract.version && contractHash(run.contract_snapshot) === task.contract.digest, 'file_policy_stale');
  if (state.policy === cc03) {
    cc03Task(project, task);
    if (write && slot === 'a') {
      demand(input.file_key === outputKey(spec), 'file_write_denied');
      verifyIndex(store, project, task);
    }
  } else demand(task.goal === spec.create_fields.goal && JSON.stringify(task.acceptance) === JSON.stringify(spec.create_fields.acceptance)
    && JSON.stringify(task.resources) === JSON.stringify(spec.create_fields.resources)
    && ['read_scope', 'write_scope'].every(key => JSON.stringify(task.contract.body?.[key]) === JSON.stringify(spec.create_fields.contract[key])),
    'file_policy_stale');
  return { ...state, slot, task, run, spec };
}
export function cc03Task(project, task) {
  if (!project.file_access || boundPolicy(project) !== cc03) return null;
  const spec = cc03.tasks.find(row => row.task_id === task.task_id);
  if (!spec) return null;
  const fields = spec.create_fields, { slots, root, parent } = project.file_access;
  demand(root === resolve(project.repo) && sameIdentity(parent, project.parent)
    && task.project_id === project.project_id && task.owner === slots[spec.owner_slot] && task.reviewer === slots.reviewer
    && task.notify_parent_result === true && task.goal === fields.goal && isDeepStrictEqual(task.acceptance, fields.acceptance)
    && isDeepStrictEqual(task.resources, fields.resources) && completeContract(task.contract)
    && Object.entries(fields.contract).every(([key, value]) => isDeepStrictEqual(task.contract.body[key], value)), 'file_policy_stale');
  return spec;
}
function outputKey(spec) { return `output.${spec.task_id}.${spec.artifact.output_key}.v1`; }
function slotId(project, spec) { return `${project.project_id}:${spec.task_id}:${spec.artifact.output_key}:${spec.artifact.version}`; }
// 满足依赖和 A 使用同一索引时，核同一生产、评审和签收记录。
export function verifyIndex(store, project, task, beforeSatisfy = false) {
  const entry = acceptedIndex(store, project, task, beforeSatisfy);
  const binding = project.file_access;
  withDomain(store, binding, () => readObject(binding.root, entry, binding));
}
function acceptedIndex(store, project, task, beforeSatisfy) {
  const dep = task.dependencies.find(d => d.id === 'B-reviewed-index');
  const binding = project.file_access, source = store.get('task', 'B');
  demand(dep?.provider === binding.slots.b && dep.result?.task_id === 'B' && source?.project_id === project.project_id
    && dep.control_epoch === project.control_epoch && dep.wait_owner === task.owner, 'file_input_unaccepted');
  const spec = cc03Task(project, source), artifact = source.artifacts.at(-1), review = source.reviews.at(-1);
  const run = source.runs.find(r => r.run_id === dep.result.run_id);
  const request = dep.delivery_id && store.get('delivery', dep.delivery_id);
  demand(request?.action === 'dependency' && request.project_id === project.project_id && request.task_id === task.task_id
    && request.recipient.address === dep.provider && sameIdentity(request.recipient, run?.member)
    && run.purpose === 'work' && run.state === 'completed' && run.control_epoch === project.control_epoch
    && artifact?.run_id === run.run_id && artifact.version === dep.version && artifact.version === spec.artifact.version
    && artifact.producer_task_id === source.task_id && artifact.contract_digest === run.contract_digest
    && artifact.contract_version === run.contract_version && run.contract_version === source.contract.version
    && run.contract_digest === source.contract.digest && contractHash(run.contract_snapshot) === run.contract_digest
    && review?.reviewer?.address === source.reviewer && review.event_id && store.all('delivery').some(d =>
      store.resultNoticeCurrent(d, source, project) && d.state === 'fulfilled' && d.attempt === 1 && d.host_evidence
      && sameIdentity(d.consumption?.actor, project.parent) && d.consumption.review_event_id === review.event_id
      && d.consumption.version === artifact.version && d.consumption.event_id), 'file_input_unaccepted');
  if (!beforeSatisfy) {
    const recovery = dep.resolution_delivery_id && store.get('delivery', dep.resolution_delivery_id);
    const current = task.runs.find(r => r.run_id === task.current_run_id);
    demand(dep.state === 'satisfied' && dep.evidence === artifact.artifact && dep.result_revision === artifact.revision
      && request.state === 'fulfilled' && request.fulfillment?.evidence === dep.evidence
      && recovery?.action === 'dependency_resolved' && recovery.state === 'claimed' && recovery.run_id === current?.run_id
      && current.purpose === 'work' && current.delivery_id === recovery.delivery_id && current.input_approval_ref
      && current.input_approval_ref === recovery.input_approval_ref, 'file_input_unaccepted');
  }
  const row = confirmedCreation(store, project, source, artifact, spec);
  return { key: outputKey(spec), path: row.path, version: row.version, projection: 'text', bytes: row.bytes,
    sha256: row.sha256, object: row.object, run_id: run.run_id, contract_digest: run.contract_digest,
    contract_version: run.contract_version, review_event_id: review.event_id };
}
function outputEntry(store, state, spec) {
  const { project, binding, actor, slot, task } = state;
  const own = spec.task_id === task.task_id && actor.address === task.owner && slot !== 'reviewer';
  demand(own || slot === 'reviewer' || slot === 'a' && spec.task_id === 'B', 'file_read_denied');
  const source = store.get('task', spec.task_id), artifact = source?.artifacts.find(a => a.output_key === spec.artifact.output_key && a.version === spec.artifact.version);
  if (!own || artifact) {
    demand(artifact?.sha256 && artifact.contract_digest && source.owner === binding.slots[spec.owner_slot]
      && source.reviewer === binding.slots.reviewer, 'file_unconfirmed');
    if (slot === 'a' && spec.task_id === 'B') {
      if (state.policy === cc03) return acceptedIndex(store, project, task);
      const review = source.reviews.find(r => r.result === 'pass' && r.version === artifact.version);
      demand(review && store.all('delivery').some(d => d.project_id === project.project_id && d.task_id === 'B'
        && d.action === 'parent_result' && d.state === 'fulfilled' && d.event_id === review.event_id && d.version === artifact.version
        && sameIdentity(d.consumption?.actor, project.parent))
        && task.dependencies.some(d => d.id === 'B-reviewed-index' && d.provider === project.parent.address
          && d.state === 'satisfied' && d.version === artifact.version), 'file_input_unaccepted');
    }
  }
  const slotRow = store.get('file-slot', slotId(project, spec));
  const creation = state.policy === cc03 && artifact ? confirmedCreation(store, project, source, artifact, spec)
    : slotRow && store.get('file-creation', slotRow.creation_ref);
  demand(creation?.state === 'confirmed' && creation.policy_sha256 === binding.policy_sha256 && creation.run_id === (artifact?.run_id ?? state.run.run_id)
    && sameIdentity(creation.actor, project.members.find(m => m.address === source?.owner))
    && (!artifact || artifact.sha256 === creation.sha256 && artifact.contract_digest === creation.contract_digest), 'file_unconfirmed');
  return { key: outputKey(spec), path: spec.artifact.path, version: spec.artifact.version,
    bytes: creation.bytes, sha256: creation.sha256, object: creation.object, projection: 'text' };
}
export function fileRead(store, input) {
  demand(input && Object.keys(input).every(key => ['project_id', 'actor', 'operation_id', 'control_epoch', 'native_session_id', 'native_pid', 'file_key'].includes(key))
    && typeof input.file_key === 'string', 'file_request');
  return transaction(store, () => {
    const state = authorize(store, input), { binding } = state;
    return withDomain(store, binding, () => {
    let entry = binding.inputs.find(row => row.key === input.file_key);
    if (!entry) {
      const spec = state.policy.tasks.find(spec => outputKey(spec) === input.file_key);
      demand(spec, 'file_key_denied');
      entry = outputEntry(store, state, spec);
    }
    const actual = readObject(binding.root, entry, binding);
    const metadata = { projection: entry.projection, file_key: entry.key, version: entry.version ?? binding.frozen_input_candidate,
      bytes: actual.bytes.length, sha256: hash(actual.bytes), staging_ref: binding.staging_ref };
    if (entry.projection === 'manifest_metadata') return { ...metadata,
      candidate_id: binding.frozen_input_candidate, relative_path: entry.path.slice('inputs/candidate/'.length) };
    if (entry.review_event_id) Object.assign(metadata, { run_id: entry.run_id, contract_version: entry.contract_version,
      contract_digest: entry.contract_digest, review_event_id: entry.review_event_id });
    return { ...metadata, text: text(actual.bytes) };
    });
  });
}

function publicCreation(row) {
  const { creation_ref, project_id, task_id, output_key, version, state, run_id, control_epoch, expected_bytes,
    expected_sha256, bytes, sha256, object, reason, stage } = row;
  return { creation_ref, project_id, task_id, output_key, version, state, run_id, control_epoch, expected_bytes,
    expected_sha256, ...(bytes !== undefined ? { bytes, sha256, object } : {}), ...(reason ? { reason, stage } : {}) };
}
export function readFileCreation(store, input) {
  const { project, actor } = projectBinding(store, input);
  let row;
  if (input.creation_ref) row = store.get('file-creation', input.creation_ref);
  else {
    const slot = store.get('file-slot', `${project.project_id}:${input.task_id}:${input.file_output_key}:${input.version}`);
    row = slot && store.get('file-creation', slot.creation_ref);
  }
  demand(row?.project_id === project.project_id && (sameIdentity(row.actor, actor) || sameIdentity(project.parent, actor)), 'file_read_denied');
  return publicCreation(row);
}
export function fileWrite(store, input) {
  demand(input && Object.keys(input).every(key => ['project_id', 'actor', 'operation_id', 'control_epoch', 'native_session_id', 'native_pid', 'file_key', 'content'].includes(key))
    && typeof input.file_key === 'string' && typeof input.content === 'string'
    && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(input.content), 'file_request');
  const bytes = Buffer.from(input.content, 'utf8'); text(bytes);
  const current = projectBinding(store, input);
  const fingerprint = hash(Buffer.from(JSON.stringify([input.file_key, hash(bytes), current.actor, current.binding.policy_sha256])));
  const creation_ref = `creation:${hash(Buffer.from(JSON.stringify([input.project_id, input.operation_id])))}`;
  const prepared = transaction(store, () => {
    const prior = store.get('file-creation', creation_ref);
    if (prior) { demand(prior.fingerprint === fingerprint, 'operation_conflict'); return { prior }; }
    const state = authorize(store, input, true);
    return withDomain(store, state.binding, () => {
      demand(input.file_key === outputKey(state.spec), 'file_write_denied');
      const slot = slotId(state.project, state.spec);
      demand(!store.get('file-slot', slot), 'file_slot');
      const row = { creation_ref, project_id: input.project_id, task_id: state.task.task_id,
        output_key: state.spec.artifact.output_key, version: state.spec.artifact.version, file_key: input.file_key,
        path: state.spec.artifact.path, state: 'uncertain', stage: 'intent_committed', fingerprint,
        actor: state.actor, run_id: state.run.run_id, control_epoch: state.project.control_epoch,
        contract_digest: state.run.contract_digest, policy_sha256: state.binding.policy_sha256,
        expected_bytes: bytes.length, expected_sha256: hash(bytes), operation_id: input.operation_id };
      store.put('file-creation', creation_ref, row); store.put('file-slot', slot, { creation_ref });
      return { row, slot };
    });
  });
  if (prepared.prior) return publicCreation(prepared.prior);
  const { row, slot } = prepared;
  // 测试故障点只来自受保护程序provider，不从请求、环境或CLI开启。
  store.fileProvider?.checkpoint?.('after_intent', publicCreation(row));
  let touched = false, fd;
  try {
    const confirmed = transaction(store, () => {
      const state = authorize(store, input, true);
      demand(state.run.run_id === row.run_id && state.project.control_epoch === row.control_epoch
        && store.get('file-slot', slot)?.creation_ref === creation_ref
        && store.get('file-creation', creation_ref)?.fingerprint === fingerprint, 'file_policy_stale');
      return withDomain(store, state.binding, () => {
        checkDirectories(state.binding);
        const path = pathIn(state.binding.root, row.path);
        let existing;
        try { existing = lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        demand(!existing, 'file_fixed');
        store.fileProvider?.checkpoint?.('before_open', publicCreation(row));
        touched = true;
        fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        const opened = fstatSync(fd); regular(opened);
        let offset = 0;
        while (offset < bytes.length) {
          const n = writeSync(fd, bytes, offset, Math.min(65536, bytes.length - offset));
          demand(n > 0, 'file_short_write', 'post_open'); offset += n;
          if (offset < bytes.length) store.fileProvider?.checkpoint?.('after_partial_write', { ...publicCreation(row), written_bytes: offset });
        }
        fsyncSync(fd);
        const final = fstatSync(fd); regular(final);
        demand(sameObject(opened, final) && final.size === bytes.length, 'file_object_changed', 'post_open');
        closeSync(fd); fd = undefined;
        const actual = readObject(state.binding.root, { path: row.path, bytes: bytes.length,
          sha256: row.expected_sha256, object: identity(final) }, state.binding);
        const parentFd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { fsyncSync(parentFd); } finally { closeSync(parentFd); }
        store.fileProvider?.checkpoint?.('before_confirm', publicCreation(row));
        const result = { ...row, state: 'confirmed', stage: 'confirmed', bytes: bytes.length,
          sha256: hash(actual.bytes), object: actual.object };
        store.put('file-creation', creation_ref, result);
        return publicCreation(result);
      });
    });
    store.fileProvider?.checkpoint?.('after_confirm', confirmed);
    return confirmed;
  } catch (error) {
    if (store.get('file-creation', creation_ref)?.state === 'confirmed') throw error;
    const failed = transaction(store, () => {
      const failed = { ...row, state: touched ? 'uncertain' : 'pre_io_refused',
        stage: touched ? 'post_open' : 'pre_io', reason: error.code ?? error.message };
      store.put('file-creation', creation_ref, failed);
      if (!touched) store.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run('file-slot', slot);
      return failed;
    });
    return publicCreation(failed);
  } finally { if (fd !== undefined) closeSync(fd); }
}
function confirmedCreation(store, project, task, artifact, spec) {
  demand(spec && artifact.version === spec.artifact.version && artifact.output_key === spec.artifact.output_key
    && resolve(project.repo, artifact.artifact) === pathIn(project.file_access.root, spec.artifact.path), 'file_unconfirmed');
  const slot = store.get('file-slot', slotId(project, spec)), row = slot && store.get('file-creation', slot.creation_ref);
  demand(row?.state === 'confirmed' && row.run_id === artifact.run_id && row.contract_digest === task.contract.digest
    && row.policy_sha256 === project.file_access.policy_sha256 && sameIdentity(row.actor, project.members.find(m => m.address === task.owner)), 'file_unconfirmed');
  if (project.file_access.version === cc03.version) {
    demand(row.project_id === project.project_id && row.task_id === task.task_id && row.creation_ref === slot.creation_ref
      && row.output_key === artifact.output_key && row.version === artifact.version && row.path === spec.artifact.path
      && row.sha256 === row.expected_sha256 && row.bytes === row.expected_bytes, 'file_unconfirmed');
    // 首次 deliver 时尚未生成持久引用，后续读取和评审必须匹配已提交的原件。
    if (task.artifacts.includes(artifact)) demand(artifact.creation_ref === row.creation_ref && artifact.sha256 === row.sha256
      && artifact.reference?.sha256 === row.sha256 && artifact.reference.path === resolve(task.contract.body.resource_root, row.path), 'file_unconfirmed');
  }
  return row;
}
export function confirmedFileArtifact(store, project, task, artifact) {
  if (!project.file_access) return null;
  const policy = boundPolicy(project), spec = policy.tasks.find(row => row.task_id === task.task_id);
  if (policy === cc03) {
    cc03Task(project, task);
    if (task.task_id === 'A' && task.state === 'active') verifyIndex(store, project, task);
  }
  const row = confirmedCreation(store, project, task, artifact, spec);
  return withDomain(store, project.file_access, () => {
    readObject(project.file_access.root, row, project.file_access);
    return row.creation_ref;
  });
}
