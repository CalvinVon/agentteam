#!/usr/bin/env node
import { readFileSync } from 'node:fs';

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
  --add-member designer   明确给当前项目增加一名共享设计师，已有则复用
  --research-budget       从标准输入读取研究总额度和批准资料 JSON，默认并发 2
  --research 课题号        从标准输入提交课题给总监，只有获准额度内才可调度
  --research-status [课题号]  只读查看研究额度、进度或本版结论
  --status [仓库目录]     本机只读核对项目与成员
  --doctor [仓库目录]     查询状态并检查原生宿主依赖
  --recover [仓库目录]    仅接续有退出证明的原生成员
  --goal 任务号 [--line N] [--design] [--run]  多线须指定线号。--design 用共享设计师和该线 QA
  --run 任务号            接续原单，交互终端最长 30 分钟，非交互 8 分钟后返回 resume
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
    if (['--connect', '--recover', '--archive-empty', '--goal', '--run', '--step', '--add-member', '--research-budget', '--research'].includes(action)) {
      check(!process.env.AGENTTEAM_SEAT && !process.env.HERDR_TASK_DB, '成员不能递归组队或派工，请沿原任务交接。');
      const thread = process.env.ALMA_THREAD_ID;
      if (thread) {
        const { execFileSync } = await import('node:child_process');
        const ref = `alma:${thread}`;
        let status;
        try {
          status = JSON.parse(execFileSync('alma', ['lead', 'status', '--lead', ref, '--json'], {
            encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
          }));
        } catch { throw new Error('AgentTeam · 无法核实当前 Alma Lead 模式，保留原项目，只查进度。'); }
        check(status?.lead === null || status?.lead?.ref === ref && status.lead.active === false,
          '请先确认当前 Alma 会话已关闭 Lead 自主派发。可用 --status 或 --progress 只读查看。');
      }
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
    } else if (['--goal', '--run', '--step', '--progress', '--wait', '--research'].includes(action)) {
      const start = action === '--goal' && args.length === 3 && args[2] === '--run';
      const submitting = action === '--goal' || action === '--research';
      check((args.length === 2 || start) && (!submitting || !process.stdin.isTTY), '请指定任务号，目标从标准输入传入。');
      verify();
      const { manual } = await import('./manual.mjs');
      const goal = submitting ? readFileSync(0, 'utf8').trim() : undefined;
      console.log(JSON.stringify(await manual(start ? '--run' : action, target, goal, number, design)));
    } else if (['--status', '--doctor', '--connect', '--recover', '--archive-empty'].includes(action)) {
      check(args.length <= 2 && !target?.startsWith('--'), '仅接受一个目标仓库目录，只有初次接入可指定线数。');
      verify();
      const { projectCommand } = await import('./project.mjs');
      const result = await projectCommand(action, target, number, designer);
      console.log(JSON.stringify(result));
      if (result.state === 'reconciliation_required' || result.missing?.length || action === '--recover' && result.state !== 'ready') process.exitCode = 2;
    } else if (action === '--demo') {
      const { walkthrough } = await import(`${root}/agentteam/checks/workflow.mjs`);
      await walkthrough(relations);
    } else {
      check(!action.startsWith('--'), '未识别的命令，请查看 --help。');
      const { chooseStrategy } = await import(`${root}/task-runtime/lead.mjs`);
      const plan = chooseStrategy({ goal: args.join(' ') });
      console.log(`${plan.mode}  ·  ${plan.reason}\n仅建议，未创建项目或派发工作。按建项时的固定线数复用成员，不另起线程。`);
    }
  } catch (error) {
    const message = error.message.startsWith('AgentTeam ·') ? error.message : error.code === 'EEXIST'
      ? '已有接入正在进行。请查询原项目状态，不重复启动。'
      : error.message.includes('git --no-optional-locks') ? '未找到 Git 仓库，请指定项目根目录。'
      : `请检查安装完整性、仓库目录和原启动回执（${error.code || '宿主不可用'}）。`;
    console.error(message);
    process.exitCode = 1;
  }
}
