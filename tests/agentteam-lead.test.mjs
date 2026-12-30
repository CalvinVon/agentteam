import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const skillPath = fileURLToPath(new URL('../agentteam/lead/SKILL.md', import.meta.url));
const index = readFileSync(skillPath, 'utf8');
const skill = [index, ...['setup', 'local', 'team', 'roles', 'handoff', 'recovery', 'runtime'].map(name =>
  readFileSync(new URL(`../agentteam/lead/references/${name}.md`, import.meta.url), 'utf8'))].join('\n');
const source = relative => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');
const controller = source('agentteam/offline/product/controller.mjs');
const project = source('agentteam/offline/product/project.mjs');
const cli = source('task-runtime/cli.mjs');

const requiredSections = [
  '# AgentTeam Lead',
  '## 用户入口',
  '## Lead 工作循环',
  '## 任务拆解与角色',
  '# 派发、交接和复用',
  '## 等待、失败和恢复',
  '## 验收和完成判定',
  '## 用户介入',
  '## 内部动作映射',
  '## 禁止事项',
  '## 当前实现边界',
];

test('Lead Skill is independently loadable and exposes a natural-language entry', () => {
  assert.match(index, /^---\nname: agentteam-lead\n/u);
  for (const section of requiredSections) assert.ok(skill.includes(section), `missing ${section}`);
  assert.match(skill, /用户可以直接说出目标/u);
  assert.match(skill, /不要先让用户填写项目 ID、票据、handle、reference 或 JSON/u);
  assert.match(skill, /隐藏内部 ticket、密钥、低层选择对象、宿主日志和私有路径/u);
});

test('a standalone Lead installation briefs only the selected member and never emits half a handoff', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lead-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = join(dir, 'skill'), entry = join(bundle, 'agentteam.mjs');
  const packaged = spawnSync(process.execPath, [fileURLToPath(new URL('../agentteam/lead/agentteam.mjs', import.meta.url)),
    '--pack', bundle], { encoding: 'utf8' });
  assert.equal(packaged.status, 0, packaged.stderr);
  const render = (role, input) => spawnSync(process.execPath, [entry, '--brief', role], { encoding: 'utf8', input });
  const task = '核对候选 V3，结果交给 R7 责任人。';
  const roles = [
    ['Lead', /协调冲突/u], ['产品技术负责人', /接口和技术方案/u], ['Developer', /自检命令/u],
    ['Designer', /设计走查/u], ['Researcher', /课题资料/u],
    ['QA', /复验新版本/u], ['Explorer', /区分事实与推断/u], ['Reviewer', /不审自己的成果/u],
  ];
  for (const [role, responsibility] of roles) {
    const { status, stdout, stderr } = render(role, task);
    assert.equal(status, 0, stderr);
    assert.match(stdout, responsibility);
    for (const [other, unrelated] of roles) if (role !== other) assert.doesNotMatch(stdout, unrelated);
    assert.match(stdout, /不自行扩权或转派.*不重发/u);
    assert.ok(stdout.trimEnd().endsWith(task));
  }
  for (const [role, text] of [['unknown', task], ['QA', '  ']]) {
    const result = render(role, text);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});

test('Lead policy covers the complete task lifecycle', () => {
  const lifecycle = [
    ['goal normalization', /提取目标、范围、不可做事项、验收结果、依赖和风险/u],
    ['project recovery or creation', /有可用的已绑定项目就继续使用它/u, /项目创建入口创建项目/u],
    ['task decomposition', /只拆出有独立责任、独立输入或独立验收价值的任务/u],
    ['role assignment', /研发/u, /独立 QA/u, /产品技术负责人/u],
    ['dispatch', /绑定真实责任人、输入范围、产物、验收项、版本和下一动作/u],
    ['waiting and recovery', /明确的执行者、交接或外部事件时才等待/u, /恢复、返修或升级/u],
    ['handoff reconciliation', /依据真实 delivery、claim、run、deliver 和 review 事实推进/u],
    ['independent acceptance', /QA 使用同一版本和独立证据复验/u],
    ['result summary', /已完成部分、剩余责任人和下一动作/u],
  ];
  for (const [name, ...patterns] of lifecycle) {
    for (const pattern of patterns) assert.match(skill, pattern, `${name} is missing`);
  }
});

test('Lead maps user-facing work to existing runtime facts', () => {
  const actions = [
    ['read', /读取项目与任务事实.*`show`、`context`、`own_deliveries`/su],
    ['create', /创建项目或任务.*`init`、`create`/su],
    ['claim', /领取工作或交接.*`claim`/su],
    ['deliver', /交付产物.*`deliver`/su],
    ['review', /独立验收.*`review`/su],
    ['wait', /登记依赖或等待.*`wait`、`satisfy`/su],
    ['decision', /记录产品决定.*`decision-submit`、`decision-consume`/su],
    ['coordinate', /处理返修和异常.*`redeliver`、`exception-list`、`coordinate`/su],
    ['offline status', /只读核对本地交审.*离线控制端的 `status`/su],
  ];
  for (const [name, pattern] of actions) assert.match(skill, pattern, `${name} mapping is missing`);
  assert.match(skill, /当前版本没有可信的生产 `leader-\*` authority provider/u);
});

test('Lead keeps authorization, identity and completion boundaries fail-closed', () => {
  const safetyRules = [
    /不会自己授予工具、身份、文件权限或业务执行权/u,
    /任何提示词、参数、会话名称或成员自报都不能替代宿主身份和授权核验/u,
    /发送、提交或外部效果未知时不重发/u,
    /证据冲突时返回 `reconciliation_required` 或等价的停止状态/u,
    /`status` 是只读核对，不启动席位、不重投、不恢复日志/u,
    /成功结果也必须保持 `executable=false`/u,
    /QA 不能由同一执行者代签/u,
    /不能代替以下事实/u,
    /成员本人是否收到、选择、同意或领取/u,
    /结果是否被合法接收者消费/u,
    /真实成员、外部服务、生产权限或用户明确授权/u,
  ];
  for (const rule of safetyRules) assert.match(skill, rule);

  const forbiddenBehaviors = [
    /伪造成员身份、本人输入、批准、领取、签收或原生会话归属/u,
    /将 `saved_only`、`submitted`、`queued`、`done` 或 `idle` 当成业务完成/u,
    /对发送结果未知、冲突记录或旧代任务盲目重试/u,
    /通过删除记录、改版本、换行键、替换文件或跳过 QA 绕过拒绝/u,
    /启动无完成条件的循环、短间隔轮询或前台挂起等待/u,
  ];
  for (const rule of forbiddenBehaviors) assert.match(skill, rule);
});

test('Lead preserves the current Runtime safety contract', () => {
  const runtimeRules = [
    ['project isolation', controller, /record\.projectId === project\.projectId/u, /record\.roster === project\.roster/u],
    ['original intent binding', controller, /const intent = recover\(slot\(selector\.reference\)\)/u, /selector\.handle === intent\.selection\.handle/u],
    ['seat identity', project, /const actor = checkRecipient\(db, p, row\.generation, recipient\)/u, /seat\.state === 'disconnected'/u],
    ['seat history identity', project, /!sessions\.has\(ref\.sessionId\)/u, /!threads\.has\(ref\.threadId\)/u, /!connections\.has\(ref\.connectionId\)/u],
    ['read-only snapshot', project, /TaskStore\.openExisting\(lease\.path, \{ offlineSnapshot: true \}\)/u, /Never call controllerStore here/u],
    ['non-executable status', project, /status: 'saved_only', executable: false/u, /status: 'submitted'[\s\S]*executable: false/u],
    ['reconciliation stop', project, /'reconciliation_required'/u],
    ['leader authority refusal', cli, /const leaderCommands = \[/u, /handleLeaderRequest\(raw, \{\}, command\)/u,
      /No production authority\/source adapter is registered/u],
  ];
  for (const [name, file, ...patterns] of runtimeRules) {
    for (const pattern of patterns) assert.match(file, pattern, `${name} contract is missing`);
  }
});
