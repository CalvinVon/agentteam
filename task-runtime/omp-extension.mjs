import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { inputJournalPath, readInputJournal } from './input-journal.mjs';
import { displayBrief } from './question-brief.mjs';

// Keep the host's structured result intact. Only the text goes into the model conversation.
function modelResult(command, task) {
  if (command !== 'claim' && command !== 'deliver' && command !== 'review') return task;
  const { project_id, task_id, revision, state, current_run_id, review_binding } = task;
  const receipt = { project_id, task_id, revision, state, current_run_id };
  if (command === 'claim') {
    const { purpose, control_epoch, delivery_id, dependency_id, dependency_version, resolved_inputs, legacy_incomplete } = task.runs.at(-1);
    return { ...receipt, purpose, control_epoch, delivery_id, dependency_id, dependency_version, review_binding,
      resolved_inputs: resolved_inputs?.length ? resolved_inputs : undefined, legacy_incomplete };
  }
  if (command === 'deliver') {
    const { version, output_key, sha256, remaining, legacy_incomplete } = task.artifacts.at(-1);
    return { ...receipt, version, output_key, sha256, remaining_count: remaining.length, legacy_incomplete };
  }
  const { version, result, event_id } = task.reviews.at(-1);
  return { ...receipt, version, result, event_id, notify_parent_result: task.notify_parent_result };
}

// Explicit per-session installation; no global settings or host permission changes.
export default function taskRuntime(pi) {
  const database = process.env.HERDR_TASK_DB, project_id = process.env.HERDR_TASK_PROJECT;
  if (!database || !project_id) throw new Error('HERDR_TASK_DB and HERDR_TASK_PROJECT are required');
  let restrictedTools = process.env.HERDR_TASK_TOOLS?.split(',').map(name => name.trim());
  if (restrictedTools && (!restrictedTools.length || restrictedTools.some(name => !['read', 'bash', 'write', 'edit', 'grep', 'glob', 'task_file_read', 'task_file_write', 'task_check', 'task_shell', 'task_design'].includes(name)))) throw new Error('HERDR_TASK_TOOLS contains an unsupported tool');
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const adapterHash = createHash('sha256');
  for (const name of ['omp-extension.mjs', 'cli.mjs', 'store.mjs', 'board.mjs', 'discussion.mjs', 'swarm.mjs', 'lead.mjs', 'hosts.mjs', 'runner.mjs', 'input-journal.mjs', 'question-brief.mjs', 'question-materials.mjs', 'first-chain-files.mjs', 'first-chain-files.spec.json', 'g234-cc03-files.spec.json', 'contracts.mjs', 'task-read.mjs', 'context.mjs', 'leader-control.mjs', 'task-reader.mjs', 'leader-grant.mjs', 'rpc-tool-reconciliation.mjs', 'rpc-receipts.mjs']) adapterHash.update(readFileSync(new URL(name, import.meta.url)));
  for (const name of ['research.mjs', 'research-worker.mjs']) adapterHash.update(readFileSync(new URL(name, import.meta.url)));
  const adapter_hash = adapterHash.digest('hex');
  let session, sessionFile, journal, bound = false;
  let settlementTimer, settlementId;
  const pending = [];
  const invoke = (command, fields = {}) => {
    const result = spawnSync('node', [cli, command, '--db', database], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
      input: JSON.stringify({ operation_id: randomUUID(), ...fields, project_id, native_session_id: session, native_pid: process.pid }) });
    if (result.error || result.status !== 0) throw new Error(result.error?.message ?? result.stderr.trim());
    return command === 'export' ? result.stdout : JSON.parse(result.stdout);
  };
  const recordFact = (kind, fields = {}) => {
    const operation_id = randomUUID(), source = `omp:${sessionFile}#${kind}:${randomUUID()}`;
    return { operation_id, source, result: invoke('native', { operation_id, kind, source, ...fields }) };
  };
  const record = (kind, fields = {}) => recordFact(kind, fields).result;
  const captureGate = (fact, ctx) => {
    try {
      const { issue } = invoke('issue-observe', { issue_id: `auto:${fact.operation_id}`, entry_id: `report:${fact.operation_id}`,
        title: `Runtime tool gate refusal`, type: 'blocker', source: fact.source, source_identity: `omp:${session}`,
        source_event_ref: fact.operation_id, source_problem_key: `gate:${fact.operation_id}`,
        body: 'A business tool was refused by the persistent runtime gate; manual review is required. No tool input is copied.',
        observation_kind: 'structured_failure', attribution: 'unknown' });
      if (issue.reported_by.role === 'pm' && !issue.task_ids.length)
        return `\n本地已记录权限阻塞 ${issue.issue_id}。用 task_runtime issue-show 核对后，issue-observe 沿用 issue_id、title、type、observation_kind、attribution 和全部 source 字段，补 task_id、新 entry_id 和 body。无需领取任务。`;
    } catch (error) { ctx.ui.notify(`Task runtime: failure metadata not recorded: ${error.message}`, 'error'); }
  };
  const recordGate = (ctx, fields) => {
    try { return captureGate(recordFact('gate', fields), ctx) ?? ''; }
    catch (error) { ctx.ui.notify(`Task runtime: gate metadata not recorded: ${error.message}`, 'error'); }
    return '';
  };
  const persist = events => {
    const inputs = events.filter(event => ['input', 'prompt'].includes(event.fields.kind));
    if (!inputs.length) { rmSync(journal, { force: true }); return; }
    const temporary = `${journal}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(inputs), { mode: 0o600, flush: true });
    renameSync(temporary, journal);
  };
  const flush = () => {
    let result;
    while (pending.length) {
      const event = pending[0];
      if (event.session !== session) throw new Error('Unpersisted native events belong to another session; restore that session before continuing');
      result = invoke('native', event.fields);
      persist(pending.slice(1));
      pending.shift();
    }
    return result;
  };
  const bind = ctx => {
    const current = ctx.sessionManager.getSessionId();
    if (session !== current) {
      if (pending.some(event => event.session !== current)) throw new Error('Unpersisted native events belong to another session; restore that session before continuing');
      const path = inputJournalPath(database, project_id, current);
      const saved = readInputJournal(path, current);
      pending.unshift(...saved);
      session = current; journal = path; bound = false;
    }
    sessionFile = ctx.sessionManager.getSessionFile();
    persist(pending);
    if (!bound) {
      const binding = record('session_start', { session_file: sessionFile, model: { provider: ctx.model?.provider, id: ctx.model?.id }, restricted_tools: restrictedTools, adapter_hash });
      restrictedTools = binding.restricted_tools ?? undefined;
      registerFileTools();
      const recovered = invoke('journal-recover'), merged = new Map();
      for (const event of [...recovered.snapshot.events.filter(e => e.session === session), ...pending]) {
        const id = event.fields.operation_id, prior = merged.get(id);
        if (prior && JSON.stringify(prior) !== JSON.stringify(event)) throw new Error('Conflicting pending input operation ID; parent must reconcile before execution');
        if (!recovered.acknowledged.includes(id)) merged.set(id, event);
      }
      pending.splice(0, pending.length, ...merged.values());
      persist(pending);
      bound = true;
    }
  };
  const observe = (ctx, kind, fields) => {
    if (kind === 'input' || kind === 'prompt') {
      let captured = null;
      if (bound && session === ctx.sessionManager.getSessionId()) {
        try { captured = invoke('capture-association'); }
        catch { /* An unavailable binding leaves this input unassigned. */ }
      }
      fields = { ...fields, captured };
    }
    pending.push({ session: ctx.sessionManager.getSessionId(), fields: {
      operation_id: randomUUID(), kind, source: `omp:${ctx.sessionManager.getSessionFile()}#${kind}:${randomUUID()}`, ...fields,
    } });
    try { bind(ctx); return flush(); }
    catch (error) { ctx.ui.notify(`Task runtime: ${error.message}; business tools remain blocked until native events persist`, 'error'); }
  };
  pi.on('session_start', async (_event, ctx) => {
    bound = false;
    try {
      if (restrictedTools) await pi.setActiveTools(['task_runtime']);
      bind(ctx);
      if (restrictedTools) await pi.setActiveTools(['task_runtime', ...restrictedTools]);
      flush();
    } catch (error) { ctx.ui.notify(`Task runtime: ${error.message}`, 'error'); }
  });
  pi.on('input', (event, ctx) => { observe(ctx, 'input', { text: event.text, input_source: event.source }); });
  pi.on('before_agent_start', (event, ctx) => {
    if (settlementTimer) ctx.clearTimer(settlementTimer);
    settlementTimer = undefined; settlementId = randomUUID();
    if (event.reason !== 'revive') observe(ctx, 'prompt', { text: event.prompt, input_source: 'before_agent_start; attribution unknown' });
  });
  pi.on('turn_end', (event, ctx) => { observe(ctx, 'turn_end', { stop_reason: event.message?.stopReason, settlement_id: settlementId }); });
  pi.on('agent_end', (event, ctx) => {
    const message = event.messages?.findLast(m => m.role === 'assistant');
    if (settlementTimer) ctx.clearTimer(settlementTimer);
    settlementTimer = undefined;
    settlementId = message?.stopReason === 'stop' ? settlementId ?? randomUUID() : undefined;
    const result = observe(ctx, 'agent_end', { stop_reason: message?.stopReason, settlement_id: settlementId });
    if (settlementId && !result?.runs) {
      const id = settlementId, stoppedSession = ctx.sessionManager.getSessionId();
      settlementTimer = ctx.setTimeout(() => {
        if (!settlementTimer || settlementId !== id || ctx.sessionManager.getSessionId() !== stoppedSession) return;
        observe(ctx, 'settlement_timeout', { settlement_id: id });
        // Keep this cycle's ID until the late stop or the next turn. Timeout is not a terminal receipt.
        settlementTimer = undefined;
      }, 10000);
    } else { settlementId = undefined; }
  });
  pi.on('session_stop', (_event, ctx) => {
    const result = observe(ctx, 'session_stop', { settlement_id: settlementId, continuation: true });
    if (settlementTimer) {
      ctx.clearTimer(settlementTimer);
      settlementTimer = undefined; settlementId = undefined;
    }
    if (result?.continuation?.context) return { continue: true, additionalContext: result.continuation.context };
  });
  pi.on('session_compact', (_event, ctx) => { observe(ctx, 'compact'); });
  pi.on('session_shutdown', (_event, ctx) => { observe(ctx, 'session_shutdown'); bound = false; });
  pi.on('tool_call', (event, ctx) => {
    if (event.toolName === 'task_runtime') return;
    try {
      bind(ctx);
      flush();
      if (restrictedTools && !restrictedTools.includes(event.toolName)) {
        // A denied host diagnostic has no business effect. Record it locally without interrupting the run.
        if (event.toolName === 'report_issue') {
          const hint = recordGate(ctx, { tool_call_id: event.toolCallId, text: 'Blocked host diagnostic: report_issue' });
          return { block: true, reason: '外部诊断未发送。' + (hint || '请在原执行内核实实际证据，将差异写入自检或评审记录。') };
        }
        const hint = recordGate(ctx, { tool_call_id: event.toolCallId, parent_tool_call_id: event.parentToolCallId, blocked_tool: event.toolName, text: `Tool outside restricted session scope: ${event.toolName}` });
        return { block: true, reason: `TASK_RUNTIME_GATE: ${event.toolName} requires manual handling by the project parent${hint}` };
      }
      const admission = invoke('gate', { tool: event.toolName });
      record('tool_call', { tool_call_id: event.toolCallId, parent_tool_call_id: event.parentToolCallId, admission, track_settlement: true });
    } catch (error) {
      const hint = recordGate(ctx, { tool_call_id: event.toolCallId, parent_tool_call_id: event.parentToolCallId, text: `blocked ${event.toolName}: ${error.message}` });
      return { block: true, reason: `TASK_RUNTIME_GATE: ${error.message}${hint}` };
    }
  });
  pi.on('tool_result', (event, ctx) => {
    if (event.toolName !== 'task_runtime') observe(ctx, 'tool_result', { tool_call_id: event.toolCallId });
  });
  const z = pi.zod;
  if (restrictedTools?.includes('task_design')) pi.registerTool({
    name: 'task_design', label: '设计资料和逐版产物',
    description: 'path 为合同明列的仓库相对文件路径。省略 content 读取 UTF-8，提供 content 只新建设计产物，返修用新文件。',
    parameters: z.object({ path: z.string(), content: z.string().optional() }).strict(),
    async execute(_id, { path, content }, _signal, _onUpdate, ctx) {
      try {
        bind(ctx); flush();
        const { task_id, revision, run_id } = invoke('gate', { tool: 'task_design' });
        const task = invoke('show', { task_id });
        const { resource_root, resources, read_scope, write_scope } = task.contract.body;
        const file = resolve(resource_root, path), write = content !== undefined;
        if (task.revision !== revision || task.current_run_id !== run_id || !task.design
          || !path || relative(resource_root, file) !== path || !read_scope.includes(path)
          || path.split('/').some(part => part.startsWith('.')) || realpathSync(dirname(file)) !== dirname(file)
          || task.constraints.some(c => c.active && c.denied_actions?.includes(write ? 'write' : 'read'))
          || (write ? !resources.includes(path) || !write_scope.includes(path) : realpathSync(file) !== file)) throw new Error('design_scope');
        if (write) writeFileSync(file, content, { flag: 'wx', flush: true });
        return { content: [{ type: 'text', text: write ? path : readFileSync(file, 'utf8') }] };
      } catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }
    },
  });
  if (restrictedTools?.includes('task_shell')) pi.registerTool({
    name: 'task_shell', label: '研发本地自检',
    description: '在已领取任务的仓库内执行本地 Bash 命令。可用系统工具、Node 和 Python。无网络或宿主控制通道，禁止启动智能体。',
    parameters: z.object({ command: z.string() }).strict(),
    async execute(_id, { command }, _signal, _onUpdate, ctx) {
      let temp;
      try {
        bind(ctx); flush();
        const { task_id } = invoke('gate', { tool: 'task_shell' });
        const { resource_root } = invoke('show', { task_id }).contract.body;
        temp = realpathSync(mkdtempSync(join(tmpdir(), 'agentteam-dev-')));
        const bins = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
        const executables = bins.flatMap(dir => ['node', 'npm', 'python3'].map(name => join(dir, name)))
          .filter(existsSync).map(file => realpathSync(file))
          .flatMap(file => file.includes('/Python.framework/') ? [file, resolve(file, '../../Resources/Python.app/Contents/MacOS/Python')] : [file])
          .map(file => `(literal ${JSON.stringify(file)})`).join(' ');
        // Descendants inherit the profile, including commands inside project scripts and subprocesses.
        const profile = `(version 1)(deny default)(allow file-read* sysctl-read process-fork)
          (allow process-exec (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/libexec") (subpath "/System")
            (subpath "/Library/Developer/CommandLineTools") ${executables})
          (allow file-write* (literal "/dev/null") (subpath ${JSON.stringify(temp)}) (subpath ${JSON.stringify(resource_root)}))`;
        const result = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/bash', '--noprofile', '--norc', '-c', command], {
          cwd: resource_root, env: { PATH: bins.join(':'), HOME: temp, TMPDIR: temp, LANG: 'en_US.UTF-8' },
          encoding: 'utf8', timeout: 90000, maxBuffer: 1024 * 1024,
        });
        if (result.error) throw result.error;
        return { content: [{ type: 'text', text: `exit=${result.status ?? result.signal}\n${result.stdout}${result.stderr}` }], isError: result.status !== 0 };
      } catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }
      finally { if (temp) rmSync(temp, { recursive: true, force: true }); }
    },
  });
  if (restrictedTools?.includes('task_check')) pi.registerTool({
    name: 'task_check', label: '独验合成测试',
    description: '仅限已领取评审且合同允许 python-test v1。运行一个合同读取范围内的 Python 测试文件。原单增补的只读依赖不能作为测试入口。无网络，仅临时目录可写，不接受脚本正文或 Shell 参数。',
    parameters: z.object({ path: z.string() }).strict(),
    async execute(_id, { path }, _signal, _onUpdate, ctx) {
      let temp;
      try {
        bind(ctx); flush();
        const { task_id, revision, control_epoch, run_id, review_read_paths = [] } = invoke('gate', { tool: 'task_check' });
        const task = invoke('show', { task_id });
        if (task.revision !== revision || task.control_epoch !== control_epoch || task.current_run_id !== run_id) throw Error('stale_execution');
        const { resource_root, read_scope } = task.contract.body;
        const file = realpathSync(resolve(resource_root, path)), rel = relative(resource_root, file);
        if (isAbsolute(path) || rel.startsWith('../') || !rel.endsWith('.py') || !read_scope.some(s => s === '.' || rel === s || rel.startsWith(s + '/'))) throw Error('test_scope');
        const python = ['/opt/homebrew/bin/python3','/usr/local/bin/python3','/usr/bin/python3'].find(p => existsSync(p));
        if (!python) throw Error('Python 3 unavailable');
        temp = realpathSync(mkdtempSync(join(tmpdir(), 'agentteam-check-')));
        const reads = [
          ...read_scope.map(s => `(subpath ${JSON.stringify(resolve(resource_root, s))})`),
          ...review_read_paths.map(s => `(literal ${JSON.stringify(resolve(resource_root, s))})`),
        ].join(' ');
        // macOS framework Python execs its bundled interpreter after the loader inspects the root directory.
        const executable = realpathSync(python), framework = resolve(executable, '../../Resources/Python.app/Contents/MacOS/Python');
        const profile = `(version 1)(deny default)(allow process-exec (literal ${JSON.stringify(executable)}) (literal ${JSON.stringify(framework)}))
          (allow sysctl-read file-read-metadata)(allow file-read* (literal "/") (subpath "/System") (subpath "/usr") (subpath "/Library/Frameworks")
          (subpath "/opt/homebrew") (subpath "/private/etc") (literal "/dev/urandom") (literal "/dev/null") ${reads})
          (allow file-read* file-write* (subpath ${JSON.stringify(temp)}))`;
        const result = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, python, '-IB', file], {
          cwd: resource_root, env: { HOME: temp, TMPDIR: temp, LANG: 'en_US.UTF-8' }, encoding: 'utf8', timeout: 30000, maxBuffer: 262144,
        });
        if (result.error) throw result.error;
        return { content: [{ type: 'text', text: `exit=${result.status ?? result.signal}\n${result.stdout}${result.stderr}` }], isError: result.status !== 0 };
      } catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }
      finally { if (temp) rmSync(temp, { recursive: true, force: true }); }
    },
  });
  const registeredFileTools = new Set();
  const registerFileTools = () => {
    for (const name of ['task_file_read', 'task_file_write']) {
      if (!restrictedTools?.includes(name) || registeredFileTools.has(name)) continue;
      const write = name === 'task_file_write';
      pi.registerTool({ name, label: write ? '创建固定产物' : '读取固定输入',
        description: write ? '按固定逻辑键一次创建完整 UTF-8 产物；不能编辑或覆盖。' : '按固定逻辑键读取完整文本或固定 PNG 元数据。',
        parameters: z.object({ file_key: z.string(), ...(write ? { content: z.string() } : {}) }).strict(),
        async execute(_id, params, _signal, _onUpdate, ctx) {
          try {
            const fields = write ? ['file_key', 'content'] : ['file_key'];
            if (!params || Object.keys(params).length !== fields.length || fields.some(key => typeof params[key] !== 'string')) throw new Error('file_request');
            bind(ctx); flush();
            const value = invoke(write ? 'file-write' : 'file-read', params);
            return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value };
          } catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }
        },
      });
      registeredFileTools.add(name);
    }
  };
  pi.registerTool({
    name: 'task_runtime', label: 'Persistent task',
    description: 'Read or update the bound persistent task. claim before business tools; pass exact revision/epoch/run/delivery. claim/deliver/review return receipts. Use show with task_id for details, add run_id for the contract snapshot. review requires evidence text, result pass/fail/partial and covered as exact acceptance strings. This lifecycle tool remains available while paused; role checks still apply. coordinate: explicitly return execution with request.disposition="return_to_owner"; read coordination.delivery_id and let the Owner claim that coordinate_work ID. Omitting disposition only records the coordination result. 决定材料未齐时 question 只登记。原负责人读完材料并核对依据未变后，首次呈现只传 present_prepared:true、task_id、question_id、原 run_id、open_revision、question_epoch、brief_digest、scope 和已核任务 expected_revision。修订冲突须重新核对。'
      + ' 当前 parent 用 review-read-grant 传 task_id、expected_revision、control_epoch、version、issue_id、issue_revision 和 paths（仓库相对单文件数组）。原 QA 按新 delivery_id 以 pull:true 重新申请输入审批并领取。仅 task_check 增读这些文件。'
      + ' 项目 PM 无需 run 即可上报任务权限阻塞。已有门禁档案按提示用 issue-observe 关联。手工用 issue-create 传 type:"blocker"、task_id、expected_revision:0、issue_id、entry_id、title、body、source、source_identity、source_event_ref、source_problem_key。重试沿用原来源键。',
    parameters: z.object({ command: z.enum(['show', 'research-request', 'research-run', 'research-review', 'board-update', 'board-check', 'board-grant', 'board-ack', 'discuss', 'subscribe', 'swarm-open', 'swarm-integrate', 'swarm-cancel', 'context', 'backup', 'claim', 'deliver', 'review', 'review-read-grant', 'constraint', 'pause', 'resume', 'cancel', 'enable', 'disable', 'activate', 'restore-parent', 'handoff', 'rebind', 'capability', 'recover', 'operation', 'coverage', 'input-await', 'input-approve', 'result-confirm', 'wait', 'satisfy', 'coordinate', 'progress', 'end', 'create', 'redeliver', 'question', 'issue-observe', 'issue-create', 'issue-update', 'issue-list', 'issue-show', 'graph-set', 'replan', 'decision-submit', 'decision-consume', 'exception-list', 'assign']), request: z.string().describe('JSON object. research-request 传 topic、question、expected_revision:0、control_epoch，成员另传本人 task_id 和 run_id。总监 show {"research":true} 查额度后 research-run 传 topic、expected_revision、budget_revision、control_epoch、sources 编号数组、tokens、seconds、cost_minor（美分）。research-review 传 topic、expected_revision、control_epoch、run_id、result (accept/reject)、evidence。show 传 research:true 和 keyword 查已采纳结论。') }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      try {
        let value;
        if (params.command === 'restore-parent') {
          session = ctx.sessionManager.getSessionId(); sessionFile = ctx.sessionManager.getSessionFile();
          value = invoke(params.command, { ...JSON.parse(params.request), session_file: sessionFile });
          session = undefined; bound = false;
        } else {
          bind(ctx); flush();
          const input = JSON.parse(params.request);
          if (params.command === 'input-await' || params.command === 'research-run') {
            const request = Buffer.from(JSON.stringify({ operation_id: randomUUID(), ...input,
              project_id, native_session_id: session, native_pid: process.pid })).toString('base64url');
            value = await new Promise((resolve, reject) => {
              execFile('node', [cli, params.command, '--db', database, '--request', request], { signal: signal ?? undefined, encoding: 'utf8' },
                (error, stdout, stderr) => {
                  if (error) { reject(new Error(stderr.trim() || (signal?.aborted ? `${params.command}: cancelled` : error.code))); return; }
                  try { resolve(JSON.parse(stdout)); } catch (failure) { reject(failure); }
                });
            });
          } else if (params.command !== 'question') {
            value = invoke(params.command, input);
            if (params.command === 'claim' && input.pull && value.state === 'review') {
              const run = value.runs.at(-1);
              value.review_binding = { run_id: run.run_id, delivery_id: run.delivery_id, version: value.artifacts.at(-1).version,
                matches_request: run.run_id === value.current_run_id && run.purpose === 'review' && run.state === 'running'
                  && run.member.session_id === session && run.delivery_id === input.delivery_id && value.task_id === input.task_id
                  && run.control_epoch === input.control_epoch && run.baseline === input.expected_revision };
            }
          } else {
            const prior = invoke('show', { task_id: input.task_id });
            const existing = prior.questions?.find(q => q.question_id === input.question_id);
            if (Object.hasOwn(input, 'present_prepared')) {
              if (!existing || existing.brief?.resume?.material_use !== 'decision') throw new Error('question_identity: 未找到原决定问题');
              const { expected_revision, ...version } = input;
              const expected = { present_prepared: true, task_id: prior.task_id, question_id: existing.question_id,
                run_id: existing.run_id, open_revision: existing.open_revision, question_epoch: existing.control_epoch,
                brief_digest: existing.brief_digest, scope: existing.brief.scope };
              if (!Number.isSafeInteger(expected_revision) || Object.keys(version).length !== Object.keys(expected).length
                || Object.keys(expected).some(key => version[key] !== expected[key]))
                throw new Error('question_version: 只能提交原题的完整版本、范围和已核任务修订');
              if (existing.state !== 'prepared' || existing.attempt !== 0 || existing.host_request_id !== undefined)
                throw new Error('question_state: 请核对原呈现请求，不重复提问');
              if (expected_revision !== prior.revision) throw new Error('conflict: 请原负责人重新核对任务和决定材料');
            }
            if (existing && !input.present_prepared) value = prior;
            else {
              const project = invoke('show');
              const columns = process.stdout.columns ?? process.stderr.columns;
              const display_columns = columns ?? 80;
              const opened = existing ? prior : invoke('question-open', { ...input, display_columns });
              const q = existing ?? opened.questions.find(q => q.question_id === input.question_id);
              if (!existing && q.brief.resume?.material_use === 'decision' && opened.dependencies[0].state !== 'satisfied') {
                const waiting = { ...opened, waiting_for_material: q.brief.resume.dependency_id };
                return { content: [{ type: 'text', text: JSON.stringify(waiting) }], details: waiting };
              }
              if (!ctx.hasUI || typeof ctx.ui.input !== 'function' || project.mode === 'live' && !columns || signal?.aborted)
                throw new Error('当前无法显示原生问答，已保留原问题待核对');
              const prompt = displayBrief(q.brief, display_columns, q.publication?.title, q.change);
              const host_request_id = `omp-tool:${session}:${_id}`;
              const update = (command, fields = {}) => invoke(command, { task_id: input.task_id, question_id: q.question_id,
                run_id: q.run_id, open_revision: q.open_revision, question_epoch: q.control_epoch, brief_digest: q.brief_digest,
                scope: q.brief.scope, control_epoch: invoke('show').control_epoch, host_request_id,
                source: `omp:${sessionFile}#question:${_id}:${command}`, ...fields });
              update('question-present', { display_columns, ...(existing ? { expected_revision: input.expected_revision } : {}) });
              const label = q.file_review && project.mode === 'live' ? q.file_review : null;
              const setLabel = path => {
                const result = spawnSync('hc', ['label', '--json', q.member.address, `${label.key}=${path}`],
                  { encoding: 'utf8', timeout: 10000 });
                if (result.error || result.status !== 0) throw new Error('Files 审核标签请求失败，原问题保持待答');
              };
              if (label) {
                try { setLabel(label.path); }
                catch (error) { update('question-unknown', { unavailable: true, reason: error.message }); throw error; }
              }
              let answer;
              try {
                const response = ctx.ui.input(prompt);
                update('question-pending', { files_requested: !!label });
                answer = await response;
              } catch (error) {
                update('question-unknown', { reason: error.message }); throw error;
              }
              value = typeof answer === 'string' && !signal?.aborted ? update('question-answer', { answer })
                : update('question-unknown', { cancelled: true, reason: '原生问答结束，未收到答复' });
              const settled = value.questions.find(row => row.question_id === q.question_id);
              if (label && ['answered', 'cancelled', 'superseded'].includes(settled.state)) {
                try { setLabel(''); }
                catch (error) { ctx.ui.notify(error.message, 'error'); }
              }
            }
          }
        }
        return { content: [{ type: 'text', text: JSON.stringify(modelResult(params.command, value)) }], details: value };
      } catch (error) {
        return { content: [{ type: 'text', text: error.message }], isError: true };
      }
    },
  });
}
