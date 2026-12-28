---
name: agentteam-host-comparison
description: AgentTeam 多方调研与能力对照，比较 Codex 线程队列、Claude Code Agent Teams、agy Swarm 和 Teamwork、Alma Lead、Alma Swarm 与 Boards 的复用条件及验收边界
category: architecture
layer: runtime
platforms: [all]
modules: [task-runtime/hosts.mjs, task-runtime/codex-hook.mjs, task-runtime/omp-extension.mjs]
symbols: [CoreHost, hostSupport, resumeCommand, deliveryMessage]
tags: [AgentTeam, 多方调研, 宿主能力, Codex, Claude Code, Antigravity, agy, Swarm, Teamwork, Alma, Alma Lead, Alma Swarm, 共享消息板, 点名唤醒, Herdr, A2A, LangGraph]
related: [agentteam-product-model, agentteam-cross-host-communication, coordinator-and-agent-communication, agentteam-shared-board]
updated: 2026-12-28
---

# AgentTeam 多方调研与宿主能力对照

读者可以用本文选择宿主能力，用[产品模型](agentteam-product-model.md)理解取舍，用[跨宿主通信与唤醒](agentteam-cross-host-communication.md)判断一条接入链能承诺什么。项目执行以[现行共享看板方案](agentteam-shared-board.md)及原权限合同为准。

## 比较口径

同一个工程场景贯穿比较。研发交付候选，独立 QA 发现缺陷，原作者修复，协调者中途更换，新负责人最终收到正确版本。判断各产品如何分工、唤醒、隔离、恢复和交付。样本按能力代表性选择，不推算市场份额。

本机核过版本、部分 CLI 帮助和公开实现。Codex CLI 0.180.0、Claude Code 2.1.352、Antigravity CLI 1.5.10、Alma 0.4.3098、Herdr `hc` 0.1.22。以下区分官方描述、版本源码和本机观察。动态文档可能领先安装版。没有以产品文档代替现场互通、授权、收件或验收证据。未找到公开保证的能力仍待核实。

| 产品或机制 | 组织、认领与通信 | 等待、恢复与权限 | 工作区、验证、成本及采用建议 |
|---|---|---|---|
| Codex | 主线程委派、跟进、收集，已有会话另有排队入口 | 队列、回合和恢复可分开观察，子代理继承沙箱 | 适合独立探索，写同一文件须协调。并行增加用量。复用线程控制和会话标识 |
| Claude Code | 独立会话直联，团队内有邮箱、共享任务、依赖和自领 | 收件方自行准入，空闲可开启新回合。团队受主会话生命周期限制 | 可按 worktree 分工。独立上下文增加用量。吸收定向通信和任务自领 |
| agy Swarm | Coordinator、具名 Worker、Verifier 和共享板 | 点名唤醒，等待不消耗模型 token，配额受限会暂停 | 默认共享工作区，可分工作副本。适合并行工作，活跃成员越多配额消耗越快 |
| agy Teamwork | 围绕可审核目标拆里程碑，各专业角色交接 | 跨里程碑换协调上下文，计划和证据持续记录 | 独立目录、文件排他、多层验证，付费计划。适合长项目，不必照搬全部角色 |
| Alma Lead / Boards + Herdr | 组织多个工具和电脑上的会话，管理状态、报告、交接、卡片 | 能发现活跃线程及部分审批需求，发送链的证据强度因接口而异 | 可复用交互、终端和提醒。仓库 PR 场景有条件返修，不能直接推定项目独验通过 |
| Alma Swarm | 协调者拆解同一目标，成员经共享消息板互相点名 | 回合结束休眠，点名唤醒，整体静默三分钟提醒协调者 | 可借鉴定向协作和临时助手。消息板的完成标记只说明群组已收尾 |
| AgentTeam 产品目标 | 自动创建和已有会话加入同一项目，按任务协作 | 任务身份独立于终端，显式记录依赖、移交、未知效果和签收 | 复用各端执行能力，跨端保持同版独评与结果消费。成本在宿主适配、核验和恢复 |

## Codex 的三条入口

1. [Subagents](https://developers.openai.com/codex/multi-agent) 在 App、CLI、IDE 的活动展示和控制能力不同。主线程可创建角色化子代理、补充指令、等待、汇总和关闭。CLI 可用 `/subagents` 切换。对噪声大的只读探索只回传摘要。并行写入须划定范围，继承的审批与沙箱不能借委派绕过。
2. 本机 `codex queue --thread <UUID或精确名称> --message <文本>` 面向已有会话。优先使用经核实的 UUID。[0.180.0 参数定义](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cli/src/queue_cmd.rs#L18-L32)和[实际提交逻辑](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/session_queue_commands.rs#L71-L154)显示，CLI 生成客户端消息 ID，按 `UserInput::Text` 提交，输出队列记录 ID 和线程 ID。`--resume` 尝试恢复未加载线程，失败可只给警告并成功退出。代理发出的提示必须保留机器来源，不能当用户批准。一次成功退出最多证明接口接受了排队请求。
3. [App Server](https://developers.openai.com/codex/app-server) 是程序化客户端接口。`thread/start` 新建，`thread/resume` 接续，`thread/fork` 创建分支，`turn/start` 启动回合，`turn/steer` 追加到正在执行的回合，`turn/interrupt` 请求中断。观察 `turn/started`、`item/completed`、`turn/completed` 时核对线程、回合和终态。固定版本的 [queue/add、list、start](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/common.rs#L696-L730) 属实验接口，[请求和返回结构](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L1030-L1056)保留客户端 ID 和队列 ID。不要把可编程客户端权限外推到任意桌面或云端会话。

[MultiAgent V2 定义](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/tools/handlers/multi_agents_spec.rs#L225-L254)用派生任务名寻址，`send_message` 本身不开新回合。[wait_agent](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/tools/handlers/multi_agents_spec.rs#L324-L331) 等邮箱或终态变化，也可被用户输入打断。本机 `codex features list` 中 `multi_agent_v2` 为关闭，`agent_message_board`、`agent_message_board_mcp`、`wake_on_agent_messages` 为开发中且关闭。[桌面与云端互发不对称的报告](https://github.com/openai/codex/issues/49788)仅是用户观察，不能作为 `send_message_to_thread` 通用接入合同。

## Claude Code 的三种协作范围

- [Subagents](https://code.claude.com/docs/en/sub-agents) 处理本会话的局部委派。已有独立会话之间则用 [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)。`ListAgents` 发现，`SendMessage` 发送，`@名称` 辅助选人。重名需消歧。只传文字，不自动传文件、历史或资源权限。
- 本机 macOS/Linux 用会话 Socket，原生 Windows 用命名管道。本机消息适用于各 provider，仍受会话配置、进程和容器边界限制。跨机或云端依赖 Remote Control、账号及可达性。活跃接收方在工具间读取，空闲接收方可开始一轮。接收方可能放行、暂存待批或拒绝。发送者不能借别的会话执行本会话被禁止的操作。
- `notify_when_idle` 可单独订阅本机另一主会话下一次空闲或退出，不为被观察者另起模型回合。已空闲可立即通知，12 小时未到期望事件则失效。两端收件政策都适用，不扩展到其他机器、队友和子代理。空闲只表明这轮没有排队工作。最低版本分别为 macOS/Linux 2.1.224、原生 Windows 2.1.234、一次性空闲通知 2.1.236。
- [Agent Teams](https://code.claude.com/docs/en/agent-teams) 仍是默认关闭的实验能力。Lead 分派，具备 Task 工具的队友可自领未分配且未阻塞项，完成后解除依赖。没有 Task 工具时靠消息协作。成员可直联和广播。团队配置、任务列表、邮箱属于宿主，避免直接写它们。单会话一队，任务标记可能滞后，恢复和退出有限制。不要从列表推导跨宿主排他锁或共享工作区写权限。
- 外部程序推事件另看 [Channels](https://code.claude.com/docs/en/channels) 和[开发参考](https://code.claude.com/docs/en/channels-reference)。需运行中的会话、支持的认证、组织策略及明确启用。研究预览中自定义通道不在默认批准名单。普通 MCP 工具注册不能推出外部唤醒能力。受管新进程另有 [CLI 流式输入](https://code.claude.com/docs/en/cli-reference)。

## Google Antigravity 的两个对标对象

[Swarm](https://antigravity.google/docs/swarm) 是 `/swarm`，也常被写成 agent swam。当前对话成为协调者，保留用户交互。每位 Worker 从干净上下文开始，公开职责、禁区和完成条件。团队通过按时间排序的同一板 `@name`、`@group`、`@all` 协作。成员间讨论在板上，用户仍能单独给成员输入。CLI 可用 `/swarm board`。App 可查看成员、筛选消息、查看和回放通信关系。

通常每两到四个 Worker 配一名 Verifier，独立查看差异、运行测试、把问题直接退回原作者。空闲成员在板上休眠，被提及后唤醒。Monitor 在全员沉默且目标未成时才介入。活跃、等待、移除要区分。配额耗尽不忙重试。可为不同 Worker 选择有权使用的模型，重叠写入可隔离工作副本。所有计划提供预览，受组织控制。吸收公开分工、直返原作者、按需唤醒，增加任务范围、最小可见性和真实外待判断。

[Teamwork](https://antigravity.google/docs/teamwork) 的 `/teamwork` 面向数小时到数天的复杂工程。先访谈范围、约束、验收方法、允许的捷径和工作目录，形成用户可审核的目标说明。执行时保留需求、计划、进度、依赖与验证产物。

| 职责 | 可以借鉴的工作方式 |
|---|---|
| Sentinel、Project Orchestrator | 用户目标与里程碑调度分工，阶段之间用结构化交接刷新协调上下文 |
| Explorer、Worker | 只读调查与实施分离，独立临时目录，分配不重叠的写入范围 |
| Critic、Challenger | 分别审查合同与实现，构造反例、极端输入及失败路径 |
| Auditor、Success Auditor | 核对真实命令证据和最终端到端结果，避免模型自报通过 |

Teamwork 按任务类型调整角色和验证深度，区分 development、demo、benchmark 等完整性要求。默认日常开发无需复制大型团队。轻量委派、集中攻克难题、广度并行、长项目分别可参考 Subagents、Boost、Swarm、Teamwork。独验和里程碑交接已有成熟对标，AgentTeam 的重点是跨客户端保持责任和证据连续。

[CLI 1.5.5 发布记录](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.5)和[变更日志](https://antigravity.google/changelog?tab=cli)可追踪 Swarm 预览及 Teamwork 修复。本机 1.5.10 帮助中可见 `agy acp`、`--conversation`、`--input-format stream-json`。未启动两个斜杠命令，也未证明当前账号权益或外部接管已开对话。实现时对照 [CLI](https://antigravity.google/docs/cli/reference) 和 [ACP](https://antigravity.google/docs/ide/extensions/acp/)。

## Alma 与 Herdr 的复用边界

以下对照依据本机 Alma 管理的 `skill://lead` 和 `skill://swarm` 操作规则，区别于上文的 agy Swarm。未据此推定真实宿主投递或验收能力。

| 问题 | Alma Lead | Alma Swarm | [AgentTeam 选型](agentteam-product-model.md#团队规模与执行策略) |
|---|---|---|---|
| 谁推进 | 主控新建或接入独立线程，可跨电脑，核查报告并合并回复 | 协调者划分互不冲突的任务，成员可增加助手并负责整合 | Lead 协调目标和例外，专业成员直接交接，委派受预算与权限约束 |
| 谁能看到什么 | 用户看线程卡片，主控按需读线程 | 首次说明发布到共享板，成员可在频道点名、引用消息序号，用户可参与 | 按项目和任务授权显示讨论与证据引用，成员仅取得必要上下文。频道订阅不授予访问权 |
| 何时唤醒 | 主控等待或接收线程停止报告，再按需补充指令 | `@name` 唤醒下一人，群发会唤醒多人。全队静默三分钟触发协调提醒 | 普通讨论静默，按可处理交接、本人资格和接收能力定向通知。有效外待不催，单条路线失去接手人也要识别 |
| 如何接续 | 可把会话摘要交给其他执行器，或归档线程 | `waiting` 保留会话，`stopped` 可被点名重开，`killed` 永久关闭 | 先核原单、身份、授权和旧执行效果。未知不重发，缺少可靠唤醒能力时保留待办 |
| 如何结束 | 主控比对任务说明和证据，不足时退回 | 可安排 Verifier。协调者发布无点名的 `[done]` 后面板结束、监督静默 | 按任务版本分别核交付、独评与合同要求的签收。消息、回合结束或讨论归档均不能代签 |

[Lead 0.4.3098](https://github.com/yetone/alma/blob/v0.4.3098/docs/lead.md) 已支持组织本机或跨电脑的线程、交接、汇报、聚合状态和用户问题。组织关系和严格 Lead 模式分离，[关闭严格模式可保留线程及报告](https://github.com/yetone/alma/blob/v0.4.3098/server-go/internal/lead/service.go#L1212-L1225)。[Lead goal](https://github.com/yetone/alma/blob/v0.4.3098/server-go/internal/lead/service.go#L1372-L1387) 保存目标文本，不能由此推定 Codex 原生 Goal 正在执行。[Boards](https://github.com/yetone/alma/blob/v0.4.3098/docs/board.md#columns) 可按会话活动推进卡片，停止后待审，人工或个人 Agent 可标完成。[部分 CI 失败可以自动退修](https://github.com/yetone/alma/blob/v0.4.3098/server-go/internal/lead/pull.go#L697-L753)。

[本机发送路径](https://github.com/yetone/alma/blob/v0.4.3098/server-go/internal/lead/service.go#L2054-L2077)传递文本与面板，成功时没有保留底层返回对象。[读取的消息结构](https://github.com/yetone/alma/blob/v0.4.3098/server-go/internal/lead/core.go#L712-L715)只有角色和文本。两次相同文字无法唯一映射到某次发送、目标实例代次和 OMP 原生输入。可以把该能力用作经授权的通知，不能仅凭 `ok`、屏幕出现同文或线程停止签收。Herdr 可提供可见终端与会话管理，Alma 可增强交互。两者在产品中分别评估。

## 协议与持久执行参考

- [A2A Task 生命周期](https://a2a-protocol.org/latest/topics/life-of-a-task/)分别表达 `contextId`、`taskId`、消息、交付物和 `input-required`、`auth-required` 等中断。可为未来跨服务映射保留空间。协议完成态不能替项目决定验收和消费是否满足。
- [ACP 会话创建与加载](https://agentclientprotocol.com/protocol/v1/session-setup)解决客户端与其管理的 Agent 会话交互，先协商版本和可选能力。与 A2A 的作用范围不同。
- [LangGraph 中断](https://docs.langchain.com/oss/python/langgraph/interrupts)和[检查点](https://docs.langchain.com/oss/python/langgraph/checkpointers)说明如何保存等待并从已知状态接续。恢复可能重新执行节点，外部副作用需要幂等或对账。项目已有任务库和交接记录，当前讨论没有引入这些框架的依赖。

## 如何更新证据

升级时按客户端、版本、启动方式、账号策略和本机或远端分别记录。先核文档和版本源码，再以独立授权样本观察空闲、忙、退出、拒绝、同文两次和恢复失败。记录接口实际返回的标识与缺口。只有穿过目标原生入口、真实领取、独立验证和规定消费的链路，才能按所见范围声明交付。具体检查见[跨宿主验证场景](agentteam-cross-host-communication.md#首轮验证场景)。
