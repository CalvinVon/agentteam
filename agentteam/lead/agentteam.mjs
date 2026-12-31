#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

function alma(...args) {
  return execFileSync('alma', args, { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
}

// Alma titles change with the task. Join only after Core has verified the current pane.
function addChatTitles(roles = []) {
  for (const space of new Set(roles.map(row => row.space).filter(Boolean))) {
    const panes = new Map(roles.filter(row => row.space === space).map(row => [row.pane, row]));
    let chats;
    try { chats = alma('herdr', 'chats', `hc:${space}`); }
    catch { continue; } // Alma is optional, even when the native team is online.
    for (const line of chats.split('\n')) {
      const match = /^\s+(hc:\S+)\s+(\S+)\s+\S+\s+(.+)$/.exec(line);
      const row = match && panes.get(match[1]);
      if (row && match[2] === row.harness) row.alma_chat = match[3].trim();
    }
  }
  for (const row of roles) delete row.space;
}

function checkOrigin(thread, wake) {
  const ref = `alma:${thread}`;
  let status;
  try {
    status = JSON.parse(alma('lead', 'status', '--lead', ref, '--json'));
    if (wake && JSON.parse(alma('thread', 'info', thread, '--json')).id !== thread) throw new Error();
  } catch { throw new Error('AgentTeam · 无法核实当前 Alma 会话或 Lead 模式，保留原项目，只查进度。'); }
  if (!(status?.lead === null || status?.lead?.ref === ref && status.lead.active === false))
    throw new Error('AgentTeam · 请先确认当前 Alma 会话已关闭 Lead 自主派发。可用 --status 或 --progress 只读查看。');
}

// A lost reply cannot authorize a second model turn. Never relay task text as a user message.
async function wakeOrigin(thread, result) {
  const { projectFor, save } = await import('./project.mjs');
  const ctx = projectFor();
  const events = (result.tasks ?? [result]).map(({ task_id, revision, next, open_review_defects }) =>
    [task_id, revision, next, open_review_defects]).sort(([a], [b]) => a.localeCompare(b));
  const key = createHash('sha256').update(JSON.stringify([thread, events])).digest('hex');
  const path = join(ctx.state, `${key}.wake`);
  try {
    writeFileSync(path, JSON.stringify('unknown'), { flag: 'wx', mode: 0o600, flush: true });
  } catch (error) {
    if (error.code !== 'EEXIST') return 'unknown';
    try { return readFileSync(path, 'utf8') === JSON.stringify('sent') ? 'already_sent' : 'unknown'; }
    catch { return 'unknown'; }
  }
  try {
    checkOrigin(thread, true);
    const summary = events.map(([id, revision, next]) => `${id} r${revision ?? '?'} ${next}`).join('，');
    alma('thread', 'send', thread, `AgentTeam 原单进展 ${summary}。请按已有授权核对结果。此提醒不授予派工、重发或签收权。`);
    save(path, 'sent');
    return 'sent';
  } catch { return 'unknown'; }
}

// Keep the installed Skill and the text received by a new member in sync.
function brief(role, task) {
  const sections = readFileSync(new URL('./references/roles.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n').split(/^#{1,3} /m);
  const quote = title => sections.find(section => section.startsWith(title))
    ?.match(/^> .+$/gm)?.map(line => line.slice(2)).join('\n');
  const prompt = quote(`${role} · `);
  const common = quote('给成员的共用约定\n');
  if (!prompt || !common || !task) {
    console.error('交接未生成。请核对角色、共用约定和标准输入中的任务说明。');
    process.exitCode = 1;
    return;
  }
  console.log(`职责 · ${role}\n${prompt}\n\n共用约定\n${common}\n\n本次任务\n${task}`);
}

// Format only the projection the reader has already authorized. Never reopen a project from a relationship ID.
function relations(view) {
  const lines = [`${view.task_id ?? '项目公告'}  ·  下一责任人 ${view.next_owner ?? '无'}`];
  for (const { address, role } of view.members) lines.push(`  ${address} (${role})`);
  for (const message of view.messages) {
    const links = [...message.mentions.map(address => `@${address}`), ...message.refs.map(ref => `${ref.kind} #${ref.id}`)];
    lines.push(`  #${message.discussion_id}  ${message.author}  ${message.channel}${links.length ? ' → ' + links.join('，') : ''}`);
  }
  if (view.has_more) lines.push(`  下一页 after=${view.cursor}`);
  return lines.join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/gu, '');
}

const args = process.argv.slice(2);
if (!args.length || args[0] === '--help') {
  console.log(`AgentTeam Lead
  agentteam "目标"        只读选择执行策略
  --connect [仓库目录] [--lines N] [--designer 1]  首次固定 1 至 5 条线，可加一名共享设计师
  --expand-lines N        已接入项目扩至共 N 条线（2 至 5），不缩编，同一目标复用原席
  --add-member designer   明确给当前项目增加一名共享设计师，已有则复用
  --research-budget       从标准输入读取研究总额度和批准资料 JSON，默认并发 2
  --research 课题号        从标准输入提交课题给总监，只有获准额度内才可调度
  --research-status [课题号]  只读查看研究额度、进度或本版结论
  --status [仓库目录]     本机只读核对项目与成员
  --members [仓库目录]    按角色和业务线查 Harness、在线终端、登记模型和 Alma 聊天标题
  --sync-names [仓库目录]  给在线成员的独立默认标签页补上角色和 Harness，保留自定义名称
  --doctor [仓库目录]     查询状态并检查原生宿主依赖
  --recover [仓库目录]    仅接续有退出证明的原生成员
  --goal 任务号 [--line N] [--design] [--run]  多线须指定线号。--design 用共享设计师和该线 QA
  --run 任务号            接续原单，交互终端最长 30 分钟，非交互 8 分钟后返回 resume
  --swarm 任务号 任务号…  合并跟随 2 至 5 条互不冲突的已有业务线
  --wake                  附在 --run 或 --swarm 命令末尾，结束时唤醒当前 Alma 会话一次
  --stalls                只读核对全队停滞，静默三分钟后核验席位
  --step 任务号           按原单提示本人领取、PM 核准或协调、验收后原 QA 核销退回缺陷
  --progress 任务号       只读核对该任务的领取、交付和独验进度
  --wait 任务号           等待本次执行或核准进展，最长 60 秒
  --archive-empty [仓库目录]  仅封存已正常退出、无会话文件且从未使用的旧团队
  --install / --upgrade  安装本机版本，不创建项目
  --uninstall            移除未使用的程序，保留项目数据
  --pack 新目录           生成含 Skill 和运行时的独立 npm 包目录
  --demo                  临时私库演练，不连接宿主
  --brief 角色            从标准输入组装首次交接文字，不发送
    角色可选 Lead、产品技术负责人、Developer、Designer、Researcher、QA、Explorer、Reviewer
  --relations             从标准输入展示已获权的关系查询结果`);
} else if (args[0] === '--brief') {
  brief(args[1], args.length === 2 && !process.stdin.isTTY ? readFileSync(0, 'utf8').trim() : '');
} else if (args[0] === '--relations') {
  console.log(relations(JSON.parse(readFileSync(0, 'utf8'))));
} else {
  try {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (!(major > 24 || major === 24 && minor >= 19)) throw new Error('AgentTeam · 需要 Node.js 24.19 或更新版本。');
    const { check, install, root, uninstall, verify } = await import('./install.mjs');
    const action = args[0];
    const option = action === '--connect' ? '--lines' : action === '--goal' ? '--line' : undefined;
    const index = option ? args.indexOf(option) : -1;
    let number;
    if (index !== -1) {
      check(index > (action === '--goal' ? 1 : 0) && /^[1-5]$/.test(args[index + 1]), `${option} 须为 1 到 5 的整数。`);
      number = Number(args[index + 1]);
      args.splice(index, 2);
    }
    let designer;
    if (action === '--connect' && args.includes('--designer')) {
      const index = args.indexOf('--designer');
      check(args[index + 1] === '1', '仅可明确增加一名共享设计师。');
      designer = true; args.splice(index, 2);
    }
    const design = action === '--goal' && args.includes('--design');
    if (design) args.splice(args.indexOf('--design'), 1);
    const target = args[1];
    const wake = ['--goal', '--run', '--swarm'].includes(action) && args.at(-1) === '--wake';
    const thread = process.env.ALMA_THREAD_ID;
    if (wake) {
      args.pop();
      check(thread && (action !== '--goal' || args[2] === '--run'), '仅可在当前 Alma 会话为 --run 或 --swarm 启用 --wake。');
    }
    if (['--connect', '--expand-lines', '--recover', '--archive-empty', '--sync-names', '--goal', '--run', '--swarm', '--step', '--add-member', '--research-budget', '--research'].includes(action)) {
      check(!process.env.AGENTTEAM_SEAT && !process.env.HERDR_TASK_DB, '成员不能递归组队或派工，请沿原任务交接。');
      if (thread) checkOrigin(thread, wake);
    }
    if (['--install', '--upgrade', '--pack', '--uninstall'].includes(action)) {
      check(action === '--pack' ? args.length === 2 && target : args.length === 1, '安装命令参数错误，请查看 --help。');
      const result = action === '--uninstall' ? uninstall() : install(target);
      console.log(JSON.stringify(result, ['state', 'version', 'removed', 'projects']));
    } else if (['--research-budget', '--add-member', '--research-status'].includes(action)) {
      verify();
      const { projectCommand, researchView } = await import('./project.mjs');
      if (action === '--research-status') {
        check(args.length <= 2 && !process.env.AGENTTEAM_SEAT && !process.env.HERDR_TASK_DB, '请从用户入口查询，成员按权限使用 task_runtime。');
        console.log(JSON.stringify(researchView(target)));
      } else {
        check(action === '--add-member' ? args.length === 2 && target === 'designer' : args.length === 1 && !process.stdin.isTTY,
          '仅可增加 designer。研究额度须通过标准输入提供。');
        let budget;
        if (action === '--research-budget') {
          const { validateBudget } = await import(`${root}/task-runtime/research.mjs`);
          try { budget = validateBudget(JSON.parse(readFileSync(0, 'utf8'))); }
          catch { throw new Error('AgentTeam · 请核对研究额度 tokens、seconds、tools、cost_minor（美分）、max_parallel 和 sources。'); }
        }
        console.log(JSON.stringify(await projectCommand(action, undefined, undefined, undefined, budget)));
      }
    } else if (['--goal', '--run', '--swarm', '--stalls', '--step', '--progress', '--wait', '--research'].includes(action)) {
      const start = action === '--goal' && args.length === 3 && args[2] === '--run';
      const submitting = action === '--goal' || action === '--research';
      if (action === '--stalls') check(args.length === 1 && !process.env.HERDR_TASK_DB, '请从项目用户入口查询全队状态。');
      else if (action !== '--swarm') check((args.length === 2 || start) && (!submitting || !process.stdin.isTTY), '请指定任务号，目标从标准输入传入。');
      verify();
      const { manual, swarm } = await import('./manual.mjs');
      const goal = submitting ? readFileSync(0, 'utf8').trim() : undefined;
      const result = action === '--swarm' ? await swarm(args.slice(1)) : await manual(start ? '--run' : action, target, goal, number, design);
      if (wake) result.wake = await wakeOrigin(thread, result);
      if (result.tasks?.some(task => task.next === 'error')) process.exitCode = 1;
      console.log(JSON.stringify(result));
    } else if (['--status', '--members', '--sync-names', '--doctor', '--connect', '--expand-lines', '--recover', '--archive-empty'].includes(action)) {
      const expand = action === '--expand-lines';
      if (expand) check(args.length === 2 && /^[2-5]$/.test(target), '请用 --expand-lines N 指定目标总线数（2 到 5）。');
      else check(args.length <= 2 && !target?.startsWith('--'), '仅接受一个目标仓库目录，只有初次接入可指定线数。');
      verify();
      const { projectCommand } = await import('./project.mjs');
      const result = await projectCommand(action, expand ? undefined : target, expand ? Number(target) : number, designer);
      if (action === '--members' || action === '--sync-names') addChatTitles(result.roles);
      console.log(JSON.stringify(result));
      if (result.state === 'reconciliation_required' || result.missing?.length || action === '--recover' && result.state !== 'ready') process.exitCode = 2;
    } else if (action === '--demo') {
      const { walkthrough } = await import(`${root}/agentteam/checks/workflow.mjs`);
      await walkthrough(relations);
    } else {
      check(!action.startsWith('--'), '未识别的命令，请查看 --help。');
      const { chooseStrategy } = await import(`${root}/task-runtime/lead.mjs`);
      const plan = chooseStrategy({ goal: args.join(' ') });
      const route = { Quick: '直接答复，不调用项目命令。', Swarm: '按方向独立取证，已授权且分线独立的原单用 --swarm 汇总。',
        Project: '已授权的原单用 --run 接续，保留审批、独验与签收。' };
      console.log(`${plan.mode}  ·  ${plan.reason}\n仅建议，未创建项目或派发工作。${route[plan.mode]}`);
    }
  } catch (error) {
    const message = error.code === 'expansion_busy' ? '请先核清在途任务、审批、资源占用和未结交接，再扩线。'
      : error.message.startsWith('AgentTeam ·') ? error.message : error.code === 'EEXIST'
      ? '已有接入正在进行。请查询原项目状态，不重复启动。'
      : error.message.includes('git --no-optional-locks') ? '未找到 Git 仓库，请指定项目根目录。'
      : `请检查安装完整性、仓库目录和原启动回执（${error.code || '宿主不可用'}）。`;
    console.error(message);
    process.exitCode = 1;
  }
}
