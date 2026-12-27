import { resolve } from 'node:path';
import { completeContract, readableReference, verifiedBytes } from './contracts.mjs';
import { sameIdentity } from './store.mjs';

// 材料引用必须仍指向记录时的文件。先核收件任务读域，再由原合同核生产者读域。
function compare(project, task, reference, contract = task.contract) {
  if (contract.body.resource_root !== project.repo || !readableReference(project, task, reference)) return 'unverified';
  try {
    return verifiedBytes(reference.path, contract).sha256 === reference.sha256 ? 'verified' : 'changed';
  } catch (error) {
    if (error.syscall || ['artifact_scope', 'artifact_unverified', 'ERR_ACCESS_DENIED'].includes(error.code)) return 'unverified';
    throw error;
  }
}

function artifactStatus(project, task, source, artifact) {
  const run = source.runs.find(r => r.run_id === artifact?.run_id);
  const contract = run?.contract_snapshot && { ...run.contract_snapshot, digest: run.contract_digest };
  if (run?.purpose !== 'work' || run.state !== 'completed' || !completeContract(contract)
    || run.task_id !== source.task_id || run.contract_version !== contract.version || contract.task_id !== source.task_id
    || typeof artifact.artifact !== 'string' || artifact.producer_task_id !== source.task_id
    || artifact.contract_digest !== contract.digest || artifact.contract_version !== contract.version
    || artifact.sha256 !== artifact.reference?.sha256 || !artifact.reference?.path
    || resolve(contract.body.resource_root, artifact.artifact) !== artifact.reference.path) return 'unverified';
  return compare(project, task, artifact.reference, contract);
}

function dependencyStatus(store, project, task, dep) {
  const request = store.get('delivery', dep.delivery_id);
  const provider = project.members.find(m => m.address === dep.provider);
  if (dep.state !== 'satisfied' || typeof dep.evidence !== 'string' || request?.action !== 'dependency' || request.state !== 'fulfilled'
    || request.delivery_id !== dep.delivery_id || request.control_epoch !== project.control_epoch
    || request.contract_digest !== task.contract.digest || request.contract_version !== task.contract.version
    || request.project_id !== project.project_id || request.task_id !== task.task_id
    || !sameIdentity(request.recipient, provider) || request.fulfillment?.evidence !== dep.evidence) return 'unverified';
  if (!dep.result) {
    if (!dep.material || resolve(project.repo, dep.evidence) !== dep.material.path) return 'unverified';
    return compare(project, task, dep.material);
  }
  const source = store.get('task', dep.result.task_id);
  if (source?.project_id !== project.project_id || source.task_id !== dep.result.task_id
    || !sameIdentity(source.runs.find(r => r.run_id === dep.result.run_id)?.member, provider)) return 'unverified';
  const matches = source.artifacts.filter(a => a.run_id === dep.result.run_id && a.version === dep.version);
  const [artifact] = matches;
  if (matches.length !== 1 || artifact.revision !== dep.result_revision || artifact.artifact !== dep.evidence
    || dep.material && (dep.material.path !== artifact.reference?.path || dep.material.sha256 !== artifact.sha256)) return 'unverified';
  return artifactStatus(project, task, source, artifact);
}

export function inboxMaterial(store, project, task, delivery) {
  if (delivery.action !== 'dependency_resolved') {
    const artifact = task.artifacts.at(-1);
    if (!artifact || artifact.version !== delivery.version || artifact.contract_digest !== delivery.contract_digest
      || (delivery.action === 'review' ? artifact.revision !== delivery.revision : task.reviews.at(-1)?.version !== delivery.version))
      return { material: 'unverified' };
    return { material: artifactStatus(project, task, task, artifact) };
  }
  const dependencies = task.dependencies.map(dep => ({
    id: dep.id, version: dep.version, material: dependencyStatus(store, project, task, dep),
  }));
  const statuses = dependencies.map(d => d.material);
  const material = statuses.includes('changed') ? 'changed'
    : statuses.length && statuses.every(status => status === 'verified') ? 'verified' : 'unverified';
  return { material, dependencies };
}
