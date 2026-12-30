---
title: Herdr Agent Team 持久任务与持续交付方案
type: feat
status: proposed
date: 2026-11-26
updated: 2026-12-01
revision: O1.2-draft
execution_mode: legacy
source: 本次会话确认的团队协作优化目标、pi-optchat 研究，以及 2026-11-28 用户转交的 Orchestrator V3 编排修订要求
---

# Herdr Agent Team 持久任务与持续交付方案

## Summary

把目前依赖对话、协作约定和临时提醒的团队，补成**任务不丢、上下文可恢复、交付能直达下游、无理由停下能被接住**的运行机制。主线是完成交付，观测帮助定位等待与成本，不再要求成员维护另一套汇报流程。

核心不变量：每个未完成任务，必须有正在执行的责任人、已持久化且有人负责执行的下一动作，或有明确理由和恢复条件的等待/暂停。Herdr `done`、模型结束回复、所有成员空闲，都不能直接关闭业务任务。

在本仓增加轻量任务运行时：Node 标准库 SQLite 保存任务、执行、依赖、交接与证据；事件驱动器在安全条件下执行既定下一动作。团队仍直接协作，PM 管进度与无人承接的依赖，技术专家管方案，研发实现，测试独立验收。没有逐轮监督模型、逐级审批链或定时“继续”机器人。

| 情况 | 新行为 | 完成判据 |
|---|---|---|
| 正常长任务 | 更新当前任务事实，按宿主能力维护恢复上下文 | 有版本化产物和约定验证 |
| 中间结果可用 | 同事务登记产物及交接意图，直接交下一责任人 | 有承接动作或明确等待条件 |
| 意外中断 | 核实最后一次操作，再恢复未完成部分 | 不丢目标、不重复已生效副作用 |
| 未交付却结束回合 | 核验停因；符合条件时有限接续 | 新实质结果，或落实具体依赖/协调动作 |
| 用户暂停/取消 | 冻结后续派发，保存晚到结果 | 用户明确解除才恢复；取消不自动复活 |

U1—U6 覆盖基础任务、恢复、交接与迁移；O1 的 U7—U9 扩展任务编排。O1.2 按可独立使用的能力安排启用，实施与独立验收分别记录。原 R1—R10、A1—A8、TC1—TC27 及后续增量继续按原编号追踪。本文是[离线导览](2026-11-26-001-feat-herdr-team-continuity-plan.html)对应的权威方案。

2026-11-30 新增[运行问题档案与必要持久执行增量 I1](2026-11-30-001-feat-team-issue-journal-plan.md)：用户提问/执行问题的背景、原因、简短方案、结果及库内详细过程；另补受管归属与取消结算、持久等待、恢复版本兼容。新增 R16—R22、U10—U12、TC44—TC61，本 O1.1 原编号及在途验收不变。[I1 离线导览](2026-11-30-001-feat-team-issue-journal-plan.html)。

2026-11-30 新增[任务中心化与责任执行分离 T1](2026-11-30-002-feat-task-centric-team-plan.md)（[架构留档](../knowledge/task-centric-team-architecture.md) · [离线线框](2026-11-30-002-feat-task-centric-team-plan.html)）：R23—R27、U13—U15、TC62—TC73；沿 O1 任务图与 I1 持久等待演进，角色责任与执行会话解耦，不改动在途验收或生产三成员。TC16 真实用户问题生命周期仍须在原 U4 / I1 U12 共用合同内修复，不因新组织方式豁免。

## 分批启用与首批现场验收

首批交付给一个小团队。研发或 QA 在同一原生会话重启后能接着做原任务，无关交接继续流转，用户最终拿到对应产物版本的独立验收结果，全程无需追加“继续”。技术 leader 安排实现与测试，PM 跟进进度和待协调事项，QA 独立裁定覆盖范围。

**成员换终端。** 同一非 parent 成员只更换终端地址时，先核对 Core、机器、原生会话、成员归属、新终端创建身份及旧端失效凭据。通过后，在同一事务更新当前绑定和受影响的当前引用，包括 `owner`、显式 `responsible`、`reviewer`、依赖提供者、待协调责任人及已纳管的问题负责人。保留旧 run、原投递和历史作者。已证明尚未发送的交接仍用原 `delivery_id`，重新核验接收身份、当前任务版本、暂停与授权后才可领取。发送端、领取端和业务工具执行前均检查当前绑定，旧端失去执行资格。已领取或已发出的操作先按原 run/operation 核对效果，`unknown` 留给具名责任人，禁止自动重放。此类局部替换保留项目 `control_epoch` 和原有开关，无关队列维持原状态。身份存疑时冻结受影响的领取并交原控制入口核对；parent 替换、项目暂停或项目授权变化沿用项目级失效与恢复流程。

**跟进与回执。** PM 用 `task_id` 跟进，需要定位一次交接时加 `delivery_id`。现有命令从任务库解析当前 run、成员和终端，回执给出当前事实、下一动作、责任人和证据引用。已排队且证实未发时，指向原交接的合法领取动作；已发送而效果不明时，指向原操作的核对动作。普通状态只更新记录，需要具体行动时才唤醒相应成员。

**首批现场。** 在已获授权的隔离环境固定候选版本、一个宿主及所需工具范围。先核验该路径的绑定、输入覆盖、真实用户停止、暂停和执行前门禁。研发交付 A，独立 QA 若发现实际不符，记录证据并退回；在修复中重启研发，以同一 `task_id` 恢复，交付 B，由 QA 对 B 复验。现场同时保留一条可由 PM 领取的无关交接。若 A 一次通过，登记实际结果，保留真实退回修复场景待验。结合 TC7/13/18/26 核对旧端拒绝、PM 实际领取、原操作效果无重复、无需用户催促，以及最终产物版本与验收证据一致。宿主资格或上述证据有缺口时只报告已验证范围。

**后续按能力启用。** 首批仅使用“交付后可开测”和“同版独立验收后可关闭”两种依赖。并行调度与资源预留、问题档案、第二宿主、任务中心页面分别凭本能力的独立证据启用。每项 TC 的适用批次见[验收索引](../../.context/continuity-qa/TC1-TC73-BATCH-CHECKLIST.md)。同一 TC 跨宿主或能力时分别记录覆盖。每批复用已核对且未受变更影响的证据，并执行本批涉及的原迁移、权限与回退检查。

## Requirements

- **R1 持久任务**：用户目标、验收条件、最新修正、责任人、依赖、下一动作、状态及证据持久化；跨会话保留同一 task ID，不能靠 cwd 或标题猜同一任务。
- **R2 恢复上下文**：重启/换会话/压缩后能恢复有效约束、进展与未完成动作，包含后续用户修正；恢复前核验版本、身份与最后一次操作结果。
- **R3 直接交付闭环**：实现、修复、测试、方案决定形成有效结果时直接推动下一执行人；支持部分交付，不让无关事项一起等待。
- **R4 有界接续**：回合结束后发现未完成且可执行，事件触发具体接续；重复无进展只升级具体停点，不无限续写、重新检索或定时催报。
- **R5 停止与授权**：用户暂停、取消、权限限制及测试后置等约束持续有效；接续不扩大原授权，不把未知当允许。
- **R6 角色与验收**：保持当前四角色边界与缺陷状态机；研发交付、自检、测试复验、业务裁定分别记录，局部通过不能推导整体通过。
- **R7 低成本协作**：日常事件处理不用模型；任务变化自动生成记录、投影和交接摘要；消息只包含状态、证据、下一动作，不索取纯回执。
- **R8 可观测**：展示目标覆盖、当前执行人、最近实质结果、下一动作、等待对象与接续原因；指标有来源，未知不显示为零或成功。
- **R9 可恢复交接**：重启能发现未送交接，重复事件不重复派发；无法确认输入是否已进入宿主时保留 unknown 并核对，不能承诺外部副作用 exactly-once。
- **R10 完整迁移**：导入既有未完事项、约束及交付证据，建立单一权威写入口；旧任务投影不再参与调度，能停用运行时且保留完整可读任务记录。

### 八项实际问题的验收标准

用户已在本次会话授权“把这几项当做验收标准，然后创建好 team 开始实现这个方案”。下表保留原问题对应的可观察结果；自动能力只能按 U3 实测覆盖启用，不能用记录模式代替已承诺的现场验收。

| ID | 原问题 | 必须观察到的结果 | 对应验证 |
|---|---|---|---|
| A1 | 调查未明便结束，或只留下“原因未明” | 未完成目标仍在；落到具名执行者的具体下一动作或已送出的依赖请求；同停点最多一次接续，随后一次协调，无无限唤醒 | TC14—TC17、TC26 |
| A2 | 研发只做动作、写 done，不交付结果 | 交验必须绑定产物版本、自检范围与剩余项；host done 不能关闭 task；验收者实际承接并记录同版本结论 | TC1、TC3、TC5、TC18 |
| A3 | 不明确进入带边界的开发、交付或恢复步骤 | 恢复后能读到当前目标、有效限制、最近已生效操作及下一动作；未知副作用先核实，不能重放；交接有真实 claim/run 证据 | TC9—TC13 |
| A4 | 成员停下后需要用户反复说“继续” | 可执行工作按验证过的宿主能力接续；真实依赖保留提供者、请求和恢复条件；条件解除后直接推动下一责任人；无需聊天回执或用户追加继续 | TC14—TC18、TC26 |
| A5 | 长任务压缩、退出或换会话后丢上下文 | 重开同一 task ID 后保留最新用户修正、未完成事项、证据版本、停点预算与最后操作；OMP/Codex 分别现场核验，未知能力明确受限 | TC9—TC13、TC15 |
| A6 | 全队忙于汇报、回执、逐级转发而没有实质交付 | 任务变化自动形成记录与必要短交接；正常采集、投影、去重不用模型；结果直接送下一动作负责人，不以消息数或 working 证明推进 | TC5、TC18、TC19、TC26 |
| A7 | 局部完成或旧版本通过被当作整体完成 | 每个原目标/验收项保留实现版本与验证证据；未覆盖项保持开放，研发无法自验收，过期构建不能关闭，重开修复后由测试按新版本复验 | TC1、TC3、TC18、TC23、TC26 |
| A8 | “改好后再测试”等授权与暂停条件被遗忘 | 原文来源和有效版本持久化；暂停冻结新派发，晚到结果不解除暂停，旧 epoch claim 被拒；重启不复活取消任务；在途限制如实展示 | TC4、TC7、TC9、TC12、TC16、TC25 |

每项由独立测试角色记录通过、部分完成或未验证及证据；任何未通过项不得汇总为全功能完成。

### O1 新增要求（后续实施）

- **R11 任务图与产物依赖**：把可独立交付的工作组织为有向无环任务图。边绑定生产任务、合同版本、输出与所需验收阶段；仅匹配的产物事实解除依赖，文字“完成”不能解锁下游。
- **R12 派工合同与资源准入**：每次执行固定输入版本、输出要求、验收条件、能力和写入范围。调度与 claim 均检查成员占用、宿主资格和资源冲突；旧尝试结果不能关闭新尝试或新合同。
- **R13 事件驱动主控**：确定性运行时推进已知下一动作；模型仅负责拆解、必要重规划和无法自动裁定的异常。派工后模型结束回合，由持久事件和已验证宿主通知唤醒，不运行反复 `hc wait/read` 的模型等待循环。
- **R14 有界恢复与兼容**：异常保留具名处理人、证据、下一动作和解除条件；沿用停点预算及 unknown 不重放规则。新合同只在安全边界生效，在途任务、旧证据、暂停及独立验收权不被修订覆盖。
- **R15 用户沟通与统一决策事实**：默认由 orchestrator 接受目标、编排任务并收敛整体结果；授权专家可以直接与用户讨论，测试独立呈现异议。影响执行的答复必须带原文来源、材料版本、范围与条件进入权威记录并作用于相关任务；不集中所有对话、不新增 PM 审批、不冒充 parent。

## Scope Boundaries

本期覆盖本机 Herdr Core/App 中实际使用的 OMP、Codex 团队；各宿主能力分别核验。远端成员保留可读任务与明确的人工交接边界，本期不实现跨机器调度协议。

不接入或修改 CompoundPowers，不引入 LangGraph、Beads、Dolt、消息队列或新的数据库依赖。通用长期 memory、摘要树、向量检索与跨项目知识管理仍暂停；本次“恢复上下文”只覆盖当前任务的已授权材料，不恢复整个历史聊天，也不复制隐藏推理。

Observatory 保持只读。新增执行入口归任务运行时；不把现有 GET API 改成派发/暂停接口。角色数量按任务需要确定，不固定开四个 agent。用户已授权团队实施本方案；原规划检查记录仅证明文档，不证明实现或验收完成。

## Key Technical Decisions

| 决策 | 选择 | 比较过的替代 | 原因与代价 |
|---|---|---|---|
| 任务权威 | 独立 SQLite 事务存储；Markdown 为投影 | Markdown 双写；Core doc CAS；Beads/Dolt | Markdown 多写者易冲突；Core 0.1.22 单文档 CAS 可用，但没有跨文档事务承诺且单文档≤1 MiB；任务、依赖、outbox 需要原子提交。代价是维护一个小型本地运行时 |
| 与观测分层 | 执行库与观测库分开；导出脱敏事件供采集 | 直接复用观测库做任务库 | 观测库是可裁剪投影且只读团队；不能把历史计数当任务事实 |
| 协调方式 | 确定性规则处理已知事件，领域责任人处理判断 | 每轮都调用 supervisor 模型 | 省成本，保留领域判断；遇到不确定性显式登记待处理动作 |
| 连续执行 | 原 owner 优先、同一停点最多一次自动接续 | 无限 continue；每次换 agent | 保持上下文和责任；重复无进展升级一次，不能靠重启重置预算 |
| 上下文 | 原文引用＋结构化任务事实＋有限近期结果 | 全量日志复制；自建摘要树 | 能审计用户修正，降低恢复成本；不宣称无限记忆 |
| 外部投递 | 本地幂等意图＋宿主结果＋接收侧实际承接 | 发送成功即交付；超时自动重发 | Core 输入接口缺原生幂等键；牺牲歧义时的自动推进，避免重复动作 |
| 实施顺序 | 先薄纵切，再顺序补齐恢复、接续与观测 | 一开始拆大 DAG | 首波共享契约多、只有 U1 可先做，无证据证明并发收益；不启用 DAG |
| O1 编排分工 | 模型生成/修订任务合同；确定性代码选择 ready 任务、保留资源并投递 | 常驻模型 PM；固定四角色逐级转发 | 角色保留权限与独立验收含义，不要求四个常驻模型或每项工作经过四人 |
| O1 状态复用 | project/task/run/delivery/revision/epoch/outbox 原位扩展 | 再建 Run/Task/Dispatch 数据库 | 现有 run_id 即执行尝试 ID，delivery_id 代表交接；不把运输 attempt 计数当业务尝试 |
| O1 并发范围 | 本机、已绑定成员、显式能力和资源范围；稳定顺序选择可执行任务 | 按角色常驻数量或模型判断随意并发 | 缺资源声明按仓库独占处理；任务图不等于无条件并行 |
| O1 实施策略 | U1—U6 继续；后续按 U7→U8→U9 顺序增量 | 立即重排在途任务或替换当前 runtime | 产品增加任务 DAG，不把本轮开发工作切成 DAG 执行模式；不重置既有验收 |
| O1.1 沟通入口 | 默认 orchestrator，保留授权专家直达与统一决策记录 | 所有问题经 PM 转述；各会话独立保存决定 | 减少重复询问且保留专业证据；代价是必须可靠登记跨任务答复与处理冲突，直聊本身不是效率缺陷 |

## Open Questions

### Deferred to Implementation

以下是必须在隔离运行中观察的事实，已规定不同结果下的处理；不是留给实现者重新选择目标。

1. **OMP/Codex 的原生回合结束、用户中止、压缩/恢复接口**：现有 Core schema 不提供完整回合停因。U3 分别核验实际宿主版本的公开接口。可靠接口可启用对应能力；只见 Core `done` 或缺少用户停止信号时只生成 reconciliation 动作，不自动发继续。两个宿主均需交付其受支持能力与明确限制，不能拿 Pi 结果代替。
2. **`terminal.send if=idle` 对 `status=done` 的实际匹配及在途取消**：schema 只列 idle/working，不能猜 done 等价。U2 用隔离终端验证；不匹配则等待可证实 idle，或使用已验证的宿主 follow-up 接口。禁止去掉 guard、强制发送或模拟 Enter 绕过。无法撤销在途输入时必须披露，不能声称暂停立即撤回已送内容。
3. **真实任务中的停止识别与恢复质量**：U6 用一次真实授权的未完任务验证最新用户限制、已生效操作和断点完整保留。失败则修复对应适配再验收；不能以 mock 通过宣布团队自动接续可用。

## Output Structure

拟新增目录，遵循现有 `observatory/*.mjs` 与 `test/*.test.mjs` 的原生 ESM/Node test 约定；文件数按实际职责保持最小，不提前做通用插件框架。

```text
task-runtime/
  cli.mjs          本地任务命令、查询、恢复材料导出
  store.mjs        事务、版本检查、角色流转规则、投影
  runner.mjs       事件消费、交接 outbox、有界接续
  hosts.mjs        Core 与 OMP/Codex 已验证能力适配
  context.mjs      当前任务恢复上下文
  test/
    tasks.test.mjs
    delivery.test.mjs
    recovery.test.mjs
    continuation.test.mjs
    cutover.test.mjs
```

状态数据放用户私有状态目录 `herdr-agent-orchestration/projects/<project_id>/tasks.sqlite`，不进 Git。该路径与当前团队注册表共享命名根但不共用文件。备份、恢复材料和 Markdown 投影归同一私有项目目录；代码仓只保留脱敏测试样本。

## UX Design

复用 Observatory 团队页面现有成员区与证据抽屉。成员卡显示当前 task ID、任务状态、最近结果、下一动作/执行人和等待条件；原宿主状态继续独立显示为“执行中/回合结束/等待人工”。任务详情按目标和验收项列出已交付、待验、阻塞与未覆盖内容，并链接版本化证据。

事件驱动刷新投影；新的“接续一次”“等待具体依赖”“送达待核实”“需协调”仅来自执行库事实。无来源显示未知，断连保留上次数据并标时间。默认不把用户原文、任务正文或恢复包送到 Web，使用 task ID、脱敏简述与证据引用；恢复全文通过私有本地命令读取。

保持键盘访问、窄屏可读和组件卸载清理。没有暂停、重派、批准按钮，避免只读观测层获得隐含控制权；这些操作由已授权责任人在任务命令入口执行。页面的浏览器验收为 U5 必需项，不能用静态测试替代。

O1.1 的“需要你”入口复用现有请求展示：保留问题作者、材料版本、原会话直达链接与同事项去重键。它是可见性入口，不增加 PM 复核或全局串行队列；Observatory 仍只读。专家直达权限不依赖该入口可用。

## Context & Research

### Relevant Code and Patterns

| 文件与位置 | 已核验事实 | 本方案使用方式 |
|---|---|---|
| `scripts/team_registry.py:47-53,68-97` | 按 core/parent 存成员 JSON，原子替换，核验创建身份与父级 | 保留为成员发现来源；任务 ID 与父 terminal 解耦，不冒充会话恢复 |
| `scripts/relay_watch.mjs:92-218,256-310` | 内存事件去重与 stdout 提醒，没有任务验收或恢复投递 | 保留只读用途；纳管任务由新 runner 处理，不同时启两个自动催办者 |
| `observatory/store.mjs:16-28` | 事件与游标事务提交 | 沿用事务风格，执行数据另库 |
| `observatory/store.mjs:106-121` | todo 日志只有脱敏登记数；blocked 只是宿主人工等待 | 明确旧数据是观察，不倒推完整业务 TODO |
| `references/collaboration.md:40-90,181-191` | 持续推进、必要交接、关闭权、暂停与决定版本绑定 | 落为任务流转和接续的约束 |
| `README.md:111-149`、`docs/HANDOFF.md:32-47` | 日志 allowlist、脱敏、真实闭环验收缺口 | 保留数据边界，新增测试不能冒充已有独立 QA |

本轮只读 `hc --version` 得到 0.1.22。`hc schema` 确认：终端 turn 在离开 working 时增加；发送结果包含 turn/started；事件流 missed 后发新快照，无历史回放承诺；新增 doc CAS 和 docs 订阅。源码中的旧 0.1.18 结论不覆盖新版能力。

### External References

- [pi-optchat 上下文刷新](https://github.com/jonaslsaa/pi-optchat/blob/main/src/core/messages.ts)：借鉴保留任务与近期步骤的刷新方式；恢复包额外保留后续用户修正。
- [子任务执行与恢复](https://github.com/jonaslsaa/pi-optchat/blob/main/src/agents.ts)、[运行状态](https://github.com/jonaslsaa/pi-optchat/blob/main/src/run-record.ts)：区分意外中断、等待、主动停止；结果到达推动父任务。
- [报告持久化与宿主接入](https://github.com/jonaslsaa/pi-optchat/blob/main/src/index.ts)、[长回合测试](https://github.com/jonaslsaa/pi-optchat/blob/main/test/mid-turn-refresh.test.ts)：借鉴未投递报告日志与长任务检查。
- [Herdr agent automation](https://herdr.dev/tui/docs/agent-automation/)：分离终端、布局与 agent 生命周期；该文档是 TUI 代接口，当前 Core/App 命令以本机 schema 为准。

外部源码沿用前轮已读结果，未在本机安装运行，也未固定远端 commit。Pi 的接口不能直接视为 OMP/Codex 已支持。pi-optchat 普通子任务没有自动检查业务验收，因此不能单靠引入它解决提前结束。

### O1 来源与已核对缺口

用户提供的 [Orca 文章第三节](https://x.com/i/article/2126257172862627840)（[原帖](https://x.com/CopperForgeAI/status/2126275292016910454)）提出独立派工合同、事件唤醒及区分逻辑结算/会话结束/进程退出。已读取本机 `/tmp/fx-tweet.json` 的正文；它是作者的产品介绍，不是 Herdr 接口或效果验证。本文不采纳文中性能数字、固定三次熔断、递归四层、自动清场、跨机联邦或定时 Bot。

| 已读实现 | 可复用事实 | O1 需要补齐 |
|---|---|---|
| `task-runtime/store.mjs` 的 create/claim/deliver/review | 目标、验收、单成员 active run、独立 tester、产物版本、事务事件 | 当前未保存固定的输入/输出/资源合同快照；需关联到每次 run |
| 同文件 wait/satisfy | provider、condition、version、request；依赖全部满足后产生 dependency_resolved | 目前由 provider 提交 evidence，不是任务产物图匹配；补类型化边、环检查和精确版本解除 |
| 同文件 queue/end/redeliver | delivery 去重、停点预算、具名 reconciliation、unknown 核对 | 复用这些对象表达异常，不新建第二个协调状态机 |
| `task-runtime/runner.mjs` 的 dispatch/watchProject | 单 dispatcher 锁、Core 事件及数据库变化触发、发送前检查、有限重连 | 当前主要消费已有 queued delivery；补 ready-set 选择、资源预留和持久异常通知消费 |
| `task-runtime/context.mjs` | 按 task/run 生成恢复材料 | 增加当前尝试的固定合同引用，不把历史聊天复制成输入包 |

以上为规划时读取的源码事实，不构成运行通过。B15 的限定原生证据见私有 `.context/continuity-qa/B15-S1-NATIVE-INCREMENT.md`；真实 parent 替换缺口见 `CODEX-PARENT-REBIND-GAP.md`。这些在途修复仍归 U3/U6，不借 O1 延后或关闭。

## Architecture <!-- plan-architecture-template -->

以下描述拟实现行为，不能作为当前系统能力证明。

### Components

| 组件 | 责任 | 不承担 |
|---|---|---|
| 任务命令入口与 store | 校验请求、版本和角色；原子保存任务事实、事件、outbox | 替用户批准、替测试验收 |
| runner | 事件消费、重启核对、已知动作调度、单项目发送串行化 | 决定技术方案、逐轮理解全部聊天 |
| host adapter | 身份核验、输入能力、结束原因、恢复能力及证据 | 伪造 paused/working、向 blocked 对话塞输入 |
| context | 从权威状态生成带版本的恢复材料 | 保存私有推理或构建第二套记忆库 |
| 领域成员 | 做工作、补不可自动推导的下一动作/阻塞/证据 | 重复维护多份台账 |
| Observatory | 消费脱敏事件、查询和展示来源 | 写任务库或触发 agent |

一个项目一个任务库、一个 outbox dispatcher。命令与 runner 复用同一 store 转移逻辑，SQLite 写事务序列化多进程更新；所有变更带 expected_revision，冲突返回当前版本，不自动覆盖。dispatcher 用 OS 进程级互斥锁防双实例；锁由进程退出释放，不靠超时抢锁或删除“看起来旧”的锁文件。

### Data & Control Flow

1. 接受目标时建立 task，保存用户原始要求、验收项和当前责任人。后续修正追加 constraint 事件并更新有效版本；只覆盖明确被取代的条款，范围撤销保留来源。
2. 成员领取任务时绑定真实终端与会话、生成 run。当前恢复上下文是入参，任务版本是继续工作的基线。
3. 工具结果只自动采集可确认的文件/构建/检查/消息事实；无法确认业务含义的保留 unknown。成员仅补“意味着什么、接下来谁做、阻塞条件”，不逐工具写报告。
4. 可用结果在同一事务登记 artifact 引用、业务状态变化、依赖变化与 delivery 意图。提交成功才投递；投影写失败不回滚业务事实，记录 stale 后从库重建。
5. 对下一动作负责人发送有 task/run/version/delivery ID 的短通知。接收者开始实际工作时通过任务入口 claim，自动形成 machine receipt；无需聊天回“收到”。缺收据不推导未送或重发。
6. 交付满足某依赖后，在事务内将受影响任务置 ready 并产生一次 wake 意图；无关任务继续。仍有其他依赖或暂停时不派发。
7. 回合结束、任务交付、依赖解除、进程恢复、用户改变暂停状态触发有限核对。心跳、标题、窗口焦点、Web 重连及纯计数变化不触发业务接续。

### Interfaces & Contracts

以下字段为语义契约，具体列布局由 store 保持简单；不要求每个嵌套项单独建表。

| 对象 | 必需语义 |
|---|---|
| Project/Team | 稳定 project_id/team_id、仓库绑定、当前 parent 身份、control_epoch、暂停/取消来源、纳管成员；路径只是位置，不是授权 |
| Task | task_id、目标/验收项、原文引用与有效约束版本、revision、owner、next_action、状态、依赖、产物/证据、当前停点及接续预算 |
| Run | run_id、task_id、member identity、harness/session、开始基线、结束原因与来源、最后操作及结果、已消费交接、恢复来源 |
| Dependency | 等待任务/产物/决定/权限、提供者、匹配版本与条件、请求 delivery_id、解除证据；无人提供的依赖转需协调 |
| Delivery/outbox | 稳定 delivery_id、触发事件、目标身份/角色、task revision/control_epoch、材料版本、动作、类别、投递状态、attempt 与宿主证据 |
| Event | 唯一 event_id、project/task/run、actor、kind、revision、发生/观察时间、来源定位；重放不重复业务转移 |

成员身份包含 `core_id + machine + address + created_ms`；会话再加 harness/session_id。前台 shell 替代 agent、地址复用、父级变更都失效，不能靠标题自动认领。项目换父会话时显式恢复同一 project_id，重新核验成员和权限；历史事实保留，不把原父级权限自动授给新父级。

所有入口把“未知项目/身份、旧 revision、越角色流转、缺证据、暂停、不可达依赖”返回为不同结果。角色 guard 能拦正规入口的误操作；同一 OS 用户有直接文件访问权限，本方案不是对恶意成员的强制沙箱。原宿主工具权限仍生效，不增加凭据或绕过确认。

### State Lifecycle

**业务 task 状态**：`ready`（可执行）、`active`（已承接执行）、`waiting`（具体依赖）、`needs_coordination`（下一动作未落实）、`review`（已交付待验）、`done`（满足验收）、`cancelled`。暂停是独立 control 状态并覆盖调度；暂停期间可保存真实晚到结果，但不解除暂停、不发新工作。未暂停任务不得没有 owner 与 next_action。

- `ready → active`：同 revision 的 claim 成功，单任务只存在一个 active run；同一成员默认只领一个写任务。
- `active → review`：owner 登记材料版本与自检范围；指定验收者执行验证。
- `review → done`：验收者记录与当前版本一致的通过证据，所有验收项被覆盖。未覆盖项保留任务，不自动删目标。
- `review → ready`：验证失败回原修复责任人，保留失败证据。缺陷仍沿用 `todo/done/resolve/reopen/block/reject`，不重命名现有协议。
- 任一未完成态可进入 `waiting`，但必须有提供者、匹配条件与已持久化的请求；请求未送达另标 queued/unknown，不能伪称正在等对方。
- `waiting → ready`：全部必要条件满足，且有效约束允许；只解除匹配版本的依赖。
- 无人推进、无法确认发送或恢复身份时进入 `needs_coordination`，写明处理人、下一动作和触发条件；不是“失败了就结束”。
- 用户取消是终态；重做建立新任务并关联旧任务。重开已验收任务必须记录新范围/版本依据，不覆盖历史验收。

**执行 run 状态**：`running / waiting / completed / interrupted / user_stopped / failed / unknown`。`completed` 仅表示本次 run 正常结束，仍须核任务。Core 的 done/error/finished 只是证据输入，不能直接映射业务状态或用户停止。

**交接状态**：`queued → dispatching → host_accepted → claimed → fulfilled`；有 `held / failed / unknown / superseded` 分支。host_accepted 不等于 claimed；fulfilled 指交接要求的实际结果已回写，不是收到消息。

### 持久化与交接失败处理

任务更新、事件和 outbox 在一笔事务提交，唯一键至少绑定“触发事件＋目标身份＋动作/材料版本”。同一事件多次到达只产生一份意图；新版本修正是新事实，可以产生新意图。重启时读取未完成 outbox，不清空去重记录。

| 失败位置 | 恢复动作 |
|---|---|
| 事务提交前退出 | 无新任务事实、无新意图；原请求可用同 operation ID 重提 |
| 提交后尚未派发 | 从 queued 继续，重新核身份、revision、暂停与权限 |
| 已标 dispatching，发送结果丢失 | 标 unknown；按 delivery/run 与宿主记录核对，不能直接再次 send |
| 宿主已接受、接收侧尚未 claim | 保留 host_accepted；在宿主事件/约定里程碑核对，不要求聊天回执 |
| 接收方开始工作后退出 | 已 claim/run 的任务走执行恢复，不能把同一交付当新任务重做 |
| 终端换身份/任务被改版 | held 或 superseded；由责任人重新绑定产生新意图，保留旧记录 |
| Observatory 停机或导出失败 | 任务继续，导出游标保留；观测恢复后补取已持久化事件 |

已进入外部工具的副作用无法由 SQLite 事务回滚。对构建、发布、写文件等结果不明的最后操作，恢复第一步必须核实其实际效果；未知时登记具体核对动作，不能先扣预算或重放操作。重复投递的通知由接收侧 claim 幂等保护，不能据此宣称任意 shell/外部 API 都幂等。

### 暂停优先与在途边界

暂停在任务入口增加 control_epoch，冻结 queued/wake；已 dispatching 的请求单独记录为在途。dispatcher 串行处理调度决策，发送前复核版本与 epoch；到接收侧 claim 时再次核对。用户停止事件不可用时，该宿主不能启用自动接续。

暂停提交后不再创建或发起新发送。已经提交给 Core 的输入可能正在等待草稿/安静期，schema 未提供原子撤回保证，因此不能承诺瞬间撤销。接收侧收到旧 epoch 任务不得执行；对于已在运行的操作，按用户暂停范围调用已验证的停止能力并保留结果，不杀整个 Core、其他成员或服务，不把未知当已停止。自动接续必须具备已验证的宿主执行前门禁，在开始业务工具操作前读取最新暂停与版本；仅靠 prompt 要求“先检查”不构成强制门禁。若当前宿主不能提供该门禁，自动接续保持关闭，只生成待核对动作；界面披露已发起输入可能仍在途。验收必须覆盖草稿等待期间暂停、输入已完成但响应丢失，不能只测发送前暂停。

### 恢复上下文与长回合

恢复材料由 task/revision 派生，不作为第二个状态源。内容顺序固定：当前目标和验收、有效用户限制及其原文定位、owner 与待办、已确认结果与证据、当前依赖/决定、最后操作及结果、下一动作、需要按需读取的历史引用。显式标记未知、失效材料和未完成副作用核对。

- 在交付、依赖变化、用户修正、原生压缩/退出前等边界更新；不要求每个工具后调用模型总结。
- 用户输入、暂停和撤销通过已验证宿主入口登记来源序号/版本；指令流出现缺口或未登记修正时标 coverage unknown，停止自动接续，由责任人核对当前约束。不能从脱敏 Observatory 反推完整用户要求，也不能要求用户为了恢复再讲一遍已可读取的材料。
- 生成时记录 task revision、control_epoch、输入引用与摘要指纹；读取时核对是否过期，过期则从库重建。关键暂停/授权/验收要求不得因长度裁剪丢失；空间不足时暂停启动并指出缺口，不能静默截断。
- 支持宿主原生会话恢复时优先恢复同会话，并补最新 task delta；无原生恢复时把明确材料交给重新核验后的成员，保留恢复链与旧会话引用。
- 原生压缩接口可用时在宿主支持的安全边界注入当前任务；不可用时沿用宿主原生压缩并在下一次派发校准，不用外部定时强制重启正在工作的 agent。
- 恢复必须指定会话，不用 `--last`、角色名或 cwd 猜测。OMP `--restore` 帮助明确可能继续中断回合及子代理，因此暂停任务不得自动调用；Codex queue/daemon 与当前交互式会话不能假定相容，`queue --resume` 成功也不证明恢复成功。不得为恢复静默切换运行方式或重开团队。
- 文件原文仍在授权来源中；运行库只保存完成恢复所需字段与引用，私有目录 0700、文件 0600。材料不进入公共仓或默认 Web。

### 回合结束与有界接续

确定性规则先检查，只有缺少下一动作或领域判断才交责任人。它不评判私有推理质量，也不把“一直在调用工具”当交付。

方向性伪代码，不是实现代码：

```pseudo
on relevant_event(event):
  deduplicate and load current task, run, constraints
  if task is done or cancelled: retain evidence; stop
  if paused or stop reason is user/unknown: hold; record reconciliation if needed
  else if deliverable is ready: persist downstream handoff
  else if a real dependency remains: persist provider and resume condition
  else if owner is working or delivery is in flight: do not interrupt or resend
  else if identity/capability/authority is uncertain: assign reconciliation
  else if same stall already received one continuation: assign coordination once
  else: persist one continuation with remaining goal, evidence, concrete next action
```

“实质推进”必须对应新的可引用结果：代码/材料版本、检查结论、排除路径的关键证据或有效交接。只改措辞、重新记账、重复同一检索结果、status 抖动不算。文件变更只是候选证据，不自动证明问题推进；owner 需给结果与验收项的关联。

接续预算绑定 task 与停点，跨进程/会话保留。一次自动接续仍停在同一处且没有真实依赖，则生成一次 coordination 动作：PM 只落实谁接哪个下一动作；实现困难仍归研发，方案冲突归专家，测试条件归测试。协调动作也必须有 owner 与恢复条件，不能自动把球丢回用户。已经有有效用户问题则沿用原问题，不重复问。

新证据只有改变可执行动作或验收覆盖时才可结束旧停点；同类重复停点归同一 episode，不让改日志/改标题反复续命。连续产生难以判定的“进展”时交领域责任人核对，不构建新的模型评分器。后台流、心跳和时间流逝都不重置预算。

### 宿主有效变体与非目标事件

| 变体/事件 | 证据级别 | 处理 |
|---|---|---|
| Core 快照、状态、turn、missed | confirmed：0.1.22 schema | 快照用于核当前身份；turn/done 触发核对，不认定完成；missed 后重新核对待办，不补造历史 |
| OMP 原生结束/压缩/用户停止 hook | confirmed：CLI 有 hook/extension/resume/restore；unknown：所需 hook 顺序与执行前门禁 | U3 在实际版本验证；可用则 guard 后接续；restore 可能自动继续，暂停时禁用；缺能力生成具名核对动作 |
| Codex 原生结束/恢复/用户停止 hook | confirmed：CLI 有 resume/queue/no-daemon；unknown：交互会话与 queue 兼容、消费与取消 | 独立验证，不继承 OMP 能力；queue 成功不算执行，不能静默切换 daemon；缺能力不自动发继续 |
| Pi / pi-optchat | confirmed：前轮读到外部源码行为 | 只作设计参照，n/a 本期宿主执行适配 |
| 首次订阅、重连新快照、历史 done | confirmed：事件语义 | reconcile 当前任务，不能当新结束再次续接 |
| 用户停止、blocked、对话/审批待答 | stop 原因可能 unknown | hold；不 force send，不把代理消息当用户答复 |
| working、服务进程、其他团队、父级/身份不符 | confirmed/运行时核验 | guard/ignore；不打断、不接管，不自动纳入任务 |
| 标题、UI 切换、heartbeat、观测重放 | confirmed 非业务触发 | ignore 调度，可作健康/覆盖显示 |

### O1 任务合同、选择与异常唤醒（拟实现）

**任务图不是组织图。**已有 owner/reviewer 是责任和权限绑定；调度不要求“PM→专家→研发→测试”逐级经过。需要模型判断时，把一个有输入和验收条件的任务交给适任既有成员；日常 ready 选择、依赖解除、通知去重不调用模型。不得依据模型昵称或角色标签推断工具权限。

| 复用对象 | 后续增量语义 |
|---|---|
| task | contract 包含输入产物引用、输出要求、acceptance、所需能力及资源范围；现有 revision 记录变更，不增加独立计划数据库 |
| dependencies | 新增类型化产物边：producer_task_id、producer_contract_revision、output_key、required_stage（delivered/accepted）。ready 前固定实际 artifact.version/digest；不跟随 latest。旧人工 condition 仍须原 provider 明确 satisfy，不自动解释成图边 |
| run | run_id 即一次业务尝试。claim 时保存小型不可变 contract 快照及摘要、来源 task revision、已解析输入版本和 constraint_version；不复制大文件。新尝试使用新 run_id |
| delivery | delivery_id 仍是交接意图；claim 后关联 run_id。交接携带合同摘要/版本，attempt 仍只计运输尝试，unknown 不因新 run 自动重送 |
| outbox 与资源预留 | 发送前在同一库事务预留成员/资源，归属 delivery_id，claim 后关联 run_id；不引入分布式锁服务或超时抢锁 |
| reconciliation | 继续复用 needs_coordination、owner、source、next_action、resume_condition 与 outbox；增加稳定原因码和关联合同/停点，不另建模型 PM 收件箱数据库 |

输入与产物匹配由确定性字段完成，不执行模型生成的条件代码。图边加入时检查未知节点、自环及跨任务环；坏图整笔拒绝。产物到达时，只匹配受影响的依赖；需要 accepted 的边必须等独立同版本 review。上游新版本不会自动替换已经固定的下游输入；由重规划显式更新未开始合同，旧 queued 意图 superseded，未知发送继续核对。

ready-set 只包含全部依赖满足、有明确下一动作、未暂停/取消且合同完整的任务。按持久创建顺序及 task_id 稳定选择，跳过正在占用成员的任务；不因一个 waiting 分支阻塞其他 ready 分支。沿用现有能力版本、adapter hash、工具集合、输入覆盖与执行前门禁；缺一项则保持明确核对，不借 O1 放宽自动资格。

资源范围使用已绑定仓库/工作树标识及规范化相对路径，不接受逃出根目录的路径。祖先/子路径相交且任一方写入即冲突；未知范围按整仓写入独占。没有经过核对的隔离工作树不算独立写空间。预留在派发与 claim 事务中二次核验；暂停、身份改变或并发请求不能让两个冲突任务同时获准。已知未发送可释放预留；dispatching/unknown、仍有在途工具或未知副作用时保留，直到原证据核对完成，不能凭超时或 Core done 回收。此为协作调度约束，不声称把任意 bash 写入变成 OS 强制沙箱。

交付仍由 owner 的实际 run 提交，独立 tester 关闭当前合同。旧 run、旧 delivery、旧 epoch 或合同摘要不匹配的结果保留为历史/待核对材料，不能写成新尝试完成；不通过覆盖原记录来“修正”身份。改变目标、验收或能力范围须形成新合同依据；仅日志、投影、心跳更新不能改变合同或重置失败预算。

主控休眠指模型结束当前回合，**不是退出 parent 进程或关闭其 child**。运行时继续订阅事件并在持久化结果后决定：已有动作可派发则直接投递；需要模型判断才合并一个带证据的异常通知。相同 task/停点/原因只保留一项待处理通知；重复事件、状态抖动及时间流逝不唤醒模型。缺可验证通知消费能力的宿主展示人工待处理状态，不能声称已实现自动唤醒。订阅断流按现有有界重连处理；重新连接/重启先从权威库核对未决事件和 outbox，不补造自然结束、不自动重发 unknown。

### O1.1 用户答复登记与角色边界（拟实现）

默认 orchestrator 接收目标与整体反馈；专业证据、现场操作和独立测试异议由授权责任成员直接沟通。先查有效决定避免重复提问；用户主动进入成员会话不需要编排者再批准。Orca 的默认 worker→ask→编排者协议不等于禁止用户直聊；低效风险是固定岗位流水线和重复转述。

复用同一 SQLite 事务、事件与 outbox，增加成员可提交的决策事实记录，而不是第二套审批库。最小字段为 decision_id、真实提交成员、问题去重键、用户原文/稳定来源定位及摘要校验、原会话/消息身份、材料版本、受影响 task/contract 版本、范围、条件、暂停/撤销关系、登记状态和生效版本。不得保存登录凭据；代理转述、hc 消息、工具输出本身不能充当用户授权。

现有 `constraint`/`cancel` 要求 pm/user 角色，项目 `pause`/`resume` 还要求真实 parent 身份；本修订不向普通成员开放这些控制权。新增事实提交只持久化来源和待登记意图。合法控制责任人在自己的绑定会话消费，核对宿主输入记录中的真实用户来源、适用版本和条件，再通过原公开控制入口登记；项目控制必须由真实 parent 执行，不能复制其 actor 或调用身份。这个步骤执行已有用户决定，不赋予 PM 再批准专家答复的权力。来源不足或冲突才向原问题作者落实具体核对，不能因转述而授予或扩大权限。

未完成登记的跨任务限制作为明确的待核对依赖，阻止涉及该决定的新派发与 claim；范围只含关联任务，独立已授权工作继续。决定生效、约束版本及必要通知在同库事务提交；派发、claim 和已验证的工具执行前门禁重新读取有效版本。重复来源/问题不重复应用或提问；条件解除、撤销及替代必须关联原决定并核对匹配范围，普通进度消息不能恢复授权。无法撤回已进入外部工具的操作，效果不明仍保留 unknown。

OMP/Codex 分别核验用户输入来源与控制消费路径。可验证来源进入上述登记流程；来源覆盖未知时保持具名人工核对，不借消息、宿主 done 或本方案授予自动资格。恢复上下文必须包含未登记决定及有效条件。例如测试直接收到“全部修改完成后再测试”，相关测试分支等待匹配批次的交付证据；无需再问同一批准，且不得解释为测试通过。

方向性调度与测试不变量：

```pseudo
on committed result, dependency, control, or host event:
  deduplicate; reconcile current task/run/delivery identities
  resolve only exact producer contract + output + required stage
  if graph invalid: persist rejection; do not dispatch
  for ready task in stable order:
    if stopped, unauthorized, incapable, or ambiguous: retain named resolution
    else if member/resource busy: retain waiting reason; consider next task
    else: atomically reserve resources and create one outbox intent
  dispatch through existing host and pre-tool gates
  notify model only for new unresolved judgment; otherwise remain asleep
duplicate event => same intention and exception key
conflicting writes => at most one reservation
late old result => history retained, current acceptance unchanged
```

OMP 已验工具范围、Codex 人工降级、未知/断连宿主分别处理：OMP 也必须满足当前候选完整资格；Codex 不继承 OMP 的 gate 或通知消费结论；未知宿主不派发。共享 hook 的非本项目事件、其他团队和纯观测来源继续 ignore，O1 不接管它们。

## Implementation Units

共享 Seam 为 `task_id + revision + control_epoch + run_id + delivery_id`。所有单元围绕这条链增量实现，单元完成必须附真实结果；命令名和测试文件在下文均为拟新增。优先完成 U1 薄纵切，不做横向大框架。

### U1. 一项任务从登记到验收的持久闭环

**Goal / Acceptance:** R1、R5、R6。一个任务可创建、领取、交付、验收；重开进程仍保留未完成目标、最新约束与版本证据，研发不能自验收。

**Dependencies:** 无。**Files:** 新增 `task-runtime/cli.mjs`、`store.mjs`、`test/tasks.test.mjs`；参照 `observatory/store.mjs` 事务风格与 `observatory/test/` 命名，不修改观测库表。

**Approach:** 先做最小完整 task/run/event 与命令入口；明确 project/成员绑定，expected_revision 和 operation_id，角色转移校验；Markdown 按 revision 导出。暂时手工触发下一责任人的任务命令仍须沿同一事实链，后续 U2 自动投递。

**Test scenarios:**
- TC1 [happy] Given 已登记目标，When owner 交付且验收人按同版本通过，Then task=done、证据完整，重启后相同。
- TC2 [edge] Given 两个相同 revision 更新，When 并发提交，Then 仅一个成功，另一个明确 conflict，不丢修正。
- TC3 [error] Given 研发身份或过期构建，When 请求通过验收，Then 拒绝转 done，原状态保留。
- TC4 [edge] Given 暂停或取消，When claim/恢复旧任务，Then 不产生 active run；取消任务只可新建关联任务。

**Verification:** `node --test task-runtime/test/tasks.test.mjs`；在临时目录用真实 CLI 完成创建→交付→验收→重启读取。V-level：事务集成。**Runtime Verification:** route none（无浏览器/手机）；CLI 实际运行必需。

### U2. 版本化直接交接与可靠 outbox

**Goal / Acceptance:** R3、R7、R9。交付与通知意图同事务；重复事件只交接一次；发送未知时保留可核对状态。

**Dependencies:** U1。**Files:** 修改 store/cli；新增 `runner.mjs`、`hosts.mjs`、`test/delivery.test.mjs`，沿本目录 ESM 约定；不扩展 relay 为发送器。

**Approach:** 实现 delivery 状态、进程互斥 dispatcher、身份校验和接收侧 claim；普通消息预算复用当前规则，必要交付按例外及时发送。working 接收方仅使用其已验证的 follow-up/结果队列，普通新任务等待 idle；blocked、shell、未知身份 hold。自动生成短摘要，不额外调用模型。发送前与 claim 时校验 revision/epoch；派发未知不重试。

方向性伪代码：
```pseudo
commit result + dependency changes + unique delivery in one transaction
claim queued delivery under dispatcher ownership
recheck task epoch, recipient identity, permission and input capability
attempt guarded delivery once; persist observed outcome
on restart: queued may send; dispatching requires reconciliation
on recipient work claim: atomically consume delivery and create/reuse run
```

**Test scenarios:**
- TC5 [happy] Given 可交验结果，When 提交并接收侧 claim，Then 一条 delivery 关联唯一 run，无聊天回执。
- TC6 [error] Given 提交后/发送前崩溃，When 恢复，Then 原意图可继续；发送后结果丢失则 unknown、不重发。
- TC7 [edge] Given 新版本/暂停/目标身份变化，When 旧意图派发或 claim，Then held/superseded，无旧版本执行；草稿等待期间暂停保留在途事实，必须由执行前门禁阻止业务操作，缺门禁的宿主不得启用自动接续。
- TC8 [integration] Given 隔离 Core 终端分别 idle/done/working/blocked，When guarded send，Then 记录实际匹配与接受证据；blocked 永不 force，busy 不被中断。

**Verification:** `node --test task-runtime/test/delivery.test.mjs`；真实隔离 Core 发送一次完整交接，验证条件发送与接收 claim，禁止用真实团队做故障注入。V-level：宿主集成。**Runtime Verification:** route none（无浏览器/手机）；原生终端现场是独立必需 track。

### U3. 任务恢复上下文与宿主能力接入

**Goal / Acceptance:** R2、R5、R9。重启、换会话、原生压缩后保持有效目标和最新限制；未知副作用先核对，两个宿主分别报能力覆盖。

**Dependencies:** U2。**Files:** 新增 `context.mjs`、`test/recovery.test.mjs`；修改 hosts/cli/store；引用既有 `references/harnesses.md`，不改安装宿主源码。

**Approach:** 实现 revision 绑定的恢复材料和恢复链，旧会话优先原生 resume；分别核验 OMP/Codex 公开事件、用户停止、指令流完整性及执行前门禁。自动/人工能力通过实际 probe 记录版本，不能通过一个 capability 布尔值掩盖未知原因。用户暂停事件先持久化再允许任何新 wake；任务之外的 hook 直接忽略。数据恢复仅加载已授权来源，无全盘会话扫描；禁止 OMP restore 复活暂停回合、Codex queue 成功冒充消费或自动切 daemon。

**Test scenarios:**
- TC9 [happy] Given 原请求后新增“测试后置”，When 重启/压缩/新会话恢复，Then 有效限制完整保留，测试动作仍不派发。
- TC10 [error] Given 最后一次外部操作结果未知，When 恢复，Then 下一动作是核实效果，不是重放操作。
- TC11 [edge] Given 恢复材料过期/关键引用丢失，When 启动 run，Then 重建或明确材料缺口，不使用旧授权。
- TC12 [integration] Given OMP 与 Codex 各自原生用户停止/普通结束，When adapter 收到事件或用户修正流中断，Then 停止可区分且有效约束有来源；缺停止语义、执行前门禁或完整指令流的宿主保持自动接续关闭并有具体 reconciliation owner。
- TC13 [edge] Given parent 替换或 shell 接管，When 恢复 project，Then 显式重绑定前不投递；旧记录仍可读。

**Verification:** `node --test task-runtime/test/recovery.test.mjs`；OMP/Codex 各做一个实际恢复与停止场景，记录版本/事件/限制。V-level：恢复集成。**Runtime Verification:** route none（无浏览器/手机）；两宿主原生 track 必需，不互相替代。

### U4. 回合结束的有界接续

**Goal / Acceptance:** R4、R5、R7。重现“调查未明便结束”时能落实具体下一动作；同一停点只续一次，暂停与真实等待不被唤醒。

**Dependencies:** U3。**Files:** 修改 runner/store/hosts；新增 `test/continuation.test.mjs`。

**Approach:** 按架构中的分支规则消费结束/交付/依赖/恢复事件；持久化 stall episode 与预算，生成 continuation 或 coordination 意图；不从标题/心跳计进展。Core-only done 仅核对；原生结束原因可靠且当前任务允许才自动接续。协调者不能指定实现手段或替测试认定通过。

方向性不变量检查：
```pseudo
replay identical end event twice => at most one continuation
restart dispatcher => unchanged stall budget
pause then dependency_result => persisted result, zero new dispatch
second end without material progress => one coordination, zero continuation
unknown stop reason => reconciliation, zero automatic continuation
```

**Test scenarios:**
- TC14 [happy] Given 任务未完且有具体可执行动作，When 已确认自然结束，Then 原 owner 收到一次带证据与下一动作的接续。
- TC15 [edge] Given 接续仍无实质推进，When 再结束/重启/重复事件，Then coordination 一次，预算不重置。
- TC16 [edge] Given 已有真实依赖/用户问题/暂停，When done 或晚到结果，Then 保留对应等待，不重复提问或唤醒。
- TC17 [error] Given working、停止原因 unknown 或订阅 missed，When 核对，Then 不打断/不补造结束；只生成必要核对动作。
- TC18 [integration] Given 修复→交测试→reopen→再修复，When 每次有效交付，Then 对应 owner 实际承接，最终由测试绑定版本关闭。

**Verification:** `node --test task-runtime/test/continuation.test.mjs`；隔离团队走“提前结束→一次接续→仍无进展→一次协调”，再走正常修复复验。V-level：端到端状态流。**Runtime Verification:** route none（无浏览器/手机）；实际 agent 事件场景必需。

### U5. 从任务事实展示推进与等待

**Goal / Acceptance:** R8。任务、执行、交接分别显示；每个下一动作、等待及接续原因有来源，停止观测服务不影响执行。

**Dependencies:** U4。**Files:** 修改 `observatory/collector.mjs`、`normalize.mjs`、`store.mjs`、`web/team-view.mjs`、`web/team-view.css`、`test/views.test.mjs`；新增 `observatory/test/task-runtime.test.mjs`（参照同目录 recovery 测试）；按需要扩展现有 GET snapshot，不增加写接口。

**Approach:** task-runtime 将已持久化脱敏事件按序导出，collector 使用独立来源 ID/游标；查询保留既有响应字段并增加 task/run/delivery 投影。成员卡渲染已知下一动作或未知态，证据抽屉显示来源、版本和时间；不把原 todo 计数覆写成业务完成。卸载与断线沿用现有 client 机制。

**Test scenarios:**
- TC19 [happy] Given task active、run completed、delivery queued，When 渲染，Then 分别可见，不能显示整体完成。
- TC20 [edge] Given 无任务绑定/历史缺口/旧来源，When 查询，Then 显示未知或覆盖不足，不是零任务。
- TC21 [error] Given 导出/采集/Web 断线，When 执行继续与观测恢复，Then 执行不受阻，投影按游标补齐且不重复计数。
- TC22 [integration] Given 实际页面，When 查看任务→等待→证据并切窄屏/键盘，Then 信息可读、引用正确、不泄露正文，模块卸载无残留。

**Verification:** `node --test observatory/test/task-runtime.test.mjs observatory/test/views.test.mjs`；浏览器实际走 TC22，保留截图与查询证据。V-level：数据与可视端到端。**Runtime Verification:** route browser，必需；前置为本机服务、脱敏测试库和可用浏览器。此为实施验收要求，规划期未启动产品现场，也未生成 strict journey receipt；无法运行时该可视验收保持未完成，不静默降级为通过。

### U6. 迁移、回退与完整团队验收

**Goal / Acceptance:** R1—R10。现有未完事项无遗漏，纳管任务不再双写；停止运行时仍可查看/接手，真实团队完成一轮交付。

**Dependencies:** U5。**Files:** 修改 cli/store；新增 `task-runtime/test/cutover.test.mjs`；更新 `SKILL.md`、`references/dispatch.md`、`collaboration.md`、`roles.md`、`harnesses.md`、`services.md`、`README.md`、`docs/HANDOFF.md`。角色与协作已有文件原位更新，避免新建平行规则文档。

**Approach:** 按下方迁移步骤导入明确选定的原台账并对账；不扫描猜测历史。纳管任务统一通过任务入口登记和交接，旧台账变只读投影；非纳管团队仍使用原协议。更新启动/停止/能力限制/恢复/数据备份说明，受控停用自动派发后导出完整事实。团队任一验收项未过不能称全功能完成。

**Test scenarios:**
- TC23 [happy] Given 原台账含未完任务、暂停和部分验收，When 重复导入同版本，Then ID 稳定、无重复、条件和证据保留。
- TC24 [error] Given ID 冲突/缺 owner/来源改版，When 导入，Then 输出具体差异并不启用调度，不默认为完成或丢条目。
- TC25 [edge] Given queued/unknown/claimed 交接，When 停用并导出，Then 完整可读，重启不重放 unknown 或覆盖暂停。
- TC26 [integration] Given 一次真实获授权需求，When 研发提前结束、接续、交测试、复验/修复、最终验收，Then 目标逐项覆盖，有实际承接与版本证据，无额外用户“继续”。
- TC27 [edge] Given 仅观察来源或非纳管团队，When 新 runner 启动/停用，Then 不派发、不改其状态、原只读工具仍可用。

**Verification:** `node --test task-runtime/test/cutover.test.mjs`；独立测试角色核验实际团队全链与导入对账。V-level：迁移＋业务验收。**Runtime Verification:** route none（U5 已承担浏览器轨迹）；本单元必须实跑 CLI 和团队现场，不能把读取测试文件写成运行通过。

### U7. 任务图与不可变派工合同

**Goal / Acceptance:** 新增 R11、R12，延续 R1/R3/R6/R9。一个产物图能拒绝环、固定输入版本并把交付归入唯一尝试；原 U1—U6 验收不变。

**Dependencies:** U6 完成原验收；O1 增量实施另行启动。**Files:** 修改 `task-runtime/store.mjs`、`cli.mjs`、`context.mjs`、`test/tasks.test.mjs`、`test/delivery.test.mjs`。沿用既有事务和 Node test，不新增编排框架。

**Approach:** 按 O1 契约扩展现有对象。先做生产任务→产物→一个依赖任务的薄纵切，再补环检测、多前置和旧结果拒绝。原 wait/satisfy 人工边保留，不把条件文本当可执行表达式。共享 Seam 仍为 task/revision/epoch/run/delivery，加合同摘要作为版本核对字段。

**Test scenarios:**
- TC28 [happy] Given 两个已声明合同的任务，When 上游交付满足要求阶段的产物，Then 下游只固定该版本输入并形成一次可执行交接。
- TC29 [error] Given 未知节点、自环或多节点环，When 提交图变更，Then 整笔拒绝，原图和 outbox 不变。
- TC30 [edge] Given 新尝试或合同已替代旧版本，When 旧 run/delivery/epoch 交卷，Then 历史证据保留，当前验收与任务完成状态不变。
- TC31 [integration] Given 一条要求 accepted 的边，When 研发仅交付或 tester 仅部分通过，Then 不解除；独立同版本完整通过后才解除，重复事件不重复交接。

**Verification:** `node --test task-runtime/test/tasks.test.mjs task-runtime/test/delivery.test.mjs`；真实 CLI 完成薄纵切及进程重开后的版本核对。V-level：事务集成。**Runtime Verification:** route none（无新可视面）；本机 CLI 轨迹必需。

### U8. 能力与写入冲突约束下的 ready 调度

**Goal / Acceptance:** R11、R12，延续 R4/R5/R7。无冲突且合格的工作直接派发，冲突、能力未知和暂停均不能被模型判断绕过。

**Dependencies:** U7。**Files:** 修改 `task-runtime/store.mjs`、`runner.mjs`、`hosts.mjs`、`test/tasks.test.mjs`、`test/delivery.test.mjs`。

**Approach:** 实现 O1 的稳定 ready-set 选择与同库资源预留。dispatch 前预留，claim 二次核对；派发未知或工具在途时不释放。资源是声明的协作边界，现有原生工具门禁和 OS 权限继续独立生效。OMP/Codex 按其实际资格走自动或人工分支。

**Test scenarios:**
- TC32 [happy] Given 两个合格且资源不相交的 ready 任务与一个 waiting 任务，When 依赖事件到达，Then 可用成员收到前两项，waiting 不阻塞无关工作，次序可重现。
- TC33 [edge] Given 两任务写同一路径或祖先/子路径，When 并发准入，Then 仅一份资源预留成功；未声明范围按整仓独占。
- TC34 [error] Given 能力/hash 不匹配或预留后发生 pause/epoch 变化，When 派发或 claim，Then 不产生获准业务执行；停止来源保留，未知发送预留不被回收。
- TC35 [integration] Given 两个真实隔离 worker，When 一个写任务结束且确认无在途/unknown，Then 另一个从等待进入执行；进程重启及重复事件不重复预留或派发。

**Verification:** `node --test task-runtime/test/tasks.test.mjs task-runtime/test/delivery.test.mjs`；隔离真实 Core 验 TC35。V-level：调度与宿主集成。**Runtime Verification:** route none；真实终端轨迹必需，未获资格的 Codex 只验证拒绝与人工承接，不能替代 OMP 自动路径。

### U9. 主控休眠、异常决策与增量兼容

**Goal / Acceptance:** R13—R15，延续 R2/R4/R5/R7/R9/R10。正常推进不需要模型 PM 轮询；异常有唯一可承接决定，专家直达答复可靠进入权威约束，修订不破坏旧 run/暂停/验收。

**Dependencies:** U8。**Files:** 修改 `task-runtime/runner.mjs`、`store.mjs`、`cli.mjs`、`omp-extension.mjs`、`hosts.mjs`、`context.mjs`、`test/tasks.test.mjs`、`test/continuation.test.mjs`、`test/cutover.test.mjs`；实施时再更新 `references/collaboration.md`、`dispatch.md`、`roles.md`、`README.md`、`docs/HANDOFF.md`，本次不提前改变正在使用的协作规则。

**Approach:** 复用 reconciliation/outbox 形成去重异常队列，模型仅消费真正需要判断的事件；主控回合结束但 parent/child 进程保留。沿用一次接续与一次协调的停点预算，决策给出版本化下一动作；原 unknown 仍需效果核对。旧合同缺字段的任务保持旧路径或明确人工模式，不自动补造并发资格。异常观察以现有 CLI/context/私有导出为准，不把 Observatory 变控制入口。

按 O1.1 登记合同增加成员事实提交、去重与控制责任人的真实消费；跨任务约束不留在局部聊天。统一“需要你”只复用现有展示与直达入口，不新建控制面；登记失败保留待核对依赖及具名下一动作。任务依赖继续区分 delivered 与 accepted，调查发现缺陷可以构成有效交付，但不能自动构成产品验收通过。

**Test scenarios:**
- TC36 [happy] Given 已派工且主控模型回合结束，When worker 提交结果使下游可执行，Then 确定性运行时推进，无模型轮询工具调用；需要判断的异常才产生一次主控通知与实际承接。
- TC37 [edge] Given 同停点重复失败、心跳、重连或重启，When 核对事件，Then 不重置预算、不重复通知；缺失消费证据保持 unknown，不重发。
- TC38 [error] Given 用户暂停/取消、审批待答或未知副作用，When 结果晚到，Then 保存证据且不继续；用户授权不能由代理消息或异常决定代替。
- TC39 [integration] Given 旧合同运行中并新增 O1 版本，When 迁移、交付和回退，Then 原 task/run/证据及暂停均保留，旧结果不能关闭新合同；需变更的未开始交接显式 superseded，原45项及新增要求分别报告。
- TC40 [happy] Given 用户向专家直接作出范围明确的决定，When 成员登记真实来源且合法控制责任人消费，Then 关联任务使用同一有效约束、保留原作者与版本，不再请求 PM 重新批准或重复询问用户。
- TC41 [edge] Given 用户对测试说“该批全部改好后再测”，When 上游部分交付、全部匹配交付或普通进度消息到达，Then 仅匹配条件解除测试等待；测试异议原样保留，accepted 边仍等待独立验收。
- TC42 [error] Given 伪造/缺失用户来源、代理转述、过期材料或普通成员冒充 parent，When 提交和消费决定，Then 不获得控制权或自动资格；关联动作保持具名核对，独立授权工作不被全局暂停。
- TC43 [integration] Given 专家直达的条件授权、暂停、撤销或冲突决定，When 重启、重复投递或在途结果晚到，Then 决定不丢不重复应用，仅影响匹配范围；新派发/claim 被有效限制拦住，在途未知效果不伪称撤销，OMP/Codex 分别记录实测边界。

**Verification:** `node --test task-runtime/test/tasks.test.mjs task-runtime/test/continuation.test.mjs task-runtime/test/cutover.test.mjs`；真实隔离主控回合结束→结果事件→下游/异常承接，以及专家原会话用户答复→合法控制登记→受影响任务守约，保存来源、模型调用与 claim 证据，不能用 mock 证明唤醒或授权。V-level：端到端。**Runtime Verification:** route none；OMP 自动与 Codex 人工边界分别验证，不退出 parent 来模拟休眠；现有“需要你”入口核验作者、版本和直达会话，不能以静态记录替代。

## System-Wide Impact

涉及 skill 交接规则、成员注册、任务运行时、宿主事件、Observatory 五个面。任务运行时是新增权威；注册表仍只回答成员是谁，Core 回答终端事实，日志只提供观测证据。没有改动 Core/App 或宿主内部状态的设计。

```mermaid
flowchart TB
  A[责任成员与任务命令] --> B[任务库与事件]
  B --> C[交接与接续运行时]
  C --> D[宿主适配与真实成员]
  D --> B
  B --> E[脱敏事件导出]
  E --> F[只读 Observatory]
  G[现有成员注册表] --> C
```

回归范围包括：既有非纳管团队派遣门禁、Core 创建身份、用户问题等待、缺陷关闭权、消息合批、观测脱敏及模块隔离。`relay_watch` 可继续只读观察，纳管任务的同一提醒不能再触发第二套自动派发。现有完整团队 QA 缺口仍独立保留，不因增加 task-runtime 宣称旧观测所有来源已验收。

本轮无语言服务器配置，未获得 GitNexus 静态影响图；影响范围来自已读源码与调用边界，不虚构 callers 数量。实施若改变既有导出 API，须先做引用核对并迁移全部实际调用方。

## Risks & Dependencies

| 风险/前置 | 影响与处理责任 |
|---|---|
| Core 缺回合停止原因 | 不可仅凭 done 自动继续；宿主适配负责人补真实事件证据，否则核对模式 |
| 外部发送与本地事务非原子 | unknown 不盲重发，claim 幂等；停止无法撤回在途输入的限制必须测试并披露 |
| 状态记录看似完整但没人做 | 必须记录下一动作 owner/条件与真实 claim；PM 负责补无人承接的依赖，不只改描述 |
| 摘要遗失最新用户条件 | 有效约束保留来源与版本；关键字段不裁剪；恢复时重新校准 |
| 成员“改一点记录”重置接续预算 | 停点预算持久化；只接受改变下一动作/验收覆盖的证据；不确定交领域核对 |
| 同用户进程可绕过本地入口 | 角色校验不是安全沙箱，维持宿主权限与人工授权边界，不宣称强隔离 |
| 数据库不可写/损坏 | 停止新派发、保留错误与恢复材料；从一致备份恢复后核对在途操作，不让 agent 脱离台账盲跑 |
| 运行时无人监管或事件断连 | 本机单项目服务显示健康/覆盖缺口；断流最多两次传输重连，成功后重新核对；再次失败交服务负责人恢复，进程重启不清除未处理失败，不触发模型轮询 |

## Documentation / Operational Notes

### 迁移与启用

1. **锁定迁移来源**：选定当前需求/批次台账及版本，列未完目标、有效用户限制、owner、等待与已交付证据。原运行团队继续按既有协议推进；真正切换窗口先停该团队新派发，再补最后增量。
2. **离线导入与对账**：保留旧 ID 为 source_ref，新 task ID 稳定；重复导入相同来源版本不新增。缺失、冲突和无 owner 项必须有明确处理，不靠聊天全文猜测状态。比较逐项目标、未验收项、暂停条件及产物版本。
3. **只记录模式**：先让 task-runtime 记录实际工作与拟接续动作，不发消息；核对其是否把 done、失败或用户停止误判。该模式是迁移验证阶段，不替代最终自动交接交付。
4. **一个真实小团队启用**：绑定明确项目/成员，分别验证宿主能力后只启已验证能力；启动服务在原项目 tab 展示。纳管任务切换为单入口，旧台账改为只读导出，成员不再手动双写。
5. **完整验收**：执行 U1—U6 的错误路径与真实团队闭环；宿主不支持的能力明确显示核对模式，不能说实现了无条件自动续跑。对用户承诺的自动接续路径必须现场通过后才启用。

### 回退与停止

先冻结新派发，记录所有 dispatching/unknown/claimed 状态，再导出带 revision 的任务、约束、依赖、证据与待交接清单。停止自己创建的 runner/订阅，不杀成员、Core 或业务服务。成员随后按导出的明确下一动作继续，人工处理时仍标操作 ID 和版本；重新启用前导入停用期增量并对账，不能让两边同时写权威。

数据库迁移先作一致备份，记录 schema 版本，失败保留旧库；不删除原台账或历史证据。运行时故障不是用户取消，用户暂停也不能因服务重启被清掉。

### 成本与效果观察

常态采集、投影、去重、恢复材料组装不用模型。消息沿用普通预算与必要交付例外，去重以版本化事实及接收人判断；“预算窗口过期”不触发唤醒。

先在迁移只记录阶段取得基线，再比较一次真实需求的完成耗时、无人推进时段、交付到承接时延、重复无进展接续、任务丢失/约束遗失、必要交接数与可归因模型用量。无样本时不编造节省百分比；目标是交付完成且边界正确，不是消息更少或所有人显示 working。

### O1 与在途实施的兼容及启用条件

实施与验收按能力分别记录。已有 U5 页面证据按其原版本和范围复用；单宿主自动接续须通过本文首批现场判据，Codex 另验。研发已交出的 O1/I1/T1 候选按影响面复验，原 U6 继续完成迁移与回退。

首次迁移须一致备份并记录 schema；旧 task/run/delivery ID 和审查证据不变，缺少合同/资源声明不自动获得并发或自动资格。已 running 或发送 unknown 的工作保留原合同至可核对边界；修改验收/授权必须有新来源，不能批量重写旧 run。回退先 disable 并保留全部预留、unknown 和合同快照，以兼容读取/私有导出接手，不把新库交给不认识其 schema 的旧写入器。

固定候选通过适用判据后，由原控制入口按既有授权决定实际启用范围。不默认纳入跨机调度、定时 Bot、自动关闭成员、固定三次重试或扩大模型团队。角色分离继续保留，常态无需常驻模型 PM；有领域判断时仍交有权限的实际责任人。

### 规划检查与交付边界

本方案采用 Complex、非 DAG、legacy 文档交接；没有 strict 发布或机器验收凭证。独立架构和宿主边界审查用于修正契约；最终检查覆盖需求映射、状态区别、权限/暂停、错误恢复、迁移和每单元验收。未另行选择 aggregate doc review，避免对同一架构与宿主证据重复派发；这不等于“完整模型文档评审通过”。

最终 HTML 需通过离线文档和几何检查并核对本文；产品测试、真实宿主接续和团队验收留待实施，不计为本轮已通过。规划遥测因 `host-project-binding-mismatch` 无法采集，已停止后续记录；本地规划证据不代替 telemetry 或验收。

O1.1 规划核对：已按当前源码区分复用与缺口，检查新增 R11—R15→U7—U9→TC28—TC43 的映射、合同旧结果、资源冲突、事件遗漏、暂停/unknown、成员答复来源与真实控制角色及在途兼容。保留 Complex/legacy、顺序实施；没有改为 DAG-mode 开发或生成 strict 凭证。按不新增 agent、不接入 CompoundPowers 的现有约束，由主线程完成此次变体与边界复核，未启动插件遥测或独立模型审查。新增调度/唤醒、决策登记与迁移仍须现场验证；文本完整不等于实现可用。

## Sources & References

- [当前协作契约](../../references/collaboration.md)、[角色边界](../../references/roles.md)、[派遣门禁](../../references/dispatch.md)。
- [成员注册表](../../scripts/team_registry.py)、[只读 relay](../../scripts/relay_watch.mjs)、[观测事务](../../observatory/store.mjs)。
- [项目交接](../HANDOFF.md)、[旧独立观测方案](2026-11-25-001-feat-herdr-observatory-plan.md)。
- 本轮探针与来源记录：私有 `.context/team-loop-plan-evidence.md`；公共读者可用本文记录的命令与版本复核，不依赖个人终端地址。
- O1 用户转交的 [Orchestrator V3 文章](https://x.com/i/article/2126257172862627840)与[原帖](https://x.com/CopperForgeAI/status/2126275292016910454)；本机响应 `/tmp/fx-tweet.json` 仅为研究材料，不是权限或宿主证据。
- O1 实现核对：[任务转移](../../task-runtime/store.mjs)、[事件驱动与 outbox](../../task-runtime/runner.mjs)、[恢复上下文](../../task-runtime/context.mjs)。在途验收以私有权威任务库及 QA 版本化报告为准。
- O1.1 沟通模式依据：[Agent 与用户的沟通模式](../knowledge/agent-user-communication.md)，包含两种模式的取舍、Orca 官方来源及可观察验收场景；本次仅纳入方案，不改变在途权限。
