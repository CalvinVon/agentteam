import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { TaskStore } from '../../task-runtime/store.mjs';
import { readTask } from '../../task-runtime/task-read.mjs';
import { dispatch } from '../../task-runtime/runner.mjs';

// Synthetic identities and a local transport exercise the real private database only.
export async function walkthrough(relations) {
  const repo = mkdtempSync(join(tmpdir(), 'agentteam-demo-'));
  const path = join(repo, 'demo.sqlite'), project_id = 'demo';
  let db = new TaskStore(path);
  try {
    console.log('AgentTeam  ·  隔离演练  ·  合成成员和本地收件，无模型调用');
    const members = ['Lead','Dev','QA','Network','Render'].map((address, n) => ({ address, created_ms: n+1,
      core_id: 'demo', machine: 'local', harness: 'omp', session_id: `demo-${address}`, role: n === 0 ? 'pm' : n === 2 ? 'tester' : 'developer' }));
    const [pm, dev, qa, network, render] = members;
    const project = () => db.get('project', project_id);
    const task = id => db.get('task', id);
    const call = (command, actor, fields) => db.execute(command, { actor, project_id, operation_id: randomUUID(),
      control_epoch: project()?.control_epoch ?? 0, ...fields });
    const show = (actor, fields) => readTask(db, project(), 'show', { actor, project_id, ...fields });
    const step = (command, actor, id, fields = {}) => call(command, actor, { task_id: id, expected_revision: task(id).revision,
      run_id: task(id).current_run_id, ...fields });
    const handoff = (id, action) => db.all('delivery').find(d => d.task_id === id && d.action === action && d.state === 'queued');
    const review = (id, result, evidence) => {
      const delivery_id = handoff(id, 'review').delivery_id;
      step('claim', qa, id, { delivery_id });
      return step('review', qa, id, { version: task(id).artifacts.at(-1).version, result, evidence,
        covered: task(id).acceptance, next_action: '修复后复验' });
    };
    call('init', pm, { team_id: 'demo', members, parent: pm, mode: 'offline', repo, source: 'sample:product' });
    call('enable', pm, { expected_revision: project().revision, source: 'sample:local-only' });
    const id = 'refund', goal = '按 PRD 交付退款页，独立验收首屏耗时';
    const plan = show(pm, { lead: true, goal });
    assert.equal(plan.mode, 'Project');
    console.log(`\n1  ${plan.mode}  ·  ${goal}`);
    call('create', pm, { task_id: id, expected_revision: 0, goal, source: 'sample:prd', owner: dev.address,
      reviewer: qa.address, acceptance: ['首屏耗时不超过 500 ms'], next_action: '交付测试数据', notify_parent_result: true });
    const sample = (version, ms) => {
      const artifact = `${version}.json`;
      writeFileSync(join(repo, artifact), JSON.stringify({ first_paint_ms: ms }), { flag: 'wx' });
      step('deliver', dev, id, { version, artifact, check: `样本 ${ms} ms`, remaining: [] });
    };
    step('claim', dev, id); sample('v1', 820);
    const rejected = review(id, 'fail', '820 ms 超过 500 ms');
    const repair = handoff(id, 'repair');
    const { discussion_id } = call('discuss', qa, { channel: 'task', task_id: id, text: '请分别检查网络和渲染耗时。',
      mentions: [dev.address], refs: [{ kind: 'review', id: rejected.reviews[0].run_id }] });
    call('discuss', dev, { channel: 'task', task_id: id, text: '按相同基线拆分调查。', mentions: [pm.address],
      refs: [{ kind: 'discussion', id: discussion_id }] });
    const history = show(pm, { relations: true, task_id: id });
    assert.equal(history.next_owner, dev.address); assert.equal(history.messages.length, 2);
    console.log(`\n2  QA 退回 v1  ·  测试样本 820 ms\n${relations(history)}`);
    const strategy = show(pm, { lead: true, task_id: id, goal: '从网络和渲染两个方向排查性能', directions: ['网络','渲染'] });
    assert.equal(strategy.action, 'swarm-open');
    const { swarm_id } = step(strategy.action, pm, id, { source: 'sample:investigate', max_parallel: 2, max_depth: 1, budget_minor: 0,
      directions: [network,render].map(member => ({ task_id: member.address, goal: `核对 ${member.address} 样本`,
        member, resources: [member.address], limit_minor: 0 })) });
    for (const helper of [network,render]) step('claim', helper, helper.address);
    assert.equal(show(pm, {board:true}).rows.filter(r => r.state === 'executing').length, 2);
    console.log(`\n3  ${strategy.mode} 内的 ${strategy.strategy}  ·  Network 和 Render 并行领取，保留原返修单`);
    for (const [helper,ms] of [[network,540],[render,280]]) {
      step('deliver', helper, helper.address, { version: 'trace-1', conclusion: `${helper.address} 耗时 ${ms} ms`,
        check: `样本 ${ms} ms`, cost_minor: 0, remaining: [], open_items: helper === network ? ['复验弱网'] : [] });
      review(helper.address, 'pass', '调查记录与同一组演练样本一致');
    }
    db.close(); db = TaskStore.openExisting(path);
    const group = show(dev, { swarm: true, task_id: id });
    step('swarm-integrate', dev, id, { swarm_id, results: group.results, source: 'sample:merge', summary: '优先缩短请求链路', next_action: '复验弱网' });
    const integrated = show(dev, { swarm: true, task_id: id }).integration;
    assert.equal(task(id).revision, rejected.revision);
    assert.equal(handoff(id, 'repair').delivery_id, repair.delivery_id);
    assert.deepEqual(integrated.results.flatMap(r => r.open_items), ['复验弱网']);
    console.log(`\n4  重开私库后 ${dev.address} 整合  ·  ${integrated.results.map(r => r.conclusion).join('，')}\n   待办  ${integrated.next_action}`);
    step('claim', dev, id, { delivery_id: repair.delivery_id }); sample('v2', 460);
    call('native', pm, { kind: 'session_start', native_pid: process.pid, source: 'sample:parent' });
    const reviewIntent = handoff(id, 'review');
    const final = review(id, 'pass', '弱网演练样本 460 ms，符合合同');
    const notice = handoff(id, 'parent_result');
    const mailbox = [];
    await dispatch(db, { inspect: async () => ({ valid: true, state: 'idle', source: 'sample:local' }),
      send: async (delivery, message) => ({ turn: mailbox.push({ delivery, message }) }) }, project_id);
    assert.equal(db.get('delivery', reviewIntent.delivery_id).state, 'fulfilled');
    assert.equal(mailbox.length, 1); assert.equal(mailbox[0].delivery.delivery_id, notice.delivery_id);
    const state = () => show(pm, { board:true, task_id:id }).rows[0].state;
    assert.equal(state(), 'awaiting_receipt');
    console.log('\n5  QA 通过 v2  ·  测试样本 460 ms  ·  本地宿主已收件，仍待 Lead 签收');
    call('result-confirm', pm, { task_id: id, expected_revision: final.revision, native_session_id: pm.session_id, native_pid: process.pid,
      delivery_id: notice.delivery_id, review_event_id: notice.event_id, version: notice.version, source: 'sample:consumed' });
    assert.equal(state(), 'done');
    console.log(`\n6  ${pm.address} 已签收演练版本 ${notice.version}  ·  原任务 ${id} 已完成`);
  } finally { db.close(); rmSync(repo, { recursive: true, force: true }); }
}
