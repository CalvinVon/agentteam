---
name: coordinator-and-agent-communication
description: OMP 通用主 Agent 与 Herdr 独立 PM 协调者对比，说明 Agent Hub 通信借鉴、一次引介后成员直连的协议与实现边界
category: architecture
layer: runtime
platforms: [all]
modules: [references/roles.md, references/dispatch.md, references/collaboration.md, docs/product-overview.html, task-runtime/cli.mjs, task-runtime/store.mjs, task-runtime/runner.mjs, task-runtime/hosts.mjs, task-runtime/context.mjs, task-runtime/task-read.mjs]
symbols: [recoveryContext, deliveryMessage, coordinateWorkCurrent, queue]
tags: [herdr, omp, AgentTeam, Agent Hub, 协调器, PM, 独立协调者, 一次引介, 成员直连, 专业直达, 消息路由]
related: [agent-team-collaboration, agent-user-communication, agentteam-host-comparison]
updated: 2026-12-27
---

# 独立协调者与 Agent 间通信

本文是随协作协议和实现维护的参考。Agent Team 在这里指 Agent 之间发现、通信与协作的能力；Agent Hub 是 OMP 展示和控制相关 Agent 的交互界面。通信能力、角色职责合同、任务运行时分开判断，不能把整个项目交付体系与一个成员界面直接比较。产品全貌及八份 HTML 见 [Agent Team 导览](agent-team-collaboration.md)，用户入口与决定记录见[沟通模式](agent-user-communication.md)。

## OMP 主 Agent 与独立 PM 的分工

依据本次读取的 OMP 官方默认说明，主 Agent 是可以亲自实现、调试、验证，也可以委派和整合结果的通用执行者。没有从所读官方默认合同中确认到强制独立的“只协调、不参与产品或技术判断”的 PM。OMP 可通过自定义提示词、工具范围和角色配置采用该分工；不能把默认方式说成它只能支持的组织拓扑。

Herdr 的[角色约定](../../references/roles.md)将协调主 Agent 默认限定为 PM，无需再创建一个 PM child；[产品全貌](../product-overview.html#roles)进一步明确产品 Owner、技术 Owner、研发和 QA 的专业责任。因此这里的“独立”是职责与上下文分离，不要求另加常驻总管或额外管理层。

| 维度 | OMP 默认通用主 Agent | Herdr 独立 PM 合同 |
| --- | --- | --- |
| 工作范围 | 自行判断哪些亲自做、哪些委派，再整合结果 | PM 协调目标、资源、依赖、承接与进度，专业判断交实际 Owner |
| 上下文 | 可能同时包含需求、源码、排障与协调材料 | PM 保留协调所需事实，专业成员持有细节 |
| 主要收益 | 局部任务路径短，已有实现上下文时无需额外交接 | 多工作线职责稳定，降低 PM 被单个实现问题占满的风险 |
| 主要代价 | 亲自深入处理时可能忽略其他工作线，专业与协调责任集中 | 增加交接，依赖成员提供准确事实；可能退化为转述阻塞和催促 |
| 适用判断 | 边界清楚的研发改动、少量并行事项通常更直接 | 多成员长期协作、多个专业决定和持续依赖更需要职责分离 |

以上是架构取舍，未做两种组织模式的效果或成本对照实验。独立 PM 不等于更可靠；已有历史显示，知道阻塞仍只写总结也会停止推进。

PM 不承担产品或技术细节判断，但必须理解足够的交付语义：总目标、未满足条件、实际责任人、所需交付、材料版本、下游启动条件和独立可做事项。例如不需要判断接口字段如何设计，但要知道技术裁定 V2 已交付、哪些成员需要按 V2 承接。

## Agent Hub 可借鉴的通信机制

OMP 已有长期保留、恢复和再次唤起子 Agent 的能力，不能把它当作结束即丢的一次性调用。官方 Agent Hub 文档及通信源码说明：

- 成员目录结合平铺/父子视图，展示当前任务、未读消息、活动时间、模型与用量；活动时间线整合消息、工具与生命周期，并可进入原会话。
- 成员寻址包括本地 ID、同机跨实例的 PID/Agent ID；跨实例目录默认按项目发现。传输层提供地址仍不等于业务授权。
- 消息回执区分 injected、woken、revived、failed；回复通过 replyTo 关联原消息。
- progress 表示中间进展，不结束实际答复的等待；自动唤醒回传和广播使用独立标记，防止自动回复反复唤醒双方。
- 人类经 Hub、Collab 或 RPC 输入使用统一消息路由；源码以 @user 区别人类操作者与 Agent 发送者。不能声称 OMP 没有来源区分。

这些是可借鉴能力，不表示已经接入 Herdr。我们的协议在职责路由、交付版本、实际领取、合法等待和授权范围上定义更具体；这些定义不构成实测优于 OMP 的证据。消息防空转若只靠提示词和限流，也不能宣称强于 OMP 已落到消息字段的规则。

## PM 是否已经能引介一次、让双方继续直连

结论：**协议已有，底层直接消息与若干业务交接已有实现；专用的“一次引介双方并证明已接续”完整流程未在本次核对路径中确认。** 不能把三种状态合为一个“已自动实现”。

| 层次 | 当前可确认的内容 | 证据 |
| --- | --- | --- |
| 职责协议 | 首次交接提供核验过的 peer 地址与一次共用通信契约；后续只传变化，成员直接交下一动作负责人，PM 不逐条转发 | [dispatch：任务交接](../../references/dispatch.md#任务交接)、[roles：共用通信契约](../../references/roles.md#共用通信契约与所选角色一起交接) |
| 直接通信 | 获授权且身份、上下文相容的成员可使用 hc send 直连，无需 PM 逐条许可；结果与新任务的发送规则分开 | [直接沟通](../../references/collaboration.md#直接沟通)、[安全 follow-up](../../references/dispatch.md#复用与安全-follow-up) |
| 依赖请求与返回 | task owner 发 wait 时直接生成到 provider 的 dependency；provider 按指定版本 satisfy，满足恢复条件后生成给原 owner 的 dependency_resolved | [store.mjs](../../task-runtime/store.mjs) 的 wait/satisfy 分支及 queue |
| 研发与 QA | deliver 直接给 reviewer 生成 review，未通过复验直接给 owner 生成 repair，不要求 PM 转述每轮内容 | [store.mjs](../../task-runtime/store.mjs) 的 deliver/review 收尾投递 |
| 协调后交回工作 | coordinate 显式使用 return_to_owner 时事务生成唯一 coordinate_work，绑定原协调 run、合同和原 owner | [CLI 说明](../../task-runtime/cli.mjs)、[store.mjs](../../task-runtime/store.mjs) 的 coordinateWorkCurrent/coordinate、[runner.mjs](../../task-runtime/runner.mjs) 的 dispatch |
| 一次引介的完整保证 | 上述入口不是通用双人会谈接口；所读 CLI、恢复包与投递代码未确认完整的双向联系人建立、引介消费及成员替换后续接合同 | [context.mjs](../../task-runtime/context.mjs)、[task-read.mjs](../../task-runtime/task-read.mjs)、[hosts.mjs](../../task-runtime/hosts.mjs)；仅此核对范围，不作全仓不存在证明 |

项目 show 已能返回成员 address/role，任务材料也包含 owner、responsible、reviewer 和 provider。缺口不应描述成“成员完全不知道彼此”，也不必据此新建一套联系人数据库。provider 的读取限于相关依赖，不因引介获得另一方全部私有材料。

coordinate_work 本身只有一个原 owner 接收者，不是把 A、B 同时拉起的接口。当前 runner 对 managed RPC 的 coordinate_work 明确 held，保留原意图、不走 Core 文本旁路；不能据其本地投递实现宣称所有宿主都能自动接续。runner 对其他不同 action 的消费资格仍分别判断。

现有测试文本包含协调交回原 Owner、同 delivery 领取、依赖处理与用户答复顺序等覆盖，但本次没有运行这些测试或真实 PM→A/B→彼此往返的现场验证。源码与测试存在不等于线上验收通过。

## 一次引介的最小可观察行为

以下是对现有“首次交接、后续直连”原则的具体化建议，供修订审定，不是本次新增运行合同或启用批准：

1. PM 发现 A 需要 B 的决定或交付，核对双方身份、原任务和授权，首次交接一次说明双方职责、可达地址、事项/版本、证据入口、所需交付及结果去向。已经可直接沟通的双方无需每次重做引介。
2. A、B 后续在该事项范围内直接交换澄清、决定与结果；专业问题无需经 PM 审核或转述。引介不共享完整历史，不增加工具与权限，也不把成员消息变成人类批准。
3. PM 退出内容转发，但继续持有协调责任：只看交付、依赖、责任人和进度影响。已有动作在执行或合法待答不催促；无人承接、联系人失效、资源冲突或交付不成立时再介入。
4. “一次”针对同一事项和有效身份/版本，不是限制只能有一条物理消息。工具可能需要分别通知双方；身份替换或范围变化可以重新核对，已有投递不因缺纯回执重复发送。
5. 验收应观察：首次交接后 A 能直接找 B，B 的可用结果直接回 A，后续往返不依赖 PM 逐条转发，PM 仍能取得必要进度事实。发送成功不代替双方实际承接；blocked、暂停和 unknown 的原限制继续有效。

该方向可以复用既有成员目录、任务/依赖与投递记录。是否需要补字段或命令，应由实际技术方案核对具体失败后决定；当前资料不能证明必须另建会谈平台。

## 来源、证据边界与维护

OMP 外部来源读取于 2026-12-09，链接指向可变 main，不是本机安装版本的验收依据：

- [README：默认 coding agent 与子 Agent 委派](https://github.com/can1357/oh-my-pi#05--first-class-subagents)
- [Agent Hub：目录、活动、会话与恢复](https://github.com/can1357/oh-my-pi/blob/main/docs/agent-hub.md)
- [Task Agent：自定义角色、模型与工具范围](https://github.com/can1357/oh-my-pi/blob/main/docs/task-agent-discovery.md)
- [irc-types.ts：来源、回复、进度、广播和投递回执](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/irc/irc-types.ts)
- [mesh-protocol.ts：同机跨实例通信与默认项目发现](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/irc/mesh-protocol.ts)
- [agent-chat.ts：操作者消息统一路由](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/registry/agent-chat.ts)

本地实现判断基于所链文件的定向静态读取；工作区在其他会话中持续变化，后续修订须重核实际分支与候选。协调器的组织分工与 Runtime 的确定性路由保持分离。参考入库不改原封 C1、不修改在途合同、不批准新权限或自动试跑。
