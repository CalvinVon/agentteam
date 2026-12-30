import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { TaskStore } from '../store.mjs';
import { Store } from '../../observatory/store.mjs';
import { Collector } from '../../observatory/collector.mjs';

// 合成角色只验证协议，不代表真实成员、宿主资格或本候选的独立 QA 验收。
// 不运行 runner、Core、模型或服务。每个命令由独立 CLI 进程执行。
test('四计划合成纵切：A 等待时 B 分配、实际产物失败修复、问题归档与独立身份验收驱动 accepted 下游', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-synthetic-four-plan-')));
  const path = join(dir, 'tasks.sqlite'), source = 'synthetic:four-plan-loop';
  const members = ['pm', 'developer', 'tester'].map((role, n) => ({ role, address: `synthetic-${n}`,
    created_ms: n + 1, machine: 'local', core_id: 'synthetic-core', harness: 'omp', session_id: `synthetic-session-${n}` }));
  const [pm, dev, qa] = members;
  const store = new TaskStore(path), view = new Store(join(dir, 'observer.sqlite'));
  const collector = new Collector(view, { sources: [{ id: 'synthetic-task-source', format: 'task-runtime',
    path, project: 'synthetic-project', team: 'synthetic-team' }] });
  t.after(() => { collector.close(); view.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const trace = [];
  let sequence = 0;
  const cli = (command, fields = {}, actor = pm, expectedError) => {
    const request = { project_id: 'synthetic-project', operation_id: `synthetic-operation-${sequence++}`,
      control_epoch: 0, actor, ...fields };
    const processResult = spawnSync(process.execPath, [new URL('../cli.mjs', import.meta.url).pathname, command, '--db', path],
      { input: JSON.stringify(request), encoding: 'utf8', timeout: 5000 });
    assert.equal(processResult.status, expectedError ? 1 : 0, processResult.stderr);
    if (expectedError) {
      assert.equal(JSON.parse(processResult.stderr).error, expectedError);
      assert.equal(processResult.stdout, '');
      return;
    }
    const result = JSON.parse(processResult.stdout);
    trace.push({ command, operation_id: request.operation_id, actor: actor.address,
      state: result.state, revision: result.revision });
    return result;
  };
  const create = (task_id, owner) => cli('create', { task_id, expected_revision: 0, goal: `SYNTHETIC_PRIVATE_GOAL_${task_id}`,
    acceptance: ['synthetic-R1'], source, owner: owner.address, responsible: pm.address,
    reviewer: qa.address, resources: [`synthetic/${task_id}`], next_action: `synthetic:work:${task_id}` });
  cli('init', { parent: pm, members, repo: dir, team_id: 'synthetic-team', mode: 'offline', source });
  let a = create('A', dev), b = create('B', pm);
  create('C', pm);
  cli('graph-set', { expected_revision: 1, source, nodes: ['A', 'B', 'C'],
    edges: [{ from: 'B', to: 'C', input: 'verified-output', required_stage: 'accepted' }] });
  b = cli('assign', { task_id: 'B', expected_revision: b.revision, executor: dev.address, responsible: pm.address, source });
  assert.equal(b.assignment_history.length, 1);
  a = cli('claim', { task_id: 'A', expected_revision: a.revision }, dev);
  a = cli('wait', { task_id: 'A', expected_revision: a.revision, dependency_id: 'synthetic-external', provider: pm.address,
    condition: 'synthetic:external-material', version: 'synthetic-v1', request: 'synthetic:obtain-external-material', source }, dev);
  const preservedA = structuredClone(a), visibleA = cli('show', { task_id: 'A' }, dev);
  b = cli('claim', { task_id: 'B', expected_revision: b.revision }, dev);
  collector.scan();
  let snapshot = view.snapshot();
  assert.equal(snapshot.executionSummary.executing, 1);
  assert.equal(snapshot.tasks.find(task => task.task_id === 'A').execution, 'waiting');
  assert.equal(snapshot.tasks.find(task => task.task_id === 'B').executor, dev.address);
  assert.equal(snapshot.tasks.find(task => task.task_id === 'B').responsible, pm.address);
  assert.equal(JSON.stringify(snapshot).includes('SYNTHETIC_PRIVATE_GOAL_'), false);
  let context = cli('context', { task_id: 'B' }, dev);
  assert.equal(JSON.stringify(context).includes('SYNTHETIC_PRIVATE_GOAL_A'), false);
  mkdirSync(join(dir, 'synthetic/B'), { recursive: true });
  const firstArtifact = join(dir, 'synthetic/B/artifact-v1.json'), artifact = join(dir, 'synthetic/B/artifact-v2.json');
  const inspectArtifact = file => JSON.parse(readFileSync(file, 'utf8')).answer === 42;
  writeFileSync(firstArtifact, JSON.stringify({ answer: 41 }));
  b = cli('deliver', { task_id: 'B', expected_revision: b.revision, run_id: b.current_run_id,
    version: 'synthetic-v1', artifact: firstArtifact, check: 'synthetic:selfcheck-with-missing-assertion', remaining: [] }, dev);
  assert.equal(store.all('delivery').filter(row => row.action === 'graph_input').length, 0);
  cli('review', { task_id: 'B', expected_revision: b.revision, version: 'synthetic-v1', result: 'pass' }, dev, 'role');
  b = cli('claim', { task_id: 'B', expected_revision: b.revision }, qa);
  assert.equal(inspectArtifact(firstArtifact), false);
  let issue = cli('issue-create', { issue_id: 'synthetic-b-defect', entry_id: 'synthetic-report', expected_revision: 0,
    type: 'defect', title: 'synthetic:wrong-answer', body: 'SYNTHETIC_PRIVATE_DEFECT: expected 42, observed 41',
    source_identity: 'synthetic:qa-author', source_event_ref: 'synthetic:v1-check', source_problem_key: 'answer',
    source, task_ids: ['B'], owner: dev.address }, qa);
  b = cli('review', { task_id: 'B', expected_revision: b.revision, run_id: b.current_run_id,
    version: 'synthetic-v1', result: 'fail', covered: [], evidence: 'synthetic:observed-answer-41', next_action: 'synthetic:fix-answer' }, qa);
  assert.equal(store.all('delivery').filter(row => row.action === 'graph_input').length, 0);
  const repairDelivery = store.all('delivery').find(row => row.task_id === 'B' && row.action === 'repair');
  b = cli('claim', { task_id: 'B', expected_revision: b.revision, delivery_id: repairDelivery.delivery_id }, dev);
  context = cli('context', { task_id: 'B' }, dev);
  assert.match(JSON.stringify(context), /synthetic-b-defect/);
  assert.equal(JSON.stringify(context).includes('SYNTHETIC_PRIVATE_GOAL_A'), false);
  writeFileSync(artifact, JSON.stringify({ answer: 42 }));
  const digest = createHash('sha256').update(readFileSync(artifact)).digest('hex');
  issue = cli('issue-update', { issue_id: issue.issue_id, entry_id: 'synthetic-fix', expected_revision: issue.revision,
    entry_type: 'attempt', source, body: 'synthetic:changed answer to 42; independent verification pending',
    summary: { background: 'synthetic:v1 returned 41', cause: 'synthetic:incorrect answer constant',
      design: 'synthetic:return 42', result: 'synthetic:v2 awaits QA' }, cause_status: 'confirmed', design_status: 'adopted',
    evidence: [`synthetic:sha256:${digest}`] }, dev);
  const taskBeforeMetadata = b.revision;
  assert.equal(store.get('task', 'B').revision, taskBeforeMetadata);
  b = cli('deliver', { task_id: 'B', expected_revision: b.revision, run_id: b.current_run_id,
    version: 'synthetic-v2', artifact, digest, check: 'synthetic:answer-contract', remaining: [] }, dev);
  b = cli('claim', { task_id: 'B', expected_revision: b.revision }, qa);
  assert.equal(inspectArtifact(artifact), true);
  assert.equal(inspectArtifact(firstArtifact), false);
  const reviewRunId = b.current_run_id;
  b = cli('review', { task_id: 'B', expected_revision: b.revision, run_id: reviewRunId,
    version: 'synthetic-v2', result: 'pass', covered: ['synthetic-R1'], evidence: `synthetic:sha256:${digest}` }, qa);
  issue = cli('issue-update', { issue_id: issue.issue_id, entry_id: 'synthetic-resolution', expected_revision: issue.revision,
    entry_type: 'resolution', action: 'resolve', result: 'fixed', source, body: 'synthetic:QA reread file and verified answer 42',
    verifications: [{ task_id: 'B', version: 'synthetic-v2', review_run_id: reviewRunId }],
    summary: { result: 'synthetic:v2 independently verified by synthetic QA identity' } }, qa);
  assert.equal(issue.state, 'closed');
  const inputs = store.all('delivery').filter(row => row.action === 'graph_input');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].graph_input.inputs[0].version, 'synthetic-v2');
  assert.equal(inputs[0].graph_input.inputs[0].stage, 'accepted');
  let c = cli('show', { task_id: 'C' });
  c = cli('claim', { task_id: 'C', expected_revision: c.revision, delivery_id: inputs[0].delivery_id });
  assert.equal(c.runs.at(-1).member.address, pm.address);
  assert.equal(store.get('delivery', inputs[0].delivery_id).run_id, c.current_run_id);
  assert.deepEqual(cli('show', { task_id: 'A' }, dev), visibleA);
  assert.deepEqual(store.get('task', 'A'), preservedA);
  const reopened = cli('show', { task_id: 'B' });
  assert.equal(reopened.state, 'done');
  assert.deepEqual(reopened.reviews.map(row => [row.version, row.result]), [['synthetic-v1', 'fail'], ['synthetic-v2', 'pass']]);
  assert.deepEqual(reopened.runs.filter(row => row.purpose === 'review').map(row => row.member), [qa, qa]);
  collector.scan(); snapshot = view.snapshot();
  assert.equal(snapshot.tasks.find(task => task.task_id === 'B').state, 'done');
  assert.equal(snapshot.tasks.find(task => task.task_id === 'A').execution, 'waiting');
  assert.equal(snapshot.executionSummary.executing, 1);
  assert.equal(JSON.stringify(snapshot).includes('SYNTHETIC_PRIVATE_'), false);
  const sequenceBefore = view.sequence(); collector.scan();
  assert.equal(view.sequence(), sequenceBefore);
  assert.equal(store.get('project', 'synthetic-project').enabled, false);
  t.diagnostic(JSON.stringify({ synthetic: true, real_boundaries: ['CLI subprocess', 'SQLite transactions',
    'artifact file verification', 'Observer read-only collection'], substituted: ['all actor and host identities are synthetic; offline mode'],
    task_states: { A: preservedA.state, B: reopened.state, C: c.state }, artifact_sha256: digest,
    reviews: reopened.reviews.map(row => ({ version: row.version, result: row.result })),
    accepted_delivery_id: inputs[0].delivery_id, commands: trace }));
});
