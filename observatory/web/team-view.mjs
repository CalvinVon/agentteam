const date = n => Number.isFinite(n) ? new Date(n).toLocaleString('zh-CN', { hour12: false }) : '未知时间';
const labels = { done: '回合结束', working: '工作中', idle: '等待输入', blocked: '等待人工', error: '错误', unknown: '未知', finished: '进程结束', answered: '已回答', cancelled: '已取消' };
const coverageLabels = {
  'bounded-file-history-only': '仅覆盖已登记文件保留的历史', 'host-approval-events-unsupported': '宿主审批事件未支持；审批 0 仅代表可解析记录',
  'session-identity-unknown': '会话身份未知，不按目录合并', 'herdr-no-history-replay': 'Herdr 无历史回放，订阅前状态变化不可追溯',
  'herdr-missed-history-gap': 'Herdr missed：已请求新快照，中间历史缺失', 'herdr-disconnected-history-gap': 'Herdr 断连：中间历史缺失',
  'source-enoent': '登记文件不存在', 'source-eacces': '登记文件无读取权限', 'file-replaced-history-gap': '文件被替换，代际已切换，历史可能缺失',
  'file-truncated-history-gap': '文件被截断，代际已切换，历史可能缺失', 'malformed-json-line': '损坏行已隔离',
};
const el = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
const button = (label, action) => { const node = el('button', label); node.type = 'button'; node.addEventListener('click', action); return node; };
function table(headers, rows) {
  const wrap = el('div', undefined, 'ho-scroll'), t = el('table'), head = el('thead'), tr = el('tr');
  for (const h of headers) { const th = el('th', h); th.scope = 'col'; tr.append(th); }
  head.append(tr); t.append(head); const body = el('tbody');
  for (const row of rows) { const r = el('tr'); for (const value of row) { const td = el('td'); td.append(value instanceof Node ? value : document.createTextNode(String(value ?? '未知'))); r.append(td); } body.append(r); }
  t.append(body); wrap.append(t); return wrap;
}
function section(title, note, body) { const node = el('section', undefined, 'ho-section'); node.append(el('h3', title)); if (note) node.append(el('p', note, 'ho-note')); node.append(body); return node; }
export function mountTeamView(root, { client, selection = {}, onSelectionChange = () => {} }) {
  const scope = el('div', undefined, 'ho');
  scope.innerHTML = `<header class="ho-header"><div><p class="ho-eyebrow">HERDR / OBSERVATORY</p><h2>团队观测</h2><p class="ho-note">只读账本 · 发送、接受与工作分别举证</p></div><p class="ho-connection" role="status" aria-live="polite">正在读取</p></header>
    <form class="ho-filters" aria-label="观测筛选"><label>团队<select name="team"><option value="">全部团队</option></select></label><label>会话<select name="session"><option value="">全部会话</option></select></label><label>角色<select name="role"><option value="">全部角色</option></select></label><label>开始<input type="datetime-local" name="from"></label><label>结束<input type="datetime-local" name="to"></label><label class="ho-follow"><input type="checkbox" name="live" checked>实时跟随</label><button type="submit">应用筛选</button></form>
    <p class="ho-error" role="alert" hidden></p><div class="ho-content"><p class="ho-empty">正在读取本地账本…</p></div><dialog class="ho-dialog" aria-label="脱敏证据"><div class="ho-dialog-head"><h3>证据详情</h3><button type="button" class="ho-close" aria-label="关闭证据">关闭</button></div><div class="ho-evidence"></div></dialog>`;
  root.append(scope);
  const form = scope.querySelector('form'), content = scope.querySelector('.ho-content'), status = scope.querySelector('.ho-connection'), error = scope.querySelector('.ho-error'), dialog = scope.querySelector('dialog'), detail = scope.querySelector('.ho-evidence');
  let current = { live: true, ...selection }, disposed = false, unsubscribe, request, evidenceRequest, version = 0, snapshot, opener, connection = 'connecting', dirty = false;
  const close = () => { evidenceRequest?.abort(); dialog.close(); if (opener?.isConnected) opener.focus(); else form.elements.namedItem('team').focus(); };
  const closeButton = scope.querySelector('.ho-close'); closeButton.addEventListener('click', close);
  const setStatus = value => { connection = value; status.textContent = current.live === false ? '历史视图 · 实时暂停' : ({ connected: '实时连接 · 本地账本', disconnected: '连接中断 · 保留旧数据，正在重连', reset: '账本游标重置 · 正在重新读取', connecting: '正在连接本地账本', error: '数据读取失败 · 保留旧数据' }[value] ?? value); };
  const showDialog = () => { if (!dialog.open) { opener = document.activeElement; dialog.showModal(); } closeButton.focus(); };
  async function evidence(id) {
    evidenceRequest?.abort(); const controller = new AbortController(); evidenceRequest = controller;
    detail.replaceChildren(el('p', '读取脱敏证据…')); showDialog();
    try {
      const result = await client.evidence(id, { signal: controller.signal });
      if (disposed || controller.signal.aborted) return;
      detail.replaceChildren(el('p', '仅结构化事实；正文、答案、命令与私有推理从未进入账本。', 'ho-note'));
      for (const e of result.events) {
        const article = el('article'); article.append(el('h4', `${e.kind} · ${e.source}`));
        article.append(el('pre', JSON.stringify({ event_id: e.id, occurred: date(e.at), observed: date(e.observedAt), session: e.session, terminal: e.terminal, identity: e.identity, role: e.role, facts: e.data, evidence_ref: e.evidence }, null, 2)));
        detail.append(article);
      }
    } catch (e) { if (!disposed && !controller.signal.aborted && e.name !== 'AbortError') detail.replaceChildren(el('p', `证据不可用（${e.message}）。`)); }
  }
  const ref = (id, label = '查看证据') => button(label, () => evidence(id));
  function drill(cell) {
    detail.replaceChildren(el('p', `${cell.sender ?? '未知发送者'} → ${cell.target}：${cell.attempts} 次发送尝试；前 ${cell.evidenceIds.length} 条证据。`));
    const list = el('ol');
    for (const id of cell.evidenceIds) { const li = el('li'); li.append(ref(id, `发送 ${id.slice(0, 12)}`)); list.append(li); }
    detail.append(list); showDialog();
  }
  const field = value => {
    if (!value) return el('span', '未知 · 无明确来源', 'ho-note');
    const node = el('span'); node.append(el('span', labels[value.value] ?? value.value), el('small', `${value.source} · ${date(value.at)}`), ref(value.evidenceId)); return node;
  };
  const updateControls = data => {
    for (const key of ['team', 'session', 'role']) {
      const select = form.elements.namedItem(key), values = [...new Set(data.inventory.filter(x => key === 'team' || !current.team || x.team === current.team).map(x => x[key]).filter(Boolean))];
      if (current[key] && !values.includes(current[key])) values.push(current[key]);
      const first = select.options[0].cloneNode(true); select.replaceChildren(first);
      for (const value of values.sort()) { const option = el('option', value); option.value = value; select.append(option); }
      select.value = current[key] ?? '';
    }
    for (const key of ['from', 'to']) {
      const input = form.elements.namedItem(key), value = current[key];
      input.value = value ? new Date(Number(value) - new Date(Number(value)).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
    }
    form.elements.namedItem('live').checked = current.live !== false;
  };
  function render(data) {
    snapshot = data; if (!dirty) updateControls(data); content.replaceChildren();
    const sources = data.sources.filter(x => !current.team || x.team === current.team);
    const coverage = el('details', undefined, 'ho-coverage'); coverage.open = true;
    coverage.append(el('summary', `覆盖：${sources.length} 个登记来源 · ${data.coverage.length} 项范围说明${data.truncated ? ' · 查询已截断' : ''}`));
    const ul = el('ul');
    if (!sources.length) ul.append(el('li', '尚无来源覆盖；空值不能解释为团队没有活动。'));
    for (const s of sources) ul.append(el('li', `${s.source}：${s.status} · ${date(s.observedAt)}${s.pending ? ' · 完整行/后续批次待采集' : ''}`));
    for (const code of [...new Set(data.coverage.map(x => x.data.code))]) ul.append(el('li', coverageLabels[code] ?? code));
    ul.append(el('li', '接收观察无跨端关联键时不计发送总数；任务、下一步、等待对象和任务用量无明确结构化来源时显示未知。'));
    coverage.append(ul); content.append(coverage);
    content.append(section('成员与最近事实', '宿主 done 仅表示回合结束；持久任务与原 todo 观察分别保存。字段保留来源和时间。', data.members.length ? table(['成员 / 会话 / 角色', '宿主状态', '当前任务', '最近动作', '最近结果', '下一步 / 等待对象'], data.members.map(m => [`${m.terminal} / ${m.session ?? '未知'} / ${m.role ?? '未绑定'}`, field(m.fields.status), field(m.fields.persistentTask ?? m.fields.task), field(m.fields.action), field(m.fields.result), field(m.fields.nextAction ?? m.fields.waiting)])) : el('p', '当前范围无成员事实；请检查来源与时间筛选。', 'ho-empty')));
    const tasks = el('div', undefined, 'ho-tasks');
    const counts = data.executionSummary;
    if (counts) tasks.append(el('p', `已确认执行 ${counts.executing} 次 / ${counts.members} 人 · 等待 ${counts.waiting} 项 · 待协调 ${counts.coordination ?? '未知'} 项 · 未知 ${counts.unknown} · 占用运行数 ${counts.held} · 活动资源预留数 ${counts.reservations}${counts.incomplete ? ' · 覆盖不完整' : ''}`));
    for (const task of data.tasks ?? []) {
      const card = el('article', undefined, 'ho-task');
      const executionLabels = { executing: '执行中', waiting: '等待条件', stopped: '已停止', unknown: '未知' };
      card.append(el('h4', `${task.task_id} · r${task.revision}`), el('p', `任务 ${task.state}${task.paused ? ' · 已暂停' : ''} / 业务执行 ${executionLabels[task.execution] ?? '未知'}`));
      card.append(el('p', `验收覆盖 ${task.acceptance.filter(a => a.covered).length}/${task.acceptance.length} · 责任 ${task.responsible ?? '未知'} / 本次 run ${task.run?.owner ?? '无记录'}`));
      card.append(el('p', `占用 ${task.capacity_held == null ? '未知' : task.capacity_held ? `保留（${task.capacity_reason}）` : '已释放'}`));
      card.append(el('p', `下一动作 ${task.next ?? '未知'} → ${task.next_owner ?? '未知'} · 接续 ${task.continuations ?? '未知'} 次${task.coordinated ? ' · 已请求协调' : ''}`));
      card.append(el('p', `等待 ${task.waiting.length ? task.waiting.map(d => `${d.kind === 'question' ? '问题' : '依赖'} ${d.condition_ref?.slice(0, 12) ?? '未知'} / ${d.provider ?? '未知'}${d.health ? ` / ${d.health.reason}` : ''}`).join('；') : '无待满足条件'} · 输入覆盖 ${task.input_coverage ?? '未知'}`));
      card.append(el('p', `交接 ${task.deliveries.length ? task.deliveries.map(d => `${d.action} → ${d.recipient ?? '未知'} / ${d.state}`).join('；') : '无已登记交接'}`));
      card.append(el('small', `${task.source} · 最后观察 ${date(task.at)} · 事件代次 ${task.observed_generation ?? '未知'} / 当前采集代次 ${task.source_generation ?? '未知'} · 来源状态 ${task.source_status ?? '未知'} · 投影版本 ${task.projection_version ?? '未知'} · 证据 ${task.artifact_ref ? '已登记' : '缺口/未知'}`), ref(task.evidenceId, '查看任务与版本证据'));
      tasks.append(card);
    }
    content.append(section('持久任务与交付', '任务完成、run 结束和交接承接各自举证；这里只展示脱敏事实，完整材料通过本地任务命令读取。', tasks.childNodes.length ? tasks : el('p', '未知 · 当前范围无持久任务来源，不能解释为零任务。', 'ho-empty')));
    content.append(section('通信矩阵', '每行是一条发送方向。接受输入与开始工作来自 SendResult；均不表示已读或业务完成。计数可用键盘打开证据。', data.matrix.length ? table(['发送者 → 接收者', '发送尝试', '宿主接受', '开始工作', '接受状态未知'], data.matrix.map(c => [`${c.sender ?? '未知'} → ${c.target}`, button(String(c.attempts), () => drill(c)), c.accepted, c.started, c.unknown])) : el('p', '没有可证实的发送尝试。动态脚本候选仍列在时间线。', 'ho-empty')));
    const q = data.questionCounts;
    content.append(section('提问与审批', `请求 ${q.requests} · 题目 ${q.items ?? '未知'} · 审批 ${q.approvals} · 已回答 ${q.answered} · 已取消 ${q.cancelled} · 未知 ${q.unknown}。仅统计已支持的工具记录。`, data.questions.length ? table(['时间 / 会话', '类型', '题目数', '结果', '证据'], data.questions.map(e => [`${date(e.at)} / ${e.session ?? '未知'}`, e.data.approval ? '审批' : '提问', e.data.count ?? '未知', labels[e.status] ?? e.status, ref(e.id)])) : el('p', '未发现可解析提问；不证明没有宿主提问或审批。', 'ho-empty')));
    content.append(section('用量与费用', '主调用、辅助调用和未核实重叠的单次记录分别展示，不相加。任务未归因单列；无价格来源不估算账单。', data.usage.length ? table(['来源 / 会话 / 角色', '计量流', 'Token', '费用来源', '任务归因', '证据'], data.usage.map(u => [`${u.source} / ${u.session ?? '未知'} / ${u.role ?? '未知'}`, u.stream, u.tokens.toLocaleString(), u.cost === null ? '不可用' : `${u.cost.toFixed(6)} · ${u.costLabel}`, '未归因', ref(u.evidenceIds[0])])) : el('p', '当前范围无用量证据。', 'ho-empty')));
    content.append(section('事件时间线', `最近 ${data.timeline.length} 条（上限 ${data.limits.details}）；汇报无明确类型保持未分类，动作只表示关联。`, data.timeline.length ? table(['发生时间', '来源 / 会话', '事实', '证据'], data.timeline.map(e => [date(e.at), `${e.source} / ${e.session ?? '未知'}`, e.kind === 'send' ? `发送尝试 → ${e.data.target} · 未分类` : e.kind === 'action' ? `工具：${e.data.tool}` : e.kind === 'state' ? labels[e.data.status] ?? e.data.status : e.kind === 'received' ? '接收侧可见 · 未关联发送' : e.kind === 'candidate' ? '动态发送候选 · 不计精确次数' : e.kind === 'coverage' ? coverageLabels[e.data.code] ?? e.data.code : e.kind, ref(e.id)])) : el('p', '当前范围无事件。', 'ho-empty')));
  }
  async function load() {
    request?.abort(); const controller = new AbortController(); request = controller; const attempt = ++version;
    try {
      const data = await client.read(current, { signal: controller.signal });
      if (disposed || attempt !== version) return;
      render(data); error.hidden = true;
      if (current.live === false) setStatus(connection);
      else if (!unsubscribe) unsubscribe = client.subscribe(data.sequence, () => { void load(); }, state => { if (!disposed) { setStatus(state); if (state === 'connected') void load(); } });
    } catch (e) {
      if (disposed || attempt !== version || e.name === 'AbortError') return;
      error.hidden = false; error.textContent = `无法读取（${e.message}）。${snapshot ? '保留最近一次数据。' : '尚无可显示数据。'}`; setStatus('error');
    }
  }
  const updateSelection = next => { if (disposed) return; current = { live: true, ...next }; dirty = false; unsubscribe?.(); unsubscribe = undefined; setStatus('connecting'); void load(); };
  const submit = event => {
    event.preventDefault(); const next = { live: form.elements.namedItem('live').checked };
    for (const key of ['team', 'session', 'role']) { const value = form.elements.namedItem(key).value; if (value) next[key] = value; }
    for (const key of ['from', 'to']) { const value = form.elements.namedItem(key).value; if (value) next[key] = new Date(value).getTime(); }
    if (next.from && next.to && next.from > next.to) { error.hidden = false; error.textContent = '开始时间不能晚于结束时间。'; return; }
    updateSelection(next); onSelectionChange(next);
  };
  const changed = () => { dirty = true; };
  form.addEventListener('input', changed); form.addEventListener('change', changed); form.addEventListener('submit', submit); setStatus('connecting'); void load();
  return {
    updateSelection,
    unmount() { if (disposed) return; disposed = true; version++; request?.abort(); evidenceRequest?.abort(); unsubscribe?.(); form.removeEventListener('input', changed); form.removeEventListener('change', changed); form.removeEventListener('submit', submit); closeButton.removeEventListener('click', close); if (dialog.open) dialog.close(); scope.remove(); },
  };
}
