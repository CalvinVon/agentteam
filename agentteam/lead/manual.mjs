// Each notice targets one seat. Only native sessions may change task facts.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, root } from './install.mjs';
import { hc, projectContext, projectFor, save } from './project.mjs';

const { TaskStore, sameIdentity, sameSessionLineage, seatKey, validFixedRoster } = await import(join(root, 'task-runtime/store.mjs'));
const { CoreHost } = await import(join(root, 'task-runtime/hosts.mjs'));
const { snapshot } = await import(join(root, 'task-runtime/board.mjs'));
const quietMs = 180000;
const taskId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;

// A quiet task alone says nothing about the other lines. Inspect hosts only after project-wide silence.
async function teamState(store, project, host) {
  const version = store.db.prepare('PRAGMA data_version');
  const before = version.get().data_version;
  const open = new Set(store.db.prepare(`SELECT json_extract(body,'$.task_ids[0]') AS task FROM records
    WHERE kind='issue' AND json_extract(body,'$.project_id')=? AND json_extract(body,'$.observation_kind')='review_failure'
    AND json_extract(body,'$.type')='defect' AND json_extract(body,'$.state') IN ('open','review')
    AND json_array_length(body,'$.task_ids')=1`).all(project.project_id).map(row => row.task));
  const rows = snapshot(store, project, Date.now()).filter(row => {
    if (row.state === 'done' && open.has(row.task_id)) {
      row.state = 'review_defects'; row.next_owner = row.reviewer;
    }
    return !['done', 'cancelled'].includes(row.state);
  });
  if (!rows.length) return { state: 'clear' };
  const tasks = rows.map(({ task_id, revision, state, next_owner, reason }) => ({ task_id, revision, state, next_owner, reason }));
  if (rows.every(row => row.reason === 'cycle')) return { state: 'stalled', reason: 'cycle', tasks };
  if (rows.some(row => row.state === 'unknown' || row.reason === 'unavailable')) return { state: 'unknown', tasks };
  if (rows.some(row => ['awaiting_approval', 'awaiting_receipt'].includes(row.state))) return { state: 'waiting', tasks };
  const { last } = store.db.prepare(`SELECT max(at) AS last FROM (
    SELECT json_extract(body,'$.occurred_at') AS at FROM events WHERE json_extract(body,'$.project_id')=?
    UNION ALL SELECT json_extract(body,'$.occurred_at') FROM records WHERE kind='native-event' AND json_extract(body,'$.project_id')=?
  )`).get(project.project_id, project.project_id);
  if (!last || Date.now() - last < quietMs) return { state: 'recent' };
  for (const member of project.members) {
    const binding = store.get('native', `${project.project_id}:${member.address}`);
    if (!binding?.connected || !sameIdentity(binding.member, member) || seatKey(binding.member) !== seatKey(member)
      || project.member_holds?.some(h => sameIdentity(h.member, member))) return { state: 'unknown', tasks };
  }
  const seats = await Promise.all(project.members.map(member => host.inspect(member, project).catch(() => null)));
  if (before !== version.get().data_version) return { state: 'recent' };
  if (seats.some((seat, i) => !seat?.valid || !seat.terminal_valid || seat.transport !== 'native'
    || seat.source.address !== project.members[i].address)) return { state: 'unknown' };
  if (rows.some(row => row.state === 'executing')) return { state: 'busy' };
  if (seats.some(seat => !['idle', 'done'].includes(seat.state))) return { state: 'busy' };
  return { state: 'stalled', reason: 'idle', tasks };
}

export async function swarm(ids) {
  check(ids.length >= 2 && ids.length <= 5 && ids.every(id => taskId.test(id)) && new Set(ids).size === ids.length,
    '请指定 2 至 5 个互不重复的已授权任务号。');
  const ctx = projectFor(), view = projectContext(ctx);
  check(view.lines >= ids.length && !view.paused && !view.enabled, '请核对项目编制及人工派发状态。');
  const store = TaskStore.openExisting(ctx.db);
  try {
    store.db.exec('PRAGMA query_only=ON; BEGIN');
    const project = store.get('project', ctx.project_id);
    const tasks = ids.map(id => store.get('task', id));
    check(project.revision === view.revision && tasks.every(task => task?.project_id === ctx.project_id && task.line && task.resources)
      && new Set(tasks.map(t => t.line)).size === ids.length && new Set(tasks.map(t => t.owner)).size === ids.length,
      '仅能并行推进不同线、不同负责人的已有原单。');
    check(!tasks.some((t, i) => tasks.slice(0, i).some(other => store.resourcesOverlap(store.resourceList(t), store.resourceList(other))))
      && !project.graph?.edges.some(e => ids.includes(e.from) && ids.includes(e.to)), '写入范围交叉或存在依赖，须按原单顺序推进。');
  } finally { store.close(); }
  const results = await Promise.allSettled(ids.map(id => followTask(ctx, view, '--run', id)));
  const tasks = results.map((result, i) => {
    if (result.status === 'fulfilled') return result.value;
    const error = result.reason;
    if (error.message.startsWith('AgentTeam ·')) return { task_id: ids[i], next: 'reconcile', reason: error.message };
    return { task_id: ids[i], next: 'error', code: error.code ?? 'runtime' };
  });
  return { mode: 'Swarm', tasks };
}

function started(receipt) {
  return receipt?.started === true && receipt.outcome !== 'not_sent' && receipt.status !== 'not_sent';
}

function hasReceipt(stamp) {
  try { return started(JSON.parse(readFileSync(stamp + '.receipt', 'utf8'))); }
  catch { return false; } // Unreadable evidence never permits a second send.
}

// Both subscriptions are wakeups only. Re-read the original facts before every action.
function waitForChange(database, until, changed, busy, dataVersion) {
  return new Promise((resolve, reject) => {
    let feed, wake, closed = false;
    const wal = database + '-wal';
    const watcher = watch(existsSync(wal) ? wal : database, schedule);
    // WAL events can precede commit or be coalesced. Sample before reading the corresponding facts.
    let version;
    const fallback = setInterval(() => inspect(), 10000);
    const timer = setTimeout(() => inspect(true), Math.max(0, until - Date.now()));
    function schedule() {
      wake ??= setTimeout(() => { wake = undefined; inspect(); }, 25);
    }
    function finish(value, error) {
      if (closed) return;
      closed = true;
      clearInterval(fallback); clearTimeout(timer); clearTimeout(wake); watcher.close(); feed?.kill();
      if (error) reject(error); else resolve(value);
    }
    function inspect(expired = false, checkSeat = false) {
      if (closed) return;
      try {
        const now = dataVersion.get().data_version;
        const updated = (expired || now !== version) && changed();
        if (updated || checkSeat && hc('get', busy).status?.state !== 'working') finish(true);
        else if (expired) finish(false);
        version = now;
      } catch (error) { finish(false, error); }
    }
    watcher.once('error', error => finish(false, error));
    if (busy) {
      feed = spawn('hc', ['events', '--terminal', busy, '--json'], { stdio: ['ignore', 'pipe', 'ignore'] });
      feed.stdout.on('data', () => inspect(false, true));
      feed.once('error', error => finish(false, error));
      feed.once('close', () => finish(false));
      // The member may have finished between inspection and subscription.
      feed.once('spawn', () => inspect(false, true));
    }
    schedule();
  });
}

export async function manual(action, id, goal, requestedLine, design = false) {
  check((action === '--stalls' || id && taskId.test(id)) && !process.env.AGENTTEAM_SEAT, '请从项目用户入口使用稳定的任务号。');
  const ctx = projectFor();
  return followTask(ctx, projectContext(ctx, goal === undefined), action, id, goal, requestedLine, design);
}

async function followTask(ctx, view, action, id, goal, requestedLine, design = false) {
  const research = action === '--research';
  // Alma stops a silent tool after 600 s. Yield a resumable result before the host cuts the stream.
  const follow = action === '--run';
  const deadline = Date.now() + (follow ? (process.stdout.isTTY ? 30 : 8) : 1) * 60000;
  check(view.mode === 'live' && !view.enabled && !view.paused, '请先核对原项目编制及人工派发状态。');
  if (goal !== undefined && !research) check(requestedLine === undefined ? view.lines === 1 : requestedLine <= view.lines,
    `请用 --line 指定项目中已有的线号（1 至 ${view.lines}）。`);
  const store = TaskStore.openExisting(ctx.db);
  try {
    store.db.exec('PRAGMA query_only=ON');
    const project = store.get('project', ctx.project_id), host = new CoreHost(store);
    check(validFixedRoster(project) && !project.file_access
      && project.revision === view.revision && project.control_epoch === view.control_epoch && !project.paused && !project.enabled, '项目或控制权已变化。');
    if (action === '--stalls') return await teamState(store, project, host);
    const task = () => {
      if (research) return null;
      const value = store.get('task', id);
      check(!value || value.project_id === ctx.project_id, '任务不属于当前项目。');
      return value;
    };
    const pending = () => !research && store.all('input-approval').find(a => a.project_id === project.project_id && a.task_id === id
      && a.state === 'pending' && a.control_epoch === project.control_epoch && sameIdentity(a.parent, project.parent) && Date.now() < a.expires_at);
    const defects = () => store.db.prepare(`SELECT id AS issue_id, json_extract(body,'$.revision') AS revision FROM records
      WHERE kind='issue' AND json_extract(body,'$.project_id')=? AND json_extract(body,'$.observation_kind')='review_failure'
      AND json_extract(body,'$.type')='defect' AND json_extract(body,'$.state') IN ('open','review')
      AND json_array_length(body,'$.task_ids')=1 AND json_extract(body,'$.task_ids[0]')=? ORDER BY id`).all(ctx.project_id, id);
    const summary = () => {
      const t = task(), run = t?.runs.at(-1), review = t?.reviews.at(-1);
      if (research) return { topic: id };
      return { task_id: id, ...(t?.design || design ? { design: true } : {}), ...(project.lines ? { line: t ? t.line ?? 1 : requestedLine } : {}), state: t?.state ?? 'not_created', revision: t?.revision, approval_pending: !!pending(),
        run: run && { role: run.member.role, purpose: run.purpose, state: run.state }, version: t?.artifacts.at(-1)?.version,
        review: review && { version: review.version, result: review.result }, confirmation_required: t?.notify_parent_result === true,
        open_review_defects: t?.state === 'done' ? defects().length : undefined };
    };
    if (action === '--progress') return summary();
    const dataVersion = store.db.prepare('PRAGMA data_version');
    const noticePath = key => join(ctx.state, createHash('sha256').update(JSON.stringify([id, key])).digest('hex') + '.manual');
    const original = noticePath('goal');
    if (!research && (project.lines || project.designer) && existsSync(original)) {
      const prior = JSON.parse(readFileSync(original, 'utf8'));
      if (project.lines && prior.line === undefined) {
        const legacy = task();
        if (legacy && legacy.line === undefined) prior.line = 1;
      }
      check(prior.id === id && prior.phase === 'goal' && (!project.lines || Number.isInteger(prior.line) && prior.line >= 1 && prior.line <= project.lines)
        && (requestedLine === undefined || requestedLine === (prior.line ?? 1)) && (goal === undefined || design === !!prior.design),
        '原建单通知的业务线不一致或职责已变，保留原任务。');
      requestedLine = prior.line; design = !!prior.design;
    }
    check(!(task()?.design ?? design) || project.designer, '尚未授权共享设计师。');
    const controlsChanged = member => {
      const p = store.get('project', ctx.project_id);
      return p.revision !== project.revision || p.control_epoch !== project.control_epoch || p.enabled || p.paused
        || member && p.member_holds?.some(h => sameIdentity(h.member, member));
    };
    const stop = next => follow ? { ...summary(), next } : summary();
    if (research) {
      check(view.research?.enabled && goal && goal.length <= 4000, '请先授权研究额度，并从标准输入提供简短课题。');
      check(!store.get('research', `${project.project_id}:${id}`), '已有同号课题，请用 --research-status 核对。');
      return await notify(null, null, null, 'research', noticePath('research'));
    }
    for (;;) {
      if (controlsChanged()) return stop('control_changed');
      const t = task(), last = t?.runs.at(-1), approval = pending();
      // A new goal never authorizes proceeding with a pre-existing task under the same ID.
      if (t && (project.lines && requestedLine !== undefined && (t.line ?? 1) !== requestedLine
        || existsSync(original) && !!t.design !== design)) return { ...summary(), next: 'reconcile' };
      if (goal !== undefined && t) return stop('inspect');
      if (t?.state === 'cancelled') return stop('cancelled');
      const closing = t?.state === 'done' && defects();
      if (closing) {
        const review = t.reviews.at(-1), artifact = t.artifacts.at(-1);
        const reviewer = project.members.find(m => m.address === t.reviewer);
        // Rebinding moves the current address. It never rewrites a signature or grants a new signer authority.
        if (review?.result !== 'pass' || review.version !== artifact?.version || artifact.remaining.length
          || t.current_run_id !== last?.run_id || !sameSessionLineage(review.reviewer, reviewer, project)
          || closing.length && !sameIdentity(review.reviewer, reviewer)
          || review.run_id !== last?.run_id || last.purpose !== 'review' || last.state !== 'completed'
          || !sameIdentity(last.member, review.reviewer) || review.reviewer.role !== 'tester' || t.owner === t.reviewer
          || !t.acceptance.every(item => review.covered.includes(item)) || t.runs.some(r => store.unsettledReason(r))) return stop('reconcile');
        if (!closing.length) {
          if (t.notify_parent_result && !store.all('delivery').some(d => d.project_id === ctx.project_id && d.task_id === id
            && d.action === 'parent_result' && d.state === 'fulfilled' && d.event_id === review.event_id && d.version === review.version
            && d.consumption?.review_event_id === review.event_id && d.consumption.version === review.version
            && sameIdentity(d.consumption.actor, d.recipient) && sameSessionLineage(d.recipient, project.parent, project))) return stop('confirmation_required');
          return stop('complete');
        }
      }
      if (follow && Date.now() >= deadline) return stop('resume');
      const approved = t?.input_approval_id && store.get('input-approval', t.input_approval_id);
      if (follow && t?.input_approval_id && (approved?.state !== 'approved' || approved.expires_at <= Date.now())) return stop('reconcile');
      const active = last?.state === 'running' || t?.input_approval_id;
      const phase = closing ? `defects-${last.run_id}` : approval ? `approval-${approval.approval_id}` : t ? `work-${t.revision}` : 'goal';
      const stamp = noticePath(phase), sent = existsSync(stamp);
      if (action === '--wait' && !sent && !active) return summary();
      if (follow && !t && !sent && goal === undefined) return stop('goal_required');
      if (follow && t && !active && !['ready','review','done','needs_coordination'].includes(t.state)) return stop('inspect');
      if (follow && !approval && t?.state === 'review' && last?.purpose === 'review' && last.recovery_from
        && last.state === 'completed') return stop('reconcile');
      const changed = () => controlsChanged() || task()?.revision !== t?.revision || pending()?.approval_id !== approval?.approval_id
        || closing && defects().length !== closing.length;
      let busy;
      if (action !== '--wait' && !active) {
        if (sent && !hasReceipt(stamp)) return { ...stop('reconcile'), notice: 'unknown' };
        if (sent && goal !== undefined) return { ...stop('inspect'), notice: 'already_requested' };
        if (!sent) {
          const result = await notify(t, approval, closing, phase, stamp);
          if (!follow || result.next) return result;
          if (result.notice === 'unknown') return { ...result, next: 'reconcile' };
          if (goal !== undefined && result.notice === 'already_requested') return { ...result, next: 'inspect' };
          if (result.notice === 'requested') goal = undefined;
          if (result.waiting_for) {
            if (result.host !== 'working') return { ...result, next: 'inspect' };
            busy = project.members.find(m => m.role === result.waiting_for && m.line === result.waiting_line).address;
          }
        } else if (!follow) return { ...summary(), notice: 'already_requested' };
      } else if (action === '--step') return summary();
      const until = Math.min(deadline, approval?.expires_at ?? approved?.expires_at ?? Infinity, Date.now() + quietMs);
      const woke = await waitForChange(ctx.db, until, changed, busy, dataVersion);
      if (!follow) return summary();
      if (!woke) {
        if (Date.now() >= deadline) return stop('resume');
        if (until === approval?.expires_at || until === approved?.expires_at) return stop('reconcile');
        const team = await teamState(store, project, host);
        if (changed()) continue;
        if (team.state === 'stalled') return { ...stop('stalled'), team };
        if (!active || team.state === 'unknown') return stop('inspect');
      }
    }

    async function notify(t, approval, closing, phase, stamp) {
      const last = t?.runs.at(-1);
      let member = project.parent, message;
      const key = `项目 ${ctx.project_id}，${research ? '课题' : '任务'} ${id}，控制代次 ${project.control_epoch}。${project.lines && !research ? `第 ${t ? t.line ?? 1 : requestedLine} 线，` : ''}禁止另开线程或转派`;
      if (research) {
        message = `${key}。仅总监用 task_runtime show {"research":true} 查范围和额度，按用户目标用 research-request 登记 topic、question、expected_revision:0、control_epoch。`
          + `核实范围后 research-run 带 topic、expected_revision、budget_revision（额度 revision）、control_epoch、sources（批准的资料编号数组）、tokens、seconds、cost_minor（美分）。`
          + `阅读本版结构化报告后 research-review 带 topic、expected_revision、control_epoch、run_id、result（accept 或 reject）和 evidence。费用不足或证据存疑时停止。\n${goal}`;
      } else if (goal !== undefined) {
        check(goal && goal.length <= 12000 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(goal), '请提供获权的目标、来源、边界及验收项。');
        message = `${key}。用户委托你作为 PM 正式建单。仅用 task_runtime show {"include_tasks":true} 查重。已有同一目标只报原单。`
          + `空列表允许首次 create，无需 claim。传 task_id、control_epoch、expected_revision:0、goal、source、acceptance 数组、resources 相对路径、`
          + `合同读写范围和能力、next_action。${project.lines ? `必须传数字 line:${requestedLine}，使用该线 QA。` : ''}`
          + (design ? '指定 design:true，owner 用项目 designer，reviewer 用验收线 tester。resources 明列每版设计文件，合同限定读写范围。'
            : 'owner 和 reviewer 分别用返回的 developer 和 tester 地址。')
          + `用 create 回执核对，不再重复查列表。冲突或缺字段才 show，不换号、不代领。\n${goal}`;
      } else if (closing) {
        const review = t.reviews.at(-1);
        member = project.members.find(m => m.address === t.reviewer);
        check(!approval && member?.role === 'tester' && sameIdentity(member, review.reviewer),
          '请先核对原 QA 的同版完整验收和执行状态。');
        const proof = { task_id: id, version: review.version, review_run_id: review.run_id };
        message = `${key}。任务已通过，仅请原 QA 本人用 task_runtime 处理退回档案 ${JSON.stringify(closing)}。`
          + `用 show 核对任务、本人同版 pass 和各次返修证据，用 issue-show 逐条核对上述编号和修订。仅对已由本次复验确认修复的缺陷逐条 issue-update，`
          + `传 control_epoch、issue_id、该档案的 expected_revision、唯一 entry_id、entry_type:"resolution"、action:"resolve"、result:"fixed"、`
          + `body、source 和 verifications:${JSON.stringify([proof])}。写清每项依据，再查原档案。若资料不足或修订变化，保留并报告。`
          + '不改其他档案，不重新领取或评审，不调用业务工具。';
      } else if (approval) {
        store.validateInputApproval(project, t, approval);
        message = `${key}，任务修订 ${t.revision}。PM 用 task_runtime show {"pending_input_approvals":true,"task_id":"${id}"} 核对批次 ${approval.approval_id}、本人和原交接。`
          + '同一控制代次和修订复用已核实的任务内容，缺失或变化才查原单，无需重查任务列表。'
          + '依次 show 全项目 audit:"inputs" 和 audit:"pending"，分别带 purpose 和不同的唯一 operation_id，不传 task_id。原始输入吻合且无待落盘输入才 input-approve，'
          + '传 task_id、approval_id、expected_revision、control_epoch、input_audit_id、pending_audit_id、source。不要代领或另发指令。';
        if (t.state === 'review' && last?.purpose === 'review' && last.state === 'completed')
          message += `这是原 QA 同版接续。请同时 show 核实原交接 ${last.delivery_id} 和原运行 ${last.run_id} 已结束且没有评审结论。`;
      } else if (t?.state === 'needs_coordination') {
        const requests = store.all('delivery').filter(d => d.project_id === ctx.project_id && d.task_id === id && d.action === 'reconcile'
          && !['superseded','fulfilled'].includes(d.state));
        const [d] = requests;
        check(requests.length === 1 && d.attempt === 0 && !d.host_evidence && !d.attempted_at && !d.run_id
          && t.reconciliation?.reason === 'tool_scope' && t.reconciliation.run_id === last?.run_id && last?.state === 'interrupted'
          && d.contract_digest === t.contract.digest && d.version === (t.artifacts.at(-1)?.version ?? null)
          && sameIdentity(d.rebound_recipient ?? d.recipient, member) && !t.runs.some(r => store.unsettledReason(r))
          && !store.all('delivery').some(row => row.task_id === id && ['dispatching','unknown','host_accepted'].includes(row.state)),
          '需由原主控先核清未结执行或不明回执，不补发。');
        const info = `${key}，当前修订 ${t.revision}，请用 task_runtime show 核对任务和原协调单 ${d.delivery_id}。`;
        if (d.state === 'held' && d.control_epoch < project.control_epoch && d.rebound_recipient) {
          check(!existsSync(noticePath(`work-${d.revision}`)), '原协调通知已有发送记录，先核清原请求，不跨代重发。');
          message = `${info}原主控同会话恢复，旧协调单跨代保留。核实 held 且从未发送、无未知效果后，仅用 redeliver 带原 delivery_id、task_id、expected_revision、control_epoch、evidence 关联新代协调单。本次止于核实新修订，不另建任务。`;
        } else {
          check(d.state === 'queued' && d.control_epoch === project.control_epoch && d.revision === t.revision, '原协调单需要核实。');
          message = `${info}本人先用该 delivery_id、task_id、expected_revision、control_epoch 执行 claim 领取协调。工具越界仍拒绝，禁止重放。核实原执行已中断、无未结效果后，用 coordinate 带同一 task_id、control_epoch、新 expected_revision、本人 run_id、source、next_action 和 disposition:"return_to_owner" 交回原研发。中断不算验收。要求原研发复核并交新版本新路径，范围外未测限制保留在证据及 check 中，remaining 只列合同内未完项。再由原 QA 独验。`;
        }
      } else {
        check(t, '尚未查到该任务，请核对 PM 原回执。');
        const review = t.state === 'review';
        member = project.members.find(m => m.address === (review ? t.reviewer : t.owner));
        check((review || t.state === 'ready') && member?.role === (review ? 'tester' : t.design ? 'designer' : 'developer')
          && (member.role === 'designer' || member.line === t.line) && t.owner !== t.reviewer,
          '当前状态或分工需要由 PM 核对。');
        const deliveries = store.all('delivery').filter(d => d.project_id === ctx.project_id && d.task_id === id
          && !['fulfilled','superseded'].includes(d.state));
        if ((project.lines || project.designer) && !last && project.graph?.edges.some(e => e.to === id) && !deliveries.some(d => d.action === 'graph_input'))
          return { ...summary(), next: 'wait_dependency' };
        if ((project.lines || project.designer) && store.reservationConflict(t, project.project_id)) return { ...summary(), next: 'wait_resource' };
        let instruction = '首次工作用 show 核对当前任务，无交接号，不填 pull 和 delivery_id。';
        if (last || deliveries.length) {
          const [d] = deliveries;
          if (deliveries.length === 1 && d.state === 'held' && d.control_epoch !== project.control_epoch)
            check(false, `原交接 ${d.delivery_id} 已暂挂，控制代次 ${d.control_epoch} 已变为 ${project.control_epoch}。请总监核对原单与投递回执，勿直接补发。`);
          check(deliveries.length === 1 && (review ? d.action === 'review' : ['repair','coordinate_work','graph_input','dependency_resolved'].includes(d.action)) && store.pullCurrent(project, t, d, member),
            '未找到可由本人主动领取的唯一原交接，请核对原单。');
          const version = d.action === 'graph_input' ? '领取后核对回执 resolved_inputs 中的上游版本和证据' : `版本 ${d.version}`;
          instruction = `一次 show {"task_id":"${id}","handoff":true} 核对 task 和 own_deliveries 中的 ${d.action} 原单 ${d.delivery_id}，${version}。若旧版仅返回任务，再查 show {"own_deliveries":true}。等待和领取都带 pull:true 和原 delivery_id。`;
          if (d.state === 'claimed') instruction += '原评审回合已自然结束但未登记结论。本次凭 resume_run_id 指向的原记录、同一交接号和新批准接续。';
          if (d.action === 'dependency_resolved' && t.questions?.length) instruction += '先核对原答复和材料，按决定传 resume_check，依据变化时停下交总监。';
        }
        const outcome = review ? '核对 review_binding.matches_request 和 version，领取后列表移除原单属正常。若合同授权 python-test，先用 task_check 逐文件实跑同版用例，再核源码。review 传同一 version、evidence（非空字符串）、covered（逐字列出已验 acceptance 原文的数组）、result。证据区分实跑与只读推演，完整通过才 pass，否则 fail 写清复现与返修依据'
          : '按合同先定位必要文件和行段，合并独立读取。自检后 deliver 传唯一 version、artifact（合同内逐版独立保留的真实文件路径）、check、remaining。remaining 只列合同内未完成事项，全部完成填 []。合同外未测范围写入 check 和证据文件。返修保留原版';
        message = `${key}，修订 ${t.revision}。本人用 task_runtime，${instruction}先 input-await 加 timeout_ms:180000 等 PM 核准，再 claim 带返回的 approval_id 和新 revision。`
          + `两次均传 task_id、control_epoch、expected_revision。领取后本回合按合同${outcome}。提交时带 task_id、control_epoch、最新 expected_revision、本人 run_id。输入变化或效果不明先对账。`;
      }
      if (!project.lines && !project.designer && !research) return send(member, message, t, approval, phase, stamp);
      // Several lines share the director. Serialize only the final host check and send to this one recipient.
      const lock = join(ctx.state, `${createHash('sha256').update(member.session_id).digest('hex')}.dispatch`);
      const until = Math.min(deadline, Date.now() + 5000);
      for (;;) {
        try { writeFileSync(lock, id, { flag: 'wx', mode: 0o600 }); break; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        if (Date.now() >= until) return { ...summary(), next: 'wait_member', waiting_for: member.role, waiting_line: member.line };
        await new Promise((resolve, reject) => {
          const watcher = watch(ctx.state, released);
          const timer = setTimeout(released, until - Date.now());
          watcher.once('error', error => { clearTimeout(timer); watcher.close(); reject(error); });
          function released() {
            if (existsSync(lock) && Date.now() < until) return;
            clearTimeout(timer); watcher.close(); resolve();
          }
          released();
        });
      }
      try { return await send(member, message, t, approval, phase, stamp); }
      finally { unlinkSync(lock); }
    }

    async function send(member, message, t, approval, phase, stamp) {
      const target = await host.inspect(member, project);
      check(target.valid && target.terminal_valid && target.transport === 'native' && member.harness === 'omp'
        && target.source.address === member.address && !store.rpcBinding(project, member), '本人原生通道不可用，保留原单。');
      const current = hc('get', member.address);
      const binding = store.get('native', `${ctx.project_id}:${member.address}`);
      check(current.state === 'live' && current.created_ms === member.created_ms && current.status?.state === target.state
        && binding?.connected && sameIdentity(binding.member, member) && seatKey(binding.member) === seatKey(member)
        && current.foreground?.pid === binding.pid && !controlsChanged(member)
        && task()?.revision === t?.revision && pending()?.approval_id === approval?.approval_id,
        '收件人或任务已变化，请先核对当前状态。');
      if (!['idle','done'].includes(target.state)) return { ...summary(), waiting_for: member.role, waiting_line: member.line, host: target.state };
      if (follow && Date.now() >= deadline) return { ...summary(), next: 'resume' };
      // Reserve before dispatch. A missing receipt cannot authorize a second user input.
      try {
        writeFileSync(stamp, JSON.stringify({ id, phase, line: t?.line ?? requestedLine, design, member, before: target.source, message }), { flag: 'wx', mode: 0o600, flush: true });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return { ...summary(), notice: hasReceipt(stamp) ? 'already_requested' : 'unknown', role: member.role };
      }
      try {
        const receipt = hc('send', ...(target.state === 'idle' ? ['--if','idle'] : []), member.address, message);
        save(stamp + '.receipt', receipt);
        if (!started(receipt)) return { ...summary(), notice: 'unknown', role: member.role };
      } catch {
        return { ...summary(), notice: 'unknown', role: member.role };
      }
      return { ...summary(), notice: 'requested', role: member.role };
    }
  } finally { store.close(); }
}
