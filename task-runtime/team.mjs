#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const usage = `受管 OMP 团队的统一入口是原生 task_runtime：create → claim → deliver → claim → review → show。
在成员自己的 OMP 会话中按 task-runtime/TEAM-USAGE.md 操作。无活动 run 时也可以用原生 claim。
以下为辅助 CLI 命令，读取 HERDR_TASK_DB 和 HERDR_TASK_PROJECT。
  list                                         查看成员、任务和当前执行人
  show 任务ID                                  刷新任务、交接、交付和验收记录
  create 任务ID 研发地址 QA地址 目标 验收项...   新建并分派
  claim 任务ID 修订号 [交接ID]                   成员或 QA 领取
  deliver 任务ID 修订号 版本 产物 检查结果       提交可验收版本
  pass|return 任务ID 修订号 证据                 QA 验收全部条件或退回
  rebind 请求JSON文件                           PM 按已有局部换端流程接手`;
const [action, id, ...args] = process.argv.slice(2);
function main() {
  if (!action || action === '--help') return console.log(usage);
  const { HERDR_TASK_DB: path, HERDR_TASK_PROJECT: project_id, HC_TERMINAL_ID: address } = process.env;
  if (!path || !project_id || !address) throw Error('请从已绑定的团队终端运行，并指定项目库。');
  const db = new DatabaseSync(path, { readOnly: true });
  const get = (kind, key) => JSON.parse(db.prepare('SELECT body FROM records WHERE kind=? AND id=?').get(kind, key)?.body ?? 'null');
  const rows = kind => db.prepare("SELECT body FROM records WHERE kind=? AND json_extract(body,'$.project_id')=?").all(kind, project_id).map(row => JSON.parse(row.body));
  try {
    const p = get('project', project_id), actor = p?.members.find(m => m.address === address);
    if (!actor || p.mode !== 'live') throw Error('需要本项目已绑定的 live 成员。');
    const info = task => ({ task_id: task.task_id, goal: task.goal, state: task.state, revision: task.revision, owner: task.owner, reviewer: task.reviewer, executor: task.runs.at(-1)?.member.address });
    if (action === 'list' || action === 'show') {
      const query = fields => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), 'show', '--db', path], { input: JSON.stringify({ project_id, actor, ...fields }), encoding: 'utf8', maxBuffer: 16000000 }));
      if (action === 'show') return query({ task_id: id });
      const { members, tasks } = query({ include_tasks: true });
      return { members, tasks };
    }
    const task = get('task', id ?? '');
    if (task && task.project_id !== project_id) throw Error('任务不属于当前项目。');
    const deliveries = () => rows('delivery').filter(d => d.task_id === id);
    let command = action, fields;
    if (action === 'create' && id && args.length >= 4) {
      const [owner, reviewer, goal, ...acceptance] = args;
      fields = { owner, reviewer, goal, acceptance, source: 'team CLI', next_action: goal, expected_revision: 0 };
    } else if (action === 'rebind' && id && !args.length) {
      fields = JSON.parse(readFileSync(id, 'utf8'));
      if (fields.scope !== 'member') throw Error('只支持单成员局部换端。');
    } else if (task && /^\d+$/.test(args[0])) {
      fields = { expected_revision: Number(args[0]), run_id: task.current_run_id };
      if (action === 'claim' && args.length <= 2) {
        const pending = deliveries().filter(d => d.recipient.address === address && d.revision === fields.expected_revision && d.control_epoch === p.control_epoch && ['queued','host_accepted'].includes(d.state));
        if (!args[1] && pending.length > 1) throw Error('请从 show 选择交接ID。');
        fields.delivery_id = args[1] ?? pending[0]?.delivery_id;
      } else if (action === 'deliver' && args.length === 4) {
        Object.assign(fields, { version: args[1], artifact: args[2], check: args[3], remaining: [] });
      } else if (['pass','return'].includes(action) && args.length === 2) {
        command = 'review'; Object.assign(fields, { version: task.artifacts.at(-1)?.version, evidence: args[1], result: action === 'pass' ? 'pass' : 'fail', covered: action === 'pass' ? task.acceptance : [] });
      } else throw Error(usage);
    } else throw Error(usage);
    const input = { task_id: id, control_epoch: p.control_epoch, ...fields, operation_id: randomUUID(), project_id, actor };
    const output = execFileSync(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), command, '--db', path], { input: JSON.stringify(input), encoding: 'utf8', stdio: ['pipe','pipe','inherit'], maxBuffer: 16000000 });
    const result = JSON.parse(output);
    return command === 'rebind' ? { revision: result.revision, members: result.members.map(({address, role}) => ({address, role})) } : info(result);
  } finally { db.close(); }
}
try { const result = main(); if (result) console.log(JSON.stringify(result, null, 2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
