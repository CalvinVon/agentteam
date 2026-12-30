import { requireThat, sameIdentity } from './store.mjs';
import { snapshot } from './board.mjs';

// The host can supply independent directions it identified. This decision never grants execution rights.
export function chooseStrategy({ goal, directions = [], continuity = false }) {
  requireThat(typeof goal === 'string' && goal.trim() && typeof continuity === 'boolean' && Array.isArray(directions)
    && directions.every(d => typeof d === 'string' && d.trim()), 'lead_goal');
  const project = continuity || /PRD|跨阶段|里程碑|持续(推进|交付|跟进)|从设计到|独立验收|正式签收|返修|直到.*(?:落地|交付)|milestones?|sign[- ]off|end.to.end/i.test(goal);
  const serial = /不能并行|无法并行|必须串行|只能串行|不可拆分|顺序依赖|sequential only/i.test(goal);
  const parallel = new Set(directions.map(d => d.trim())).size > 1
    || /多(?:个)?(?:方向|角度|路线)|(?:[二两三四五六七八九十]|[2-9]|[1-9]\d+)个方向|并行(?:调查|排查|分析|取证)|multiple (?:angles|directions)|in parallel/i.test(goal);
  if (project) return { mode: 'Project', reason: '需要跨阶段接续或独立验收，保留原任务、版本和签收要求。' };
  if (!serial && parallel) return { mode: 'Swarm', reason: '有多个独立取证方向，按授权分工，写入范围重叠时串行。' };
  return { mode: 'Quick', reason: '单次协助，直接交回结果，不创建长期团队。' };
}

export function readLead(store, input) {
  store.db.exec('BEGIN');
  try {
    const p = store.get('project', input.project_id);
    requireThat(input.lead === true && p?.mode === 'offline' && sameIdentity(store.member(p, input.actor), p.parent)
      && !p.member_holds?.some(h => sameIdentity(h.member, p.parent)), 'lead_scope');
    requireThat(input.control_epoch === undefined || input.control_epoch === p.control_epoch, 'epoch_conflict');
    const task = input.task_id === undefined ? null : store.get('task', input.task_id);
    requireThat(input.task_id === undefined || task?.project_id === p.project_id, 'lead_scope');
    const advice = chooseStrategy({ goal: input.goal ?? task?.goal, directions: input.directions, continuity: input.continuity });
    const result = { ...advice, project_id: p.project_id, control_epoch: p.control_epoch, paused: p.paused, advisory: true };
    if (!task) return result;
    const row = snapshot(store, p, Date.now()).find(r => r.task_id === task.task_id);
    const ready = !p.paused && !row.reason && row.state === 'ready' && !task.delegation;
    const action = p.paused ? 'paused' : row.reason ? 'reconcile' : task.active_swarm ? 'show-swarm'
      : ready && advice.mode === 'Swarm' ? 'swarm-open' : row.state;
    return { ...result, mode: 'Project', strategy: task.active_swarm ? 'Swarm' : advice.mode, action,
      task_id: task.task_id, revision: task.revision, owner: task.owner, responsible: task.responsible, reviewer: task.reviewer,
      next_owner: row.next_owner, state: row.state, version: row.version, notify_parent_result: task.notify_parent_result === true,
      active_swarm: task.active_swarm ?? null, last_swarm: task.swarm_history?.at(-1) ?? null };
  } finally { store.db.exec('ROLLBACK'); }
}
