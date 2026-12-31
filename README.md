# AgentTeam

Herdr 上的小型 Agent Team 协作技能，以及独立运行的只读观测 Web。目标是让团队持续推进，同时看清通信、等待与用量。

A Herdr team workflow and an experimental local, read-only observatory. No npm dependencies.

**接手先读：[项目交接与迭代方向](docs/HANDOFF.md)。** 本期独立实验，不接入 CompoundPowers；Web 按模块组织，未来再考虑迁入插件主界面。Memory 暂停。当前实现有自检，尚无独立 QA 完整验收。

## 是什么

给 Herdr（herdr-core + herdr-app）里的 coding agent 团队一套可执行的协作约定：

- **按需组队**，默认由 TL 协调进度、依赖与交付，产品技术负责人澄清需求并设计方案，研发实现并自检，独立 QA 签发验收结论。
- **产品范围、验收条件与技术方案分别记录依据**。复杂项目或需要独立架构评审时可拆分产品与技术职责，仍遵守容量、模型和权限门禁。
- **自决与升级**：授权内自行推进；具体依赖交给提供者；真正需要权限、范围或业务决定才询问用户。
- **必要交接**：成员用 `hc send` 交付结果和依赖请求；无新事实不回执、不轮询同行；`done` 不代表任务完成。
- **缺陷闭环**：`todo → done → resolve / reopen / block / reject`，每步带证据，关闭权分离。
- **交付审核**：文件发布到办公室信息墙与工位档案袋；审核用唯一 `review.path.<UUID>` 与真实等待，取消不算批准。
- **目标与焦点**：侧边创建按发起对话的 `HC_TERMINAL_ID` 定位所属 Tab，使用显式 `pane` 与 `focus: false` 后台布局，保持用户当前窗口和焦点；旧版接口不足时报告展示限制，不切焦点绕过。
- **对用户说人话**：决策请求必须过 ELI5 自检（背景、现状、选项影响与成本、推荐、业界参照、不决定的后果）。

## 安装

```bash
git clone https://github.com/CalvinVon/herdr-agent-orchestration.git agentteam
cd agentteam
mkdir -p ~/.agents/skills
# 仅在目标不存在时执行；已有安装先检查，不覆盖。
ln -s "$PWD" ~/.agents/skills/herdr-agent-orchestration
```

技能从仓库根目录读取 `SKILL.md`，`references/` 按需加载。

以上路径适用于支持 `~/.agents/skills` 的 agent 宿主；其他宿主使用其规定的 skill 目录。重新开启会话后，让 agent 读取本技能，例如：“在当前 Herdr tab 派一个研发 agent，按指定方案实施，不再派子 agent。”从一个明确任务开始，无需一次创建四个角色。

使用前通过 `hc --help`、`herdr-app --skill` 核对 Core/App 接口；旧版 `herdr` multiplexer 不是相同接口。模型、MCP、浏览器与账号能力取决于你的 agent 环境，安装本 skill 不会提供这些能力。Office 发布/审核涉及个人 mod，仓库不附带这些 mod。只试观测页面可直接使用下方空来源启动命令。

### AgentTeam Lead 入口

`agentteam/lead/SKILL.md` 用已有 `task-runtime` 记录任务、返修和独立验收。每个本机项目一名技术总监兼 PM，每条线固定一名研发和一名独立 QA。首次 `agentteam --connect` 默认单线，获权后可用 `agentteam --connect --lines 3` 建立三线七席。线数范围 1 到 5。重复接入复用原成员，退出只恢复原线原会话。研发席通过 macOS 沙箱离线自检，升级不会热替换在线进程。

在 Alma 问“团队里谁是谁”，或运行 `agentteam --members [仓库目录]`，按固定角色和业务线查找当前聊天。A 至 E 线对应第 1 至 5 线，单线沿用 A 线。`pane` 是核实在线后的终端，`alma_chat` 是查询时的聊天标题，`registered_model` 是会话登记时的模型。Alma 不可用时仍可查名单。标题和终端忙闲不代表任务归属或验收结果。该命令不会重命名聊天、发消息或启动成员。

建队、扩线、增设设计师和恢复完成后，若 Herdr 已为成员分配独立标签页，Alma 侧边栏会显示类似 `A 线 · 研发 · OMP` 的固定名称，并保留任务摘要。已有项目或桌面稍后才打开时，用 `agentteam --sync-names [仓库目录]` 补名。`sidebar` 返回 `named` 表示已命名，`custom` 表示保留原名，`unavailable` 表示暂无可单独命名的标签页或桌面接口不可用，`disconnected` 表示未核实在线。此操作不恢复进程、不派单。

已有项目另获授权后用 `agentteam --expand-lines 2` 从单线三席扩至双线五席。参数是目标总线数，重复执行不会再建席。原总监和第一线保留，第二线使用独立的研发和 QA。须先结清在途工作、核对原席在线及主控版本，详见[原地扩线](agentteam/lead/references/setup.md)。

首次接入可用 `agentteam --connect --lines 3 --designer 1` 建立八席。已有项目用 `agentteam --add-member designer` 明确增加一名共享设计师。设计目标用 `agentteam --goal spec --design --line 2 --run`，由第二线 QA 独验。总监在任务图上将已通过的版本交给各线。

外部研究按课题开独立进程。默认无额度，不启动研究员。通过 `agentteam --research-budget` 从标准输入授权累计 Token、时长、资料读取次数、费用和指定资料。用户可用 `agentteam --research 课题号` 把问题交给总监，或由研发、设计师就本人工作申请。`agentteam --research-status` 只读核对。见[授权样例和召回](agentteam/lead/references/local.md#隔离研究)。

Alma 可在原对话展示命令返回的进度。保持 Alma Lead 自主模式关闭，不自动创建或挂接线程。其他线程没有项目身份。在带有 `ALMA_THREAD_ID` 的会话中，接入和派工前只读核对当前会话的模式。自主模式开启或核对失败时只能查询。独立使用 `agentteam` 无需安装 Alma。

在已加载 `agentteam-lead` 的会话里，直接说“用 AgentTeam 按这份 PRD 交付并独立验收”。[Lead 入口](agentteam/lead/SKILL.md) 按需读取操作说明，直接在目标仓库运行全局命令 `agentteam`。首次交接用 `--brief` 只组装[选定角色](agentteam/lead/references/roles.md)、共用约定和本次任务。

获权后，单线用 `agentteam --goal 任务号 --run`，多线用 `agentteam --goal 任务号 --line 2 --run`。正文走标准输入，已有任务只用 `agentteam --run 任务号`。不同线可同时执行互不冲突的任务，跨线输入由总监在上游交付前通过 `graph-set` 绑定。`agentteam --status` 查看各线成员和任务状态汇总。交互终端单次最长 30 分钟，非交互 8 分钟。返回 `resume` 且授权仍有效时只续原号。遇到控制变化、回执不明、额外签收时按[本机任务](agentteam/lead/references/local.md)处理。`--progress` 只读，`--step` 和 `--wait` 可用于单步核对。

用 Node.js 24.19+ 离线安装受信任的本地 npm 发行包。裸目标只生成建议。`--demo` 在临时私库演练，结束即清理，不连接真实会话或模型。

```sh
npm install -g --offline --ignore-scripts /绝对路径/agentteam-lead.tgz
agentteam --install
agentteam '从网络、渲染、数据处理三个方向排查性能'
agentteam --demo
```

现有项目的调用与验证见 [团队操作说明](task-runtime/TEAM-USAGE.md)。`agentteam/offline` 保留原独立安装版，其安装器不包含新增协作功能。

支持 `~/.agents/skills` 的宿主可以单独加载它：

```bash
mkdir -p ~/.agents/skills
ln -s "$PWD/agentteam/lead" ~/.agents/skills/agentteam-lead
```

加载后说“用 AgentTeam 接入当前项目”。Skill 自动定位 Git 根目录、检查依赖、安装本机版本并建立专用协调、研发和独立 QA 会话。再次接入复用原库。说“查看团队状态”即可直接核对成员，无需 MCP 服务。接入不会发业务提示或打开自动调度。领取、交付和验收仍由原生成员本人操作。

开发时可使用上面的 Skill 链接。发布者在源码仓库运行 `node agentteam/lead/agentteam.mjs --pack /目标目录/agentteam-lead`，再到生成目录运行 `npm pack --offline --ignore-scripts`。包自带运行时、成员登记和校验清单，禁止用源码目录做全局链接。升级先安装新 tarball 再执行 `agentteam --upgrade`。彻底卸载须在 `agentteam --uninstall` 成功后执行 `npm uninstall -g agentteam-lead`。建立原生团队还需 Git、Python 3、Herdr Core 和已完成首次设置的 OMP。

本机入口支持 `--install`、`--upgrade`、`--uninstall`。版本保存在用户的 XDG 数据目录，任务库和 OMP 会话保存在独立的 XDG 状态目录。升级保留在用版本，卸载保留项目。`--connect`、`--status`、`--doctor`、`--recover` 可附带目标仓库目录，默认使用当前目录。首次接入会先保存原生会话，全员退出后即使从未对话也能在同一 Core 内按原身份恢复。启动结果未知或同名仓库冲突时先核实原单，禁止新建第二份项目。

若明确要求清理旧版空白安装并重装，`--archive-empty` 仅在原三席都正常退出、没有会话文件、记录只有初次登记和退出时，将原项目目录完整移入同一私有状态目录下的 `retired/`。之后 `--connect` 会创建新身份。已有会话或业务记录的项目不能走这条路径。

依赖：

- `herdr-core`（`hc`）与 Herdr App；
- Python 3（团队注册表）；
- Node.js 20+（漏报监听脚本）。

## 组成

| 路径 | 内容 |
|---|---|
| `SKILL.md` | 入口：责任边界、派遣门禁、注册表、安全底线 |
| `references/roles.md` | 默认角色提示、按需拆分、成员更新 |
| `references/collaboration.md` | 自决与升级、技术信息路由、缺陷闭环、决策模板 |
| `references/deliverables-review.md` | 交付发布、唯一审核交接、批准边界 |
| `references/dispatch.md` | 选人、复用、新建、布局、结果收集 |
| `references/harnesses.md` | harness 选择、产品技术负责人及拆分后的技术负责人 Astra 门禁 |
| `references/team-display.md` | 角色标签与标签页命名 |
| `references/services.md` | 开发服务启动、复用与可见性 |
| `scripts/team_registry.py` | 团队元数据持久化与实时核验 |
| `scripts/relay_watch.mjs` | 只读漏报监听：成员回合结束/阻塞提醒；事件流快照确认 ready。`--stall` 默认关闭，显式开启待交付观察窗口，不将运行状态当业务进展 |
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
- [角色用什么模型](docs/solutions/2026-11-24-model-routing-decisions.md)（模型选择以[当前门禁](references/harnesses.md)为准）
- [交付物数据模型](docs/solutions/2026-11-24-artifact-display-data-model.md)：发布记录、身份与墙面展示
- [已知的坑](docs/pitfalls.md)

## 设计取舍

- 产品与技术方案问题直接找产品技术负责人，日常实现、复现、复测由研发和独立 QA 直接协作。
- 已定目标、范围或验收标准的变更由用户决定。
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

## 持久任务运行时（独立实验）

`task-runtime/` 用 Node.js 24.19+ 标准库 SQLite 保存业务任务、执行、交接与事件；Python 3 提供 dispatcher 进程锁。与 CompoundPowers 无连接。`task_id / revision / control_epoch / run_id / delivery_id` 分别绑定目标、版本、控制世代、执行与交接。Core 的 done 不关闭任务，只有独立 tester 对当前产物完整覆盖验收才能关闭。

隔离 RPC 回执入口：`task-runtime/rpc-receipts.mjs` 的 `RpcReceiptHost` 为独占 `omp --mode rpc` 进程建立持久 request ID，先落库唯一 `receipt_id`，最多提交一次同 ID `prompt`。只承认该 ID 的 host `response(prompt)` 接纳和终态 `prompt_result`：官方完成的结算才记 `consumed`，同 ID aborted 记 `cancelled` 且不宣称消费，丢回执/进程退出/暂停/停止竞态/非空闲会话/错误 session 记 `unknown`，不重发并阻止未结算 episode 再提交。`consumed` 仅表示宿主完成了该 prompt，不是业务验收、工具授权或副作用停止证明；调用方仍须在业务入口重查任务、输入、epoch、工具范围与暂停。允许 offline 项目及显式绑定的 live 受管 RPC；生产自动和工具权限不因该模块改变。

入口：`node task-runtime/cli.mjs --help`。命令从 stdin 或 `--input FILE` 读取 JSON；私有数据库默认在 `$XDG_STATE_HOME/herdr-agent-orchestration/projects/<project_id>/tasks.sqlite`（未配置时为 `~/.local/state/`），也可显式传 `--db PATH`。不要把任务正文、输入文件、导出或备份提交到仓库。

写请求统一带 `project_id`、唯一 `operation_id`、`actor`、`expected_revision`、`control_epoch`。actor 与成员身份含 `core_id,machine,address,created_ms,harness,session_id`；live CLI 核对真实调用 terminal，不能借 JSON 冒充别人。角色校验不是同一 OS 用户间的安全沙箱。重试已知本地事务用相同 operation_id 和完整原请求；修改内容需新 ID。版本冲突先读取当前事实。

| 动作 | 附加字段及约束 |
|---|---|
| `init` | `team_id,repo,parent,members,source`；parent 必须是 pm/user；成员另含 role；默认 live、调度 disabled。`mode:offline` 只用于隔离记录/验证，永不访问真实宿主 |
| `create` | `task_id,goal,source,acceptance[],owner,reviewer,next_action`；revision=0，reviewer 为独立 tester |
| `claim` | `task_id`，交接承接另带 `delivery_id`；返回 run_id；禁止暂停、取消及旧版本承接 |
| `deliver` | `task_id,run_id,version,artifact,check,remaining[]`；同事务登记产物与交测意图 |
| `review` | `task_id,run_id,version,result,evidence,covered[]`；tester 先 claim；result 为 pass/partial/fail |
| `constraint` | `task_id,text,source`；保留版本与来源；仅 pm/user 可登记有效用户修正 |
| `pause/resume/enable/disable` | parent 的项目 revision、当前 epoch、`source`；每次升 epoch；resume 不等于 enable |
| `cancel` | `task_id,source`；不自动复活，后续需求另建关联任务 |
| `show` | `project_id`，可加 `task_id` 或 `delivery_id`，或单独用 `own_deliveries:true` 发现本人可主动领取的评审、返修、协调交还或依赖恢复通知 |
| `context` | `project_id,task_id`；输出关键约束、来源、指纹、最后操作；传 `packet` 可核验是否陈旧，不裁剪关键约束 |
| `backup` | parent actor、`destination`；SQLite 一致备份，目标必须不存在，输出 schema 版本；OMP 原生 parent 可在暂停时调用 `task_runtime` 的 `backup`，request 只需 `destination`，身份/项目由宿主固定，子成员仍拒绝，不需解除暂停或领取业务 run |
| `export` | `project_id`；输出项目控制、全部任务、交接和来源事件的只读 Markdown |
| `redeliver` | parent、任务 revision、`delivery_id,evidence`；unknown 还须 `outcome:not_sent` 的正面证据；创建新意图，不重放旧尝试 |

**本人主动领取普通评审（TC5）**。仅在未启调度、未暂停、无 `file_access` 的普通项目使用，不启动 runner。作者、独立 tester 和当前 parent 各用自己的已绑定前台 OMP 扩展。`task_runtime` 的 `command` 取下列命令名，`request` 传 JSON 字符串，由扩展固定项目、会话和 PID。例中 ID、修订、代次、版本、证据须换成当次实值。写操作用唯一 `operation_id`，需要重取时保留原请求。

1. 作者按原流程核准输入、`claim`、`deliver`，提交合同范围内能校验 SHA-256 的文件。tester 用 `show` 和 `{"own_deliveries":true}`，不传代查人或其他查询条件。可查本人尚未尝试发送的 `queued` 评审、返修、协调交还或依赖恢复通知。独验自然结束但没有结论时，核清原生停止证据后，原 `claimed` 交接附 `resume_run_id`。用同一交接号与当前修订重新核准领取，不重发原单。用 `show` 分别核任务和原交接。已获知原 ID 可直接核对。
2. tester 在本次输入回合调用 `input-await`，如 `{"task_id":"T","delivery_id":"D","pull":true,"expected_revision":3,"control_epoch":0,"timeout_ms":120000}`。保持原调用等待。parent 用 `show` 加 `{"pending_input_approvals":true}` 核对本人、原 ID 和批次，再分两次用 `show` 加 `{"audit":"inputs","purpose":"核对本批输入","operation_id":"I"}`、`{"audit":"pending","purpose":"核对待写输入","operation_id":"P"}` 审核全项目，不带任务过滤。
3. parent 核实后调用 `input-approve`，如 `{"task_id":"T","approval_id":"A","expected_revision":3,"control_epoch":0,"input_audit_id":"I","pending_audit_id":"P","source":"本批实际核对依据"}`。tester 用原等待调用返回的 `approval_id` 和 `revision` 调 `claim`，如 `{"operation_id":"C","task_id":"T","delivery_id":"D","pull":true,"approval_id":"A","expected_revision":4,"control_epoch":0}`。只容批准增加一次修订。输入、身份、交接或控制变化、超时、未结冲突均须停下核实，不删字段绕过拒绝。
4. tester 核对返回的 `current_run_id`、合同、原文件字节和各验收项，再按实调用 `review`，如 `{"operation_id":"R","task_id":"T","run_id":"原评审运行 ID","expected_revision":5,"control_epoch":0,"version":"v1","result":"pass","covered":["R1"],"evidence":"逐项实测证据"}`。只有全部通过才填 `pass`。重开按原 ID 核 `run_id`、评审事件和 `fulfillment`。主动领取保持 `attempt:0`，不能证明推送或正式消费。`parent_result` 仍走原发送及 `result-confirm`。

**原负责人在依赖满足后续作（WT4 单项依赖）**。沿用 TC5 的普通项目和本人入口。仅适用于原生 OMP 的 developer 在首份产物前，从执行中的 `work` 调用 `wait` 等待一项版本化依赖。运行时记录 `wait_run_id`，历史记录不回填。

1. 指定提供者按原 `dependency_id` 和约定版本核实条件，调用 `satisfy` 提交 `evidence` 和 `next_action`。绑定 `result` 时，系统复核生产任务、原运行、产物版本、修订、合同及文件摘要。人工条件由提供者和 parent 据原件核对，不能凭 `satisfy` 推断已独评或签收。合同未要求签收时，生产任务的 `parent_result` 可仍为 `queued`。要求正式消费时仍须核原通知真实投递、本人入站及唯一的同版 `result-confirm`。
2. 原负责人在通知产生后的新输入回合用 `show` 的 `own_deliveries:true` 找 `dependency_resolved`。首份产物前通知的 `version` 为 `null`。用任务 `show` 核 `dependencies` 中的版本、条件、提供者和证据。按 TC5 第 2、3 步申请、双审计批准和领取，两次都用原恢复通知 ID 和 `pull:true`，不能换成提供者收到的请求 ID。
3. 领取成功后核新 `work` 的 `current_run_id`。原等待记录保留，领取事务重新取得已释放的资源。按合同读取材料，用新运行 `deliver` 首份可核文件，在产物或 `check` 中注明依赖 ID、版本及证据。交付后核原通知的 `fulfillment` 与唯一新 `review`，由独立 tester 按同版验收。

**决定和提供者材料都齐备后续作（WT4 双条件）**。沿用普通停调度项目的本人入口。在首个 `work` 上先 `wait` 登记一项版本化依赖，再以同一 `run_id` 登记结构化问题。下例只说明合成样本的字段，不代表用户选择或批准。

1. 在原 `brief` 内增加 `"resume":{"dependency_id":"status","version":"status-v1","material_use":"execution","next_action":"编写周一切换说明","allow_choices":["yes"]}`。`yes` 必须是该版 `choices` 中明确允许此动作的 ID。该声明进入简报摘要，逐项展示执行后果。缺映射、拒绝、取消、无答复均不能凭已答续作。旧问题不补许可。
2. `execution` 表示作决定的信息已完整，仅缺执行材料，决定或材料均可先到。`decision` 表示决定必需材料。材料未齐时，OMP `task_runtime` 的 `question` 登记原题，返回 `prepared` 和 `waiting_for_material`（依赖 ID），不弹问。提供者可直接 `satisfy`，也可领取最终请求并完成履约。两种用途均须提前将文件纳入等待任务的 `contract.read_scope`，`evidence` 用获权路径，`next_action` 与简报一致。绑定生产 `result` 时另核原产物。

   材料交齐后，原负责人用 `show` 核同一任务、原题和材料版本，经已有获权入口读正文，亲自核对选项、影响、风险及范围。仅有路径和摘要不够。合成示例中提供者将获准共享的短文记入本次 `operation` 核对证据，原负责人从 `show` 中该运行的 `last_operation.evidence` 读回，与履约材料逐字节核对。此示例不要求另交材料。缺件、无权读或有冲突就保留原题并列明缺口和核对人，依据改变则停止并按改版流程保留差异。

   仅当核对无误且从未呈现，才以 `command:"question"` 和以下对象的 JSON 字符串作为 `request`。九项必填，示例值须换成已核原件。`run_id` 取原 work，`open_revision` 取原题定版修订，`question_epoch` 取该题 `control_epoch`，`expected_revision` 取本人核过材料的当前任务修订。过期须重新核对，不能自动替换修订。

   ```json
   {"task_id":"task","question_id":"switch","run_id":"原 work ID","open_revision":4,"expected_revision":7,"question_epoch":0,"brief_digest":"原题摘要","scope":"合成样本","present_prepared":true}
   ```

   同 ID 普通查询只读。若当前运行已变，仅允许原 work 的唯一直接后继是本次已完成的提供者运行。展示不切换运行、不索料、不批准执行。已进入 `opening` 或效果不明时，由原负责人和记录持有人核对原请求，`pending` 沿原请求等答。回执重取、重入或已尝试均不再弹问。
3. 先到只结本项。两项齐备且选择允许时，负责人在最后事件后的新输入回合查本人 `dependency_resolved`，再按任务 `show` 核现行问题、选择、范围、依赖和实际字节。若后到材料改变选项、风险或范围，应保留原答复，停止领取并由责任人核对合法改版。只有人工确认依据未变，才在 TC5 第 2 步的 `input-await` 请求内增加 `"resume_check":{"brief_digest":"现行问题摘要","choice_id":"yes","next_action":"编写周一切换说明","evidence":"status.txt","sha256":"所读文件的实际 SHA-256","conclusion":"unchanged"}`。摘要校验无法代替这项判断。
4. parent 在 `show` 的 `pending_input_approvals` 核对 `resume_check` 与原件，再按 TC5 双审计、批准。负责人按同一通知 ID 和批准修订 `claim`，重新取得资源，使用新工作交付实际文件并说明如何采用该项选择及该版材料。独立 tester 领取唯一新评审，按同版核实。暂停、身份或依据变化、未结效果均不得借普通领取绕过，单纯恢复调度不使旧批准生效。

**原作者承接返修（TC18）**。沿用上述普通项目与本人入口。创建时在 `resources`、`contract.read_scope` 和 `contract.write_scope` 内预先允许各版本独立路径，例如 `["v1.json","v2.json"]`。单路径合同不能覆盖失败原件或越界写新版。

1. tester 在 `review` 中据实填 `result:"fail"`、失败版本、实际覆盖、`evidence` 和 `next_action`。省略动作时按失败版与证据提示修复。`partial` 不生成返修。`fail` 使原评审履约，保留失败记录并排队一条 `repair`，任务退回本身不能证明独立缺陷重开。
2. 原作者（developer）在失败后的新输入批次用 `show` 的 `own_deliveries:true` 找 `action:"repair"`，再用 `show` 的 `task_id` 核 `reviews`、原文件和 `next_action`。按上面第 2、3 步用原返修 ID 申请、经 parent 重新双审计批准后领取。例如失败修订为 6 时，申请填 6，批准后按实收修订 7 领取，两次均传 `pull:true`。核新 work run，预留从原评审连续换绑。原批准、无 ID 或普通领取不能替代。
3. 实际修正并自检后用本次 run 交同一输出的新版本。例如 `deliver` 请求 `{"operation_id":"D2","task_id":"T","run_id":"返修运行 ID","expected_revision":8,"control_epoch":0,"version":"v2","output_key":"summary","artifact":"v2.json","check":"读回明细 4、7，合计由 12 修正为 11","remaining":[]}`。原输出无 `output_key` 时继续省略。核原 `repair.version` 保持 v1，`fulfillment.version` 为 v2。
4. tester 在新交付后的新批次用新 `review` ID 重做发现、审批和领取。独立读取新版并复算原失败点，合同全部覆盖且无剩余才可 `pass`。再次失败用新失败事件退回。此流程不自动派发或确认结果消费。

恢复材料支持以分号组合本地权威引用，分别核验每个文件。绝对路径、`file:` URL、`./`、`../` 及带目录的相对路径都可使用；相对路径基于 `project.repo`，组合中后续裸文件名基于前一个文件的目录（如 `.context/source/MIGRATION.md:28;acceptance.md:7-11`）。路径后的 `:行号`/`#锚点` 仅作定位。任务来源或有效约束的文件缺失、非普通文件或不可读时，`context`（含旧 packet 刷新）返回 `context_gap` 并列明原引用。`user:`、原生事件、URL 等非文件定位及版本来源标签保留原语义。

未加明确前缀的隐式文件定位仅识别带扩展名、由 ASCII 字母数字及 `._-/` 组成的路径；带斜线的普通文字仍是原文来源。其他合法文件名（含中文、空格或特殊符号）使用 `./`、绝对路径或 `file:` 明确表示，沿用组合解析规则。

`claim` 和 `recover` 在同一事务内、改动 run 前核验上述权威来源；缺失时返回 `context_gap`，不创建 run、不消费交接、不改变原未知操作或写入成功回执。补回材料后可用原未成功请求重试，仍按当前身份、revision/epoch 和暂停状态核验。

回执模块不读取模型文本判断归属，不把 `agent_start`、上下文 marker、`done` 或聊天回执当消费。需要取消时先持久化停止意图；提交前可本地取消，提交后只发送 abort，并必须等同 ID 终态回执，否则保持 unknown；已进入外部工具的效果仍须独立核对。

受管 RPC 纵切（仅隔离验证）：`rpc-bind` 在真实 Core 终端的 relay 前台进程中绑定同一 OMP RPC session（terminal/created_ms、relay PID、RPC PID、session UUID/file）。该绑定可替代 live 领取和工具检查中的 `native` 绑定，但只用于显式受管会话；TUI 的隐藏 `session_stop` 仍 fail-closed。`rpc-settle` 只接受同一 receipt 的 `consumed` 结果：第一次生成一个带 `kind:rpc` 的接续 delivery/ticket，领取后接续 run 与原 receipt 保持关联；第二次无实质推进只生成一次 parent coordination，预算不重置。暂停、epoch、run/delivery、session、unknown 和原始输入门禁仍适用。

受控调度入口：原 `node task-runtime/runner.mjs DATABASE PROJECT_ID --watch` 持有唯一 dispatcher 锁，通过原 outbox 和 SQLite 事件派发。分离成员各自在已登记的真实 Core 前台终端运行 `node task-runtime/rpc-relay.mjs DATABASE PROJECT_ID MEMBER SESSION_FILE [--task TASK_ID]`；relay 独占精确 UUID 的 OMP RPC 管道，固定 `--no-tools` 并逐次核对空工具集，通过私有 Unix socket 只接收自己的 delivery ID，不接收调用方 prompt/actor，不选择或调度任务。`--task` 仅启动该成员已正式 claim 的 active run；原生同 ID 终态由产品代码自动结算，写库事件唤醒原 watcher。单成员也可沿用 runner 的 `--rpc MEMBER SESSION_FILE` 内联管道。项目仍须 enabled、输入 complete 且无有效 automatic 禁令；生产保持 disabled。

RPC continue/reconcile 自动 claim 同 delivery/ticket/run，发送完整 recoveryContext（目标、约束、结果和下一动作），同 ID 完成回执才结算；一次 continue 后唯一 reconcile 交给真实 parent 承接，仍保留待协调状态，业务决定通过正式 coordinate 登记。runner 的 `outbox-dispatch` 日志记录 database/Core/restart 触发来源及 delivery/run ID。relay socket 位于私有临时目录（0700/0600），token 和绑定保存在私有库；接收侧核对成员身份、relay/RPC PID、当前 endpoint、delivery 状态及原有控制/输入门禁。缺管道或身份不符 held，不回退 Core 文本，不授予未验工具自动资格。

正常停止 relay 会结束自身 RPC 子进程并撤下 endpoint；原 runner 的停止和重启不重发 claimed/unknown。RPC relay 活着且正在执行时由唯一管道所有者登记终态，dispatcher 不从 working/done 或连接错误推断消费；relay 确认失联时保留 unknown 并具名核对。已消费未结算的回执只补本地结算，不再提交 prompt。异常退出留下 connected binding 时须先显式核对旧进程并按原身份恢复流程处理，新 relay 不自行覆盖绑定或切换 UUID。隐藏 TUI、生产输入覆盖、真实用户停止和业务工具资格仍须各自独立实证。

relay 在结算事务提交后原子替换数据库旁的 `.wake-<session hash>` 通知文件，原 watcher 据此读取 SQLite 并调用原 dispatch；它不保存待执行 prompt、不授予派发权，也不作为新的 outbox。通知丢失或重启时仍以库中交接和回执为准。这样不依赖 macOS 目录 watcher 是否报告已打开 WAL 的原地写入；Core 事件继续只做身份与失联核对。

S1 最小逐工具验证入口是显式加载 `task-runtime/rpc-tool-gate.mjs` 的隔离 RPC；普通 runner/relay 仍固定 no-tools。disabled 项目可通过 `rpc-bind` 二选一绑定 `restricted_tools:["read"]` 与绝对 `read_file`，或 `["write"]` 与绝对 `write_file`，同时绑定扩展 `tool_gate_hash`。write 仅限项目 scratch 内预先创建的普通单链接文件，绑定和每次调用均拒绝软/硬链接，不准目录、新建路径或范围外目标；不登记 verified_tools，不赋予自动资格。扩展使用原 `checkExecution` 门禁，另核对实际 RPC 子进程/UUID、当前 receipt、输入完整性及精确文件；CLI 核对 gate 调用确为绑定 RPC 子进程的直接后代。

隔离单文件接续使用 `rpc-relay.mjs DATABASE PROJECT MEMBER SESSION_FILE --tool write ABSOLUTE_FILE`（也支持 `read`）。`herdr-restricted-rpc` 是独立 OMP profile，须配置现场获准的模型和凭据。启动时加载 `task-runtime/restricted-rpc.yml`，关闭项目 MCP 和自动问题报告，显式注册门禁扩展。relay 同时核对该扩展经私有管道返回的源码 SHA-256 和宿主实际单工具清单，绑定还要求独立测试已登记与该哈希匹配的逐工具资格。仅启动以检查工具清单无需提交 prompt。

等待投影分别保留原工作 run 与处理依赖的 provider run。provider 结束且原问题仍待答时，任务显示等待，已结束的 provider 和等待答复的 owner 均不占执行容量。

受管 prompt 在 `before_agent_start` 按原文保存为私有 `rpc-input`，与发送前落库的 receipt message_hash 精确匹配，来源标为 managed RPC、attribution=unknown；它不是人类授权。不同原文使 coverage 失效，工具不得执行。准入/拒绝保存为私有 `rpc-tool`；范围外工具复用原 native 门禁的具名 parent manual handoff，run 中断并只生成一次 reconcile，不重试。read 的真实无副作用准入、范围外工具实际执行前拒绝及同候选资格仍由独立 QA 核验；不修改宿主、全局信任、默认工具集或 Codex/TUI 未知路径。

手工试验以 `HERDR_TASK_QUALIFICATION_TOOL=read|write` 选择工具（默认 read），启动时用公开 `setActiveTools` 收窄至所选工具和 grep；宿主仍固定附加 report_issue。该诊断入口未调用、未证明可拦截，不算资格覆盖，也不据此启用自动。grep 只用于验证真实执行前拒绝，绑定只准所选工具的指定文件；默认 no-tools 入口未改变。单文件检查与写入之间要求隔离现场串行持有该文件；这不是通用并发文件沙箱，不能用于有人并发替换路径的现场。B43 read 的原候选与独立结论保留，新 write 候选须原 QA 在实际 OMP 版本上复验。

持久用户问题通过原生 `task_runtime` 的 `command:"question"` 发起，request 带 `task_id,expected_revision,control_epoch,run_id,question_id,question,source`。已有 wait 依赖时使用原 owner 的 waiting run，不重新 claim、不开放普通 ask。该控制入口持久化问题意图和一次展示预留，再调用宿主公开 input UI；pending 表示原生 API 请求已发出，实际可见界面由独立 QA 验证。宿主请求引用是原 task_runtime toolCallId（不是伪造的 UI 原生 opaque ID）。相同 question_id 只读取原问题，不重复展示；取消、无 UI 或异常保留 cancelled/unknown，等待具名核对。

问题和 provider 依赖分别保存；provider 结果、自然结束、重启不能解除未决问题。只有原问题的匹配回调回答且所有依赖满足、当前控制/约束未变化、无 unknown 操作或 active run，才形成一次恢复交接。晚到回答在暂停/取消时仅保留事实，不解除控制。异步回调以原问题 open_revision/question_epoch 和宿主请求引用核对，在同一最新事务中合并，不覆盖并行 provider 结果；它不授予用户授权或直接应用约束。普通业务工具 active_run 门禁保持原样，回答原文进入私有恢复 context。

I1 私有问题档案复用同一 SQLite：`issue-create` 带 `issue_id,entry_id,title,type,body,source,source_identity,source_event_ref,source_problem_key,expected_revision:0`；`type` 为 defect/question/feedback/blocker。可关联 `task_ids`、run/delivery，关联必须同项目。来源键按原来源身份/事件/来源内问题键精确去重，不按相似文本合并。正文须先去除密码、token 和无关私人内容；用 `redaction_note` 说明删减，不保存秘密或其哈希。

`issue-update` 带 issue 自己的 `expected_revision`、新 `entry_id`、详细 `body/source`，`action` 为 append/candidate/wait/resolve/reopen。条目类型覆盖 report/analysis/proposal/attempt/decision_ref/verification/resolution/correction，correction 用 `supersedes` 指向原条目。四项 `summary:{background,cause,design,result}` 的修改必须随新条目提交；cause_status 为 unknown/hypothesis/confirmed，confirmed 必须附 evidence；design_status 为 proposed/adopted。旧正文不可覆盖。wait/deferred 保存 provider/condition/next_action；cancelled 明确未解决；duplicate 引用同项目 canonical_issue_id；reopen 清除当前解决投影，旧结论仍在不可变条目。

defect 的 fixed 关闭只接受独立 tester，`verifications:[{task_id,version,review_run_id}]` 必须覆盖所有关联任务，并匹配各任务当前产物的完整独立 pass。普通 question 以实际答复正文和 evidence 用 answered 关闭。写档案不改任务 revision、不解除 unknown/暂停、不授予用户授权。

`issue-list` 按 project/task/state/source/keyword 查询；`issue-show` 按 issue_id 读取摘要及正文页。两者要求绑定 actor，`limit` 为1–100、`after` 为返回的稳定序号 cursor，keyword 最长256字符，是字面子串（ASCII不区分大小写，其余Unicode精确），百分号/下划线不作通配符。查询在 SQL 层限定项目并分页；备份后游标仍稳定。`issue-export` 和原私有 export 保留全文、来源及修正关系；缺本地附件标 evidence_gap，外部证据不冒称已验证，Web 不提供正文。

新库 schema=2；schema=1 可由新代码兼容读既有任务，但新增档案前必须显式 `migrate`：真实 parent、项目 revision/epoch、source、尚不存在的 destination 备份路径，以及 `old_writers_stopped:true`。先停止所有旧写入器、确认 disabled，再一致备份及事务升级；旧程序不会因这份文档自动拒绝新库。新入口先识别 user_version，未知/降级版本拒绝写入，不无条件改回1；不得将新库交给旧写入器。此单元不启用生产、live元数据采集或新的工具范围。

I1 U11 采集边界：原生 `task_runtime` 增加 `issue-observe`（以及受原角色/CAS约束的 issue-create/update/list/show）。`issue-observe` 只接受已纳管项目实际成员，保存 `observation_kind` 为 structured_failure/user_question/proxy_refusal、来源身份、稳定原始事件引用、来源内问题键和 attribution=unknown；同源精确去重，返回 captured=false，不重复建档。显式 `structured_failure` 只引用已提交的 native/rpc 事实，不复制工具输入。用户问题只保留原文待整理，不推断用户授权或应用到 constraint。`issue` 元数据写入在暂停时允许但不会派发、claim、解除 unknown 或启用工具；普通业务工具仍读原门禁。

在 schema 2 普通停调度、无 `file_access` 的项目中，独立 tester 按原 `review` 交接 ID 手工领取或经批准 `pull`，提交同版 `review(result=fail)` 后，Store 在同一事务内为该评审事件建一份 `review_failure` 报告。原作者用 `issue-list` 按 `task_id` 查询，再用 `issue-show` 读原评审 run、交接与返修引用，经原权限核对评审依据，用 `issue-update` 补齐同一档案。tester 无需再报。报告初始为 `open`、`unreviewed`、归因未知，复验通过后仍须按原规则显式关单。建档失败会连同评审及返修一起回滚，核对原操作回执后仅用相同请求恢复。外部 `issue-observe` 不能指定该来源，不按文字合并其他工具事件，也不回填历史评审。

OMP 原生门禁在 scope/gate 实际拒绝后自动以同一次 gate 事件登记 blocker；若档案写入失败，原拒绝仍生效并显式提示元数据未记录，不声称成功。RPC 旁路无原生 task_runtime 工具，由真实绑定的外置协调者以自身身份调用 CLI `issue-observe`，保留 receipt/tool 来源，不让 no-tools RPC 获得新工具。Codex 共享 hook 对未配置目标不写目标库也不覆盖宿主决定；已纳管但 session 缺失/身份失效明确拒绝。read-only sandbox 拒绝写库时，只由合法 parent 用 proxy_refusal 代录原成员、原来源和实际 denial evidence，记录 `recorded_by`，不冒充原成员或用户，也不宣称自动采集成功。

恢复 context 只带当前任务关联的未关闭问题摘要、状态、下一动作和详情入口；无关 sibling 正文不进入。问题可关联 task/run/delivery，但必须是同项目；完整时间线仍由私有 issue-show/export/backup 读取。Web 不提供问题正文，也不作为控制面。采集不修改任务 revision、不批准决定、不关闭原任务。

I1 U12 受管恢复语义：run 记录 `ownership`（受管前台、cancel_scope、非共享服务）和 `recovery` 快照（恢复格式版本、实际 harness、adapter hash、host version、已验证工具范围；未知保持 null）。取消只创建原 run 的停止意图 `cancel_request`，不伪称已停止；任务立即 cancelled、拒绝新 claim/派发，原 run 仍占用执行者，直到迟到终态或独立核对登记 `end`/`operation` 后才标记 settled。取消后的核对只写原 operation/run 历史，不重开任务、不产生接续或新交接；共享服务不由任务取消传播。未知操作仍需原核对入口。

取消结算超时或终态不明时，原 run 保持 `unknown`，`cancel_request.settled=false`，不写 `settled_at`；执行者及其资源预留仍被占用，不能因 Core done、重启或交接转 held 释放。原 run 的明确 natural/interrupted/failed/user 终态才标记 settled；unknown 后可由原 `end` 入口以原 run/真实成员或 parent/当前 revision/epoch 和独立证据补明确终态，任务仍 cancelled、旧超时事件保留、不产生接续。外部 operation 的 unknown 与停止结算分开：即使前台已明确结束，资源仍保留到原 `operation` 核对；只核实 operation 不会把未结算停止改成 settled。

`wait` 可带绝对毫秒 `deadline`。runner 只维护一个最近 deadline 计时器；到期且从未处理时，任务 revision 增加并写入一次 `deadline_action`（具名 parent owner、依赖 ID、下一动作、来源）及事件。它不改变等待条件、不自动 satisfy/唤醒/重试，也不批准任何操作；重启或重复核对不重复处理。等待仍可按 provider 版本结果正常 satisfy；暂停不会自动恢复执行。

同来源结果核对可在原 `wait` 请求中显式加入 `result:{task_id,run_id}`，指向同项目 provider 的实际 work run；外层 `version` 固定所需产物版本。随后由该 provider 用原 `satisfy` 提交依赖 ID、相同 version、`evidence` 为已提交产物的准确 artifact 引用及下一动作。运行时读取指定 task/run 的已提交 artifact，核对真实提交成员（含已验证的同会话继任者）、版本和引用，再保存 `result_revision`，同事务结算原依赖请求；结果先到或晚到均走此入口。仅有 artifact 字符串一致不会解除 condition，登记 wait 也不自动 satisfy；未绑定 result 的旧人工条件保持原有显式核对方式。重复核对不重复生成交接；其他依赖或问题未解除时继续 waiting，暂停仍拒绝 claim、不生成恢复交接。依赖字段随 show/context/私有备份原样恢复，不建立新图边或自动权限。

`recover` 会先核对 run 的恢复格式版本；高于当前支持的版本拒绝并保留原 run/任务，不自动重启。旧 run 缺少快照按兼容历史读取，不补造当时字段。恢复材料展示 ownership、cancel_request、deadline_action 与 recovery；业务工具准入、unknown、暂停和权限规则不变。

O1 U8 资源调度支持用 `resources` 声明仓库相对路径。新建任务省略该字段、传 `null` 或传 `[]` 时，均保存为 `resources: []` 和 `resource_scope: repo`，按整仓 `.` 独占。已持久化的旧任务若缺少该字段或值为 `null`，仍按原语义不参与新预留。reservation 与任务同库、按项目+task 稳定记录；相同或祖先/子路径冲突，只有一份 active reservation。runner 按 delivery 创建时间稳定尝试，先 reserve 再 dispatching；冲突意图保持 queued，不阻塞其他不相交就绪任务。claim 在创建 run 前二次 reserve/检查，失败回滚；waiting、deliver 进入 review、review pass 释放，普通 held/superseded/failed 释放；取消仍有未结算 run 或未知 operation 时保留资源，到原入口核对完成才释放。dispatching/host_accepted/unknown 保留到效果核对，unknown 不回收。暂停/epoch/能力/身份仍由原门禁重读；reservation 是协作边界，不是 OS 沙箱。

O1 U7 任务图：`graph-set` 由真实 parent 在项目 disabled 时提交 nodes（task ID 或 `{task_id,contract}`）及 edges（`from,to,input,required_stage: delivered|accepted`）。节点必须存在且合同摘要一致；未知节点、合同漂移、自环、重复边、任意多节点环整笔拒绝，图和 outbox 不变。每次设置生成新的 graph version，并为目标下游任务提升 revision、只 supersede 旧 queued `graph_input`；旧 run/artifact/review 保留，不能被旧结果关闭新合同。

上游 `deliver` 仅满足 delivered 边；accepted 边必须由独立 tester 对同版本当前产物完整验收通过。下游所有输入边都固定同一 graph version 后，生成一条给实际 owner 的 `graph_input` delivery，携带各上游固定版本和阶段；重复/迟到事件不重复生成。下游仍按正常 claim 创建 run。该边界不替代任务验收、工具门禁或 OS 权限；真实 worker 集成由后续验收。contract digest 只覆盖任务目标/验收/来源，不随后续 revision 变化。

T1 U13 责任与执行：task 的 `responsible` 是稳定技术责任（默认创建 owner），`owner` 是实际 exec/claim 身份；reviewer 必须独立 tester 且不等于 executor。parent 可在工作未开始（无 running run）时 `assign` 修改 responsible/executor，保留 assignment_history；running、terminal、未知 member 或 executor=reviewer 拒绝。旧 task 缺 responsible 时回退 owner。任务 context 只派生当前 task 的目标、合同、约束、依赖、问题、run/证据；sibling task 正文不进入。身份失效/self-review 仍由原 claim/review/checkExecution 拒绝。生产成员、工具与权限不因分配改变。

| `handoff` | parent、`task_id,expected_revision,source,evidence,next_action`；记录宿主使owner无法执行的实际拒绝，如 read-only sandbox 的EPERM；写 needs_coordination 与具名 parent reconciliation 并发 reconcile 交接，不伪造 run/binding |

T1 U14 独立推进：任务等待用户/provider 或多条件时只占用自身，释放资源；其他 ready 任务可独立 claim/交付/维修/复验。同一任务的问题与依赖条件必须全部满足才继续，暂停/资源冲突/unknown 不因存在空闲执行者被跳过。Technical Owner 可在现有授权内按任务分配执行者；实际会话与 QA 仍单独验收，任务证据保留。

T1 U15 任务中心：复用只读 Observatory snapshot/task-runtime 投影，不新增写接口。任务卡分列 `responsible` 与 `executor`，显示状态、等待条件/输入覆盖、下一动作及 owner、run/交接、证据是否缺口；无来源显示 unknown 而不是零任务。投影仅保留白名单脱敏事实，不输出任务正文/问题正文；真实桌面、窄屏与键盘证据抽屉由集中 QA 浏览器验证。Observatory 停止不影响任务执行。

真实 live 人工降级链：owner 在 read-only sandbox 内不能完成 claim/recover 时，具名 parent 用 `handoff` 记录实际拒绝与下一动作，任务进入 needs_coordination 且历史保留。随后要么由 parent 使用 `rebind` 将 owner 显式映射到同角色、真实 live 绑定的可用成员，再经 coordination claim→coordinate→新 owner claim 继续；要么由 parent 手工完成并 coordinate。没有第二条“代领”路径，`deliver` 仍只允许实际 owner 的 running run，不能让 parent 伪造他人身份交付。该记录保留原 revision/epoch 与未知操作，自动保持禁用。

O1 U9 决策与异常：成员用 `decision-submit` 记录用户来源事实（question key/source ref/文本/适用范围/可选 condition），状态仅 pending，attribution=unverified，不产生 constraint、派发或权限。只有真实 parent 的 `decision-consume`（source_verified:true + source evidence + 当前 project revision）才转成任务约束；可带 `supersedes` 使旧决策约束失效并保留历史。condition 支持 `{upstream:[task_ids],stage:delivered|accepted}`；上游达到要求时只解除目标约束，不自动改目标任务状态或验收。普通成员、agent-message 来源、未验证或复述来源不能消费。

异常队列复用任务 reconciliation：每个 task/current run/reason 只保留一条 open `exception`，`exception-list` 私有查询；协调 run 实际领取时标记 resolved。它不唤醒模型，不建立第二套审批或自动派发。重复 end/重连/重启不重置接续预算；旧的 task 缺少新字段按兼容路径读取。生产仍 disabled。

`operation` 由该 run 的实际成员登记同一 `operation_ref` 的结果：未知效果本身不可被新操作替换；run 已自然结束（completed）时，只要它仍是当前 run、任务处于 needs_coordination 且无其他 running run，仍可登记一次独立核实的 `confirmed`/`failed` 与证据。该登记只记录核对结论，不重开 run、不重放副作用；完成后仍由 parent coordinate。未核实的 unknown 继续阻止 claim（含 coordination）与工具准入。

迁移先选定原台账版本，停止该范围的新派发并备份。`import` 仅允许 disabled 项目，由 parent 提交 `source,source_version,tasks[]`；每项含 `source_ref`、create 的业务字段、`state`，可含 `constraints,dependencies,artifacts,reviews`。依赖须有 provider/condition/version/request，约束须有 text/source/active。原 active 任务转 needs_coordination，保留 source_state，不虚构正在执行；done 必须保留当前成员中独立 tester 的同版本完整验收。缺 owner、ID 冲突或来源改版时整批回滚，先处理差异再迁移。暂停条件必须显式传 `paused:true`，导入不会启用调度。

首次导入时，来源保管者或有权导出者按选定版本逐行提供事实，当前 parent 核对 `source_ref` 和版本。`tasks[]` 行内可独立声明 `is_redo:true`（重做）和 `expected_related_state:"cancelled"`（原任务应已取消）。只接受这两个精确值，未声明就省略，不填 `false` 或 `null`，不继承外层字段。台账写明但请求漏传时，来源方须在提交前人工拦下整批并补齐，系统无法从省略行识别漏报。

任一声明都要求 `related_task` 唯一指向同项目另一任务，可填实际 ID 或同批 `source_ref`，支持前向引用。仅声明重做或普通关联不要求原任务已取消。只有声明预期取消时才核实目标状态，同批看目标原行 `state`，既有目标看本事务中的当前状态。声明不会取消目标。无声明且引用省略或为 `null` 时保持无关联。成功后，声明行的任务及 `imported[]` 保留原声明和解析后的实际 ID。

声明非法、缺少必填引用、目标不唯一、自指、状态不可核或与取消声明不符均报 `migration_conflict`，整批回滚。尚未登记成功时，按错误定位核实来源、引用和声明，用真实来源版本及新操作 ID 重交完整批次。已登记的同源同版同内容复导返回原回执，不回填旧记录。只改声明也会改变内容指纹，须另行对账，不能换操作 ID 覆盖旧批次。

完成逐项对账并核验真实宿主能力后，才由 parent enable。单项目 runner：`node task-runtime/runner.mjs DATABASE PROJECT_ID --watch`；不带 `--watch` 只执行一次 outbox 派发。启动与展示按 [服务规则](references/services.md)。停止时先 disable，保存 export 和 backup，再停止自己创建的 runner；不停止成员或业务服务。恢复前核对 dispatching/unknown/claimed 和最后副作用；unknown 不自动重发。暂停不会被重启清除，旧 epoch 交接需明确核对后另发。

回退时，parent 用同一控制版本的私有 `export` 核对 `Resource reservations`、在途交接和每个任务的责任人及下一动作，再从一致性 `backup` 的独立副本验证恢复。人工接手保留原 task、操作 ID 和版本；恢复自动派发前对账停用期增量，由 parent 指定唯一写入入口。旧写入器须支持备份的 schema。

同库回退前，先停止原写入器，在当前库的一致性副本上用待回退的实际版本完成一次代表性写入，重开副本并核对原任务、交接、问题和新增操作记录。把写入器版本、库版本、操作 ID、前后差异交独立复验。仅能打开或读取副本时，保留当前库与停用期增量，使用已验证兼容的独立备份接管。

runner 支持从符号链接路径直接启动。导入 `runner.mjs` 只提供函数，由调用方决定何时执行派发。

当前原生集成仍待独立验收：Core 自身不能证明原生 session、停止来源或工具前门禁；不完整能力保持核对模式，不能把 held 当自动链路完成。OMP、Codex、浏览器/电脑桥分别记录覆盖，任何一项缺口不能静默缩小承诺范围。

项目 `parent.cwd` 可显式绑定协调者的真实工作目录；未提供则使用 `repo`。CLI 和派发身份校验均遵循该绑定，其他成员仍须在项目 `repo`，不能用调用请求中的任意 cwd 放宽检查。原生 session/PID 校验不变。

`end(reason:user)` 与 `pause` 使用相同的 parent 身份及 pm/user 角色门禁；成员自报、请求中伪造角色或已确认的停止能力均不授予全项目暂停权限。当前原生 abort 仍记录 interrupted 并交协调者核对，不推断真实用户授权。

普通 `end` 与 `redeliver` 不能签发接续票据。接续领取和工具准入都核对交接版本、控制世代及当前原生会话的 UUID、PID、session 文件。缺少绑定的旧交接停止派发，交由具名 parent 核对输入及既有交接效果，再登记人工下一动作。SQLite 中的票据状态只记录本地准入，宿主实际消费仍需独立回执。

`rebind` 跨终端换成员时必须提供 `replacements:[{from:旧地址,to:新地址}]`，一对一且保持角色；缺映射整笔拒绝。同地址更换会话无需映射。当前owner/reviewer/依赖提供者与协调归属随映射迁移，task ID和历史run/验收身份保留；任务revision变化、project epoch递增并关闭调度。旧queued交接转held，原recipient仍留作历史；新recipient只用于带证据的显式redeliver，unknown不自动重发，dependency交接同步更新引用。

首批单成员换端使用原 `rebind` 的 `scope:"member"`：只允许同 Core/机器/角色/OMP UUID 的非 parent 成员，显式一条 replacements，其他成员保持不变。请求另带实际 `member_pid`、`member_session_file`；CLI核旧端 finished、新端创建身份/parent/cwd/精确 --resume UUID、PID实际持有的会话文件及其头部。旧成员必须已结算 running run。局部事务保留 project control_epoch、paused、enabled 和无关队列，迁移显式 responsible 等当前引用；已证明从未尝试发送的 queued 交接保留原 delivery_id 并刷新身份/任务revision，原recipient留 binding_history。unknown/dispatching/host_accepted/claimed 保留原身份及效果历史，具名核对，不因换端重发。旧 native 绑定失效，新端仍须真实 session_start 才可执行。返回 `rebind_receipt` 给出事实、下一动作、责任人、证据及受影响交接。parent或授权/会话变化沿用原项目级流程，不借局部模式解除暂停。

`task_runtime` 现在也向真实 parent 暴露 `rebind`，供已授权的同 UUID 替换与可用成员迁移；请求只含 source/expected_revision/control_epoch 及实际 members/replacements，身份、CAS、角色保持和未知效果门禁仍由同一 store 校验。该入口不等于自动启用，不扩大工具集。

长任务 `context` 只返回最近16条原生 input/prompt，并给出 `native_inputs_omitted` 与 `native_inputs_ref`（`show` + `native_inputs:true`）。该入口按同一 project/task/owner 读取全部已落库原文及 revision/epoch，不修改数据；省略只发生在恢复摘要层，原始记录始终可通过引用完整读取。

同 UUID 的显式 replacement 也保留旧 run 的核对权：operation/coordinate/recover 对 parent/owner 的身份比较允许沿 `previous_bindings[].replacements` 链到当前成员，role/Core/harness/machine/session 必须一致。这样 owner 被替换后仍可记录原 run 的已核实效果，而不修改历史 run.member；不同 session 或无 replacement 链的调用仍被拒绝。

同一local Core内，旧parent终端已经finished、真实新进程以精确原UUID恢复但尚未在库中登记新地址时，可在新OMP会话直接调用 `task_runtime` 的 `restore-parent`：request只需真实 `source`、最新project `expected_revision` 和 `control_epoch`，扩展填入实际session/PID/session_file；该唯一bootstrap分支不要求先bind或claim。CLI也提供同名命令，实际调用进程必须是新parent的后代，不能从别的终端冒用HC_TERMINAL_ID。入口独立核对旧created_ms/finished、同Core、新真实address/created_ms/harness/cwd/PID、前台精确resume参数、新进程打开的session文件及其中首条原UUID session/session_meta头（允许title/mode等前置metadata，最多扫描200条；错误UUID或无该头拒绝）；live旧parent、不同UUID/Core或过期revision/epoch均拒绝。只迁移parent地址并保留历史，推进epoch、保持原paused及live、enabled=false，旧能力移入历史并清空，不创建新native binding。随后正常生命周期调用才由真实session_start绑定新地址；其他成员替换仍走parent合法rebind。未知操作、旧run和unknown delivery不重放。该入口不解决Codex read-only sandbox的写库授权，缺native门禁的Codex继续具名parent人工承接，不授自动资格。

原生候选入口：OMP 显式 `--extension /绝对路径/task-runtime/omp-extension.mjs`，环境传 `HERDR_TASK_DB`、`HERDR_TASK_PROJECT`。`session_start` 取得 sessionManager 的精确 ID，必须与项目已登记成员匹配；初次未知 ID 先由 parent 完成核验/绑定，再重试生命周期工具，不能猜 ID。扩展提供 `task_runtime` 工具，绑定当前进程/会话，负责 claim/交付等生命周期；业务工具的前置 gate 每次读取最新控制状态。`input` 与 `before_agent_start` 分别保存输入及实际 prompt，后者补启动 prompt 的来源；人类/Core 归因仍 unknown。`aborted` 记为 interrupted，不声称真实用户暂停。原生事实持久化到私有库，恢复材料与私有导出保留，不进入 Observatory 正文。

OMP 原生观察写库失败时保留原文与固定 operation ID，业务工具和后续生命周期调用先完成待写观察，失败则明确拒绝，不能沿用旧 coverage。input/prompt 另在数据库相邻的每项目/原UUID私有 `.input-<hash>.json` 日志中先同步保存（0600），同会话 `/reload` 后先恢复这些原始输入再准入；成功提交后移除日志，回执丢失使用原 operation ID 去重。只补原生事实，不重放业务工具或已生效外部操作；epoch变化导致去重冲突、日志损坏或其他会话仍有未写事件时保持拒绝并交parent核对，不删除来源或冒认用户授权。待写日志含私有原文，备份/迁移需连同未清空的日志保留，不放入公开投影。

一致性 `backup` 会收集未提交 input/prompt，按项目revision/epoch和SHA-256封装到目标SQLite的私有 `input-journal` 记录；源库与原sidecar不改。复制前后SQLite data_version及输入快照不一致则拒绝发布，未知项目sidecar不静默遗漏，已有目标不覆盖。成功备份可作为单个SQLite文件搬移；原UUID扩展绑定后先加载封装输入，按原operation ID和已入库原文去重，再执行原生记录，不能重放业务效果。私有 `export` 包含 `Private pending input snapshot` JSON；迁移 `import` 需把该完整对象作为 `pending_inputs` 传入，校验版本/project/checksum、显式session绑定，保留原来源快照并在新epoch继续unknown。`show` 的 `pending_inputs:true` 可读取快照；恢复context有待处理输入时显示unknown，自动准入也保持关闭。旧B13裸SQLite备份没有此封装，不能当作已包含sidecar。

任务恢复的 `context` 和 `show {native_inputs:true}` 使用同一原文筛选：已关联该task的输入保留；未关联task的原文按当前owner的已验证same-UUID重绑链读取，核对Core、宿主、机器、角色及替换关系。不同session或身份、无显式替换链的成员不能通过地址相似获得旧原文；历史记录保持原成员身份，归因仍unknown，不重放输入。

Codex 候选为 `task-runtime/codex-hook.mjs` 与 `codex-hooks.example.json`；环境另传 `HERDR_TASK_ROOT`。示例配置没有自动安装或信任，应在明确的目标 Codex 范围 review/trust 精确 hook 定义，不能绕过信任或覆盖现有 hooks。SessionStart/Stop/Interrupt/UserPromptSubmit 等映射原生事件，验证 hook 进程为 Core 前台 Codex 的后代；PreToolUse 读取同一 gate。生命周期 Bash 例外仅接受 hook 提供的精确 CLI 路径/数据库、命令白名单和 `--request BASE64URL_JSON`，请求固定 project/session/PID，追加 shell 不获例外。

Codex hook 每次实际启动生成 invocation ID，在数据库相邻私有 `.codex-hooks.jsonl`（0600）记录脚本绝对路径/SHA-256、hook与原生PID、session/turn/tool_use_id、身份核验及gate关联的task/run/revision/epoch、最终返回JSON的hash和拒绝原因；不记录原始prompt或工具参数。没有数据库配置时仅输出诊断到stderr。审计写入失败同样对PreToolUse返回明确deny，不能静默放行。日志证明该项目脚本的执行及返回，不证明宿主已消费拒绝，timeout或不存在启动记录仍须单独核对；实际fail-closed仍要原生验证。精确生命周期例外只适用于官方canonical `Bash`，包含 `activate`；带command字段的MCP等工具仍过业务门禁。候选内容变更需要在获授权隔离范围重新核对精确hook信任，不能沿用旧hash授权。

覆盖限制：OMP 的浏览器/电脑桥不能由 registry tool_call 证明完整拦截；Codex 公共文档明确 hosted tools 不经过 PreToolUse、write_stdin 不重复前置检查，且部分 hook 超时/失败可能继续执行。因此两宿主 `full_gate` 均保持 false，真实全工具接续尚未验收；适配代码、文档合同和单测都不能代替实际宿主结果。参考 [OMP 扩展合同](https://github.com/can1357/oh-my-pi/blob/main/docs/extensions.md)、[Codex hook 合同](https://developers.openai.com/codex/hooks)。

S1受限候选：仅在已授权隔离OMP会话显式设置 `HERDR_TASK_TOOLS=read,bash`（候选名称限read/bash/write/edit/grep/glob），扩展缩小激活集合，并在每次registry调用前拒绝范围外工具；持久门禁同样检查该会话范围。拒绝会中断当前run、保存具名parent人工处理动作及reconcile交接，暂停时交接held，unknown副作用不清除。不设置该变量时沿用原行为。此配置不是验证证据，`full_gate`和自动启用门槛不放宽；直接及bash嵌套eval/MCP是否均不可绕过，仍须按宿主实测。Codex不沿用OMP结论。

后台调用关联：OMP 在工具获准执行时持久化 `toolCallId → task_id/run_id`，嵌套调用使用 `parentToolCallId` 查原始关联，绑定项目、成员身份和原生 PID。本机bash挂载工具未提供parent字段时，按宿主已核实的 `<外层toolCallId>:cmd:<序号>` 格式查找已准入bash记录，原始parent字段保持null并另记关联来源。即使原 run 已结束，晚到的范围外调用仍归入原 run 并登记人工交接；暂停时 held，unknown 保留。缺失父关联明确拒绝，不回退到当前或最近任务；同 run 的重复拒绝不重复创建交接。

受限自动资格由独立tester通过 `capability` 登记：保留原 `host_version/source/facts`，追加 `verified_tools`（仅OMP已实测工具）和 `adapter_hash`。hash来自当前native绑定，新候选按omp-extension/cli/store/hosts/runner/input-journal六文件顺序计算；冻结B13/B14仍使用其原五文件hash，不套新候选资格。仅可在对同一候选实测后登记。原五项事实natural_end/user_stop/instruction_stream/before_tool/session_identity仍须confirmed，另须`background_stop`（interrupt/agent_end后宿主确实结算后台工具）confirmed，以及excluded_tools及每个 `tool:<名称>` confirmed并有evidence。OMP 19.2.1的agent_end=stop只通知回合结束，session_stop在agent-owned后台任务空闲后才触发；因此未确认后台结算时automatic保持false、不自动continue，只保留具名核对，不能把该窗口当成用户停止或副作用已终止。范围登记或撤销会关闭调度并推进epoch；dispatcher只允许已连接、同身份、同hash、工具集合完全一致的会话接续。B08限定修复通过不能代替这些完整事实，Codex受限自动登记仍拒绝。

当前 live 自动接续保持关闭。Core 的文本投递没有可核验的收件输入归因，进入草稿等待后也没有原子撤回保证。满足宿主工具证据与当前输入覆盖的任务仍由具名 parent 核对后记录人工下一步。旧 `continue` 在发送和领取入口拒绝，晚到输入可在保留任务 revision 的同时将未发意图转为 `held`。已提交的发送保留已知或 `unknown` 结果供核对。任何输入文本（含交接回执）都保留 `attribution=unknown`，业务工具每次重读继续授权，普通依赖、审核与修复交接仍按原业务 revision 和 epoch 处理。离线测试可验证一次接续预算及完整覆盖路径。

逐次结算：OMP用共同停止周期ID将 `agent_end=stop` 与 `session_stop` 绑定到原task/run/PID；两者允许任意先后，均到达才正常结束并进入既有一次接续判定。先到的session_stop必须紧接同run的turn_end=stop，只暂存本周期的结算信号；新输入、工具调用或后续turn会使它失效，不把先前idle用于后来工作。agent_end后10秒仍缺匹配结算，扩展用宿主管理的单次计时器记录 `settlement_timeout`，run转unknown、任务转具名parent核对，不停止或重放后台命令、不把超时认作用户暂停。晚到、跨周期或不同PID事件不能结束后继run；进程退出仍走公开恢复及副作用核对。收尾时过期未发queued意图标记superseded；dispatching、host_accepted、unknown保留效果核对，不自动重复投递。QA已保留B22真实正常逆序及真实后台超时证据；修复候选仍须独立原生复验，不能据单测登记background_stop能力。

Core的done投递需tester在capability.facts.done_send登记confirmed、evidence和实测core_version；只对匹配Core版本的OMP开放。idle仍使用 `send --if idle`。done在发送前再次核对实时身份/done、项目暂停/epoch、任务revision及交接状态，再使用默认非force send（拒绝blocked）。重查失败held；调用send后结果未知则unknown且不重发。Core没有原子done guard；人工默认send成功仅可作为宿主事实，dispatcher及接收侧claim/门禁仍须独立实测。

离线库原地转live入口：parent通过 `activate` 提交当前project_id/revision/control_epoch、operation_id、source及actor。先使用 `rebind` 绑定真实Core/终端/UUID，再在parent及所有未完成任务的owner/reviewer/待办依赖提供者会话加载显式扩展，形成native绑定。CLI逐个检查实时Core归属、cwd、UUID/PID，再事务转换mode并推进epoch；保留paused，enabled仍为false。它不公布权威入口，也不启用runner。获授权的 TL 在独立live绑定/最终增量验收后公布唯一数据库路径；只有批准范围验收齐备且有效限制允许时，才另外enable并启动runner。停用使用disable、export和backup，不重放unknown。

Observatory 可登记 `{id,format:"task-runtime",path:绝对数据库路径,team,project}`；只读 public 脱敏事件，不读任务正文，不参与控制。纳管后 SQLite 是唯一权威，原 Markdown 只保留 export 投影；非纳管团队沿用既有协议。

focused 自检：`node --test task-runtime/test/cutover.test.mjs`。真实团队的接续→交测→修复→复验由独立 QA 验收；迁移测试不能代替现场结果。

## License

MIT
