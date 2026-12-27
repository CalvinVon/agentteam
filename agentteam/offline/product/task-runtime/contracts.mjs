import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, relative } from 'node:path';

const text = value => typeof value === 'string' && value.trim().length > 0;
function check(ok, code) {
  if (!ok) throw Object.assign(new Error(`${code}: contract or artifact proof differs`), { code });
}
const rawHash = value => createHash('sha256').update(value).digest('hex');

// RFC 8785：JSON 数字沿用 ECMAScript 编码，属性名按 UTF-16 码元排序。
export function canonicalJSON(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') { check(Number.isFinite(value), 'contract_json'); return JSON.stringify(value); }
  if (typeof value === 'string') {
    check(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value), 'contract_json');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
  check(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype, 'contract_json');
  return `{${Object.keys(value).sort().map(key => `${canonicalJSON(key)}:${canonicalJSON(value[key])}`).join(',')}}`;
}
export const contractHash = value => rawHash(Buffer.from(canonicalJSON(value), 'utf8'));
export function contractEnvelope(contract) {
  if (contract?.schema_version !== 1 || !contract.body) return null;
  return { schema_version: 1, task_id: contract.task_id, version: contract.version, body: contract.body };
}
export function completeContract(contract) {
  const envelope = contractEnvelope(contract);
  return envelope && contractHash(envelope) === contract.digest;
}
function normalizedScope(paths) {
  check(Array.isArray(paths), 'contract_scope');
  return paths.map(path => {
    check(text(path) && !isAbsolute(path) && !path.includes('\\') && !path.split('/').includes('..'), 'contract_scope');
    return path.split('/').filter(part => part && part !== '.').join('/') || '.';
  });
}
export function makeContract(task, project, declaration = {}, previous = null) {
  const keys = ['inputs', 'outputs', 'capabilities', 'read_scope', 'write_scope'];
  check(declaration && typeof declaration === 'object' && !Array.isArray(declaration)
    && Object.keys(declaration).every(key => keys.includes(key)), 'contract_body');
  const prior = completeContract(previous) ? previous.body : {};
  const inputs = declaration.inputs ?? prior.inputs ?? [];
  const outputs = declaration.outputs ?? prior.outputs ?? [];
  const capabilities = declaration.capabilities ?? prior.capabilities ?? [];
  check(Array.isArray(inputs) && inputs.every(i => i && text(i.from) && text(i.input) && text(i.output_key)
    && ['delivered', 'accepted'].includes(i.required_stage)), 'contract_inputs');
  check(Array.isArray(outputs) && outputs.every(o => o && text(o.key) && Array.isArray(o.requirements) && o.requirements.every(text))
    && new Set(outputs.map(o => o.key)).size === outputs.length, 'contract_outputs');
  check(Array.isArray(capabilities) && capabilities.every(c => c && text(c.name) && text(c.version)), 'contract_capabilities');
  const defaultScope = task.resources?.length ? task.resources : ['.'];
  const body = { goal: task.goal, source: task.source, inputs, outputs, acceptance: task.acceptance, capabilities,
    resource_root: realpathSync(project.repo), resources: normalizedScope(task.resources ?? []),
    read_scope: normalizedScope(declaration.read_scope ?? prior.read_scope ?? defaultScope),
    write_scope: normalizedScope(declaration.write_scope ?? prior.write_scope ?? defaultScope) };
  const changed = !completeContract(previous) || canonicalJSON(body) !== canonicalJSON(previous.body);
  const envelope = { schema_version: 1, task_id: task.task_id, version: previous ? previous.version + (changed ? 1 : 0) : 1, body };
  return { ...envelope, digest: contractHash(envelope) };
}

// 跨任务材料先按接收合同核对已记录的绝对路径，域外路径不触碰文件系统。
export function readableReference(project, task, reference) {
  const root = task.contract.body.resource_root, path = reference?.path;
  if (task.contract.task_id !== task.task_id || root !== project.repo || typeof path !== 'string'
    || !isAbsolute(path) || resolve(path) !== path || !/^[a-f0-9]{64}$/.test(reference.sha256)) return false;
  const rel = relative(root, path);
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel) || !task.contract.body.read_scope.some(scope =>
    scope === '.' || rel === scope || rel.startsWith(scope + '/'))) return false;
  try { return realpathSync(path) === path && statSync(path).nlink === 1; }
  catch (error) {
    if (error.syscall || error.code === 'ERR_ACCESS_DENIED') return false;
    throw error;
  }
}

export function verifiedBytes(reference, contract) {
  check(completeContract(contract) && text(reference) && !/^[a-z][a-z0-9+.-]*:/i.test(reference), 'artifact_unverified');
  const root = contract.body.resource_root;
  let path, bytes;
  try {
    path = realpathSync(resolve(root, reference));
    const rel = relative(root, path);
    check(rel && !rel.startsWith('../') && !isAbsolute(rel) && contract.body.read_scope.some(scope =>
      scope === '.' || rel === scope || rel.startsWith(`${scope}/`)), 'artifact_scope');
    check(statSync(path).isFile(), 'artifact_unverified');
    bytes = readFileSync(path);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) check(false, 'artifact_unverified');
    throw error;
  }
  return { path, sha256: rawHash(bytes) };
}
export function artifactReference(artifact) {
  return { producer_task_id: artifact.producer_task_id, run_id: artifact.run_id,
    contract_version: artifact.contract_version, contract_digest: artifact.contract_digest,
    output_key: artifact.output_key, version: artifact.version, reference: artifact.reference, sha256: artifact.sha256 };
}
export function verifyArtifact(task, artifact) {
  const run = task?.runs.find(r => r.run_id === artifact?.run_id);
  check(artifact?.producer_task_id === task?.task_id && completeContract(run?.contract_snapshot && { ...run.contract_snapshot, digest: run.contract_digest })
    && artifact.contract_digest === run.contract_digest && artifact.contract_version === run.contract_version, 'artifact_binding');
  const bytes = verifiedBytes(artifact.reference?.path, { ...run.contract_snapshot, digest: run.contract_digest });
  check(bytes.sha256 === artifact.sha256 && artifact.reference.sha256 === artifact.sha256, 'artifact_changed');
  return artifactReference(artifact);
}
