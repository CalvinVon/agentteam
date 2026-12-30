---
name: agent-team-collaboration
description: Herdr Agent Team 文档入口与协作机制：八份 HTML、五类职责、消息交接、独立验收、问题档案及设计与实现证据边界
category: architecture
layer: runtime
platforms: [all]
modules: [docs/product-overview.html, docs/team-lifecycle.html, docs/plans/2026-11-26-001-feat-herdr-team-continuity-plan.html, docs/plans/2026-11-30-002-feat-task-centric-team-plan.html, docs/plans/2026-11-30-001-feat-team-issue-journal-plan.html, docs/diagrams/team-continuity-architecture.html, docs/diagrams/message-loop.html, docs/diagrams/defect-loop.html, references/collaboration.md, task-runtime/store.mjs, task-runtime/runner.mjs, task-runtime/hosts.mjs, task-runtime/context.mjs, task-runtime/task-read.mjs]
symbols: [task_id, run_id, delivery_id, revision, control_epoch]
tags: [herdr, AgentTeam, Agent Team, orchestration, 团队协作, HTML, 产品全貌, 生命周期, 消息闭环, 缺陷闭环, 问题档案, 独立验收, 工作记忆]
related: [task-centric-team-architecture, agent-user-communication, coordinator-and-agent-communication, agentteam-product-model]
updated: 2026-12-27
---

# Agent Team 协作机制与 HTML 导览

本文提炼已有 HTML 中可持续维护的职责、流程和事实边界。HTML 保留原址，技术方案仍以各自 Markdown 为权威；本文不改方案、不构成方案批准或自动运行授权。`updated` 表示参考资料核对日期，不表示产品重新验收日期。

## 八份 HTML 与阅读入口

| 文档 | 适合回答的问题 | 使用边界 |
| --- | --- | --- |
| [产品全貌与角色设计](../product-overview.html) | 产品目标、五类角色、双协调层、多团队路由和整体交付是什么？ | PRODUCT-ATLAS-1.2 产品合同；页面声明 TOP1–6 尚无完整同候选验收，不能当运行控制台。 |
| [团队生命周期交互图](../team-lifecycle.html) | 如何从单 TL 创建团队，经过交接、修复、多条件等待到安全收束？ | 18 步模拟故事；预约、模板和通知场景均是设计演示，不是真实执行回放。 |
| [持久任务与持续交付导览](../plans/2026-11-26-001-feat-herdr-team-continuity-plan.html) | task/run/delivery 如何分开？outbox、恢复和有界接续如何衔接？ | O1.2 DRAFT 导览；实施字段、版本和验收以[原 Markdown](../plans/2026-11-26-001-feat-herdr-team-continuity-plan.md)及对应证据为准。 |
| [任务中心化 T1 导览](../plans/2026-11-30-002-feat-task-centric-team-plan.html) | 为什么任务独立、Worker 按需复用？两类等待有何区别？ | T1.1 DRAFT 历史线框；其中技术 leader 管理测试的表述早于产品全貌新分工，不能作为当前职责依据。实施仍见[原 Markdown](../plans/2026-11-30-002-feat-task-centric-team-plan.md)。 |
| [问题档案 I1 导览](../plans/2026-11-30-001-feat-team-issue-journal-plan.html) | 如何保存背景、原因、方案、尝试和结果？ | I1 增量设计；档案、执行、授权和验收分开。完整合同见[原 Markdown](../plans/2026-11-30-001-feat-team-issue-journal-plan.md)。 |
| [持久任务整体架构图](../diagrams/team-continuity-architecture.html) | store、SQLite、context、runner、hosts、执行现场与观测如何连接？ | PROPOSED 历史图，仍将 task-runtime 标作拟新增；不据此推断现在未实现或已验收。 |
| [消息闭环图](../diagrams/message-loop.html) | 主动交接、Core 失败通知、漏报提醒各负责什么？ | 旧图将技术负责人画作转发节点；当前专业路由和直接 parent 责任以[协作协议](../../references/collaboration.md#同步责任)为准。 |
| [缺陷闭环图](../diagrams/defect-loop.html) | 谁能将缺陷转为 done、resolve、reopen、block 或 reject？ | 协作协议图解；旧图“反复 reopen 就升级技术负责人”应按当前协议先区分测试条件、实现缺陷和方案问题。 |

新读者先看产品全貌和生命周期，再按问题进入其余六份。旧导览留作原方案解释，不复制成另一套技术合同。

## 五类职责与两种协调

依据[产品全貌角色表](../product-overview.html#roles)及[技术信息路由](../../references/collaboration.md#技术信息路由)：

| 角色或机制 | 责任 | 边界 |
| --- | --- | --- |
| TeamLeader / PM | 资源、里程碑、依赖、承接、具名下一动作 | 不调查实现，不代定产品或技术方案，不指挥测试手段、不判通过。 |
| 产品 Owner | 用户问题、行为、范围、交互和完成条件 | 产品决定保留来源；改变用户原范围须由用户明确决定。 |
| 技术 Owner | 完整可实施方案、架构、接口、状态、跨团队技术冲突与集成 | 交付可执行决定并直接交受影响研发和 QA；不把想方案的责任退回研发，不覆盖 QA 结论。 |
| 研发执行团队 | 按合同实现、调试、修复、集成、自检和固定版本产物 | 方案内细节自主，合同或产品语义变化找相应 Owner；不能自签最终验收。 |
| QA / 测试 | 测试设计、环境、数据、工具、复现、回归和项目 E2E | 独立签发同候选结论；不替研发改产品代码，不以局部通过代替项目通过。 |
| Task Runtime | 保存合同、身份、版本、依赖、交接、等待及恢复事实，执行已明确规则 | 确定性编排不代做专业决定，不自行增加权限、成本或成员。 |

PM 的组织协调与 Runtime 的确定性编排分开；子团队按事项、合同和资源隔离，不逐层复制 PM/产品 Owner/技术 Owner，不增加常驻总管。

OMP 通用主 Agent 与独立 PM 的职责取舍、Agent Hub 通信借鉴及“一次引介后成员直连”的现状，见[独立协调者与 Agent 间通信](coordinator-and-agent-communication.md)。已有协议要求首次提供 peer 地址，底层也有依赖和研发—QA 的直达交接；专用双人引介闭环尚未在定向核对中确认，不能将其标成已自动验收。

## 交接、承接与验收

[连续性导览](../plans/2026-11-26-001-feat-herdr-team-continuity-plan.html#design)区分三种事实：业务任务、一次执行 run、一次交接 delivery。Herdr `done` 只表示回合结束；宿主接收输入、成员实际领取、业务完成、独立验收分别取证。

纳管任务沿唯一任务入口提交版本化产物与下一交接意图，复用同库事务 outbox；接收方按对应 delivery 和合同版本领取。未纳管协作沿既有任务/交付记录保存状态与证据，通过获准普通消息直交下一责任人。消息包含状态、证据和所需动作，必要交付不等整个项目收尾，也不让 PM 转述全部过程。

研发交固定候选、可访问入口、自检范围和剩余项；QA 在实际部署的同一版本上按原步骤复验，再将结论映射到原目标。依赖合同必须说明需要的是“交付”还是“验收通过”；两者不能互代。项目完成须有整体 E2E 和逐项证据。

外部发送或工具效果未知时保留原 run、身份、资源占用和核对责任；不因超时、重启、换端或新消息盲目重发，不承诺任意外部副作用 exactly-once。

### 两条技术路线并行时如何协作

空间导航团队的做法适用于需要比较两条路线、且每条路线都有能力和授权独立完成方案与实现的情况。每条路线由一位负责人贯穿设计和研发，各配一个独立测试会话。两线共用目标、场景和验收口径，分别保管测试数据、候选版本与证据。研发和测试直接交接候选、缺陷、修复版本及复验结论，由各线测试独立判定。比较结果时列明条件差异和未取证项，不能用交付速度替代真实证据。

TL 维护共同目标、资源、额度、里程碑和必要决策，技术与测试细节由各线自主处理。例行进度和可自解的小问题写入本线台账。只有成员无法解除阻塞、需要协调却找不到责任人、新证据显著改善或恶化交付预期，或关键交付受影响时，才向 TL 说明影响和所需动作。日常消息不经 TL 转发，不逐步汇报、频繁索要回执或重复派工。没有具体待交付结果和恢复条件时，不挂起等待。

额度有限时，事先约定停止线并预留安全收尾所需额度。每轮根据已有证据优先削减不会改变路线选择或验收判断的重复实验。触线停止新增实验，保存证据、未结事项和恢复条件，保留既有服务。未取得的证据仍标未验。

这是可选的分工参考，不改变 [U14-D1 的现行角色与授权边界](../plans/2026-12-25-001-feat-agentteam-direct-handoff-plan.md)。

## 失败回到哪一步

依据[缺陷与验收闭环协议](../../references/collaboration.md#缺陷与验收闭环)：

| 情况 | 返回责任步骤 | 所需证据与出口 |
| --- | --- | --- |
| QA 发现实际实现缺陷 | 原研发修复，再交 QA 复验 | todo/reopen → done → resolve/reopen；保留失败步骤、修复版本、自检和复验证据。仅 QA 能签 resolve/reopen。 |
| 环境、账号、数据或脚本前置缺失 | QA 在授权内处理测试条件；确有外部依赖找条件提供者 | block 保存原状态、缺什么和解除条件；不是所有 block 都需用户批准。 |
| 架构、接口或技术方案缺口 | 技术 Owner 形成有版本的可实施决定，回原任务继续 | 明确受影响合同、兼容/迁移、回退和验收影响；不只转述阻塞。 |
| 产品口径、行为或范围冲突 | 产品 Owner；超出授权由实际责任人直接问用户 | 保存原始用户来源、材料版本、范围、条件；取消、超时、默认值和成员消息不算批准。 |
| 进程退出、漏报或无人承接 | 直接 parent 核对事实；PM 接住协调依赖 | Core 通知或 relay 提醒仅触发核对；不证明业务完成，不自动重派未知操作。 |

重复 reopen 先判断是测试条件还是实现问题；只有证据指向方案/架构才交技术 Owner。reject 仅由用户或获授权的业务口径角色裁定。缺陷状态、issue 档案状态和 runtime 状态各有用途，不能相互伪造。

## 问题档案、等待与工作记忆

[I1 导览](../plans/2026-11-30-001-feat-team-issue-journal-plan.html#model)将四项摘要（背景、原因、简短方案、结果）与不可变过程条目分开，关联原 task/run/delivery。原因区分 unknown/hypothesis/confirmed；问答已答复、缺陷已修复、延期、取消是不同结果。更正追加新条目，不能覆盖旧失败；档案编辑不改变原执行、授权或验收。

等待保存具体提供者、条件版本、结果入口、责任人和恢复事件。同任务的用户问题与 provider 依赖分别持久化，全部满足后仍需核对当前授权、版本、占用与 unknown；不同任务可在资源和身份合格时独立推进。更多见[任务中心化架构](task-centric-team-architecture.md)。

工作恢复使用现有任务事实生成有界快照，同时保留总目标、岗位职责、原任务未完项和有效限制。角色裁剪包括索引、标题和证据入口；提醒标签不增加权限。无原生 TODO 也要能找回任务，原生 TODO 不是第二权威。不建设 Soul 或长期人格。

## 设计、实现与验收的引用规则

产品全貌、计划导览、历史图解和当前协作协议承担不同职责。旧图写“当前实现”不构成今天同版本运行证据；计划写“待实施”也不能覆盖之后的实际交付。引用产品能力时回到对应候选、Core/宿主、合同和独立验收记录。

[产品全貌状态边界](../product-overview.html#implementation)记录底座已有实现与限定验证，并明确拓扑补充没有完整同候选证据。[痛点与历史证据](../presentations/team-coordination-2026-12-05/painpoints-and-evidence.md)保留有效交接与催促后才交接的对照，不支持笼统归因于压缩；历史运行版本未与源码哈希对齐。

[评审](../presentations/team-coordination-2026-12-05/article-comparison-and-review.md)与[交接记录](../presentations/team-coordination-2026-12-05/HANDOFF.md)保留三项待补合同：恢复范围裁剪、PM 无处置结束的一次持久纠正及人工出口、真实宿主 action 的投递/领取/结算链。原单元建议分别是 U3＋T1 U13、U9 复用 U4/question、U2＋W1 U-W1；这是待审差量，不是新增实施授权。该交接记载 W1-draft-2 和 M38 v1 在途边界，后续使用须核最新原合同。

[原封 C1 方案](../presentations/team-coordination-2026-12-05/coordination-loop-proposal-verbatim.md)仍冻结。技术方案通过前不补“已批准方案解决各痛点”的映射；本参考不替原计划作修订。

## 如何核对与维护

1. 产品职责变化时先核对产品全貌与协作协议，同步本文及相关知识；旧 HTML 保留历史标识，避免用旧管理关系解释新分工。
2. 机制变化时对照原 Markdown 合同和实际 store/runner/hosts/context/读取边界，更新关联路径；不靠图中箭头推断所有宿主已支持。
3. 能力验收绑定实际候选和宿主；发送、领取、完成与验收分别留证。OMP/Codex/Claude 结论不能互相继承；界面模拟、静态链接检查和知识召回均不代替现场验证。
4. 本文与[沟通模式](agent-user-communication.md)、[任务中心化架构](task-centric-team-architecture.md)互链；原方案、图解和历史证据继续从来源入口读取。
