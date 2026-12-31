#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { awaitInputApproval } from './input-journal.mjs';
import { TaskStore, requireThat, sameIdentity } from './store.mjs';
import { readTask, readIssues } from './task-read.mjs';
import { CoreHost, checkExecution } from './hosts.mjs';
import { handleLeaderRequest } from './leader-control.mjs';
import { reconcileRpcTool, reconcileRpcToolCompleteness } from './rpc-tool-reconciliation.mjs';

const [command, ...args] = process.argv.slice(2);
if (!command || command === '--help') {
  console.log('Usage: node task-runtime/cli.mjs <init|create|claim|deliver|review|constraint|pause|resume|cancel|enable|disable|activate|import|backup|redeliver|show|export|context|capability|rebind|restore-parent|handoff|operation|coverage|recover|rpc-bind|rpc-settle> [--db PATH] [--input JSON_FILE]\nJSON request from stdin by default. Mutations require operation_id, actor (bound identity), project_id, expected_revision and control_epoch. show/export require project_id; show accepts task_id. backup requires parent actor and destination; import requires disabled project, source, source_version and tasks. activate requires parent and matching live native bindings; scheduling stays disabled. restore-parent verifies an exited old parent and the…');
  console.log('Native adapters use native/gate with verified session and foreground PID. --request BASE64URL_JSON is the inline alternative to --input. Native identity and control checks still apply.');
  console.log('私有 offline 项目可用 show {board:true} 只读查看，board-update 批量更新本次执行的公开步骤，board-grant 控制摘要和提醒授权，board-check 单次核对，board-ack 仅标记已读。');
  console.log('私有 offline 协作可用 show 查询 lead、discussion、relations 或 swarm（单选，值为 true）。discuss、subscribe 只登记通信。swarm-open 由 parent 授权，沿用 claim、deliver 和 review，swarm-integrate 由原责任人整合，swarm-cancel 停止委派。');
  console.log('问答：OMP task_runtime command=question。question-open 接受 question、run_id、可选 brief v1、publication、file_review、supersedes/change。结构化回调绑定原 question_id、run_id、open_revision、question_epoch、host_request_id、brief_digest 和 scope。show 保留原问、答复及晚答，独立的用户授权核验沿用 decision-consume。');
  console.log('Issue journal: issue-create / issue-update (action append|candidate|wait|resolve|reopen), issue-list / issue-show (limit<=100, after cursor, literal keyword), issue-export. Queries require actual bound actor. Schema-1 upgrade: migrate with parent, destination backup, source, old_writers_stopped:true; unknown schemas refuse.');
  console.log('Task graph: graph-set accepts nodes (task IDs or {task_id,contract}), edges {from,to,input,output_key?,required_stage:delivered|accepted}; output_key defaults to input. Deliver accepts output_key; absent keys are inferred only for a single unambiguous producer output, otherwise graph edges remain unresolved. Scheduling must be disabled and cycles/unknown nodes/contract drift reject atomically. Downstream fixed input handoff uses action graph_input.');
  console.log('M38 合同：create 自动写 schema_version=1 正文；contract 可声明 inputs[{from,input,output_key,required_stage}]、outputs[{key,requirements}]、capabilities[{name,version}]、read_scope/write_scope。parent 在 disabled、ready 且无在途效果时 replan，支持 goal/acceptance/resources/contract/source；语义变化提升合同版本。deliver 对批准范围内的本地 artifact 原始字节算 SHA-256，可用 sha256 约束期望值；无可核字节不满足图。show 支持 task_id+run_id、task_id+delivery_id、task_id+output_key+version，旧缺证记录标 legacy_incomplete。');
  console.log('Decisions: decision-submit stores an unverified user-source fact; decision-consume requires bound parent, verified source evidence and project revision, applies constraints/conditions. exception-list returns deduplicated open parent exceptions.');
  console.log('Task assignment: create accepts responsible (stable technical owner) and owner (actual executor); parent assign changes responsible/executor only before work starts, preserving assignment history.');
  console.log('review-read-grant 仅当前 parent 可用。传 task_id、expected_revision、control_epoch、version、issue_id、issue_revision、paths（仓库相对单文件数组）。原 QA 按返回的 delivery_id 重新申请输入审批并主动领取。仅 task_check 可增读，原合同及写权限不变。');
  console.log('Local member rebind: rebind scope=member preserves epoch/switches and unrelated queued deliveries. Current parent supplies one same-session non-parent replacements mapping and member_pid/member_session_file; CLI verifies old finished endpoint and resumed native session. New endpoint requires session_start; unknown effects are not replayed.');
  console.log('Wait result binding: wait may include result:{task_id,run_id} for a same-project provider work run; condition stays manual. Provider satisfy uses the exact version and committed artifact as evidence, checking stored provenance even when the result arrived first. Without result, legacy manual evidence remains supported.');
  console.log('Native input approval: input-await takes task_id, expected_revision, control_epoch, timeout_ms and optional delivery_id. Parent show with pending_input_approvals lists current batches. Parent input-approve requires approval_id and fresh project-wide inputs/pending audit IDs. Claim with the returned approval_id and revision.');
  console.log('Parent result: create with notify_parent_result:true opts in. After a pass, native parent uses result-confirm with task/delivery IDs, review_event_id, version, current revision/epoch and the evidence source.');
  console.log('Leader interface v1: leader-inspect / leader-offer / leader-accept / leader-receipt currently refuse authority_unavailable before touching the database. No production authority/source adapter is registered; caller-provided keys, proofs or configuration do not enable these paths.');
  console.log('member-calibrate v1：adopted仅解除指定拓扑hold，admit准入新身份且保留旧义务。生产未登记授权/本人确认/拓扑与提交fence提供方，开库前拒绝authority_unavailable；请求、环境和文件引用不能注册来源。');
  console.log('rpc-tool-reconcile：当前合法 parent 提交原 receipt_id、tool_call_id 与 evidence_ref 核对历史工具终态；仅登记历史事实，不重发或升级 unknown receipt。当前无受保护的生产工具终态提供方，入口拒绝 tool_evidence_unavailable；请求、文件路径或环境变量不能登记提供方。');
  console.log('rpc-tool-reconcile-completeness：当前合法 parent 以原 receipt_id/tool_call_id、reconciliation_sha256、evidence_ref 和修订/代次追加准入闭合证明，保留原终态及完整性 false。无生产闭合来源时拒绝 tool_evidence_unavailable；不接受请求携带完整性布尔或原件。');
  console.log('coordinate 传 disposition:"return_to_owner" 交还原负责人，coordination.delivery_id 定位唯一 coordinate_work。停调度且从未发送时，负责人用 own_deliveries 核原单，以 pull:true 和原 ID 申请输入审批、领取。宿主已收件用原 ID 核准领取。未知效果先对账，受管 RPC 保留原单。');
  process.exit(0);
}
const leaderCommands = ['leader-inspect', 'leader-offer', 'leader-accept', 'leader-receipt', 'member-calibrate'];
let store;
try {
  requireThat(args.length % 2 === 0 && args.every((v, n) => n % 2 || ['--db', '--input', '--request'].includes(v)), 'invalid', 'unknown CLI option');
  const options = Object.fromEntries(Array.from({ length: args.length / 2 }, (_, n) => [args[n * 2], args[n * 2 + 1]]));
  const bytes = options['--request'] ? Buffer.from(options['--request'], 'base64url') : readFileSync(options['--input'] ?? 0);
  if (leaderCommands.includes(command)) {
    // 无受保护的生产提供方，不能由请求、环境或 CLI 参数登记适配器。
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const result = await handleLeaderRequest(raw, {}, command);
    console.log(JSON.stringify(result));
    process.exit(result.status === 'accepted' ? 0 : 1);
  }
  const input = JSON.parse(bytes.toString('utf8'));
  requireThat(!['add-designer', 'expand-lines'].includes(command) && (!command.startsWith('research-')
    || ['research-request', 'research-run', 'research-review'].includes(command)), 'host_only');
  // CLI 未登记生产域提供方；在打开控制库或业务目标前关闭文件读写和首链绑定。
  requireThat(!['file-read', 'file-write'].includes(command) && !(command === 'init' && input.file_access !== undefined), 'file_scope_unavailable');
  requireThat(/^[a-zA-Z0-9_-]+$/.test(input.project_id), 'invalid', 'safe project_id required');
  const path = options['--db'] ?? join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'herdr-agent-orchestration/projects', input.project_id, 'tasks.sqlite');
  const board = Object.hasOwn(input, 'board') || command.startsWith('board-');
  const view = ['lead', 'discussion', 'relations', 'swarm'].some(k => Object.hasOwn(input, k));
  const collaboration = view || ['discuss', 'subscribe'].includes(command) || command.startsWith('swarm-');
  store = board || collaboration ? TaskStore.openExisting(path) : new TaskStore(path);
  if ((board || collaboration) && command !== 'show') store.db.exec('PRAGMA busy_timeout=3000');
  const project = command === 'init' ? { ...input, mode: input.mode ?? 'live' } : store.get('project', input.project_id);
  if (board) requireThat(project?.mode === 'offline' && !input.rpc_session && !input.creation_ref && !input.file_output_key
    && (command === 'show' || !Object.hasOwn(input, 'board')), 'board_scope');
  if (collaboration) requireThat(project?.mode === 'offline' && !board && !input.rpc_session && !input.creation_ref && !input.file_output_key
    && (!view || command === 'show'), 'collaboration_scope');
  const ownDeliveries = Object.hasOwn(input, 'own_deliveries') || Object.hasOwn(input, 'handoff');
  if (ownDeliveries) requireThat(command === 'show' && !Object.hasOwn(input, 'actor') && !input.rpc_session, 'delivery_scope');
  if (Object.hasOwn(input, 'pull')) requireThat(['input-await', 'claim'].includes(command), 'delivery_scope');
  const pullCall = ownDeliveries || input.pull === true
    || command === 'input-approve' && store.get('input-approval', input.approval_id ?? '')?.pull
    || ['review', 'deliver'].includes(command) && store.get('task', input.task_id ?? '')?.runs.some(r => r.run_id === input.run_id && r.pull);
  if (command === 'restore-parent') {
    requireThat(project, 'unknown_project');
    const proof = await new CoreHost(store).parentRecovery(project, input);
    input.actor = proof.member; input.parent = proof.member;
    input.members = project.members.map(m => sameIdentity(m, project.parent) ? proof.member : m);
    input.replacements = [{ from: project.parent.address, to: proof.member.address }];
    input.recovery_proof = proof;
  } else if (input.rpc_session) {
    requireThat(command === 'show' && project?.mode === 'live' && !input.native_session_id, 'native_identity');
    input.actor = project.members.find(m => m.address === process.env.HC_TERMINAL_ID && m.session_id === input.rpc_session);
    requireThat(input.actor && input.rpc_pid === process.ppid, 'native_identity');
  } else if (input.native_session_id) {
    const member = project?.members.find(m => m.address === process.env.HC_TERMINAL_ID && m.session_id === input.native_session_id);
    requireThat(member, 'native_identity', 'native session is not bound to this project');
    input.actor = member;
    if ((command === 'issue-create' || command === 'issue-observe' && input.observation_kind === 'structured_failure' && input.task_id) && input.type === 'blocker'
      && member.harness === 'omp' && member.role === 'pm' && sameIdentity(member, project.parent) && input.run_id == null) {
      requireThat(input.native_pid === process.ppid, 'native_identity');
      if (input.control_epoch === undefined) input.control_epoch = project.control_epoch;
    } else if (['native', 'gate', 'issue-observe', 'decision-submit', 'decision-consume'].includes(command)) input.control_epoch = project.control_epoch;
  }
  // 交付时尚不知道 tester 会不会主动领取，先核普通停用项目的 OMP 作者与评审调用。
  const ordinary = project?.mode === 'live' && !project.enabled && !project.file_access && input.actor?.harness === 'omp'
    && ['claim', 'deliver', 'coordinate', 'redeliver'].includes(command) && !store.rpcBinding(project, input.actor) ? store.get('task', input.task_id ?? '') : null;
  const directOMP = pullCall || command === 'review-read-grant' && project?.mode === 'live'
    || command.startsWith('research-') || Object.hasOwn(input, 'research') || ordinary && ordinary.project_id === project.project_id
    && (['claim', 'deliver'].includes(command) && ['ready', 'active', 'review'].includes(ordinary.state)
      || ordinary.state === 'needs_coordination' && ordinary.reconciliation?.reason === 'tool_scope')
    && project.members.some(m => m.address === ordinary.reviewer && m.harness === 'omp');
  if (directOMP) {
    requireThat(input.native_session_id && input.native_pid === process.ppid, 'input_identity');
    store.approvalBinding(project, input.actor, input);
    requireThat(!project.member_holds?.some(row => sameIdentity(row.member, input.actor)), 'topology_mismatch');
  }
  if (command !== 'restore-parent' && (project?.mode !== 'offline' || command === 'activate')) {
    requireThat(process.env.HC_TERMINAL_ID === input.actor?.address, 'identity', 'caller terminal does not match actor');
    const host = new CoreHost(store);
    const [server, live] = await Promise.all([host.command(['server', 'status']), host.command(['get', input.actor.address])]);
    const managed = store.get('rpc-binding', `${project.project_id}:${input.actor.address}`)?.connected === true;
    const expectedCwd = input.actor.address === project.parent.address ? project.parent.cwd ?? project.repo : project.repo;
    requireThat(server.core.id === input.actor.core_id && live.created_ms === input.actor.created_ms && (managed || ['rpc-bind','init'].includes(command) || live.status?.app === input.actor.harness) && live.foreground?.cwd === expectedCwd, 'identity', 'live caller binding mismatch');
    if (input.actor.address !== project.parent.address && live.parent !== project.parent.address) {
      const observed = await host.inspect(store.member(project, input.actor), project);
      requireThat(!managed && observed.valid && observed.terminal_valid && observed.transport === 'native', 'identity', 'parent mismatch');
    }
    if (command === 'rpc-bind') requireThat(live.foreground?.pid === input.relay_pid, 'native_identity', 'RPC relay is not the terminal foreground process');
    if (input.rpc_pid !== undefined && ['gate', 'rpc-observe'].includes(command)) {
      const binding = store.rpcBinding(project, input.actor);
      requireThat((binding?.manual_only || binding?.managed_tool) && binding.rpc_pid === input.rpc_pid && process.ppid === input.rpc_pid
        && live.foreground?.pid === binding.relay_pid, 'native_identity', 'RPC gate caller must be the bound RPC child');
    }
    else if (command === 'native' || command === 'gate' || input.native_session_id) requireThat(live.foreground?.pid === input.native_pid, 'native_identity', 'native event producer is not the foreground process');
    if (['context','show','issue-list','issue-show','export','issue-export'].includes(command) && !input.native_session_id && !input.rpc_session)
      requireThat((await host.inspect(store.member(project, input.actor), project)).valid, 'native_identity', 'current reader session not verified');
    if (input.rpc_session) {
      const binding = store.rpcBinding(project, input.actor);
      requireThat((binding?.manual_only || binding?.managed_tool) && binding.rpc_pid === process.ppid
        && live.foreground?.pid === binding.relay_pid && input.tool_gate_hash === binding.tool_gate_hash, 'native_identity');
    }
    if (directOMP) {
      const current = await host.inspect(input.actor, project);
      requireThat(!managed && live.address === input.actor.address && current.source.address === input.actor.address
        && current.valid && current.terminal_valid && current.transport === 'native', 'native_identity');
    } else if (['claim', 'recover', 'rpc-settle', 'rpc-tool-reconcile', 'rpc-tool-reconcile-completeness'].includes(command)) requireThat((await host.inspect(input.actor, project)).valid, 'native_identity', 'live native or managed RPC session changed');
    if (command === 'activate') for (const member of store.participants(project)) requireThat((await host.inspect(member, { ...project, mode: 'live' })).valid, 'native_identity', `live native binding mismatch for ${member.address}`);
    if (command === 'end') input.native = false;
  }
  if (project?.mode === 'live' && input.actor?.harness === 'codex' && (['input-await', 'input-approve', 'result-confirm'].includes(command)
    || command === 'claim' && input.approval_id !== undefined)) {
    await new CoreHost(store).verifyCodexInputProducer(input.actor, project, input);
    // 尚无受保护的 hook→CLI 逐调用关联；同祖先、请求字段或历史日志均不能授予控制权。
    requireThat(false, 'input_source_unavailable', 'Codex lifecycle requires a protected per-call hook/CLI association');
  }
  if (project?.mode === 'live' && command.startsWith('question-')) {
    const structured = command === 'question-open' ? input.brief !== undefined
      : store.get('task', input.task_id ?? '')?.questions?.some(q => q.question_id === input.question_id && q.brief?.choices);
    if (structured) requireThat(input.native_session_id && input.native_pid === process.ppid, 'native_identity');
  }
  if (['input-await', 'input-approve', 'result-confirm'].includes(command)) {
    requireThat(input.native_session_id && input.native_pid === process.ppid, 'input_identity');
    store.approvalBinding(project, input.actor, input);
    if (command === 'input-approve' && project.mode === 'live') {
      const approval = store.get('input-approval', input.approval_id ?? '');
      requireThat(sameIdentity(project.parent, input.actor) && approval?.project_id === project.project_id
        && approval.state === 'pending', 'input_batch');
      const recipient = await new CoreHost(store).inspect(approval.member, project);
      requireThat(recipient.valid && (!approval.pull || recipient.terminal_valid && recipient.transport === 'native'
        && recipient.source.address === approval.member.address), 'input_identity');
    }
  }
  const waitForInput = async () => {
    const controller = new AbortController(), abort = () => controller.abort();
    process.once('SIGTERM', abort);
    try {
      const pending = store.execute(command, input), request = { ...input, approval_id: pending.approval_id };
      const result = await awaitInputApproval(path, {
        timeout_ms: Math.max(0, pending.expires_at - Date.now()), signal: controller.signal,
        readStatus: () => store.inputApprovalStatus(request),
        cancel: reason => store.execute('input-cancel', { ...request, operation_id: randomUUID(), reason,
          control_epoch: store.get('project', input.project_id).control_epoch }),
      });
      return { approval_id: result.approval_id, approval_ref: result.approval_ref, revision: result.revision };
    } finally { process.removeListener('SIGTERM', abort); }
  };
  if (command === 'journal-recover') {
    requireThat(input.native_session_id && input.native_pid === process.ppid && project.members.some(m => sameIdentity(m, input.actor)), 'native_identity');
    const recovered = store.pendingInputs(project.project_id);
    recovered.snapshot.events = recovered.snapshot.events.filter(e => e.session === input.native_session_id);
    console.log(JSON.stringify(recovered));
    process.exit(0);
  }
  if (['export', 'issue-export'].includes(command)) requireThat(sameIdentity(store.member(project, input.actor), project.parent), 'private_export');
  if (command === 'rebind' && input.scope === 'member') input.replacement_proof = await new CoreHost(store).memberReplacement(project, input);
  if (command === 'backup') requireThat(project && sameIdentity(store.member(project, input.actor), project.parent) && typeof input.destination === 'string' && input.destination.length, 'role_or_destination');
  if (command === 'capture-association') {
    requireThat(input.native_session_id && input.native_pid === process.ppid, 'native_identity');
    const binding = store.get('native', `${project.project_id}:${input.actor.address}`);
    requireThat(binding?.connected && binding.pid === process.ppid && sameIdentity(binding.member, input.actor), 'native_identity');
    const task = store.all('task').find(t => t.project_id === project.project_id && t.runs.some(r =>
      r.run_id === t.current_run_id && r.state === 'running' && sameIdentity(r.member, input.actor)));
    console.log(JSON.stringify(task ? { task_id: task.task_id, run_id: task.current_run_id } : null));
    process.exit(0);
  }
  let self;
  if (input.rpc_session) {
    const binding = store.rpcBinding(project, input.actor);
    const receipts = store.all('rpc-receipt').filter(r => r.project_id === project.project_id && sameIdentity(r.actor, input.actor)
      && r.session_id === input.rpc_session && r.pid === process.ppid && ['dispatched', 'accepted'].includes(r.state));
    requireThat(receipts.length === 1, 'rpc_receipt');
    const [receipt] = receipts, task = store.get('task', receipt.task_id);
    requireThat(task?.project_id === project.project_id && task.current_run_id === receipt.run_id
      && task.revision === receipt.revision && project.control_epoch === receipt.control_epoch, 'receipt_binding');
    self = { actor: input.actor, session_id: input.rpc_session,
      project: { parent: { address: project.parent.address }, enabled: project.enabled, control_epoch: project.control_epoch },
      binding: { restricted_tools: binding.restricted_tools, managed_tool: binding.managed_tool, read_file: binding.read_file, write_file: binding.write_file },
      receipt: { receipt_id: receipt.receipt_id, revision: receipt.revision } };
  }
  const result = command === 'input-await' ? await waitForInput()
    : command === 'research-run' ? await (await import('./research-worker.mjs')).runResearch(store, input)
    : command === 'show' ? (!ownDeliveries && (input.creation_ref || input.file_output_key) ? store.execute('file-show', input) : self ?? readTask(store, project, command, input))
    : command === 'context' ? readTask(store, project, command, input)
    : command === 'export' ? store.markdown(input.project_id)
    : command === 'gate' ? checkExecution(store, input.project_id, input.actor, input.tool)
    : ['issue-list','issue-show'].includes(command) ? readIssues(store, project, command, input)
    : command === 'issue-export' ? store.issueExport(input)
    : command === 'migrate' ? store.migrate(input)
    : command === 'rpc-tool-reconcile' ? reconcileRpcTool(store, input)
    : command === 'rpc-tool-reconcile-completeness' ? reconcileRpcToolCompleteness(store, input)
    : command === 'exception-list' ? store.openExceptions(input.project_id, input.actor)
    : command === 'backup' ? store.backup(input.destination) : store.execute(command, input);
  console.log(typeof result === 'string' ? result : JSON.stringify(result));
} catch (error) {
  if (leaderCommands.includes(command)) console.log(JSON.stringify({ v: 1, status: 'refused', code: 'denied' }));
  else console.error(JSON.stringify({ error: error.code ?? 'runtime', message: error.message }));
  process.exitCode = 1;
} finally { store?.close(); }
