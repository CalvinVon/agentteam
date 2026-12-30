---
title: Herdr Team 运行问题记录与必要持久执行增量
type: feat
status: proposed
date: 2026-11-30
revision: I1-draft
execution_mode: legacy
source: 用户要求记录团队运行中的提问与问题、背景、原因、简短设计和解决结果，详细过程存数据库；结合 Pi Durable 研究精简必要补充
---

# Herdr Team 运行问题记录与必要持久执行增量

## Summary

为持续运行的团队增加一份随执行形成的问题档案：用户提问、用户反馈、成员发现的问题都有稳定 ID，默认展示背景、原因、简短方案和最终结果，详细尝试、方案变更与复验过程保存在现有私有 SQLite。原任务负责执行与验收，问题档案负责解释发生了什么；两者关联而不建立第二套调度系统。

本文是[持久任务与持续交付方案](2026-11-26-001-feat-herdr-team-continuity-plan.md)的 I1 增量，配套[离线导览](2026-11-30-001-feat-team-issue-journal-plan.html)。保留原 R1—R15、U1—U9、TC1—TC43；新增编号接续为 R16—R22、U10—U12、TC44—TC61。当前只设计，不切换运行团队、不启用自动能力，也不把原生门禁或未验收问题改成已完成。

后续 [T1 任务中心化方案](2026-11-30-002-feat-task-centric-team-plan.md) 复用本计划的持久等待、问题档案和恢复兼容，不改变 I1 编号及原验收。TC16 的真实用户问题等待是同一任务状态缺口：即使后续多个 Worker 分开承担任务，同一任务仍可能同时等待用户答复与 provider。原 U4 修复与 U12 共享持久等待合同，保留独立原生验收，不放宽 active_run 门禁。

## Requirements

- **R16 问题持续登记**：本项目用户提出的实质问题、疑问、纠正和团队执行发现的故障/阻塞须保留来源、原始问题的必要正文、发现时背景和责任人。可先只登记现象，之后补原因与结果；不能要求先知道根因才建档。同一来源中的同一问题重复采集不重复建档；一个来源可拆出多个问题，不同来源的相似问题不自动合并。
- **R17 摘要与详细过程**：每个问题提供背景、原因、简短方案、解决结果四项摘要；详细操作说明、尝试顺序、失败/成功结果、方案修订、复验结论以分条正文存数据库，关键解释不能仅存外部日志链接。原任务、run、交接和证据引用可按需关联，不能只剩一份事后总结。
- **R18 事实与关闭判据**：原因区分未知、假设、已证实；保留依据及被推翻解释。方案区分建议与已采用；结果区分已修复、已答复、非问题、重复、延期和取消。产品修复沿用独立同版本验收，成员自报完成不能关闭；原因仍未知时如实保留，不编造因果。
- **R19 可检索与完整保留**：私有 CLI 支持按项目/任务/状态/来源/关键词分页查找，查看四项摘要与完整过程、按时间重建档案、私有导出和一致备份恢复。用户能从一个问题找到详细解法；旧记录不被新摘要或重开覆盖。Web 默认只保留现有脱敏边界。
- **R20 同一事实链与低成本采集**：问题、原任务、失败/交付/验收事件相互引用；已纳管的结构化失败只登记一次。成员补充含义而非逐工具写报告。需要执行时关联既有 task；问题登记本身不授予权限、不新派任务、不关闭任务、不应用用户决定。范围/暂停决定继续经过 O1.1 来源核验与合法控制入口。
- **R21 必要持久执行语义**：受管工作明确归属、停止范围、待结算效果和等待条件；取消请求不等于执行已停。等待条件与可选截止时间持久化，重启后保留；到期只生成一次具名处理动作，不推导授权、成功或重试。不安全或无法分类的操作仍先核实效果，不自动重放。
- **R22 恢复版本兼容**：run 记录实际可观察的执行配置和恢复语义版本；新进程先核对兼容、身份、输入覆盖、epoch 与未知效果再恢复。迁移前一致备份，旧写入器不得修改不认识的 schema；不兼容时保留可读资料并具名处理，不以任务同名或新 adapter hash 代替兼容证据。

## Scope Boundaries

复用本机 Herdr Core/App、现有 OMP/Codex 绑定和同一个项目任务库；本次不引入 Pi Durable 依赖、第二套工单平台、向量库或跨项目 memory。持久执行只覆盖明确受管对象，不尝试接管宿主内部每次模型请求、任意 shell 子进程或所有外部工具。

首期以私有 CLI/成员工具查询和 Markdown 导出交付问题档案，不新增 Web 正文接口、问题编辑页面或审批中心；如在现有 Web 增加计数，只使用白名单脱敏事实。不会自动把每条聊天、正常工具输出和无影响的瞬时重试升级成问题。用户实质提问即使最终只是答疑，也应有已答复记录；单纯确认、招呼或无问题的进度消息不强制建档。

运行问题的具体记录存数据库；`docs/solutions/` 只在人工选择可复用经验后整理，`docs/knowledge/` 维护长期机制参考，不为每个问题生成文件。后台压缩、历史分叉、可插拔存储、多机执行、自动补偿、通用重放引擎和热替换框架均不纳入。

## Key Technical Decisions

| 选择 | 理由与代价 |
|---|---|
| 同库增加 issue 摘要和逐条 issue-entry 正文，沿用事务/事件/operation_id | 避免独立工单库和双写；需要扩展备份/导出与 schema 兼容检查 |
| issue 使用独立 revision，引用 task revision 而不改业务版本 | 记录尝试不使交接/任务合同过期；涉及控制的变更另走原 task CAS/epoch |
| 先记录已知事实，再由责任成员补原因和四项摘要 | 不依赖模型看完全队聊天；代价是语义归因仍需实际工作者判断 |
| 档案正文与证据分开 | 四项摘要和详细解法存正文；截图、巨量日志可外置并保存身份/版本/摘要哈希/必要摘录，缺证据明确标注 |
| 必要恢复合同扩展到现有 run/依赖/operation | 保留现有 unknown、能力门禁与预算；不重建宿主执行器 |

## Architecture

### 问题档案与时间线

在 `records` 中使用新的 `issue` 与 `issue-entry` kind，沿用现有事务、operations 去重和有序 events；不把全部问题过程塞进 task 的单个 JSON 数组。每条详细记录独立存储，查询按稳定序号分页。精确字段名由实施保持现有风格，以下是必需语义。

| 记录 | 必需内容 |
|---|---|
| issue | project_id、issue_id、revision、标题/类型、报告来源与发现时间、责任人、关联任务/当前尝试、状态、四项摘要、结果分类、验收引用、当前下一动作/等待、重开/重复关系 |
| issue-entry | entry_id、issue_id、issue revision、作者与实际记录时间、事件发生时间/来源、类型、详细正文、关联 task/run/delivery/operation、当时材料/合同版本、证据定位及缺口 |
| summary 的事实属性 | cause_status=unknown/hypothesis/confirmed；方案的 proposed/adopted 标记；验证者、结论与覆盖范围；修正指向被替代条目 |

条目类型最少覆盖 report、analysis、proposal、attempt、decision_ref、verification、resolution、correction。不要求每种类型都出现；未知原因可留空并说明现状，问答没有故障原因时记“不适用＋理由”。条目保存公开可说明的事实、判断依据和操作过程，不保存模型隐藏推理。已有外部缺陷编号作为引用，不接管其状态权。

四项摘要是同库事务维护的当前投影，不能替代不可变条目。一笔事务完成 issue CAS、来源问题键占位、entry 仅插入、摘要和事件更新；同 entry ID 异内容拒绝，不得调用通用覆盖式 upsert 修改历史。每次修改摘要须关联依据 entry；修改结论追加 correction。关闭、重开、合并保留原 ID 与时间线；同源同问题幂等返回原 issue，语义相似只提示候选，由责任人确认，不能删除另一份来源。task/run/delivery 关联均须属同一项目；尚未建立任务的 project 级问题允许为空。

### 最小流程与状态

问题从 `open` 开始；需要具体外部条件时为 `waiting`，保存提供者/条件/下一动作。条件满足回 `open`。已形成解决候选进入 `review`；经适用判据确认后 `closed`。重现时 `closed → open` 并追加新实例和版本，原结论留作历史。

- **产品缺陷**：问题关联原修复 task；研发可登记候选，只有原协议授权的 tester 提交当前产物验证证据才能以 fixed 关闭。不能由新 issue 权限绕过 task.review，也不能用 task.done 关闭并未被其验收覆盖的其他问题。
- **普通疑问**：保存原问题、实际答复、来源及适用的任务引用。用同一份材料生成背景、原因、简短方案和结果四项摘要；无故障原因时可记“不适用（普通答疑）”。答复覆盖原问题即可记 `answered`，成员只补材料缺口。涉及失败、反复尝试、跨任务影响或独立复验时，在原档案追加实际过程和证据。业务选择与权限批准仍须核验真实用户来源。
- **非问题/重复**：保留理由、证据及规范记录引用；业务口径争议按既有用户或授权业务角色裁定，不擅自 reject 产品缺陷。
- **延期**：保持 waiting，并记录原因、负责人和恢复条件，不计为解决。**取消**可用 cancelled 结束记录，但必须有真实取消来源，明确未解决，不计为 fixed。取消业务任务不会自动把所有关联问题标成已解决。

共享问题可关联多个任务；这些任务的局部通过不会自动关闭整个问题。建档可发生在领取 run 前，project 级问题无需伪造 task/run。owner 是档案补齐的责任人，不意味其他授权成员不能追加自己的证据；关闭与控制权限单独校验。

成员重绑时，当前 issue owner 随已验证 replacement 映射迁移；entry 作者、原始来源与旧 run 身份保留历史原值。未知映射交具名 parent 处理，不能凭角色名认领旧问题。

### 采集、幂等与权限

结构化测试失败、运行时异常和明确阻塞可从已纳管事件自动建档。来源去重键绑定项目、实际来源身份、稳定原始事件 ID 与来源内问题键；一个来源可拆出多个问题，各自有键。operation_id 仅负责同一次写请求重试，不能代替原始事件身份。没有稳定来源 ID 时可用已持久化日志的代际/位置；仍不可证明同源则保留歧义并人工关联，不按相同文本合并。原因、方案和结论不由标题、错误码或摘要自动认定。用户意图不明时保存必要正文和待整理状态，责任成员归类，不自动应用为授权。

批次交付时，普通问答复用已保存的答复；责任成员仅为尚有材料缺口或需追踪过程的问题补关键尝试与结果；正常工具调用只保留现有事件，不额外发聊天汇报。已有独立 QA 的失败/复验结论直接关联，避免要求 QA 重写第二份报告。必要失败/解决事实与档案更新可同事务提交；跨进程原生观察先落其原事件，再以同源幂等补档案，不能假装宿主与 SQLite 跨系统原子。

现有任务写入门禁继续生效。问题录入是窄的元数据能力：已绑定本项目成员可新建/追加条目，作者身份来自实际调用会话；成员分工不授予修改他人历史条目的权限。暂停期间允许记录晚到证据和既有工作结果，不启动新业务工具或新任务。此入口与业务 claim gate 分离，只允许已验证、固定动作的元数据写入，不能通过通用 Bash 生命周期例外扩权。业务工具每次执行仍读最新暂停/epoch/输入门禁，元数据可写不构成业务准入。

数据库写入失败：不返回“已记录”，保留来源标识和明确缺口；原生输入使用既有 input-journal，其他来源返回失败给实际生产者。恢复时用原 operation_id 及相同来源重提；接续/交付/关闭需要的记录未持久化时不得声称交接完成。无新增通用旁路日志系统。

### 详细内容、查询与隐私

默认查询返回四项摘要、状态、负责人、关联任务和详细记录入口。详情按稳定序号和 ID 分页，查询在 SQL 层按项目/issue 过滤，不能复用 `all()` 全量载入后截断。首期关键词为摘要与条目正文的字面子串匹配（明确大小写规则，搜索词最长256字符），返回命中条目和续页游标；关键词中的 SQL 通配符按字面转义。此语义用标准库 SQLite 实现，不引入 FTS、排序模型或搜索服务；全文不一次塞进恢复上下文。

完整解法说明即使原日志丢失仍可读；关键验收附件不可读时显示 evidence_gap，不能把“叙述可读”说成“证据完整”。private export 包含摘要、条目全文、修订关系和来源，backup 必须覆盖这些记录；公共投影只含不暴露问题正文的白名单事实。禁止存密码、token、登录秘密或无关私人聊天；必要正文按既有授权来源采集并清除秘密，保留删减说明而非秘密哈希。目录/文件权限沿用 0700/0600。

### 从 Pi Durable 保留的最小执行补充

1. **归属与取消结算**：将依赖边与受管执行的归属分开，记录 owning run、foreground/background/shared、取消意图及最终结算/unknown。只有明确拥有且支持停止的子工作才传播停止；共享服务沿用 services 协议，不能因测试任务取消而杀掉。父工作存在未结算前台子工作时不得假定自然结束、回收资源或重放。取消阻止新执行，但保留对原 run/operation 的晚到证据和效果核对通道，不复活任务、不自动派发新交接；受管 RPC 的“停止请求已发”和“同 ID 终态已到”继续分开，不能推广到 TUI/Codex 的后台效果。未知效果关联问题档案或原 operation，仍经原核实入口处理，补一条档案不等于清除 unknown。
2. **持久等待**：沿用 task.dependencies，增加稳定等待标识、来源关联、可选绝对 deadline 与到期已处理标记。结果在等待登记前已到达时，依据已保存的同来源/同版本结果立即匹配；重复或过期结果不重复解除。等待和通知意图同事务，runner 重启核对未决等待和已过 deadline。到期只登记一次问题/既有 reconciliation；暂停时保存事实并 hold 通知，不偷偷继续。
3. **恢复配置与版本**：run 增加小型配置快照：实际可核实的宿主/adapter 版本与摘要、工具范围、已知模型/指令来源版本、恢复格式版本。未知字段显式 unknown，不能把路由名当真实模型。只提供当前已知旧版本的一条显式迁移路径；识别未知 schema/格式时拒绝写入和自动恢复，保留原库与原 run 证据，经原控制入口决定是否新建 run。构造器必须先读 `PRAGMA user_version` 再决定建表/迁移/拒绝，不再无条件写回版本 1。不建设迁移插件框架。
4. **重放默认不增加**：外部副作用或无法分类的操作继续 verify-first。将来确实需要自动重放某一受管操作时，必须单独证明只读可重复，或提供外部幂等键；本增量不按工具名批量标安全，也不承诺精确恢复宿主内部执行步骤。

以上是恢复语义和可追溯性补齐，不替代现有自然结束/后台结算、receipt、输入来源与每工具资格。问题档案允许诚实记录这些能力缺口，不能用“已归档”关闭原验收问题。

### 实际宿主变体与响应

| 变体、现有依据与采集路径 | 处理与实施期验证 |
|---|---|
| 受管 OMP RPC：relay 独占、同 ID 回执、默认 no-tools；来源归因仍 unknown | 管道所有者保存精确 request/receipt 关联的可见输入/结果与采集状态；no-tools 不调用新工具，由外置受管协调者在实际身份下登记档案。核对 binding/PID/UUID/receipt，重复回执不重复建档，无业务工具扩权 |
| OMP TUI：已有输入日志、工具关联与后台结算合同，agent_end 不保存调查结果 | 原生输入作来源，实际发现由显式 issue 命令提交；重启先恢复待写输入，再补档案。不按相同文本合并 input/prompt，缺可证关联时保留两份来源；旧终态不结算新 run |
| Codex：只读 sandbox 可能拒绝写库，hook/hosted tools 覆盖不同 | 不改信任或 sandbox；由具名合法 parent 在自身身份下代录原来源、实际拒绝与采集范围，保留代录关系。无记录回执不宣称自动捕获成功；不能把来源转换为人类授权 |

共享 hook 入口须三态判定：非本项目/未纳管时返回无覆盖且不写目标库；已纳管有效时走原门禁；已纳管但身份失效或审计配置损坏时明确拒绝并核对。不能把“目标会话失效”误当成非目标放行，也不能按相同文本自动合并 OMP input 与 prompt。失败操作的回滚日志不是持久时间线；需要留存的失败必须成为一次成功的显式“记录事实”操作。

变体来自 README 与已读代码，不表示已运行验收。共享 hook 不处理非本项目事件；宿主拒绝和效果不明均保留，不从另一宿主推导资格。需要真实宿主才能证明的覆盖留到 U11/U12 独立现场验证。

## Implementation Units

共享 Seam 保留 project/task/revision/epoch/run/delivery，新增 issue_id、issue_revision、entry_id、source_event_ref；写入统一使用原 operation_id。顺序实施 U10→U11→U12，按既有团队在途安排接入，不重排 U1—U9 或把当前开发改为 DAG 模式。U10 可先离线实现记录纵切；live 接入须等待相关宿主/迁移基线已验证，不以问题记录为由绕过原 U6 门槛。

### U10. 一份问题从登记到查询、复盘与备份

**Goal / Acceptance:** R16—R19。CLI 建档、追加详细尝试、形成四项摘要并按适用证据关闭/重开；新进程能查到全文；issue 更新不使业务 task 版本变化。

**Dependencies:** 已有 TaskStore 基线；不依赖 O1 DAG 调度。**Files:** 修改 `task-runtime/store.mjs`、`cli.mjs`；新增 `task-runtime/test/issues.test.mjs`，参照同目录 `tasks.test.mjs` 的临时 SQLite/真实 CLI 与 Node test 约定；扩展 `test/cutover.test.mjs`，更新 `README.md` 和 `docs/HANDOFF.md`。

**Approach:** 同一事务保存 issue/entry/来源键/事件；专用 issue CAS，精确重复 operation 返回原结果。增加窄的记录/追加/摘要修订/关闭/重开与分页查询能力；CLI 可先在 offline 项目验证，live 仍核实际身份。正文检索和私有导出首期交付；备份恢复包括完整新记录及原待写输入。U10 首次写入新kind前就建立schema识别和最小升级/拒绝门禁，U12只补恢复配置兼容，不能等到U12才保护新记录。切换窗口停止旧写入器，不声称旧程序会自动拒绝新库。

方向性伪代码，不是实现代码：

```pseudo
on issue mutation:
  verify project, real actor, issue revision and close authority
  transaction: reserve exact source key; insert immutable entry
  update four-part summary with evidence refs; append event
  store original operation result; commit
on duplicate operation: return original result; changed request => conflict
```

**Test scenarios:**
- TC44 [happy] Given 用户提问和成员故障各一条，When 登记、追加分析/失败尝试/方案/解法，Then 四项摘要和完整过程有来源且重开进程可读。
- TC45 [edge] Given 同来源含两个问题、重复事件或两个成员并发补摘要，When 提交，Then 两问题各有稳定关联、重读无重复、相似不同来源不丢失、同entry异正文拒绝且CAS冲突明确；原 task revision 不变，重绑只迁移当前责任人。
- TC46 [error] Given 原因只是猜测或研发自报完成，When 请求 fixed 关闭产品缺陷，Then 无独立同版本证据时拒绝；普通问答可按实际答复 answered，不伪造根因。
- TC47 [integration] Given 多页详情与关键词命中，When CLI 查询/导出/一致备份后在隔离库恢复，Then 全文、来源、版本与重开历史完整，分页无重漏；缺附件明确 evidence_gap。
- TC48 [error] Given 写库失败、越项目读取或错误 actor，When 录入/查询，Then 不返回记录成功、不泄露正文，失败请求可按原幂等合同处理。
- TC49 [edge] Given 延期、取消、重复或已关闭问题重现，When 记录处置，Then 延期仍待办、取消不计修复、重复保留来源、重开保留旧结论。

**Verification:** `node --test task-runtime/test/issues.test.mjs task-runtime/test/cutover.test.mjs`；真实 CLI 临时库执行 TC44/47。V-level：事务/CLI 集成。**Runtime Verification:** route none；无新 UI，真实 CLI 输出与恢复后的数据库为证据。

### U11. 将运行发现与用户问题接入同一档案

**Goal / Acceptance:** R16/R17/R20，保持 R5/R15。现有事件、提问来源和复验结果可关联档案，批次补齐记录，不新增聊天回执或模型巡检。

**Dependencies:** U10；live 分支需现有宿主绑定与控制基线。**Files:** 修改 `task-runtime/store.mjs`、`cli.mjs`、`omp-extension.mjs`、`context.mjs`、`codex-hook.mjs`，按实际入口涉及 `rpc-receipts.mjs`/`rpc-relay.mjs`；扩展 `test/issues.test.mjs`、`test/omp-observation.test.mjs`、`test/rpc-receipts.test.mjs`、`test/native.test.mjs`、`test/codex-hook.test.mjs`，更新 `references/collaboration.md`、`roles.md` 与 README。

**Approach:** 先接一条结构化失败事件和一条成员登记的用户问题，精确来源幂等；恢复材料只放相关未决问题摘要及详情入口，不塞全历史。批次结束时实际工作者补“为什么/采用什么/结果”，机器记录复用现有事件。窄元数据动作允许暂停期间保存证据但不执行业务操作。按上述三宿主变体 guard/ignore/人工代录；来源 unknown 不因写入 issue 变 confirmed-human，问题中的决定继续走 U9/O1.1 登记。

方向性伪代码，不是实现代码：

```pseudo
on source observation:
  if not managed: ignore without target-project writes
  if managed identity invalid: reject; name reconciliation
  persist exact input/result reference and capture status
  no-tools or sandbox denied => bound external recorder, no tool escalation
  extract known issue facts or retain untriaged source; never infer approval
```

**Test scenarios:**
- TC50 [happy] Given 一条失败事件和后续修复/QA复验，When 生命周期推进，Then 同一档案关联原 task/run/版本，四项摘要逐步完善，无重复报告要求。
- TC51 [edge] Given 专家收到“本批全改完再测试”，When 记录问题和 decision_ref，Then 档案保留来源且不能直接改变授权；合法控制登记后仅关联动作受限。
- TC52 [error] Given 重启回放、异项目 hook、旧 run 回执、纳管身份失效或 unknown 来源，When 采集，Then 同源不重复、不串项目/尝试；非目标无写入/拒绝副作用，目标失效仍明确拒绝；不伪造用户指令。
- TC53 [integration] Given 受管 no-tools RPC 与 OMP TUI 各一条问题，When 实际登记/重启，Then 真实绑定和元数据回执可核，no-tools 不获得业务工具，原生采集缺口可见。
- TC54 [integration] Given Codex sandbox 实际拒绝写库，When 责任 parent 代录并保留原始来源和拒绝，Then 不冒充原成员/用户，无自动捕获成功声明，原操作与暂停状态不变。
- TC55 [edge] Given 项目暂停或重复候选由成员确认合并，When 追加证据，Then 允许元数据记录而不新派发，重复来源保留且无额外授权。

**Verification:** `node --test task-runtime/test/issues.test.mjs task-runtime/test/omp-observation.test.mjs task-runtime/test/rpc-receipts.test.mjs task-runtime/test/native.test.mjs task-runtime/test/codex-hook.test.mjs`；隔离真实宿主分别执行 TC53/54，不能在真实用户任务上注入故障。V-level：宿主集成。**Runtime Verification:** route none；必需真实终端/RPC 轨迹，缺宿主时对应项保持未验收，不以 mock 替代。

### U12. 归属、持久等待与恢复兼容的最小补齐

**Goal / Acceptance:** R21/R22。取消与结算区分，等待重启不丢，恢复不使用不兼容配置；所有核对动作回到原任务和问题档案。

**Dependencies:** U11；复用 U7—U9 的资源/合同语义，尚未启用时不得借本单元自动启用。**Files:** 扩展 `store.mjs`、`runner.mjs`、`hosts.mjs`，修改 `context.mjs` 及实际受管 RPC/OMP 适配入口（`rpc-receipts.mjs`、`omp-extension.mjs`）；扩展 `test/recovery.test.mjs`、`test/continuation.test.mjs`、`test/cutover.test.mjs`、`test/managed-dispatch.test.mjs`；文档同步 README、`references/services.md`、HANDOFF。

**Approach:** 只对受管执行增加归属/停止结算和恢复配置快照；共享服务不归测试任务所有。扩展原 operation 核对入口的窄终态分支：取消后仅允许原run实际成员或合法同会话重绑继任者为同一未决operation登记效果与证据，不创建run、不改变cancelled、不产生继续交接；档案记录不能代替此核对。等待沿用依赖并补deadline/一次到期标记，最近截止时间只设一个可重建timer。恢复默认verify-first；schema先识别后显式迁移，拒绝未知版本，失败保留原库和备份。

TC16 衔接：实际用户问题的意图、原生待答事实与有效答复来源独立于 provider 等待；只有全部匹配条件解除才重新检查执行条件。问题尚未回答时晚到结果仅结算对应依赖，不能唤醒或重问。来源/回执不足保留具名人工核对，不伪造授权。此修复归原 U4，U12 复用同一合同；见 T1/TC67，仍按原 TC16 独立验证。

方向性伪代码，不是实现代码：

```pseudo
on committed result or restart or nearest deadline:
  load matching project / task / run / wait versions
  persist new facts and exact source deduplication
  if schema or recovery format incompatible: name reconciliation; do not resume
  if owned foreground effect is unsettled: retain reservation and unknown
  if wait has matching result: satisfy only this wait once
  else if deadline passed and not handled: record one timeout action
  if paused or unauthorized or effect unknown: hold dispatch
  otherwise use existing dispatch and capability rules
```

**Test scenarios:**
- TC56 [happy] Given 两个受管子工作和一个共享服务，When 用户取消其所属任务，Then 只向明确拥有且支持停止的对象发意图，服务继续；前台结算齐备后才可释放资源。
- TC57 [error] Given 任务已cancelled且原abort回执丢失或效果unknown，When 原run责任人提交晚到核对/重启，Then 有身份与证据时可补原operation结果；取消不复活、不重放、不产生新交接、不结算后继run；仅写issue不能清除unknown。
- TC58 [edge] Given 等待登记前已到匹配结果或deadline期间重启，When 核对，Then 精确匹配一次/到期动作一次，无模型轮询；暂停不恢复执行，延期不计解决。
- TC59 [error] Given 旧schema或不兼容恢复版本/hash/工具范围，When 新进程打开或恢复，Then 兼容升级有一致备份，不兼容拒绝写入/接续且保留可读材料，不无条件写回旧版本。
- TC60 [integration] Given 隔离 OMP/RPC 的真实后台子工作与取消竞态，When 请求停止并取得/缺失结算，Then 数据库如实区分requested/settled/unknown，原生门禁与预算不放宽；Codex仅核验人工路径。
- TC61 [edge] Given 普通问题条目声称“外部操作已完成”，When 原 operation 仍 unknown 或配置字段无法观察，Then 不解除工具准入/暂停/未知效果，配置字段明确unknown。

**Verification:** `node --test task-runtime/test/recovery.test.mjs task-runtime/test/continuation.test.mjs task-runtime/test/cutover.test.mjs task-runtime/test/managed-dispatch.test.mjs`；同候选隔离宿主执行 TC60，备份/迁移用临时库。V-level：恢复与宿主集成。**Runtime Verification:** route none；真实原生轨迹必需，通用套件和文档检查不能代替。

## System-Wide Impact

新增问题记录影响 TaskStore/CLI、原生元数据接入、恢复材料和私有备份/导出；不修改 Core/App、不扩大工具权限、不增加公共正文 API。原任务版本仅在业务变化时更新，issue 元数据不制造新的 task/revision 竞争。问题关闭引用独立验收而不替代；资源释放、unknown 核对和自动资格沿旧入口执行。

已读 `store.mjs:70-74,136-151,719-747`、`cli.mjs:37-65`、`context.mjs:3-29` 及 README 的 RPC/no-tools、输入日志、后台结算、Codex人工边界，形成上述增量。没有通用问题档案的现行命令，不能把已有 last_operation 或 native-event 当作完整问题复盘。实施若改变已有导出接口，先查引用并迁移真实调用者；本轮不修改接口。

## Documentation / Operational Notes

实施先一致备份，再在 offline/隔离库做一份真实问题的纵切；迁移不从全量聊天猜测根因/结果。只导入明确选定的既有问题与证据，未知字段保留未知。启用 live 记录与启用业务自动调度分别进行，后者仍需原方案全部适用资格。

所有数据记录/备份/导出路径保持私有。切换前停止旧写入器；新入口识别不支持的schema时拒绝写入。回退以兼容读取/完整导出接手，不删除新条目，也不把新库交给会无条件重写版本的旧构造器。运行中保留一条问题档案即可，不再要求所有成员另写逐轮复盘文档。

索引：Markdown 文件 `2026-11-30-001-feat-team-issue-journal-plan.md` 与 `2026-11-30-001-feat-team-issue-journal-plan.html` 是本增量的权威方案和人读导览，彼此互相核对。后续实施变更须同步两者；其他文档只经此方案引用问题档案与版本兼容规则。

规划检查覆盖用户四项摘要、详细正文持久化、未知原因、精确去重（含来源内问题键与 operation 重试身份）、关闭权限、数据不丢、暂停可记录而不可执行、共享 hook 纳管三态、宿主采集路径、取消后晚到核对、等待先到/超时、版本迁移及与原 R1—R15 的衔接。已对照现有 store 源码核实：通用记录、事务、operation 幂等和事件可复用，但当前没有问题档案命令、时间线查询、全文搜索、版本门禁或导出覆盖；TUI agent_end 不保存调查结论，Codex 可能无法写库，故本文特意配置外置/代录路径。尚未运行产品测试或原生场景；新增测试名为实施合同。规划采集返回 host-project-binding-mismatch/capture=unavailable，已停止本次观测调用；不以此推断产品能力。

架构与宿主边界只读复核已采纳：补齐三宿主采集、同源多问题、entry只插入、共享hook三态、取消后核对通道；源码研究确认现有记录底座可复用。未另选一次全面模型文档审查，避免重复已覆盖证据。主线程检查上述需求至单元/用例映射后保留本稿；真正不确定项为实现后的原生接线与停止效果，增加文字不能代替现场验证。

## Open Questions

### Deferred to Implementation

- U11：独立测试按同候选验证RPC可观察输入/结果的持久化入口、OMP重启补档及Codex拒绝后的真实代录。字段缺失/不可归属则标采集缺口，不补造内容或授自动资格。
- U12：独立测试分别观察OMP受管/RPC取消与后台结算；未收到精确终态保持unknown。Codex只验证人工核对，不继承OMP结果。
- U10/U12：迁移实施时冻结实际schema/原生输入日志版本，在隔离备份上验证升级与拒绝未知版本；现存旧写入器不能靠新文档自动学会拒绝，切换时须停止旧写入者，保留可读导出。

## Sources & References

- [原持续交付方案 O1.1](2026-11-26-001-feat-herdr-team-continuity-plan.md)：保留任务图、独立验收、统一决策和在途限制。
- [用户沟通模式知识](../knowledge/agent-user-communication.md)：成员直达与统一决策事实，不把所有对话转给 PM。
- [当前运行时说明](../../README.md#持久任务运行时独立实验)、[TaskStore](../../task-runtime/store.mjs)、[CLI](../../task-runtime/cli.mjs)、[恢复材料](../../task-runtime/context.mjs)。
- [Pi Durable 文章](https://earendil.com/posts/pi-durable/)及[官方 README](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md)：归属、取消、持久等待、恢复版本；实验性API，不视为现有OMP/Codex能力证明。
