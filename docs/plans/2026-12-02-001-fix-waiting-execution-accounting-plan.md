---
title: 等待任务与执行计数分离补充方案
type: fix
status: proposed
revision: W1-draft-2
date: 2026-12-04
execution_mode: legacy
---
# 等待任务与执行计数分离（W1）

## Summary

研发领取 A 时，运行时已经知道谁在做、对应哪个 run。后续交给谁，由实际交付和审查结果决定。PM 此时继续处理可推进的 B；如果其余工作都依赖 A，且交付已有可达的接收者，PM 可以结束本轮。持续运行的后台进程无需由 PM 同步等到退出。

## Requirements

沿用 R13/R14、R23/R25/R26/R27、TC16、TC36–38、TC62–73。W1 区分任务、执行、宿主与采集来源；W2 将执行计数和安全占用分别判定；W3 处理沉默、退出和恢复；W4 让 PM 与页面读取同一份只读投影。

## Key Technical Decisions

### 交接复用持久化 outbox

任务转移和 `delivery` 写入沿用 `TaskStore` 的同一事务。`runner` 按现有控制与宿主门禁投递。接收人 `claim` 将交接关联到自己的 run；研发 `deliver` 提交版本、产物、自检和剩余项，进入 `review` 并产生给 reviewer 的交接。独立 reviewer 的同版本裁定决定关闭、返修或保留余项。项目暂停或工具门禁未通过时，交接保留其真实状态。

| PM 看到的事实 | 下一动作 |
|---|---|
| A 已领取，B 有合法执行者、资源可用且没有对 A 的依赖 | 让 B 沿现有调度路径推进。`active/r8` 只确认 A 的承接和修订号。 |
| A 已交付 | 以已有 delivery 和实际接收者的 run 核对交接。受管任务只投递一次。 |
| 必须等外部材料或用户答复 | 沿现有 `wait` / `question` 登记对象与解除条件。有截止的依赖复用现有一次到期处理。 |
| 交接无人承接、来源失联或发送结果 `unknown` | 由已有协调责任人核对原效果并处理受阻项；其他可执行任务继续。 |

普通 `claim` 不创建额外计时器或监听进程。只有当某个具体操作可能连同唯一的回执路径一起阻塞（如首窗 FIFO 打开或 EOF 后返回），该操作才约定一次有界核对，由仍可工作的操作者处理。超时保留最后观察、未决效果和占用；沉默的长任务可继续运行。

### 执行与恢复复用同一组事实

`TaskStore` 使用 task/run、delivery、dependency/question、原生工具与结算记录，在既有事务和事件中维护事实。纯等待且已结算时，登记等待、更新 run、释放可释放预留和追加事件同事务完成。在途工具、unknown 或未结算取消继续保护资源；成员复用仍需通过身份、工具、控制状态及资源门禁。

`task_projection.execution_runs` 按 run ID 去重，包含当前 run 及仍有未结义务的历史 run。每项保留执行分类（`executing`、`waiting`、`stopped`、`unknown`）、证据引用、观察时间、占用及原因。业务执行计数取有效 run，执行人数按完整成员身份去重。宿主 `working`、`hc wait`、relay、服务或监听的存活单独显示；旧投影缺字段、查询截断、证据冲突或来源断开时标明覆盖不完整。共用同一投影即可，无需第二套收件箱、进度表或 PM 轮询服务。

只凭结构化事件确认等待、退出或结算。失联保留最后观察，waiting 提供者退出或换代交具名责任人。恢复时核对 project/task/run、Core 与会话身份、版本、revision/epoch、暂停及全部依赖；沿既有幂等与有界重连规则处理晚到或重复事件。未知效果保留原身份，禁止重放。

## Implementation Units

### U-W1. 运行时等待、占用与恢复闭环

沿 `task-runtime/store.mjs`、`runner.mjs` 的交接、到期和提供者核对路径实施。首先用“研发领取 A 后后台仍活，有独立执行者的 B 可推进，A 正常交付后下游承接一次”定位故障。仅在责任交接、运行时状态或宿主事件传递确有断点时修改对应层。既有 `hosts.mjs`、OMP 和 Codex 适配器分别提供本宿主可举证的事件；no-tools RPC 保留既有工具限制。

- **WT1 [happy]** Given A 有合法 run 且全部业务操作已结算，When A 登记已交接依赖，Then task/run waiting、A 的 executing 数为 0，资源按合同释放；独立 B 可获准执行，A 的责任和历史保留。
- **WT2 [error]** Given A 等待且有在途工具、未知结果或未结算取消（分别构造），When 请求释放或同身份/冲突资源重派，Then 无过早释放；unknown 单列、拒绝重派；宿主仍 working/blocked 时不向原会话塞新任务；真实结算后仅释放一次。
- **WT3 [edge]** Given 长任务沉默与纯监听各一个，When 无输出超过观察期限，Then 长任务仍 executing、监听不计执行；一次提醒不改任务、不重跑、不续订模型等待循环。
- **WT4 [integration]** Given waiting 的提供者退出、事件流断连、Core 重启/身份换代、暂停以及用户/provider 两个条件，When 以两种条件到达顺序恢复并重送旧事件，Then 显示失联/退出来源与具名核对动作，未知效果不重放；仅匹配版本且全部条件满足且未暂停时可重新 claim，原任务不因退出完成。OMP/Codex 分别留证据。

### U-W2. 只读投影、UI 与 PM 统一口径

沿既有 `task_projection` → Observatory normalize/store → team view 传递。卡片及汇总分别展示实际执行、等待条件、未知数和占用原因，并保留宿主报告、来源与观察时间；证据与下一动作可键盘访问。采集不完整时只列已确认数量并标明缺口。独立任务的协调直接使用任务和交接记录，无需等待页面刷新。

- **WT5 [happy]** Given A waiting 而宿主 working、B executing，When 同一快照渲染，Then 执行 run 数为 1、等待 A 可见、A 的原始宿主状态仍可查；PM 不宣称 A 正在推进。
- **WT6 [edge]** Given 隔离 Core 初始 0 终端且宿主 working、只剩 hc wait/监听或准备退出的 shell，When 展示各来源，Then 0 限定该 Core 范围，不推出全队空闲/任务完成；监听不计业务执行，“准备退出”不当退出，收到明确退出也不当业务交付。
- **WT7 [error]** Given 旧投影缺字段、来源断开、查询截断或身份不匹配，When 页面刷新/重启，Then 标未知/不完整及最后观察时间，既不显示确定 0，也不沿用旧 working 作为当前执行；敏感正文不出现，无写请求。
- **WT8 [integration]** Given WT1–WT7 的真实隔离候选，When 桌面/窄屏打开任务视图并核对同版本记录，Then 数量、卡片、容量原因及 PM 摘要一致；等待恢复只由匹配事件驱动，无额外模型轮询，无浏览器阻断错误。

## System-Wide Impact

现有 TaskStore、调度器、宿主适配和只读页面各自承担原有职责。历史 W1-draft 与冻结候选的结论按原版本引用。本文为设计修订，实际宿主、同版运行与浏览器证据按原编号登记。

## 首条真实协作闭环

首选 `608bce24…` 的授权隔离项目。t1vp 协调，t1vw 交付，t1vx 独立判定。U-W1 先观察 A 领取后仍有后台进程时 B 实际推进，再观察 A 交付后 reviewer 承接一次；U-W2 用同一 task/run/dependency/delivery 投影核对执行与占用。旧 PM 失联时，按 O1.3 先核当前有权协调者与合法收件人。LR4 未完成校准的成员保留 hold，未知效果继续占用对应资源。仅对已证未发的通知重新核验投递资格。[四计划落地归并表](../../.context/leader-replacement-coordination-20261205/four-plan-delivery-map-v1.md) · [O1.3 技术合同](../../../../p0-validation.UBLBIM/evidence/608bce24-claim-handoff-priority-case-t1mb.md) · [LR4 成员合同](../../../../p0-validation.UBLBIM/evidence/leader-replacement-interface-v1-lr4-t1mb.md)
