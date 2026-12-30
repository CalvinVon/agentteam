import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../store.mjs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { reconcileRpcTool } from '../rpc-tool-reconciliation.mjs';
import * as reconciliation from '../rpc-tool-reconciliation.mjs';
import { ManagedRpcHost } from '../managed-rpc.mjs';
import { RpcReceiptHost } from '../rpc-receipts.mjs';
import { dispatch } from '../runner.mjs';
import { handleManagedRequest } from '../rpc-relay.mjs';
import { checkExecution } from '../hosts.mjs';

function setup(t, outcome = 'exit', tool = 'read', { version = 'omp-host:synthetic-v1', hostVersion = 'synthetic-v1', capabilityName = tool, toolCount = 1, unknownOperation = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-dependency-managed-'))), path = join(dir, 'tasks.sqlite');
  let s = new TaskStore(path), n = 0;
  const [pm, dev, qa, provider] = ['pm','developer','tester','developer'].map((role, i) => ({ role, address: `a${i}`,
    created_ms: i + 1, machine: 'local', core_id: 'synthetic-core', harness: 'omp', session_id: `synthetic-${i}` }));
  const call = (command, fields = {}, actor = dev) => s.execute(command, { project_id: 'p', operation_id: `op:${n++}`, actor,
    control_epoch: s.get('project', 'p')?.control_epoch ?? 0, ...fields });
  call('init', { repo: dir, mode: 'live', team_id: 'team', members: [pm, dev, qa, provider], parent: pm, source: 'synthetic:request' }, pm);
  const facts = Object.fromEntries(['excluded_tools',`tool:${tool}`,'natural_end','user_stop','background_stop','instruction_stream','before_tool','session_identity']
    .map(key => [key, { status: 'confirmed', evidence: 'synthetic:qualification' }]));
  call('capability', { expected_revision: 1, harness: 'omp', host_version: hostVersion, facts,
    verified_tools: [tool], adapter_hash: 'a'.repeat(64), source: 'synthetic:qualification' }, qa);
  call('enable', { expected_revision: s.get('project', 'p').revision, source: 'synthetic:enabled' }, pm);
  const file = join(dir, 'allowed.txt'); writeFileSync(file, 'private evidence');
  const child = new EventEmitter(); child.pid = 424242; child.stdin = new PassThrough(); child.stdout = new PassThrough();
  call('rpc-bind', { source: 'synthetic:exclusive-pipe', terminal: { address: dev.address, created_ms: dev.created_ms },
    relay_pid: process.pid, rpc_pid: child.pid, session_id: dev.session_id, session_file: join(dir, 'session.jsonl'),
    restricted_tools: [tool], managed_tool: true, [`${tool}_file`]: file, tool_gate_hash: 'a'.repeat(64) });
  let task = call('create', { task_id: 'task', expected_revision: 0, goal: 'Read the bound evidence', acceptance: ['read'],
    source: 'synthetic:goal', owner: dev.address, reviewer: qa.address, resources: ['allowed.txt'], next_action: 'read',
    contract: { capabilities: [{ name: capabilityName, version }], read_scope: ['allowed.txt'], write_scope: tool === 'write' ? ['allowed.txt'] : [] } });
  task = call('coverage', { task_id: 'task', expected_revision: task.revision, coverage: 'complete', source: 'synthetic:inputs' }, pm);
  task = call('claim', { task_id: 'task', expected_revision: task.revision });
  task = call('wait', { task_id: 'task', expected_revision: task.revision, dependency_id: 'evidence', provider: provider.address,
    version: 'v1', condition: 'evidence available', request: 'confirm evidence' });
  task = call('satisfy', { task_id: 'task', expected_revision: task.revision, dependency_id: 'evidence', version: 'v1',
    evidence: 'synthetic:availability-only', next_action: 'Read allowed evidence' }, provider);
  const delivery = s.all('delivery').find(d => d.action === 'dependency_resolved');
  // 先前 request 未派发；原公开 satisfy 已置 fulfilled，本测试只消费原恢复意图。
  const rpc = new RpcReceiptHost(s, child, 'p', dev, { managedTool: tool });
  const host = new ManagedRpcHost(s, new Map([[dev.address, rpc]]));
  let core = 0;
  host.command = async args => { core++; throw new Error(`forbidden real Core: ${args[0]}`); };
  // 唯一替身边界是宿主存活/idle观测与合成 stdin/stdout；产品领取、资格、回执均真实。
  host.inspect = async () => ({ valid: true, state: 'idle', transport: 'rpc', source: { synthetic: true } });
  const sent = [], terminalEvidence = [];
  child.stdin.on('data', bytes => {
    const frame = JSON.parse(bytes.toString()); sent.push(frame);
    if (frame.type === 'get_state') queueMicrotask(() => child.stdout.write(JSON.stringify({ type: 'response', id: frame.id,
      command: 'get_state', success: true, data: { sessionId: dev.session_id, sessionFile: join(dir, 'session.jsonl'),
        isSettled: true, queuedMessageCount: 0, dumpTools: [tool] } }) + '\n'));
    if (frame.type === 'prompt') queueMicrotask(() => {
      if (outcome === 'exit') { child.emit('exit', 1); return; }
      const receipt = s.get('rpc-receipt', frame.id), current = s.get('task', 'task');
      const observe = fields => call('rpc-observe', { task_id: 'task', receipt_id: receipt.receipt_id,
        session_id: dev.session_id, rpc_pid: child.pid, tool_gate_hash: 'a'.repeat(64), source: 'synthetic:pipe', ...fields });
      child.stdout.write(JSON.stringify({ type: 'response', id: frame.id, command: 'prompt', success: true }) + '\n');
      observe({ kind: 'prompt', text: frame.message });
      observe({ kind: 'tool_call', tool, tool_call_id: 'tool:1', path: file,
        admission: checkExecution(s, 'p', dev, tool) });
      assert.equal(readFileSync(file, 'utf8'), 'private evidence');
      if (tool === 'write') writeFileSync(file, outcome === 'lost_result_failure' ? 'partial write preserved' : 'scoped write completed');
      if (outcome === 'pending_tool') { child.emit('exit', 1); return; }
      if (['lost_result_success', 'lost_result_failure'].includes(outcome)) {
        if (toolCount === 2) {
          observe({ kind: 'tool_call', tool, tool_call_id: 'tool:2', path: file,
            admission: checkExecution(s, 'p', dev, tool) });
          if (tool === 'write') writeFileSync(file, 'scoped write completed');
          else readFileSync(file, 'utf8');
        }
        if (unknownOperation) call('operation', { task_id: 'task', expected_revision: s.get('task', 'task').revision,
          run_id: current.current_run_id, operation_ref: 'other-effect', outcome: 'unknown', evidence: 'synthetic:lost-other-effect' });
        // 替代工具运行时的终态来源：结果在退出前形成，任务库尚未接收；不事后追造。
        for (const admission of s.all('rpc-tool')) terminalEvidence.push(Buffer.from(JSON.stringify({ v: 1, admission,
          outcome: outcome === 'lost_result_failure' ? 'failed' : 'confirmed' })));
        child.emit('exit', 1); return;
      }
      observe({ kind: 'tool_result', tool, tool_call_id: 'tool:1', is_error: false });
      assert.equal(current.current_run_id, receipt.run_id);
      child.stdout.write(JSON.stringify({ type: 'prompt_result', id: frame.id, agentInvoked: true, status: 'completed', sessionSettled: true }) + '\n');
    });
  });
  const endpoint = { path: '/synthetic/relay.sock', token: 'synthetic-local-token' };
  const binding = s.get('rpc-binding', `p:${dev.address}`); binding.endpoint = endpoint; s.put('rpc-binding', `p:${dev.address}`, binding);
  // 仅替代 socket 请求运输；runner、relay handler、managed owner、Store、receipt 全走产品实现。
  const dispatcher = Object.create(host);
  dispatcher.sendManaged = d => handleManagedRequest(s, host, 'p', dev.address, endpoint,
    { token: endpoint.token, command: 'dispatch', delivery_id: d.delivery_id });
  t.after(() => { rpc.close(); s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { get s() { return s; }, path, call, task, delivery, pm, dev, qa, rpc, host, dispatcher, endpoint, child, sent, terminalEvidence, file, core: () => core,
    reopen() { s.close(); s = new TaskStore(path); host.store = s; return s; } };
}

test('completeness supplement closes the original admission set without replacing terminal evidence', async t => {
  const f = setup(t, 'lost_result_success', 'write');
  await dispatch(f.s, f.dispatcher, 'p');
  const terminal = JSON.parse(f.terminalEvidence[0]), { admission } = terminal;
  const hash = value => createHash('sha256').update(value).digest('hex');
  const request = { project_id: 'p', actor: f.pm, operation_id: 'terminal:incomplete', task_id: 'task',
    expected_revision: f.s.get('task', 'task').revision, control_epoch: f.s.get('project', 'p').control_epoch,
    receipt_id: admission.receipt_id, tool_call_id: admission.tool_call_id, evidence_ref: 'synthetic:terminal' };
  const original = reconcileRpcTool(f.s, request, { withTerminalEvidence(_ref, use) {
    return use({ bytes: f.terminalEvidence[0], source_kind: 'exclusive-relay',
      generation_id: admission.execution_scope.generation_id, generation_closed: true, descendants_closed: true });
  } });
  const call = f.s.all('rpc-tool')[0], reservation = f.s.get('reservation', 'p:task');
  assert.equal(original.resource_released, false); assert.equal(reservation.active, true);
  // 独立受保护闭合来源在此由合成夹具替代，原准入取退出前冻结的原件，不扫描当前库造证明。
  const proof = { v: 1, project_id: 'p', task_id: 'task', receipt_id: admission.receipt_id,
    execution_scope: admission.execution_scope, gate_activation_ref: 'synthetic:gate-enabled', writer_stop_ref: 'synthetic:permanent-stop',
    admissions: [{ tool_call_id: admission.tool_call_id, sha256: hash(JSON.stringify(admission)) }] };
  const bytes = Buffer.from(JSON.stringify(proof));
  const supplement = { ...request, operation_id: 'completeness:A', evidence_ref: 'synthetic:closed-admissions',
    reconciliation_sha256: original.sha256 };
  const provider = { withAdmissionEvidence(_ref, use) {
    return use({ bytes, source_kind: 'exclusive-relay', generation_id: admission.execution_scope.generation_id,
      generation_closed: true, descendants_closed: true });
  } };
  const result = reconciliation.reconcileRpcToolCompleteness?.(f.s, supplement, provider) ?? { status: 'unavailable' };
  assert.equal(result.status, 'supplemented');
  assert.equal(result.resource_released, true);
  assert.deepEqual(f.s.all('rpc-tool')[0], call);
  assert.equal(call.result_evidence.admission_log_complete, false);
  assert.deepEqual(f.s.all('rpc-tool-reconciliation'), [original]);
  assert.equal(f.s.get('rpc-receipt', admission.receipt_id).state, 'unknown');
  assert.equal(f.s.get('reservation', 'p:task').active, false);
  f.reopen();
  assert.deepEqual(reconciliation.reconcileRpcToolCompleteness(f.s, supplement, provider), result);
  const alias = { ...supplement, operation_id: 'completeness:B' };
  assert.deepEqual(reconciliation.reconcileRpcToolCompleteness(f.s, alias, provider), result);
  assert(f.s.db.prepare('SELECT 1 FROM operations WHERE id=?').get(alias.operation_id));
  assert.equal(f.sent.filter(frame => frame.type === 'prompt').length, 1); assert.equal(f.core(), 0);
});

async function completenessFixture(t, { toolCount = 1, settled = toolCount, unknownOperation = false } = {}) {
  const f = setup(t, 'lost_result_success', 'write', { toolCount, unknownOperation });
  await dispatch(f.s, f.dispatcher, 'p');
  const admissions = f.terminalEvidence.map(bytes => JSON.parse(bytes).admission);
  const hash = value => createHash('sha256').update(value).digest('hex');
  const request = index => ({ project_id: 'p', actor: f.pm, operation_id: `terminal:${index}`, task_id: 'task',
    expected_revision: f.s.get('task', 'task').revision, control_epoch: f.s.get('project', 'p').control_epoch,
    receipt_id: admissions[index].receipt_id, tool_call_id: admissions[index].tool_call_id, evidence_ref: String(index) });
  const terminalProvider = { withTerminalEvidence(ref, use) {
    return use({ bytes: f.terminalEvidence[Number(ref)], source_kind: 'exclusive-relay',
      generation_id: admissions[0].execution_scope.generation_id, generation_closed: true, descendants_closed: true });
  } };
  const results = [];
  for (let index = 0; index < settled; index++) results.push(reconcileRpcTool(f.s, request(index), terminalProvider));
  const proof = { v: 1, project_id: 'p', task_id: 'task', receipt_id: admissions[0].receipt_id,
    execution_scope: admissions[0].execution_scope, gate_activation_ref: 'synthetic:gate-enabled', writer_stop_ref: 'synthetic:permanent-stop',
    admissions: admissions.map(call => ({ tool_call_id: call.tool_call_id, sha256: hash(JSON.stringify(call)) })) };
  const bytes = Buffer.from(JSON.stringify(proof));
  const verified = { bytes, source_kind: 'exclusive-relay', generation_id: admissions[0].execution_scope.generation_id,
    generation_closed: true, descendants_closed: true };
  const provider = { withAdmissionEvidence(_ref, use) { return use(verified); } };
  const input = { ...request(0), operation_id: 'completeness:A', evidence_ref: 'synthetic:closed-admissions', reconciliation_sha256: results[0]?.sha256 };
  const snapshot = () => JSON.stringify([f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    f.s.db.prepare('SELECT * FROM operations ORDER BY id').all(), f.s.events()]);
  return { f, input, provider, verified, proof, results, request, terminalProvider, snapshot };
}

test('historical completeness does not hold a later reservation after normal delivery and review', async t => {
  const { f, input, provider } = await completenessFixture(t);
  const history = f.s.get('delivery', f.delivery.delivery_id), receipt = f.s.get('rpc-receipt', history.receipt_id);
  const probe = f.s.get('project', 'p').members.find(member => member.address === 'a3');
  for (const [index, actor] of [f.pm, f.dev, f.qa, probe].entries()) f.call('native', {
    kind: 'session_start', native_pid: 525250 + index, source: `synthetic:follow-up:${actor.address}` }, actor);
  let competitor = f.call('create', { task_id: 'competitor', expected_revision: 0, goal: 'Use the same released file',
    acceptance: ['inspect'], source: 'synthetic:competition', owner: probe.address, reviewer: f.qa.address,
    resources: ['allowed.txt'], next_action: 'Inspect' }, probe);
  competitor = f.call('coverage', { task_id: competitor.task_id, expected_revision: competitor.revision,
    coverage: 'complete', source: 'synthetic:competition-inputs' }, f.pm);
  const compete = () => f.call('claim', { task_id: competitor.task_id, expected_revision: competitor.revision }, probe);
  assert.throws(compete, { code: 'resource_conflict' });
  const proof = reconciliation.reconcileRpcToolCompleteness(f.s, input, provider);
  assert.equal(proof.resource_released, true); assert.equal(f.s.get('reservation', 'p:task').active, false);
  const originalTools = f.s.all('rpc-tool');
  let task = f.s.get('task', 'task');
  task = f.call('recover', { task_id: 'task', expected_revision: task.revision,
    source: 'synthetic:reconciled-old-effect', next_action: 'Perform new work' }, f.pm);
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision });
  const laterReservation = f.s.get('reservation', 'p:task');
  assert.equal(laterReservation.delivery_id, null); assert.equal(laterReservation.active, true);
  f.reopen();
  assert.deepEqual(reconciliation.reconcileRpcToolCompleteness(f.s, input, provider), proof);
  assert.deepEqual(reconciliation.reconcileRpcToolCompleteness(f.s, { ...input, operation_id: 'completeness:later-alias' }, provider), proof);
  f.s.releaseForTask('task', 'p', history.delivery_id);
  assert.deepEqual(f.s.get('reservation', 'p:task'), laterReservation);
  f.s.releaseForTask('task', 'p', null);
  assert.deepEqual(f.s.get('reservation', 'p:task'), laterReservation);
  assert.throws(compete, { code: 'resource_conflict' });
  task = f.call('wait', { task_id: 'task', expected_revision: task.revision, dependency_id: 'later', provider: probe.address,
    version: 'later-v1', condition: 'New input available', request: 'Confirm new input' });
  task = f.call('satisfy', { task_id: 'task', expected_revision: task.revision, dependency_id: 'later', version: 'later-v1',
    evidence: 'synthetic:later-input', next_action: 'Deliver new work' }, probe);
  const next = f.s.all('delivery').find(delivery => delivery.action === 'dependency_resolved' && delivery.delivery_id !== history.delivery_id);
  assert(next); assert.equal(next.state, 'queued');
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision, delivery_id: next.delivery_id });
  assert.equal(task.runs.at(-1).delivery_id, next.delivery_id);
  writeFileSync(f.file, 'Later work completed after historical reconciliation\n');
  task = f.call('deliver', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    version: 'later-v1', artifact: f.file, check: 'actual private file', remaining: [] });
  task = f.call('claim', { task_id: 'task', expected_revision: task.revision }, f.qa);
  task = f.call('review', { task_id: 'task', expected_revision: task.revision, run_id: task.current_run_id,
    version: 'later-v1', result: 'pass', evidence: 'synthetic:independent-review', covered: task.acceptance }, f.qa);
  assert.equal(task.state, 'done'); assert.equal(f.s.get('delivery', next.delivery_id).state, 'fulfilled');
  assert.equal(f.s.get('reservation', 'p:task').active, false);
  f.reopen(); assert.equal(f.s.get('reservation', 'p:task').active, false);
  assert.equal(compete().state, 'active');
  assert.deepEqual(f.s.get('delivery', history.delivery_id), history);
  assert.deepEqual(f.s.get('rpc-receipt', receipt.receipt_id), receipt); assert.equal(receipt.state, 'unknown');
  assert.deepEqual(f.s.all('rpc-tool'), originalTools); assert.equal(originalTools[0].result_evidence.admission_log_complete, false);
  assert.equal(f.sent.filter(frame => frame.type === 'prompt').length, 1); assert.equal(f.core(), 0);
});

test('later lifecycle keeps reservations when historical or current effects are still unsettled', async t => {
  for (const mode of ['missing-terminal', 'other-receipt', 'other-call', 'missing-scope', 'file-scope', 'resource-scope',
    'receipt-identity', 'other-unknown-run', 'other-running-run', 'operation', 'cancel']) {
    await t.test(mode, async subtest => {
      const { f, input, provider } = await completenessFixture(subtest);
      reconciliation.reconcileRpcToolCompleteness(f.s, input, provider);
      let task = f.s.get('task', 'task');
      task = f.call('recover', { task_id: 'task', expected_revision: task.revision,
        source: 'synthetic:historical-effect-closed', next_action: 'New work' }, f.pm);
      task = f.call('claim', { task_id: 'task', expected_revision: task.revision });
      const reservation = f.s.get('reservation', 'p:task'), [call] = f.s.all('rpc-tool');
      const key = createHash('sha256').update(JSON.stringify([call.receipt_id, call.tool_call_id])).digest('hex');
      // 故障只注入本例新私有库；后继生命周期仍走公开命令。
      if (mode === 'missing-terminal') delete call.outcome;
      if (mode === 'missing-scope') delete call.execution_scope;
      if (mode === 'file-scope') call.execution_scope.file_identity.ino++;
      if (mode === 'resource-scope') call.execution_scope.resources = ['elsewhere.txt'];
      f.s.put('rpc-tool', key, call);
      if (mode === 'other-call') f.s.put('rpc-tool', 'synthetic:extra-call', { ...call, tool_call_id: 'extra-call', outcome: undefined });
      if (mode === 'other-receipt') f.s.put('rpc-receipt', 'synthetic:other-receipt', {
        ...f.s.get('rpc-receipt', call.receipt_id), receipt_id: 'synthetic:other-receipt' });
      if (mode === 'receipt-identity') {
        const receipt = f.s.get('rpc-receipt', call.receipt_id); receipt.pid++;
        f.s.put('rpc-receipt', receipt.receipt_id, receipt);
      }
      if (mode === 'other-unknown-run' || mode === 'other-running-run') {
        task.runs.push({ ...task.runs.at(-1), run_id: 'synthetic:other-run', state: mode === 'other-unknown-run' ? 'unknown' : 'running' });
        f.s.put('task', task.task_id, task);
      }
      if (mode === 'operation') task = f.call('operation', { task_id: task.task_id, expected_revision: task.revision,
        run_id: task.current_run_id, operation_ref: 'synthetic:unknown-effect', outcome: 'unknown', evidence: 'synthetic:unsettled' });
      if (mode === 'cancel') {
        task.runs.at(-1).cancel_request = { settled: false }; f.s.put('task', task.task_id, task);
      }
      task = f.call('deliver', { task_id: task.task_id, expected_revision: task.revision, run_id: task.current_run_id,
        version: 'risk-v1', artifact: f.file, check: 'private file retained', remaining: [] });
      assert.equal(task.state, 'review'); assert.deepEqual(f.s.get('reservation', 'p:task'), reservation);
      f.reopen(); f.s.releaseForTask('task', 'p', null);
      assert.deepEqual(f.s.get('reservation', 'p:task'), reservation);
      assert.equal(f.sent.filter(frame => frame.type === 'prompt').length, 1); assert.equal(f.core(), 0);
    });
  }
});

test('completeness supplement rejects incomplete or mismatched protected sets without effects', async t => {
  for (const mode of ['missing', 'extra', 'duplicate', 'same-count-wrong-id', 'wrong-fingerprint', 'wrong-generation',
    'wrong-file', 'wrong-receipt', 'wrong-project', 'wrong-resources', 'no-start', 'no-stop', 'open-generation',
    'open-descendants', 'wrong-source', 'wrong-wrapper-generation', 'no-provider', 'not-parent', 'wrong-epoch',
    'stale-revision', 'wrong-original', 'caller-boolean']) {
    await t.test(mode, async subtest => {
      const q = await completenessFixture(subtest, { toolCount: 2 });
      const { f, input, proof, verified, snapshot } = q;
      let provider = q.provider;
      if (mode === 'missing') proof.admissions.pop();
      if (mode === 'extra') proof.admissions.push({ ...proof.admissions[0], tool_call_id: 'tool:extra' });
      if (mode === 'duplicate') proof.admissions[1] = { ...proof.admissions[0] };
      if (mode === 'same-count-wrong-id') proof.admissions[1].tool_call_id = 'tool:other';
      if (mode === 'wrong-fingerprint') proof.admissions[1].sha256 = '0'.repeat(64);
      if (mode === 'wrong-generation') proof.execution_scope.generation_id = 'other';
      if (mode === 'wrong-file') proof.execution_scope.file_identity.ino++;
      if (mode === 'wrong-receipt') proof.receipt_id = 'other';
      if (mode === 'wrong-project') proof.project_id = 'other';
      if (mode === 'wrong-resources') proof.execution_scope.resources = ['other.txt'];
      if (mode === 'no-start') proof.gate_activation_ref = '';
      if (mode === 'no-stop') proof.writer_stop_ref = '';
      if (mode === 'open-generation') verified.generation_closed = false;
      if (mode === 'open-descendants') verified.descendants_closed = false;
      if (mode === 'wrong-source') verified.source_kind = 'caller';
      if (mode === 'wrong-wrapper-generation') verified.generation_id = 'other';
      if (mode === 'no-provider') provider = null;
      if (mode === 'not-parent') input.actor = f.qa;
      if (mode === 'wrong-epoch') input.control_epoch++;
      if (mode === 'stale-revision') input.expected_revision--;
      if (mode === 'wrong-original') input.reconciliation_sha256 = '0'.repeat(64);
      if (mode === 'caller-boolean') input.admission_log_complete = true;
      verified.bytes = Buffer.from(JSON.stringify(proof));
      const before = snapshot();
      assert.throws(() => reconciliation.reconcileRpcToolCompleteness(f.s, input, provider));
      assert.equal(snapshot(), before);
      f.reopen(); assert.equal(snapshot(), before);
      assert.equal(f.s.get('reservation', 'p:task').active, true);
    });
  }
});

test('completeness supplement provider failures roll back fresh, alias and cached paths', async t => {
  for (const branch of ['fresh', 'alias', 'cached']) for (const mode of ['throw', 'promise', 'empty', 'double', 'double-caught', 'zero', 'late', 'foreign', 'validation-caught']) {
    await t.test(`${branch}:${mode}`, async subtest => {
      const q = await completenessFixture(subtest);
      const { f, verified, input, snapshot } = q;
      if (branch !== 'fresh') {
        reconciliation.reconcileRpcToolCompleteness(f.s, input, q.provider);
        if (branch === 'alias') input.operation_id = 'completeness:alias';
      }
      let late;
      const provider = { withAdmissionEvidence(_ref, use) {
        if (mode === 'zero') return {};
        if (mode === 'late') { late = () => use(verified); return {}; }
        if (mode === 'validation-caught') {
          try { use({ ...verified, generation_closed: false }); } catch { /* 合成提供方吞错。 */ }
          return {};
        }
        const result = use(verified);
        if (mode === 'throw') throw new Error('synthetic:after-callback');
        if (mode === 'promise') return Promise.resolve(result);
        if (mode === 'empty') return undefined;
        if (mode === 'double') return use(verified);
        if (mode === 'double-caught') { try { use(verified); } catch { /* 合成提供方吞错。 */ } return result; }
        return { ...result };
      } };
      const before = snapshot();
      assert.throws(() => reconciliation.reconcileRpcToolCompleteness(f.s, input, provider));
      assert.equal(snapshot(), before); f.reopen(); assert.equal(snapshot(), before);
      if (late) { assert.throws(late, { code: 'tool_evidence_unavailable' }); assert.equal(snapshot(), before); }
      if (branch === 'fresh') assert.equal(f.s.get('reservation', 'p:task').active, true);
    });
  }
});

test('completeness supplement retains other risks and only releases its original reservation', async t => {
  for (const mode of ['pending-call', 'other-operation', 'other-receipt', 'cancel', 'running', 'other-unknown-run',
    'wrong-delivery', 'wrong-resource', 'wrong-owner', 'released', 'same-set-reversed']) {
    await t.test(mode, async subtest => {
      const q = await completenessFixture(subtest, { toolCount: 2, settled: mode === 'pending-call' ? 1 : 2,
        unknownOperation: mode === 'other-operation' });
      const { f, input, provider, request, terminalProvider, proof, verified } = q;
      const task = f.s.get('task', 'task'), reservation = f.s.get('reservation', 'p:task'), [call] = f.s.all('rpc-tool');
      if (mode === 'other-receipt') {
        const receipt = f.s.get('rpc-receipt', call.receipt_id);
        f.s.put('rpc-receipt', 'other', { ...receipt, receipt_id: 'other' });
      }
      if (mode === 'cancel') task.runs.at(-1).cancel_request = { settled: false };
      if (mode === 'running') task.runs.at(-1).state = 'running';
      if (mode === 'other-unknown-run') task.runs.push({ ...task.runs.at(-1), run_id: 'other-run', state: 'unknown' });
      f.s.put('task', 'task', task);
      if (mode === 'wrong-delivery') reservation.delivery_id = 'new-delivery';
      if (mode === 'wrong-resource') reservation.resources = ['other.txt'];
      if (mode === 'wrong-owner') reservation.task_id = 'other-task';
      if (mode === 'released') { reservation.active = false; reservation.released_at = 1; }
      f.s.put('reservation', 'p:task', reservation);
      if (mode === 'same-set-reversed') { proof.admissions.reverse(); verified.bytes = Buffer.from(JSON.stringify(proof)); }
      const result = reconciliation.reconcileRpcToolCompleteness(f.s, input, provider);
      assert.equal(result.resource_released, mode === 'same-set-reversed');
      if (mode !== 'same-set-reversed') {
        assert.deepEqual(f.s.get('reservation', 'p:task'), reservation);
        f.s.releaseForTask('task', 'p', reservation.delivery_id);
        assert.deepEqual(f.s.get('reservation', 'p:task'), reservation);
        if (!['released', 'wrong-owner', 'wrong-resource', 'wrong-delivery'].includes(mode)) {
          assert.deepEqual(f.s.reserveTask(task, 'replacement-delivery'), reservation);
        }
      }
      if (mode === 'pending-call') {
        assert.equal(f.s.hasPendingRpcTool('task'), true);
        assert.equal(reconcileRpcTool(f.s, request(1), terminalProvider).resource_released, true);
        assert.equal(f.s.get('reservation', 'p:task').active, false);
      }
      f.reopen();
      assert.deepEqual(reconciliation.reconcileRpcToolCompleteness(f.s, input, provider), result);
      assert.equal(f.s.all('rpc-tool').every(row => row.result_evidence.admission_log_complete === false), true);
    });
  }
});

test('completeness supplement operation conflicts and changed closed sets preserve the original receipt', async t => {
  const q = await completenessFixture(t, { toolCount: 2 });
  const { f, input, provider, verified, proof, snapshot } = q;
  const original = reconciliation.reconcileRpcToolCompleteness(f.s, input, provider);
  const alias = { ...input, operation_id: 'completeness:B' };
  assert.deepEqual(reconciliation.reconcileRpcToolCompleteness(f.s, alias, provider), original);
  const before = snapshot();
  assert.throws(() => reconciliation.reconcileRpcToolCompleteness(f.s,
    { ...alias, tool_call_id: 'tool:2', reconciliation_sha256: q.results[1].sha256 }, provider), { code: 'operation_conflict' });
  assert.equal(snapshot(), before);
  proof.writer_stop_ref = 'synthetic:different-stop'; verified.bytes = Buffer.from(JSON.stringify(proof));
  assert.throws(() => reconciliation.reconcileRpcToolCompleteness(f.s, input, provider), { code: 'tool_completeness_conflict' });
  assert.throws(() => reconciliation.reconcileRpcToolCompleteness(f.s, { ...input, operation_id: 'new' }, provider), { code: 'tool_completeness_conflict' });
  assert.equal(snapshot(), before);
  f.reopen(); assert.equal(snapshot(), before);
});

test('completeness supplement serializes competing writers and survives closed-set drift', async t => {
  const q = await completenessFixture(t);
  const { f, input, verified, provider, snapshot } = q;
  const competing = new TaskStore(f.path);
  competing.db.exec('PRAGMA busy_timeout=0');
  try {
    const before = snapshot();
    const concurrentProvider = { withAdmissionEvidence(_ref, use) {
      assert.throws(() => reconciliation.reconcileRpcToolCompleteness(competing,
        { ...input, operation_id: 'competing' }, provider), /locked/);
      assert.equal(snapshot(), before);
      return use(verified);
    } };
    const result = reconciliation.reconcileRpcToolCompleteness(f.s, input, concurrentProvider);
    assert.deepEqual(reconciliation.reconcileRpcToolCompleteness(competing, input, provider), result);
    assert.equal(f.s.all('rpc-tool-completeness').length, 1);
    assert.equal(f.s.db.prepare('SELECT 1 FROM operations WHERE id=?').get('competing'), undefined);
    const call = f.s.all('rpc-tool')[0];
    // 合成损坏反例：闭合后多出未登记调用，原补证不能继续掩盖该差异。
    f.s.put('rpc-tool', 'synthetic:extra-call', { ...call, tool_call_id: 'tool:late', outcome: undefined });
    assert.equal(f.s.hasPendingRpcTool('task'), true);
    assert.equal(f.s.rpcAdmissionComplete(call), false);
    const changed = snapshot();
    assert.throws(() => reconciliation.reconcileRpcToolCompleteness(f.s, input, provider), { code: 'tool_admission_incomplete' });
    assert.equal(snapshot(), changed);
  } finally { competing.close(); }
});

test('completeness supplement CLI refuses production evidence and caller supplied proofs', async t => {
  const { f, input } = await completenessFixture(t);
  const project = f.s.get('project', 'p'); project.mode = 'offline'; f.s.put('project', 'p', project);
  for (const fields of [{}, { admission_log_complete: true }]) {
    const before = f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    const result = spawnSync(process.execPath, ['task-runtime/cli.mjs', 'rpc-tool-reconcile-completeness', '--db', f.path],
      { input: JSON.stringify({ ...input, ...fields }), encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stderr).error, fields.admission_log_complete ? 'invalid' : 'tool_evidence_unavailable');
    assert.deepEqual(f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
  }
  assert.equal(f.core(), 0);
});

test('a duplicate terminal binds every successful operation ID to the original result across reopen', async t => {
  const f = setup(t, 'lost_result_success', 'write', { toolCount: 2 });
  await dispatch(f.s, f.dispatcher, 'p');
  const task = f.s.get('task', 'task');
  const provider = { withTerminalEvidence(ref, use) {
    const bytes = f.terminalEvidence[Number(ref)], { admission } = JSON.parse(bytes);
    return use({ bytes, source_kind: 'exclusive-relay', generation_id: admission.execution_scope.generation_id,
      generation_closed: true, descendants_closed: true, admission_log_complete: true });
  } };
  const request = (index, operation_id) => {
    const { admission } = JSON.parse(f.terminalEvidence[index]);
    return { project_id: 'p', actor: f.pm, operation_id, task_id: task.task_id,
      expected_revision: task.revision, control_epoch: f.s.get('project', 'p').control_epoch,
      receipt_id: admission.receipt_id, tool_call_id: admission.tool_call_id, evidence_ref: String(index) };
  };
  const first = reconcileRpcTool(f.s, request(0, 'operation:A'), provider);
  const alias = request(0, 'operation:B');
  assert.deepEqual(reconcileRpcTool(f.s, alias, provider), first);
  const operation = f.s.db.prepare('SELECT result FROM operations WHERE id=?').get(alias.operation_id);
  assert(operation, '成功的重复凭证请求仍须绑定新的操作号');
  assert.deepEqual(JSON.parse(operation.result), first);
  assert.deepEqual(reconcileRpcTool(f.s, alias, provider), first);
  f.reopen();
  const snapshot = () => JSON.stringify([f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    f.s.db.prepare('SELECT * FROM operations ORDER BY id').all(), f.s.events()]);
  const before = snapshot();
  assert.throws(() => reconcileRpcTool(f.s, request(1, 'operation:B'), provider), { code: 'operation_conflict' });
  assert.equal(snapshot(), before);
  assert.equal(f.s.all('rpc-tool').filter(call => !call.outcome).length, 1);
  assert.equal(f.s.get('reservation', 'p:task').active, true);
});

test('provider protocol failure rolls back the tool, operation and resource through reopen', async t => {
  for (const mode of ['throw', 'promise', 'empty', 'double', 'zero', 'late', 'foreign-return', 'double-caught', 'callback-error-caught']) {
    await t.test(mode, async subtest => {
      const f = setup(subtest, 'lost_result_success', 'write');
      await dispatch(f.s, f.dispatcher, 'p');
      const task = f.s.get('task', 'task'), [call] = f.s.all('rpc-tool');
      const request = { project_id: 'p', actor: f.pm, operation_id: `protocol:${mode}`, task_id: task.task_id,
        expected_revision: task.revision, control_epoch: f.s.get('project', 'p').control_epoch,
        receipt_id: call.receipt_id, tool_call_id: call.tool_call_id, evidence_ref: 'synthetic:terminal' };
      const verified = { bytes: f.terminalEvidence[0], source_kind: 'exclusive-relay',
        generation_id: call.execution_scope.generation_id, generation_closed: true,
        descendants_closed: true, admission_log_complete: true };
      let late;
      const provider = { withTerminalEvidence(_ref, use) {
        if (mode === 'zero') return {};
        if (mode === 'late') { late = () => use(verified); return {}; }
        if (mode === 'callback-error-caught') {
          try { use({ ...verified, generation_closed: false }); } catch { /* 模拟提供方吞掉校验异常。 */ }
          return {};
        }
        const result = use(verified);
        if (mode === 'throw') throw new Error('synthetic:provider failure after callback');
        if (mode === 'promise') return Promise.resolve(result);
        if (mode === 'empty') return undefined;
        if (mode === 'double') return use(verified);
        if (mode === 'double-caught') {
          try { use(verified); } catch { /* 协议违规即使被提供方吞掉也不能提交。 */ }
          return result;
        }
        return {};
      } };
      const snapshot = () => JSON.stringify([f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
        f.s.db.prepare('SELECT * FROM operations ORDER BY id').all(), f.s.events()]);
      const before = snapshot();
      assert.throws(() => reconcileRpcTool(f.s, request, provider));
      assert.equal(snapshot(), before, '对外拒绝必须保留完整数据库与原资源占用');
      f.reopen();
      assert.equal(snapshot(), before);
      if (late) {
        assert.throws(late, { code: 'tool_evidence_unavailable' });
        assert.equal(snapshot(), before);
      }
      assert.equal(f.s.get('reservation', 'p:task').active, true);
      assert.equal(f.sent.filter(frame => frame.type === 'prompt').length, 1); assert.equal(f.core(), 0);
    });
  }
});

test('provider failure also rolls back duplicate operation aliases and cached result reads', async t => {
  for (const mode of ['alias', 'cached']) {
    await t.test(mode, async subtest => {
      const f = setup(subtest, 'lost_result_success', 'write');
      await dispatch(f.s, f.dispatcher, 'p');
      const task = f.s.get('task', 'task'), [call] = f.s.all('rpc-tool');
      const request = { project_id: 'p', actor: f.pm, operation_id: 'original:operation', task_id: task.task_id,
        expected_revision: task.revision, control_epoch: f.s.get('project', 'p').control_epoch,
        receipt_id: call.receipt_id, tool_call_id: call.tool_call_id, evidence_ref: 'synthetic:terminal' };
      const verified = { bytes: f.terminalEvidence[0], source_kind: 'exclusive-relay',
        generation_id: call.execution_scope.generation_id, generation_closed: true,
        descendants_closed: true, admission_log_complete: true };
      const original = reconcileRpcTool(f.s, request, { withTerminalEvidence: (_ref, use) => use(verified) });
      if (mode === 'alias') request.operation_id = 'new:alias';
      const snapshot = () => JSON.stringify([f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
        f.s.db.prepare('SELECT * FROM operations ORDER BY id').all(), f.s.events()]);
      const before = snapshot();
      assert.throws(() => reconcileRpcTool(f.s, request, { withTerminalEvidence(_ref, use) {
        assert.deepEqual(use(verified), original);
        throw new Error('synthetic:provider failure after cached callback');
      } }), /synthetic:provider failure/);
      assert.equal(snapshot(), before);
      f.reopen(); assert.equal(snapshot(), before);
    });
  }
});

test('parent reconciles only an original trusted terminal after child exit and never changes the unknown receipt', async t => {
  for (const outcome of ['lost_result_success', 'lost_result_failure']) {
    await t.test(outcome, async subtest => {
      const f = setup(subtest, outcome, 'write');
      await dispatch(f.s, f.dispatcher, 'p');
      const [original] = f.s.all('rpc-tool'), receipt = f.s.get('rpc-receipt', original.receipt_id);
      const task = f.s.get('task', 'task'), delivery = f.s.get('delivery', f.delivery.delivery_id);
      assert.equal(receipt.state, 'unknown'); assert.equal(f.terminalEvidence.length, 1);
      f.reopen();
      const request = { project_id: 'p', actor: f.pm, operation_id: 'reconcile:one', task_id: task.task_id,
        expected_revision: task.revision, control_epoch: f.s.get('project', 'p').control_epoch,
        receipt_id: receipt.receipt_id, tool_call_id: original.tool_call_id, evidence_ref: 'synthetic:terminal:one' };
      // 私有提供方替身独占原件和代次闭合证明；父级请求只携引用，不携结果。
      const provider = { withTerminalEvidence(ref, use) {
        assert.equal(ref, request.evidence_ref); assert.equal(f.rpc.closed, true);
        return use({ source_kind: 'rpc-tool-runtime', bytes: f.terminalEvidence[0],
          generation_id: original.execution_scope.generation_id, generation_closed: true,
          descendants_closed: true, admission_log_complete: true });
      } };
      const snapshot = () => JSON.stringify([
        f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
        f.s.db.prepare('SELECT * FROM operations ORDER BY id').all(), f.s.events(),
      ]);
      const beforeReconciliation = snapshot();
      const refusal = (input, source, code) => {
        assert.throws(() => reconcileRpcTool(f.s, input, source), { code });
        assert.equal(snapshot(), beforeReconciliation);
      };
      const evidence = patch => ({ withTerminalEvidence(ref, use) {
        return provider.withTerminalEvidence(ref, verified => use({ ...verified, ...patch }));
      } });
      refusal(request, null, 'tool_evidence_unavailable');
      refusal({ ...request, evidence_ref: f.file }, null, 'tool_evidence_unavailable');
      refusal({ ...request, actor: f.qa }, provider, 'role');
      refusal({ ...request, success: true }, provider, 'invalid');
      refusal({ ...request, expected_revision: task.revision - 1 }, provider, 'revision_conflict');
      refusal({ ...request, receipt_id: 'other-receipt' }, provider, 'tool_association');
      refusal({ ...request, tool_call_id: 'other-call' }, provider, 'tool_association');
      refusal(request, evidence({ generation_id: 'other-generation' }), 'tool_generation_unsettled');
      refusal(request, evidence({ generation_closed: false }), 'tool_generation_unsettled');
      refusal(request, evidence({ descendants_closed: false }), 'tool_generation_unsettled');
      const mismatched = JSON.parse(f.terminalEvidence[0]); mismatched.admission.execution_scope.path += '.other';
      refusal(request, evidence({ bytes: Buffer.from(JSON.stringify(mismatched)) }), 'tool_evidence_association');
      // 旧记录无原始范围时，不能用现绑定的路径补证。
      const legacy = { ...original }; delete legacy.execution_scope;
      const originalKey = createHash('sha256').update(JSON.stringify([original.receipt_id, original.tool_call_id])).digest('hex');
      f.s.put('rpc-tool', originalKey, legacy);
      const legacySnapshot = snapshot();
      assert.throws(() => reconcileRpcTool(f.s, request, provider), { code: 'tool_original_scope' });
      assert.equal(snapshot(), legacySnapshot);
      f.s.put('rpc-tool', originalKey, original);
      assert.equal(snapshot(), beforeReconciliation);
      let result;
      try { result = reconcileRpcTool(f.s, request, provider); }
      catch (error) { result = { status: error.code }; }
      assert.equal(result.status, 'reconciled');
      const [settled] = f.s.all('rpc-tool');
      assert.equal(settled.outcome, outcome === 'lost_result_failure' ? 'failed' : 'confirmed');
      assert.equal(settled.result_evidence.sha256, createHash('sha256').update(f.terminalEvidence[0]).digest('hex'));
      assert.deepEqual(f.s.get('rpc-receipt', receipt.receipt_id), receipt);
      assert.deepEqual(f.s.get('delivery', delivery.delivery_id), delivery);
      assert.deepEqual(f.s.get('task', task.task_id), task);
      assert.equal(f.s.get('reservation', 'p:task').active, false);
      assert.deepEqual(reconcileRpcTool(f.s, request, provider), result);
      const settledSnapshot = snapshot();
      const conflict = JSON.parse(f.terminalEvidence[0]); conflict.outcome = settled.outcome === 'failed' ? 'confirmed' : 'failed';
      assert.throws(() => reconcileRpcTool(f.s, { ...request, operation_id: 'different-operation' },
        evidence({ bytes: Buffer.from(JSON.stringify(conflict)) })), { code: 'tool_terminal_conflict' });
      assert.throws(() => reconcileRpcTool(f.s, request,
        evidence({ bytes: Buffer.from(JSON.stringify(conflict)) })), { code: 'tool_terminal_conflict' });
      assert.equal(snapshot(), settledSnapshot);
      f.call('native', { kind: 'session_start', native_pid: 424243, native_session_id: f.pm.session_id,
        source: 'synthetic:parent-session' }, f.pm);
      let overlap = f.call('create', { task_id: 'released-overlap', expected_revision: 0, goal: 'Use the cleared file',
        acceptance: ['inspect'], source: 'synthetic:released-scope', owner: f.pm.address, reviewer: f.qa.address,
        resources: ['allowed.txt'], next_action: 'Inspect' }, f.pm);
      overlap = f.call('coverage', { task_id: overlap.task_id, expected_revision: overlap.revision,
        coverage: 'complete', source: 'synthetic:inputs' }, f.pm);
      assert.equal(f.call('claim', { task_id: overlap.task_id, expected_revision: overlap.revision }, f.pm).state, 'active');
      const newReservation = f.s.get('reservation', 'p:released-overlap');
      f.reopen();
      assert.deepEqual(reconcileRpcTool(f.s, request, provider), result);
      assert.deepEqual(f.s.get('reservation', 'p:released-overlap'), newReservation);
      assert.equal(f.sent.filter(frame => frame.type === 'prompt').length, 1); assert.equal(f.core(), 0);
      assert.equal(readFileSync(f.file, 'utf8'), outcome === 'lost_result_failure' ? 'partial write preserved' : 'scoped write completed');
    });
  }
});

test('reconciliation retains occupancy until every original tool and other resource risk is settled', async t => {
  for (const scenario of ['two-tools', 'other-effect', 'incomplete-log', 'other-receipt', 'released-reservation']) {
    await t.test(scenario, async subtest => {
      const f = setup(subtest, 'lost_result_success', 'write', {
        toolCount: scenario === 'two-tools' ? 2 : 1, unknownOperation: scenario === 'other-effect',
      });
      await dispatch(f.s, f.dispatcher, 'p'); f.reopen();
      const task = f.s.get('task', 'task'), reservation = f.s.get('reservation', 'p:task');
      // 私有故障夹具：另一个历史 unknown，或已错误释放的预留，均不能由本次结算改写。
      if (scenario === 'other-receipt') {
        const receipt = f.s.all('rpc-receipt')[0];
        f.s.put('rpc-receipt', 'other:unknown', { ...receipt, receipt_id: 'other:unknown', run_id: task.runs[0].run_id });
      }
      if (scenario === 'released-reservation') {
        reservation.active = false; reservation.released_at = 1;
        f.s.put('reservation', 'p:task', reservation);
      }
      const provider = { withTerminalEvidence(ref, use) {
        const bytes = f.terminalEvidence[Number(ref)], terminal = JSON.parse(bytes);
        return use({ bytes, source_kind: 'exclusive-relay', generation_id: terminal.admission.execution_scope.generation_id,
          generation_closed: true, descendants_closed: true, admission_log_complete: scenario !== 'incomplete-log' });
      } };
      const request = index => {
        const { admission } = JSON.parse(f.terminalEvidence[index]);
        return { project_id: 'p', actor: f.pm, operation_id: `reconcile:${index}`, task_id: task.task_id,
          expected_revision: task.revision, control_epoch: f.s.get('project', 'p').control_epoch,
          receipt_id: admission.receipt_id, tool_call_id: admission.tool_call_id, evidence_ref: String(index) };
      };
      const first = reconcileRpcTool(f.s, request(0), provider);
      assert.equal(first.resource_released, false);
      assert.deepEqual(f.s.get('reservation', 'p:task'), reservation);
      f.s.releaseForTask(task.task_id, task.project_id, reservation.delivery_id);
      assert.deepEqual(f.s.get('reservation', 'p:task'), reservation);
      if (scenario === 'two-tools') {
        assert.equal(f.s.all('rpc-tool').filter(row => !row.outcome).length, 1);
        const last = reconcileRpcTool(f.s, request(1), provider);
        assert.equal(last.resource_released, true);
        assert.equal(f.s.get('reservation', 'p:task').active, false);
      }
      assert.deepEqual(f.s.get('task', 'task'), task);
      assert.equal(f.sent.filter(frame => frame.type === 'prompt').length, 1); assert.equal(f.core(), 0);
    });
  }
});

test('public reconciliation CLI refuses caller evidence without a production provider', async t => {
  const f = setup(t, 'lost_result_success', 'write');
  await dispatch(f.s, f.dispatcher, 'p');
  const project = f.s.get('project', 'p'), task = f.s.get('task', 'task'), [call] = f.s.all('rpc-tool');
  // 只将新私有夹具切到离线身份域，实际 CLI 子进程不连接真实 Core。
  project.mode = 'offline'; f.s.put('project', 'p', project);
  const before = f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  const request = { project_id: 'p', actor: f.pm, operation_id: 'cli:reconcile', task_id: task.task_id,
    expected_revision: task.revision, control_epoch: project.control_epoch,
    receipt_id: call.receipt_id, tool_call_id: call.tool_call_id, evidence_ref: f.file };
  const result = spawnSync(process.execPath, ['task-runtime/cli.mjs', 'rpc-tool-reconcile', '--db', f.path],
    { input: JSON.stringify(request), encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stderr).error, 'tool_evidence_unavailable');
  assert.deepEqual(f.s.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
  assert.equal(f.core(), 0);
});

test('dependency recovery requires the explicit exact omp-host version and preserves refusals across reopen', async t => {
  for (const [name, declaration] of [
    ['exact', {}],
    ['bare', { version: 'synthetic-v1' }],
    ['new-host', { hostVersion: 'synthetic-v2' }],
    ['wrong-tool', { capabilityName: 'write' }],
    ['range', { version: 'omp-host:synthetic-v*' }],
    ['double-prefix', { version: 'omp-host:omp-host:synthetic-v1' }],
  ]) {
    await t.test(name, async subtest => {
      const f = setup(subtest, 'completed', 'read', declaration);
      const before = f.s.get('task', 'task');
      assert.equal(f.s.get('project', 'p').capabilities.omp.version, declaration.hostVersion ?? 'synthetic-v1');
      await dispatch(f.s, f.dispatcher, 'p');
      const delivery = f.s.get('delivery', f.delivery.delivery_id);
      if (name === 'exact') {
        assert.equal(delivery.state, 'fulfilled');
        assert.equal(f.s.get('rpc-receipt', delivery.receipt_id).state, 'consumed');
        assert.equal(f.sent.filter(frame => frame.type === 'prompt').length, 1);
      } else {
        assert.equal(delivery.state, 'held');
        assert.equal(delivery.run_id, null);
        assert.equal(f.s.all('rpc-receipt').length, 0);
        assert.equal(f.sent.length, 0);
        assert.deepEqual(f.s.get('task', 'task'), before);
        f.reopen();
        await dispatch(f.s, f.dispatcher, 'p');
        assert.deepEqual(f.s.get('delivery', delivery.delivery_id), delivery);
        assert.deepEqual(f.s.get('task', 'task'), before);
        assert.equal(f.s.all('rpc-receipt').length, 0);
        assert.equal(f.sent.length, 0);
      }
      assert.equal(f.core(), 0);
    });
  }
});

test('dependency_resolved claims once through managed transport and preserves unknown receipt across reopen', async t => {
  const f = setup(t);
  const result = await dispatch(f.s, f.dispatcher, 'p');
  assert.equal(result[0].state, 'claimed');
  const d = f.s.get('delivery', f.delivery.delivery_id), task = f.s.get('task', 'task');
  assert.equal(d.action, 'dependency_resolved'); assert.equal(d.attempt, 1);
  assert.equal(task.runs.at(-1).purpose, 'work'); assert.equal(d.run_id, task.current_run_id);
  const receipts = f.s.all('rpc-receipt'); assert.equal(receipts.length, 1);
  assert.equal(d.receipt_id, receipts[0].receipt_id);
  assert.equal(receipts[0].state, 'unknown'); assert.equal(receipts[0].delivery_id, d.delivery_id);
  assert.equal(f.sent.filter(x => x.type === 'prompt').length, 1); assert.equal(f.core(), 0);
  assert.equal(JSON.parse(f.sent.find(x => x.type === 'prompt').message).action, 'dependency_resolved');
  const before = JSON.stringify([d, task, receipts]);
  f.reopen(); await dispatch(f.s, f.host, 'p'); await dispatch(f.s, f.host, 'p');
  assert.equal(JSON.stringify([f.s.get('delivery', d.delivery_id), f.s.get('task', 'task'), f.s.all('rpc-receipt')]), before);
  assert.equal(f.sent.filter(x => x.type === 'prompt').length, 1);
  assert.equal(readFileSync(f.file, 'utf8'), 'private evidence');
});

test('reopened reconcile retains the original reservation for an unresolved managed write', async t => {
  const f = setup(t, 'pending_tool', 'write');
  await dispatch(f.s, f.dispatcher, 'p');

  const delivery = f.s.get('delivery', f.delivery.delivery_id);
  const receipt = f.s.get('rpc-receipt', delivery.receipt_id);
  const [call] = f.s.all('rpc-tool');
  const task = f.s.get('task', 'task');
  const reservation = f.s.get('reservation', 'p:task');
  assert.equal(delivery.state, 'claimed');
  assert.equal(receipt.state, 'unknown');
  assert.equal(receipt.run_id, task.current_run_id);
  assert.equal(call.receipt_id, receipt.receipt_id);
  assert.equal(call.run_id, receipt.run_id);
  assert.equal(call.allowed, true);
  assert.equal(call.outcome, undefined);
  assert.equal(reservation.active, true);
  assert.equal(reservation.delivery_id, delivery.delivery_id);
  assert.equal(readFileSync(f.file, 'utf8'), 'scoped write completed');

  f.reopen();
  await dispatch(f.s, f.dispatcher, 'p');
  await dispatch(f.s, f.dispatcher, 'p');
  const reconcile = f.s.all('delivery').find(d => d.action === 'reconcile');
  assert.equal(reconcile.state, 'held');
  assert.equal(reconcile.attempt, 1);
  assert.equal(f.sent.filter(frame => frame.type === 'prompt').length, 1);
  assert.equal(f.core(), 0);

  f.call('native', { kind: 'session_start', native_pid: 424243, native_session_id: f.pm.session_id,
    source: 'synthetic:parent-session' }, f.pm);
  const work = f.call('create', { task_id: 'overlap', expected_revision: 0, goal: 'Inspect the same file',
    acceptance: ['inspect'], source: 'synthetic:overlap', owner: f.pm.address, reviewer: f.qa.address, resources: ['allowed.txt'],
    next_action: 'Inspect' }, f.pm);
  const ready = f.call('coverage', { task_id: work.task_id, expected_revision: work.revision,
    coverage: 'complete', source: 'synthetic:inputs' }, f.pm);
  assert.throws(() => f.call('claim', { task_id: ready.task_id, expected_revision: ready.revision }, f.pm),
    { code: 'resource_conflict' });
  assert.deepEqual(f.s.get('task', ready.task_id), ready);
  f.s.releaseForTask(task.task_id, task.project_id, delivery.delivery_id);
  assert.deepEqual(f.s.get('reservation', 'p:task'), reservation);
  assert.deepEqual(f.s.get('delivery', delivery.delivery_id), delivery);
  assert.deepEqual(f.s.all('rpc-receipt'), [receipt]);
  assert.deepEqual(f.s.all('rpc-tool'), [call]);
  assert.deepEqual(f.s.get('task', task.task_id), task);
});

test('managed dependency receipt consumes one actual scoped read; it is not business acceptance', async t => {
  const f = setup(t, 'completed');
  await dispatch(f.s, f.dispatcher, 'p');
  const d = f.s.get('delivery', f.delivery.delivery_id), r = f.s.get('rpc-receipt', d.receipt_id);
  assert.equal(r.state, 'consumed'); assert.equal(r.action, 'dependency_resolved');
  assert.equal(r.attempt, 1); assert.equal(f.sent.filter(x => x.type === 'prompt').length, 1);
  assert.equal(f.s.all('rpc-tool').length, 1); assert.equal(f.s.all('rpc-tool')[0].outcome, 'confirmed');
  assert.equal(f.s.get('task', 'task').artifacts.length, 0);
  const again = await handleManagedRequest(f.s, f.host, 'p', f.dev.address, f.endpoint,
    { token: f.endpoint.token, command: 'dispatch', delivery_id: d.delivery_id });
  assert.equal(again.no_send, true); assert.equal(f.sent.filter(x => x.type === 'prompt').length, 1);
});

test('managed dependency can consume its separately qualified exact-file write', async t => {
  const f = setup(t, 'completed', 'write');
  await dispatch(f.s,f.dispatcher,'p');
  const d = f.s.get('delivery',f.delivery.delivery_id), receipt = f.s.get('rpc-receipt',d.receipt_id);
  assert.equal(receipt.state,'consumed');
  assert.equal(readFileSync(f.file,'utf8'),'scoped write completed');
  assert.equal(f.s.all('rpc-tool')[0].tool,'write'); assert.equal(f.s.all('rpc-tool')[0].outcome,'confirmed');
  assert.equal(f.sent.filter(x => x.type === 'prompt').length,1); assert.equal(f.core(),0);
  f.s.releaseForTask(d.task_id, d.project_id, d.delivery_id);
  assert.equal(f.s.get('reservation', 'p:task').active, false);
});

for (const change of ['qualification','no-tools','epoch','revision','contract','owner','waiting','coverage','scope','pipe','session','relay','disabled','pause']) {
  test(`dependency recovery refuses ${change} without a run, receipt or transport submission`, async t => {
    const f = setup(t), p = f.s.get('project','p'), task = f.s.get('task','task'), b = f.s.get('rpc-binding',`p:${f.dev.address}`);
    if (change === 'qualification') p.capabilities.omp.facts['tool:read'].status = 'unknown';
    if (change === 'no-tools') { b.no_tools = true; b.managed_tool = false; }
    if (change === 'epoch') p.control_epoch++;
    if (change === 'revision') task.revision++;
    if (change === 'contract') task.contract.digest = 'b'.repeat(64);
    if (change === 'owner') task.owner = f.pm.address;
    if (change === 'waiting') task.questions = [{ question_id:'synthetic-pending',member:f.dev,open_revision:task.revision,
      state:'pending',source:'synthetic:question' }];
    if (change === 'coverage') task.input_coverage = 'unknown';
    if (change === 'scope') b.read_file = join(task.contract.body.resource_root,'other.txt');
    if (change === 'pipe') b.rpc_pid++;
    if (change === 'session') b.session_id = 'wrong-session';
    if (change === 'relay') b.endpoint.token = 'replaced';
    if (change === 'disabled') p.enabled = false;
    if (change === 'pause') p.paused = true;
    f.s.put('project','p',p); f.s.put('task','task',task); f.s.put('rpc-binding',`p:${f.dev.address}`,b);
    await dispatch(f.s,f.dispatcher,'p');
    const after = f.s.get('delivery',f.delivery.delivery_id);
    assert.notEqual(after.state,'claimed'); assert.equal(after.run_id,null);
    assert.equal(f.s.all('rpc-receipt').length,0); assert.equal(f.sent.length,0); assert.equal(f.core(),0);
    assert.deepEqual(f.s.get('task','task'),task);
    f.reopen(); await dispatch(f.s,f.dispatcher,'p');
    assert.deepEqual(f.s.get('delivery',after.delivery_id),after);
    assert.equal(f.sent.length,0);
  });
}

test('interruption after atomic claim already has the one prepared receipt and never submits twice', async t => {
  const f = setup(t);
  f.child.stdin.write = () => {
    const d = f.s.get('delivery',f.delivery.delivery_id);
    assert.equal(d.state,'claimed');
    const receipt = f.s.get('rpc-receipt',d.receipt_id);
    assert.equal(receipt.state,'prepared'); assert.equal(receipt.run_id,d.run_id);
    assert.equal(receipt.action,'dependency_resolved');
    throw new Error('synthetic transport interrupted before state response');
  };
  await dispatch(f.s,f.dispatcher,'p');
  const d = f.s.get('delivery',f.delivery.delivery_id), receipt = f.s.get('rpc-receipt',d.receipt_id);
  assert.equal(d.state,'claimed'); assert.equal(receipt.state,'unknown'); assert.equal(receipt.attempt,0);
  assert.equal(f.s.get('task','task').runs.at(-1).end_reason.reason,'unknown');
  assert.equal(f.sent.length,0);
  f.reopen(); await dispatch(f.s,f.host,'p');
  assert.deepEqual(f.s.get('rpc-receipt',receipt.receipt_id),receipt);
  assert.equal(f.s.all('rpc-receipt').length,1); assert.equal(f.sent.length,0);
});

test('binding replacement between claim and the prompt preserves receipt and refuses submission', async t => {
  const f = setup(t), original = f.child.stdin.write.bind(f.child.stdin);
  f.child.stdin.write = bytes => {
    const frame = JSON.parse(bytes.toString());
    if (frame.type === 'get_state') {
      const b = f.s.get('rpc-binding',`p:${f.dev.address}`);
      b.endpoint.token = 'replacement-after-claim'; f.s.put('rpc-binding',`p:${f.dev.address}`,b);
    }
    return original(bytes);
  };
  await dispatch(f.s,f.dispatcher,'p');
  const d = f.s.get('delivery',f.delivery.delivery_id), receipt = f.s.get('rpc-receipt',d.receipt_id);
  assert.equal(d.state,'claimed'); assert.equal(receipt.attempt,0);
  assert.notEqual(receipt.state,'consumed'); assert.equal(f.sent.filter(x => x.type === 'prompt').length,0);
  assert.equal(f.s.all('rpc-receipt').length,1);
});

test('serialized claim fields cannot grant exclusive pipe ownership', t => {
  const f = setup(t), d = f.s.dispatchUpdate(f.delivery.delivery_id,'dispatching');
  const before = f.s.get('task','task');
  assert.throws(() => f.call('claim',{ task_id:'task',expected_revision:before.revision,delivery_id:d.delivery_id,
    managed:true,rpc_owner:true,relay_pid:process.pid,rpc_pid:f.child.pid }), /pre_send_hold/);
  assert.deepEqual(f.s.get('task','task'),before);
  assert.equal(f.s.get('delivery',d.delivery_id).state,'dispatching');
  assert.equal(f.s.all('rpc-receipt').length,0); assert.equal(f.sent.length,0);
});

