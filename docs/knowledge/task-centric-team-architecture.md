---
name: task-centric-team-architecture
description: Herdr Agent Team 任务中心化架构：责任与执行分离、Worker 按需复用、同任务多条件等待、上下文隔离及独立验收边界
category: architecture
layer: runtime
platforms: [all]
modules: [docs/product-overview.html, docs/team-lifecycle.html, docs/plans/2026-11-30-002-feat-task-centric-team-plan.html, task-runtime/store.mjs, task-runtime/context.mjs, task-runtime/task-read.mjs, task-runtime/hosts.mjs]
symbols: [task_id, run_id, delivery_id, revision, control_epoch]
tags: [herdr, AgentTeam, 任务中心化, Worker, 多条件等待, 上下文隔离, 独立验收]
related: [agent-team-collaboration, agent-user-communication, agentteam-product-model, agentteam-cross-host-communication]
updated: 2026-12-27
---

# 从固定角色 Agent 到以任务为中心的 Team 编排

本文维护任务中心化的职责、等待与执行隔离参考。原始讨论来自 TC16「研发同时等待用户和测试结果」；产品职责现按 [PRODUCT-ATLAS-1.2](../product-overview.html#roles)及[协作协议](../../references/collaboration.md#技术信息路由)解释。实施合同见 [T1 增量计划](../plans/2026-11-30-002-feat-task-centric-team-plan.md)。[旧 HTML 线框](../plans/2026-11-30-002-feat-task-centric-team-plan.html)仍保留早期技术 leader 管理测试的设计，不作为新分工依据。八份 HTML 的入口与状态边界见 [Agent Team 协作参考](agent-team-collaboration.md)。本文更新不表示产品重新验收。

## 1. 先辨别问题，而不是接受手段

目标是让技术责任、任务、执行身份和上下文分开。早期方案将技术 leader 作为技术入口并安排研发与测试；后续产品全貌明确：PM 协调资源与承接，技术 Owner 决定完整技术方案，QA 自主组织测试并负责项目 E2E。不能将旧管理关系继续作为目标拓扑。

多个问题可能复用同一研发 Worker；风险在于会话中无关材料和等待相互影响。任务应独立记录合同、上下文、等待与证据；相容任务安全串行复用，需要并行或无法隔离时才分配独立会话。不能仅凭共用 Worker 推断所有任务事实都绑定会话。

## 2. 两种拓扑的区别

早期角色管理模式（仅保留历史对照，非现行职责）：

```mermaid
flowchart TD
 U[用户] --> PM[PM Agent]
 PM --> TL[技术 leader · 方案生成/分析/派活]
 TL --> RD[研发 worker · 可承接多个问题]
 TL --> QA[测试 · 由技术 leader 管理]
 RD --> A[需求 A]
 RD --> B[缺陷 B]
 RD --> C[技术问题 C]
 QA -->|测试反馈| RD
 U -->|用户决定| RD
```

目标任务中心（按后续产品分工维护；图是机制说明，不是现场验收）：

```mermaid
flowchart TD
 U[用户] --> PM[PM · 资源/依赖/承接]
 U --> PO[产品 Owner · 行为/范围]
 PO --> TL[技术 Owner · 完整方案/接口/集成]
 TL -->|版本合同| RT[持久任务图 / Task Runtime]
 PM -->|已授权执行资源| RT
 U --> QA[QA · 自主测试/独立项目验收]
 RT --> W1[Worker A · 可串行复用]
 RT --> W2[Worker B · 按需独立]
 W1 --> DB[(任务/尝试/版本证据)]
 W2 --> DB
 QA -->|同版本验收与异议| DB
 DB --> RT
```

技术 Owner 保持完整方案与集成责任；PM 落实执行资源，QA 自主安排测试并独立验收。Task Runtime 按明确合同、依赖、资源和授权调度，不代定产品、技术方案或测试通过。完整职责见 [Agent Team 协作参考](agent-team-collaboration.md#五类职责与两种协调)。

| 维度 | 早期固定角色模式 | 目标任务中心 |
|---|---|---|
| 责任 | 技术 leader 曾合并方案、派活与测试安排 | 产品/技术决策、PM 协调、研发执行和 QA 验收分开，事项关联责任 Owner |
| 执行 | 多个问题可能交给同一个研发 worker | 任务分开记账；相容任务可串行复用worker，需并行或隔离时才独立会话 |
| 上下文 | 共用研发会话时可能混入多个问题的材料 | 只载入任务合同、必要材料、有效约束与依赖 |
| 并行 | 共用 worker 的事项可能竞争会话；仍受依赖与资源限制 | 受真实任务依赖、可用资源与既有授权约束 |
| 等待 | 无关事项共用会话时可能互相影响，不能据此认定所有场景均阻塞 | 独立分支可继续；同任务全部等待条件仍须满足 |

## 3. TC16 是两个问题，不可用组织拓扑替代状态修复

- 不同任务：功能 A 等用户，修复 B 等 QA。它们不应因一个研发会话而互相阻塞；任务中心化解决这一问题。
- 同一任务：支付模块同时需要退款规则确认和 QA 兼容性结果。即使有十个 Worker，仍须独立持久化两个条件，并在两者都满足后才继续。

```mermaid
flowchart LR
 Q[用户问题] --> J{全部等待条件满足?}
 D[匹配版本的 QA 结果] --> J
 J -->|是| R[重新检查权限与执行条件]
 J -->|否| H[继续等待]
```

历史事实依据：[B42 独立问题轨道](../../.context/continuity-qa/TC16-B42-QUESTION-GATE.md)记录 claim→wait 后 native ask 被 active_run 拒绝，未产生真实用户问题。原讨论将其识别为持久问题生命周期缺口；这是该批次的观察，不证明其他宿主或后续版本仍相同。TC16 是否修复须引用对应候选的独立真实验收，不能用新增 Worker 或静态图代替。

## 4. 三层职责

| 层 | 责任 |
|---|---|
| 决策与协调层 | 产品 Owner 定义行为与范围；技术 Owner 负责完整方案、接口和集成；PM 协调资源与依赖；QA 自主测试、独立验收。责任角色可直达用户，决定保留真实来源。 |
| 编排层 | Task Runtime 依据明确合同、依赖、资源与权限推进，保存等待、交接与证据；不代做专业决定或用户批准。 |
| 执行层 | 任务有独立上下文和历史；同一Worker可安全串行复用，需要并行或无法隔离时再用独立会话，不强制一任务一Worker。 |

## 5. 用户视角线框

```text
┌ Project Team ───────────────────────────────────────────┐
│ 团队责任          待执行        执行中       等待 / 验收 │
│ PM 协调资源          T04 集成      T01 功能     T03 确认    │
│ 产品/技术 Owner      依赖 T01/02   Worker A     QA 已到     │
│ QA 自主测试                       T02 修复     等用户回答  │
│ 独立项目验收                      Worker B     Worker C    │
├────────────────── T03 任务详情 ─────────────────────────┤
│ 技术责任：Technical Owner    执行身份：Worker C（等待） │
│ 交付 · 上下文 · 依赖 · 问题档案 · 历史回执                │
└─────────────────────────────────────────────────────────┘
```

这是任务视图，而不是按终端 `working/done` 推断业务进度。Opt-in 的后续视图仅从权威记录读取，不变为控制中心。

复用边界：同一执行身份至多一个获准活跃run。任务等待不等于会话可用；尚有在途工具、未知效果、审批/提问阻塞或无法验证上下文切换时，不能给原会话塞新任务。独立任务的状态等待不连带冻结其他任务，但同一worker的容量仍受事实约束；需要时在已有授权范围另配执行者。

## 6. 已有资产怎么保留

- O1 的任务图、版本化合同、资源约束、独立验收与控制决定继续作为底座；产品任务图不等于本轮工程实施 DAG。
- I1 的 Issue Journal 记录问题、决策、失败、方案和结果；等待仍由任务运行时表达，问题档案不自动授予权限或解除依赖。
- Observatory 只读观测，不保存全量会话正文。
- 文档更新不改变既有成员在途身份、任务版本、宿主资格、工具权限或自动开关；Worker 设计不等于立即增加成员。旧测试管理关系以新产品合同解释，原合同是否迁移须另有明确来源。

维护判据：恢复后仍取得本任务及有权读取事项的必要事实；同任务 ALL 等待不被单个结果提前解除；独立任务在身份、资源与授权允许时继续；同一执行身份仍至多一个获准活跃 run。具体场景按实际宿主与候选验证，不能从页面或角色图推导通过。
