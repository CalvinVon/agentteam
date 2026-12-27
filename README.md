# herdr-agent-orchestration

Herdr 上的小型 Agent Team 协作技能，以及独立运行的只读观测 Web。目标是让团队持续推进，同时看清通信、等待与用量。

A Herdr team workflow and an experimental local, read-only observatory. No npm dependencies.

**接手先读：[项目交接与迭代方向](docs/HANDOFF.md)。** 本期独立实验，不接入 CompoundPowers；Web 按模块组织，未来再考虑迁入插件主界面。Memory 暂停。当前实现有自检，尚无独立 QA 完整验收。

## 是什么

给 Herdr（herdr-core + herdr-app）里的 coding agent 团队一套可执行的协作约定：

- **角色分工**：项目经理管进度，技术专家管方案/架构，研发按方案实现，测试独立负责测试域与验收。
- **职责独立**：方案内细节由责任成员自主决定，不建立逐级请示或统一消息中转链。
- **自决与升级**：授权内自行推进；具体依赖交给提供者；真正需要权限、范围或业务决定才询问用户。
- **必要交接**：成员用 `hc send` 交付结果和依赖请求；无新事实不回执、不轮询同行；`done` 不代表任务完成。
- **缺陷闭环**：`todo → done → resolve / reopen / block / reject`，每步带证据，关闭权分离。
- **交付审核**：文件发布到办公室信息墙与工位档案袋；审核用唯一 `review.path.<UUID>` 与真实等待，取消不算批准。
- **对用户说人话**：决策请求必须过 ELI5 自检（背景、现状、选项影响与成本、推荐、业界参照、不决定的后果）。

## 安装

```bash
git clone https://github.com/CalvinVon/herdr-agent-orchestration.git
cd herdr-agent-orchestration
mkdir -p ~/.agents/skills
# 仅在目标不存在时执行；已有安装先检查，不覆盖。
ln -s "$PWD" ~/.agents/skills/herdr-agent-orchestration
```

技能从仓库根目录读取 `SKILL.md`，`references/` 按需加载。

以上路径适用于支持 `~/.agents/skills` 的 agent 宿主；其他宿主使用其规定的 skill 目录。重新开启会话后，让 agent 读取本技能，例如：“在当前 Herdr tab 派一个研发 agent，按指定方案实施，不再派子 agent。”从一个明确任务开始，无需一次创建四个角色。

使用前通过 `hc --help`、`herdr-app --skill` 核对 Core/App 接口；旧版 `herdr` multiplexer 不是相同接口。模型、MCP、浏览器与账号能力取决于你的 agent 环境，安装本 skill 不会提供这些能力。Office 发布/审核涉及个人 mod，仓库不附带这些 mod。只试观测页面可直接使用下方空来源启动命令。

### AgentTeam Lead 入口

`agentteam/lead/SKILL.md` 是独立的 Lead 主控入口，职责是把自然语言目标编排为项目恢复或创建、任务拆解、角色派发、等待恢复、独立验收和结果汇总。它复用已有 `task-runtime` 事实和离线交审能力，不改变根目录 Herdr Skill，也不依赖 Alma。

支持 `~/.agents/skills` 的宿主可以单独加载它：

```bash
mkdir -p ~/.agents/skills
ln -s "$PWD/agentteam/lead" ~/.agents/skills/agentteam-lead
```

已有同名安装时先检查并复用，不覆盖。加载后直接给主控一个自然语言目标即可。`ticket`、`handle`、`reference`、运行时 JSON 和内部路径属于主控内部协议。当前 Skill 不创建真实成员、不授予生产权限，也不把离线 `status` 结果解释成执行许可。

依赖：

- `herdr-core`（`hc`）与 Herdr App；
- Python 3（团队注册表）；
- Node.js 20+（漏报监听脚本）。

## 组成

| 路径 | 内容 |
|---|---|
| `SKILL.md` | 入口：责任边界、派遣门禁、注册表、安全底线 |
| `references/roles.md` | 四角色提示、用户覆盖、成员更新 |
| `references/collaboration.md` | 自决与升级、技术信息路由、缺陷闭环、决策模板 |
| `references/deliverables-review.md` | 交付发布、唯一审核交接、批准边界 |
| `references/dispatch.md` | 选人、复用、新建、布局、结果收集 |
| `references/harnesses.md` | harness 选择、技术负责人 Astra 门禁 |
| `references/team-display.md` | 角色标签与标签页命名 |
| `references/services.md` | 开发服务启动、复用与可见性 |
| `scripts/team_registry.py` | 团队元数据持久化与实时核验 |
| `scripts/relay_watch.mjs` | 只读漏报监听：结束未汇报、团队停摆、全员阻塞时提醒父级（默认 600 秒无人在工作时提醒，`--stall 0` 关闭） |
| `docs/solutions/` | 复盘：这套规则为什么长成这样 |
| `observatory/` | 独立本地采集、SQLite、HTTP/SSE、模块化 Web 与测试 |
| `docs/HANDOFF.md` | 产品方向、实现边界、验证缺口与接手顺序 |
| `docs/pitfalls.md` | 已知的坑与对应修法 |
| `docs/diagrams/` | 缺陷闭环与消息驱动机制图 |

## 延伸阅读

- [协作规则复盘](docs/solutions/2026-11-24-agent-team-collaboration-retrospective.md)：这些规则是怎么被真实失败逼出来的
- [Agent 状态语义](docs/solutions/2026-11-24-agent-state-semantics.md)：`done`、`blocked`、等待与漏报
- [Herdr App mod 经验](docs/solutions/2026-11-24-herdr-app-mod-practices.md)：抽屉、悬停、渲染与验证
- [侧边 agent 的触发与布局](docs/solutions/2026-11-24-side-agent-trigger-and-layout.md)：协调者留左半、子 agent 竖排
- [角色用什么模型](docs/solutions/2026-11-24-model-routing-decisions.md)：技术负责人固定强档
- [交付物数据模型](docs/solutions/2026-11-24-artifact-display-data-model.md)：发布记录、身份与墙面展示
- [已知的坑](docs/pitfalls.md)

## 设计取舍

- 不让项目经理成为唯一沟通口：技术问题归技术负责人，成员直接协作。
- 也不让技术负责人成为新的唯一中转：日常实现、复现、复测仍同行直连。
- 不做秒级轮询：`hc wait --children any/all` 一次收束；失败靠 Core 通知。
- 不用聊天当状态机：状态与证据写进任务或交付记录。
- 关闭权分离：研发不能自己宣布验收通过；业务口径只能由用户或其授权角色裁定。

## 测试

```bash
python3 -m unittest discover -s tests -q
node --test tests/relay-watch.test.mjs
```

## 状态图

- `docs/diagrams/defect-loop.html` — 缺陷与验收闭环
- `docs/diagrams/message-loop.html` — 消息驱动与漏报兜底

## Herdr Observatory 独立实验

`observatory/` 是本仓独立的只读实验：登记的 OMP/Codex 文件和指定 Herdr 终端 → SQLite → HTTP/SSE → Web。不调用或依赖 CompoundPowers，不改变团队派发/恢复规则，不发送消息、不控制 agent；memory 暂停。

需要 **Node.js 24.19+**（`node:sqlite`），不安装 npm 依赖。先用空 allowlist 启动，页面会明确显示无来源覆盖：

```bash
node observatory/server.mjs --config observatory/config.example.json --data .context/observatory-data --port 4318
```

地址：<http://127.0.0.1:4318/>。终端内 `Ctrl+C` 停止，仅结束本实验服务和它自己的只读订阅；不会停止 Herdr 或团队。使用 Herdr 持久预览时遵循 [服务展示规则](references/services.md)：

```bash
hc run --bg --no-notify --outlive-parent --name herdr-observatory --cwd "$PWD" -- node observatory/server.mjs --config .context/observatory-local.json --data .context/observatory-data --port 4318
```

启动后将返回的服务 terminal 放入当前项目已有 tab，核验 `/api/health` 与实际日志。需要停止时只停止本次创建的服务地址。示例端口占用时换一个空闲端口，不杀其他服务。

### 来源登记与证据口径

复制空配置到本项目私有 `.context/observatory-local.json`，显式填写 `sources` 数组。每个文件登记 `id`（重启保持不变）、`format`（`omp` / `codex`）、`team`、绝对真实 `path`；可选 `session`、`terminal`、`identity`、`role`。不扫描用户目录，不接受客户端指定文件路径，不接受符号链接。最多 32 个文件，每次每文件读取 1 MiB，单行最多 256 KiB；超限、损坏、缺失和权限失败均产生覆盖诊断。

来源可以省略会话，采集器只从原生 session/session_meta 头读取；身份缺失保持未知。`identity` 使用核验过的 `core.id:address:created_ms`，不能靠 cwd 或角色名绑定；`role` 必须有 `roleFrom` 毫秒时间，必要时加 `roleTo`。已有日志跨恢复/终端身份且没有可靠绑定时，省略终端/角色绑定。不要给同一文件建立多个来源 ID。

实时状态为可选 `herdr: {core, team, terminals: [{address, created_ms}]}`，只采集列表中的本地终端（最多 16 个）。先只读 `hc server status` 和 `hc get <address>` 核验；core 或创建身份不符则拒绝绑定。没有历史回放；missed、断连与重新快照只说明覆盖变化，不补造中间事件。

| 数据 | 已实现的口径 | 覆盖边界 |
|---|---|---|
| 通信 | 原生调用 ID 关联发送与工具结果；同调用重导一次、不同调用分别计数 | 只把完整单条字面量 `hc send` 当尝试；循环、复合命令与复杂 eval 仅候选 |
| 结果 | `SendResult.turn` 证明宿主接受，`started` 单独保留 true/false/unknown | 接受不等于已读、开始工作不等于业务完成；接收无关联键不合并发送计数 |
| eval | 单条 `await tool.bash({command: "…"})` 字面量子集 | 其他代码没有精确次数；Codex 非 function_call 工具类型可显示 unsupported |
| 提问 | 表单按唯一字段名统计题目；工具 ID 关联直接 JSON/answers、取消、未知 | 不存答案；宿主审批事件未支持，审批 0 不代表没有审批 |
| 用量 | OMP 主/辅助分别列，费用仅为日志记录 USD；Codex 累计差分、回退开新段 | 缓存/推理子项不重复相加；无原生稳定 ID 保留指纹歧义，无价格不估账单；任务未归因单列 |
| 成员 | 状态、最近动作/结果逐字段带来源时间；成功 todo 操作给出脱敏任务登记/完成数；done 显示回合结束 | 不显示任务标题，不把登记数当团队完成；下一步/等待对象缺明确来源时未知，blocked 仅说明等待人工 |
| 历史 | 事件和文件游标同事务，完整行提交；替换/截断建立新代际 | 无稳定身份不能声称完全去重；删除前未采集历史无法恢复 |

只保存白名单结构化事实和来源 ID/代际/字节位置/摘要哈希，**不保存或提供正文、shell 文本、提问答案或私有推理**。证据抽屉同样只显示脱敏事实。服务仅绑定 loopback，拒绝外部 Host/Origin、跨站请求与非 GET；无任意文件读取或原文导出端点。数据目录 `0700`、数据库 `0600`，配置也应设为 `0600`。停止服务不会删除账本。

### 页面模块与查询边界

- [collector.mjs](observatory/collector.mjs)：有界文件采集、代际/游标及 Herdr 只读状态订阅。
- [normalize.mjs](observatory/normalize.mjs)：原生 OMP/Codex 记录转脱敏事实。
- [store.mjs](observatory/store.mjs)：SQLite 事务、通信/提问/用量投影与证据查询。
- [server.mjs](observatory/server.mjs)：`GET /api/snapshot?team=&session=&role=&from=&to=`（时间为毫秒）、`/api/evidence?id=`、`/api/events?after=`、`/api/health`。
- [team-view.mjs](observatory/web/team-view.mjs)：`mountTeamView(root, {client, selection, onSelectionChange})` 返回 `updateSelection`、`unmount`。不读写 window.location、不拥有全局导航；CSS 仅作用于 `.ho` 子树，`--ho-*` 可覆盖主题。
- [client.mjs](observatory/web/client.mjs)：注入服务地址；`read` / `evidence` 支持 AbortSignal，`subscribe` 返回清理函数。
- [shell.mjs](observatory/web/shell.mjs)：独立入口、服务地址、URL 序列化/前进后退与页面生命周期；迁入其他外壳时由其替换。没有平台适配层。

SSE 只发布落库后的事件序号，支持 Last-Event-ID 续传；页面断线保留旧数据并显示连接状态。关闭实时跟随后可按团队、角色、会话和时间复盘。每次投影最多最近 10000 事件、100000 用量记录；明细最多 200、单组证据最多 100、筛选项最多 500，达到范围应缩小时间。截断不会伪装成完整统计。Herdr App 当前原生命令没有 URL 查看入口，本期使用独立 URL，不改全局 Office mod。

### 自检

```bash
node --test observatory/test/communication.test.mjs observatory/test/recovery.test.mjs observatory/test/usage-questions.test.mjs observatory/test/views.test.mjs
```

测试使用隔离临时文件/SQLite/loopback，不发真实消息、不重启团队。浏览器自检须另验实际页面、历史与 URL、键盘证据抽屉、窄屏以及不同容器挂载/卸载；单元测试不能替代可视证据，实施 agent 自检不等于独立 QA。公开交接见 [HANDOFF](docs/HANDOFF.md)。本机 `.context/` 的配置、数据库和证据不随仓库发布。

## License

MIT
