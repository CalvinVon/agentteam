---
title: U9与U13同库候选切换及U12真人窗口前置
status: proposed
type: fix
date: 2026-12-02
revision: M2-design
execution_mode: legacy
---
# 同库候选切换与真人窗口交接

## Summary

本补充只设计、只读核对，不操作数据库、不切换成员、不启动实验。技术 Owner 定义合同；QA t1k9 在其独立隔离范围准备和验证环境，研发 t1k4 处理实际接口缺口，PM t1k3 跟踪依赖。当前不能把历史隔离身份交作“同库迁移/真人停止已就绪”。

**判定：** B50、B51 的 `TaskStore` 均创建 schema2，B51 的 U13 以旧 owner fallback、显式 assign 增量兼容，不新增 schema 迁移命令。I1 `migrate` 只支持 schema1→2，不能用来解决这里的候选装入。TC39/65 缺的是同库、真实身份、旧历史/unknown、候选冷切换及安全回退的完整证据链。

## Requirements

对应 U9/TC36–43（尤其 TC39）、U13/TC65、I1/U12/TC56–61。不得将两个数据库的局部结果合并为同库通过；不得伪造真人来源、停止或 unknown，不重放旧效果。生产库、现有团队、已冻结候选不变。

## 已核对的隔离入口

只读 `hc server status` 已确认隔离 Core 当前可达：`8e05a78e7c6fb59a2035901bf20b4fa3`，版本 `0.1.22`。使用 [TC12隔离环境](../../.context/continuity-qa/TC12-USER-ATTACH.md) 的 HC_SESSION/XDG 作用域；不能在生产 Core 使用同名短 ID。

同作用域 `hc get` 已核对以下四端仍 live/done，创建身份、cwd及前台 B51 extension 路径与历史材料一致；UUID 来自既有 bootstrap/session 材料，本次没有重新读取运行中 session header，不能据表断言已取得当前 lease 或迁移资格。

| 职责/端点 | created_ms | 已登记完整 UUID |
|---|---|---|
| parent t4q | 1796102932499 | 01a23013-cc2a-72a7-96e8-31422408d22e |
| worker t4r | 1796102939352 | 01a23013-e41e-7178-b591-8ff431cced85 |
| worker t4s | 1796102939373 | 01a23013-e434-72e6-ba83-e9ec174ece9e |
| tester t4t | 1796102939402 | 01a23013-e438-758f-aa37-e85f5d1da34e |

共同工作目录：`/Users/didi/Documents/calvin/herdr-agent-orchestration/.context/continuity-qa/scratch/b51-real-core`；启动脚本登记库为该目录 `tasks.sqlite`，项目 `qa-b51-real-core`，会话目录 `sessions`。本次未打开该库，当前模式/epoch/权限另由 QA 读取核对。t4r/t4s/t4t 是 t4q 的 die_with_parent 子端；不可先退出 parent 再尝试保全子端。

| 候选 | 固定目录 | 原交接 adapter SHA-256 |
|---|---|---|
| scope-b50-decisions-exceptions-1 | /tmp/herdr-continuity-scope-b50.9fd8Bf | 8088556c831bf892e604f4eec23c8ad7a583d2276796f02cb237a8a4d196eda0 |
| scope-b51-responsibility-1 | /tmp/herdr-continuity-scope-b51.TinfXI | c76a7443f3cafbdc4553e223df1ab218b6f48ccb80178b2d64e30344b4b40eb4 |

候选摘要来自原 HANDOFF，本次未重算，不代表运行中宿主实际装入证明。上述 B51 原现场没有相同库的 B50 真实 unknown 历史，保持保存，不反向改造为 B50。

## Implementation Units

### U-M1. 同库升级与安全回退证据链

**Goal / Acceptance:** TC39/65；同一原 task/run/operation、来源、暂停与未知效果贯穿切换。**Dependencies:** QA 独立新场景；B50/B51 固定候选、可核实宿主可执行版本、独立模型/工具边界、实际 session lease 与合法恢复入口。**Files / evidence:** 沿 `.context/continuity-qa/` 保存 QA 自有 manifest、前后快照、会话/绑定与原生回执；不改产品代码和原候选。

**Approach:**

1. QA 准备一份独立 B50 实际身份现场，固定 Core、成员/UUID、DB绝对路径、project、cwd、宿主版本/工具/adapter hash。自开始即选用支持公开恢复入口的模式；B51 `restore-parent` 要求原项目 mode=live，offline 的旧 B51 现场不能直接套用。全程 enabled=false，不登记未经验证的自动资格。
2. 在同一库以实际绑定身份建立旧任务、已结算历史、暂停/约束和未开始分配；需要 unknown 的验收使用该现场真实已记录、无外部副作用的未决回执，不移植另一库、不手写伪造。保存 task/run/operation/delivery、原生来源、会话和 pending journal 的一致备份/私有导出；unknown 保持原状，停止自动派发。
3. 切换只在真实工具均已结算、lease可释放且无未保存交互的边界进行。未决效果可以作为历史保留，但不得把仍在运行的工具当作可退出。先保存/正常退出子端，再 parent；核对旧端 finished、完整原 UUID lease released 后，才启动唯一继任进程。显式新 B51 extension、原 UUID、同 DB/project/cwd、同模型/工具/宿主版本；禁止覆盖旧 extension、叠载、改符号链接或用 prompt 声称换版本。没有这些证明则保持 blocked，不赌退出后可恢复。
4. 通过公开 `restore-parent`/`rebind` 完成真实身份切换，不从外部 shell伪造actor或写库。B51 的恢复会推进epoch、置disabled、清parent capabilities；记录新旧映射与受影响revision/delivery，不能假称epoch不变。新基线固定后重新取得实际绑定证明；不能只见进程启动即运行业务。
5. B51 先读原 task/run/operation/unknown并与基线对照；由真实 parent 只对合法未执行任务 assign，新执行者真实 claim。旧run/旧epoch/旧合同结果尝试关闭新尝试必须拒绝且原对象不变；历史unknown不得消失、复活或被另一run结算。
6. 回退先保全 B51 全文、追加事件/问题、分配及未知效果，并停止新写入。**不得用B50旧备份覆盖已追加的同库事实。** 若旧候选读写兼容性没有同候选证据，只允许兼容只读导出接手、保持disabled并具名处理，TC39完整可执行回退仍未验；不能用旧构造器充当只读读取器。另开备份恢复副本只能验证备份完整，不替代同库候选回退；有证据证明旧候选能保留全部新字段/限制后才评估恢复写入。

**Verification:** QA按TC39/65逐阶段检查同一DB身份和原task/run/operation、全部来源/暂停/unknown、合法改派与旧结果拒绝；B50→B51→回退分别给通过/失败/未验。已有CLI fixture与B51真实分配证据保留为局部结果，不能相加通过。本次不执行。

### U-M2. U12/B63独立可见在途窗口

**Goal / Acceptance:** 真人停止与产品cancel/回执结算分开证明，覆盖TC56/57/60相关剩余项。**Dependencies:** QA提供B63固定候选/实际宿主版本与独立窗口manifest；不得复用或覆盖B59 t5f未提交输入。**Evidence:** `.context/continuity-live-preparation/b63/manual-cancel.mjs` 仅是机器取消脚本，没有独立HANDOFF或就绪窗口证据。

**Approach:** 该脚本在 `onAccepted` 后立即以程序调用cancel，disconnect分支另发SIGTERM；可验证机器取消requested/settled/unknown，不能证明真人看见、操作或原生停止。QA另准备有界、无业务副作用且可观察的实际在途操作；确认真实接受、未终态、目标Core/terminal/UUID/created_ms、同run/receipt、工具范围与实际可见App pane/attach入口。只有working或脚本还活不算在途，accepted也不保证操作时仍在途。窗口过期则记录失效、不要求盲按，不自动循环重建。

**一次真人操作提示合同（未就绪，不向用户发执行要求）：** QA填齐全部真实值后，只提示一次：“请在已核对的隔离窗口〈可见入口〉确认〈测试标记〉仍在运行，然后按该宿主的原生停止键一次。不要处理权限/信任弹窗；若标记不符或已经结束，请不操作并告知QA。完成后保留窗口。”QA独立记录人类来源、原生停止与同run/receipt终态；不能用hc interrupt/脚本cancel/SIGTERM充作真人动作。若还需U9真实决定/条件授权，应另立问题与证据，不把这一次停止当作TC40授权。

**Verification:** 操作前证明同一时刻可见且在途，操作后区分stop_requested、终态、未知效果与资源释放；取消不复活、不重放、不影响共享服务。缺实际可见窗口或未保住在途时，U12仍partial。本次不启动窗口或实验。

## Handoff

t1k9负责独立准备上述两条现场，并返回真实环境manifest：候选/摘要/宿主版本、Core作用域、成员UUID/created_ms/PID、DB/project/cwd、epoch/revision、原task/run/operation/receipt、可见入口、窗口失效条件及真人操作提示。t1k4仅处理该准备暴露的产品接口缺口，先给具体拒绝/官方入口证据再改方案；t1k3跟踪实际缺项，不把设计或消息送达记为验收。当前可达的是既有B51只读核查入口，不是已准备好的B50→B51同库现场或B63在途窗口。

证据依据：B50/B51 HANDOFF；`TC65-SAME-SCENE-PREREQUISITES-E8.md`；`B50-U9-GAP-ASSESSMENT-E8.md`；`B51-U13-REVIEW-E7.md`；`B59-U12-STOP-WINDOW-GAPS-E8.md`；`b58/HOST-LOADING-PATH.md`。自检已区分schema迁移/候选切换、历史身份/当前观察、产品取消/真人停止；仅交付设计与只读事实，不宣称迁移或停止通过。
