---
title: Herdr Team 任务中心化与责任执行分离
type: feat
status: proposed
revision: T1.1-draft
date: 2026-11-30
execution_mode: legacy
---
# Herdr Team 任务中心化与责任执行分离（T1）

## Summary

技术 leader（Technical Owner）继续负责技术方案生成、分析、派活、依赖及集成，并管理测试安排；测试保留独立同版本验收与异议权。任务独立持久化，研发 worker 按需分配或复用，不要求一任务一会话。复用现有 Task Runtime 保存合同、上下文、等待及证据。[架构留档](../knowledge/task-centric-team-architecture.md) · [离线线框导览](2026-11-30-002-feat-task-centric-team-plan.html)。

接续 [O1.1](2026-11-26-001-feat-herdr-team-continuity-plan.md) 与 [I1](2026-11-30-001-feat-team-issue-journal-plan.md)：保留 R1—R22、A1—A8、U1—U12、TC1—TC61，新增 R23—R27、U13—U15、TC62—TC73。不改变在途任务、生产三成员和已有限制。

现状基线（2026-11-30 用户纠正）：已有技术 leader 负责技术方案生成、分析和派活，测试也归技术 leader 管理；多个问题可能交给同一个研发 worker 执行。不能将现状画成 PM 直接管理研发和 QA，也不能写成研发 worker 同时承担技术方案与全队调度。T1 的改进重点是任务生命周期、执行分配、上下文和等待独立；目标图中的责任 Owner 表示职责分工，不据此改变既有测试管理关系，QA 的验收判断仍独立。

## Requirements

- **R23** 技术责任人与实际执行身份分离；任务、责任、验收与历史尝试独立于会话生命周期。
- **R24** 任务级上下文仅包含匹配合同、必要材料、输入版本、依赖和适用约束，不复制 Owner 或无关任务会话。全局约束不能被裁剪掉。
- **R25** 独立任务的等待互不阻塞；共享资源冲突仍受 O1 约束。同一任务的多个等待条件，须全部满足后才能继续。
- **R26** 技术 leader 根据任务依赖、能力、隔离需要与资源条件分配/复用或更换 Worker，不固定研发人数，也不强制每任务新建。相容事项可串行复用同一 Worker；需要同时推进或无法隔离上下文时才使用独立真实会话。未结算工具、未知效果或宿主审批/提问阻塞时不得向原会话塞入新任务。保留身份、版本与交接证据；终端结束不等于交付、验收或资源已释放。
- **R27** Observatory 从权威任务事实展示责任人、实际执行者、等待、证据、下一动作。只读且脱敏。

## Key Technical Decisions

- 任务图不是人员组织图：稳定责任 Owner、独立的任务事实层、按需执行身份。复用 U7—U9 的合同、依赖与资源规则；不另建调度数据库。
- 技术管理关系保留：PM 负责目标和进度，技术 leader 负责方案与研发/测试安排，测试独立报告验收结论；技术 leader 不能为进度覆盖失败证据、代判通过或替用户批准。运行时只执行已明确的依赖、分配与准入规则，不替技术 leader 作方案判断；QA Owner 是测试职责，不增加常驻管理岗位。
- 任务隔离优先于会话数量：一名 Worker 可先后处理多个任务，每次 run 使用对应合同与必要上下文。同一身份仍只有一个获准的活跃执行；任务转等待后只有在无在途/unknown、无会话阻塞且已验证可切换任务上下文时才可复用，否则另配合格执行者或明确等待容量。
- 从显式人工批准的分配开始验证任务隔离，不授权新的工具范围或生产自动能力。未来变更生产绑定仍遵照既有权限和独立验收。
- TC16 是独立状态缺口，不被 Worker 拆分替代。先在原 U4 与 I1/U12 共享生命周期修复真实用户问题的等待，保留未决问题、独立 provider 结果、版本和来源；不得放宽 active_run 门禁。无原生问题回执则保留人工核对，不伪造状态。该修复须保留 TC16 的真实判据，不延后到 T1 才处理。

## Architecture

| 已有对象 | 增量语义 |
|---|---|
| task | 业务责任、当前执行分配、独立 reviewer；稳定任务 ID |
| run/delivery | 实际绑定身份、合同及尝试版本；历史不因替换而覆盖 |
| context | 任务为根的必要材料及适用控制，不从角色会话无差别复制 |
| dependencies | 复用 I1 持久等待，多个条件独立结算 |
| issue | 解释问题、原因、方案与结果，不授予权限或解除等待 |
| observatory | 只读责任/执行/等待/证据投影 |

源码依据：`task-runtime/store.mjs:112-135` 的 nativeInputs 与 participants 依赖 owner/成员绑定；`hosts.mjs:108-133` 的 checkExecution 要求真实身份和当前 running run，拒绝 waiting。必须维持门禁同时区分责任和执行。独立 [TC16 B42](../../.context/continuity-qa/TC16-B42-QUESTION-GATE.md) 实测 wait 后 ask 被拒，未产生真实问题；不能推断其他宿主已支持。

### 成员重启时的当前责任与历史身份

同一非 parent 成员换终端，执行[主方案的成员重绑与分批验收约定](2026-11-26-001-feat-herdr-team-continuity-plan.md#分批启用与首批现场验收)。在 TC13/65 的局部重绑场景中，分别覆盖该成员作为显式 `responsible` 和作为实际执行者的任务。恢复材料指向可达的当前责任人，历史 run 和 assignment 仍显示原身份；旧终端领取被拒，PM 的无关交接仍能领取。首批单宿主先验证串行交付与独立复验；U14 的多执行者资源冲突和 U15 的桌面、窄屏页面各自验收启用。

## Implementation Units

### U13. 责任、执行身份与任务上下文纵切

**Goal / Acceptance:** R23/R24/R26。两个任务保持同一技术责任，分别记录执行分配和必要上下文；既可分配不同身份，也可在安全结算后串行复用同一 Worker，任务历史不混合。

**Dependencies:** U7 合同、U10/U12 schema/恢复兼容；共享文件按顺序合入。**Files:** `task-runtime/store.mjs`、`cli.mjs`、`context.mjs`、`hosts.mjs`、`test/tasks.test.mjs`、`test/recovery.test.mjs`、`test/cutover.test.mjs`。

**Approach:** 使用原 task/revision/epoch/run/delivery/contract 及真实成员绑定；分开责任和实际执行事实，保持原权限边界。先在隔离 CLI 验证，未结算尝试不得被身份替换覆盖，unknown 不重放。同一执行身份至多一个获准活跃 run。串行复用须验证任务上下文切换，不向新任务继承前一任务无关会话正文；宿主不能保证时使用独立会话，不靠 prompt 声称已隔离。旧任务兼容读取，迁移不重写历史。

- TC62 [happy] Given 同一技术责任下两份合同，When 分配不同执行者或安全结算后串行复用同一 Worker，Then 各run分别保存合同/身份/历史，只载匹配材料及全部适用约束，不强制创建新会话。
- TC63 [edge] Given A 有独立问题和私有历史，When 读取 B，Then A 的无关正文不出现，共同约束及精确依赖保留。
- TC64 [error] Given 身份或合同失效、执行者自验，When 请求执行或关闭，Then 原门禁拒绝，业务状态不改变。
- TC65 [integration] Given 旧任务、历史尝试及 unknown，When 兼容迁移和合法更换未开始分配，Then 原记录可读、旧结果不满足新尝试。

**Verification:** `node --test task-runtime/test/tasks.test.mjs task-runtime/test/recovery.test.mjs task-runtime/test/cutover.test.mjs`；隔离真实 CLI。V-level：事务/CLI 集成；Runtime Verification: route none。

### U14. 独立任务推进与多条件等待

**Goal / Acceptance:** R25/R26，保留 TC16、TC32—TC35、TC38、TC58。**Dependencies:** U13、U8/U9；U12 持久等待与结算、TC16 真实问题生命周期已核验。**Files:** `task-runtime/store.mjs`、`runner.mjs`、`context.mjs`、`hosts.mjs`、`test/tasks.test.mjs`、`test/delivery.test.mjs`、`test/continuation.test.mjs`、`test/managed-dispatch.test.mjs`、`references/roles.md`、`collaboration.md`、`dispatch.md`。

**Approach:** 产品技术负责人从合同识别可拆分事项，运行时依据已明确的分配、依赖和资源条件推进。优先复用相容且可安全切换上下文的 Worker；并行需求或隔离边界才创建独立 Worker。首轮在原有隔离授权范围内验证两个实际执行身份及独立 QA。QA 失败按版本回修，其他成员不得代判通过。当前生产三成员不动。OMP/Codex 分别核验，未验证路径具名人工处理。等待、暂停、未知效果保留，空闲不等于授权。已结算任务可解除分配或保留会话，证据仍归任务。

**U14-D1 · 2026-12-25 更新。** [专业交接合同 v1](2026-12-25-001-feat-agentteam-direct-handoff-plan.md)明确专业交接与独立验收的分工。已授权任务由产品技术负责人向实际研发发布方案，研发交独立 QA，QA 将实现缺陷退回研发、方案疑问直交产品技术负责人。TL 跟踪进度与异常，正常交接不等待 TL 转述。保留独立签发、原输入批准和业务签收要求。

**U14-L1/L2 · [专业交接 v2](2026-12-25-002-feat-agentteam-lean-coordination-plan.md)。** 日常只查当前义务，证据保留在原处。下一动作换人时直交，只有关键预期变化、无人推进或需协调时才另报 TL。新路线在明确授权下可由同一人负责方案和实现，QA 始终独立。默认四方与既有任务不变。

**U14-N1 · [运行时通知路由](2026-12-25-003-feat-agentteam-notification-routing-plan.md)。** 已登记阶段按可信业务事件自动分流，普通进度静默，完整阶段结论合并一次，需协调的风险独立提醒。保留原交接、授权与签收边界。先验证离线程序行为，真实唤醒单独验收。

**U14-B1 · [共享看板与按需唤醒](../knowledge/agentteam-shared-board.md)。** 成员只更新自己承接的共享步骤。程序按事件与到期条件核对整个项目，管理 Agent 按需取短摘要，只在阶段完成或需要协调时被提醒。任务完成依原交验事实判定，成员勾选和会话停止均不代替验收。

一次引介后的成员直连沿用 [O1.2 U2 的版本化投递与领取记录](2026-11-26-001-feat-herdr-team-continuity-plan.md#u2-版本化直接交接与可靠-outbox)，按以下两条路径验收。

- **正常接续。** PM 首次向 A、B 说明经核实的对方地址、职责、事项版本及结果去向。A 直接向 B 提出请求，B 领取后将同版结果直接交给 A。以 B 的 delivery 关联实际 run、A 使用该版结果继续原任务为承接证据。PM 从任务和依赖记录跟进进度，在无人承接、地址失效或进度异常时介入。
- **换人或恢复。** 原成员恢复时先核身份、版本及未结交接，再沿原记录续接。换人时按既有规则合法重绑或改派，并向受影响的对端更新联系人。核对继任者能领取适用交接、旧身份领取被拒，历史 assignment、run、delivery 与已交结果保留原归属。交接为 `unknown` 时先核实原效果，未核清前保持待核，不重放。

- TC66 [happy] Given A 等用户而 B 无相关依赖，When B 获准执行，Then B 实际交付，A 仍等待。
- TC67 [edge] Given 同任务同时等真实问题与 provider，When provider 先到/重启，Then 不重复提问或唤醒；全部条件满足后仍核对权限。TC16 单独验收。
- TC68 [error] Given 写冲突、暂停、在途/unknown或宿主问题阻塞，When 请求复用原Worker或安排空闲执行者，Then 不能跳过准入/预留，不向被阻塞会话塞入新任务；上下文无法隔离时仅在原授权范围另配独立会话或等待容量。
- TC69 [integration] Given 技术 leader 拆出两个独立事项并安排测试，When 按明确授权分配两个隔离执行者、QA发现缺陷、修复复验，再安全串行复用一个已结算Worker，Then 同版本验收链完整、失败不被技术leader覆盖，独立分支不受无关等待阻塞，复用与解除分配后各任务证据仍独立可读。

**Verification:** `node --test task-runtime/test/tasks.test.mjs task-runtime/test/delivery.test.mjs task-runtime/test/continuation.test.mjs task-runtime/test/managed-dispatch.test.mjs`；真实隔离宿主与 QA 轨迹必需。V-level：端到端；Runtime Verification: route none（终端证据另验）。

### U15. 只读任务中心视图

**Goal / Acceptance:** R27。**Dependencies:** U13/U14 与 I1 脱敏投影。**Files:** `observatory/collector.mjs`、`normalize.mjs`、`store.mjs`、`web/team-view.mjs`、`web/team-view.css`、`test/views.test.mjs`。

**Approach:** 复用 GET snapshot 与现有 team view；责任侧栏明确 PM→技术 leader→研发安排/测试职责，任务卡片展示责任人、执行者、阶段、等待、证据、下一动作。只读且脱敏。

- TC70 [happy] Given 不同阶段任务与被串行复用的Worker，When 投影更新，Then 卡片展示对应责任/执行/run，测试职责归技术leader安排且验收独立，多个任务不会被画成多个必需会话。
- TC71 [edge] Given waiting/unknown 任务，When 终端变化或 Observatory 重启，Then 不误显示完成，任务事实不变。
- TC72 [error] Given 缺身份、敏感正文或缺证据，When 读取，Then 脱敏并标缺口，无控制写请求。
- TC73 [integration] Given 独立现场任务，When 桌面与窄屏打开真实页面，Then 任务详情可读且匹配权威记录，无浏览器阻断错误。

**Verification:** `node --test observatory/test/views.test.mjs`；隔离 Observatory 真实桌面与窄屏 browser-harness。V-level：页面/投影集成；Runtime Verification: route browser，实际页面数据旅程须在实施中固定。

## System-Wide Impact

TaskStore、CLI、恢复材料、原身份门禁、O1 资源、I1 等待/版本与 Observatory；禁止新增权限、重放 unknown 或用角色替代真实绑定。已有约束和 QA 独立验收不变。当前源码已读；其他宿主实证、静态全调用面及产品测试仍待实施。

## Documentation / Operational Notes

原未验工作继续；TC16 先修，I1/U12 复用同一等待语义；新增 U13→U14→U15 依赖已有基线，先离线再隔离现场。同步 README/HANDOFF 与角色协作协议仅在实现及验收后切换。本文为设计更新，不是自动开关、生产团队扩容、strict 发布或验收证明。

规划自检：R23—R27 映射到 U13—U15 及 TC62—TC73；原 R1—R22/TC1—TC61 保留，TC16 不缩减；未另派 agent 或进行产品测试。独立宿主和实际视图是实施期验证，不因文档完整而计为通过。

T1.1 修订：依据用户对实际技术 leader 职责的纠正，同时调整目标而非仅改现状图。保留技术 leader 对研发/测试的安排，明确验收判断独立；R26、U13—U15和TC62/68/69/70覆盖安全复用、按需拆分及一致展示。原U-ID/TC-ID不变，此为后续设计修订，不切换活跃团队。
