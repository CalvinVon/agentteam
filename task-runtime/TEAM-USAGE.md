# 在 OMP 中操作团队任务

在已绑定项目的 PM、研发和 QA 会话中，直接要求当前助手使用内置工具 `task_runtime`。从创建到最终刷新都用这个工具，领取时无需先打开 shell。宿主根据当前会话确定项目和成员身份。各角色在自己的终端完成自己的操作。

`claim`、`deliver`、`review` 在对话中返回本次操作的回执。领取后沿用 `current_run_id` 和新 `revision`，有上游输入时核对 `resolved_inputs`，主动领取评审时核对 `review_binding`。需要验收条款或历史时用 `show` 传 `task_id`，核对某次运行的合同快照时再加 `run_id`。查询受原有角色权限限制。

普通讨论和点名不唤醒模型，也不能用于领取任务。交接按任务原单定向投递，评审交独立 QA，退修交原执行人，依赖满足交回等待人。忙时保留原单，恢复后再核对。受管 RPC 无可用通道时暂停，不改走 Core 文本。宿主收件、本人领取、同版独验与父级签收分别记录。离线恢复后用本人 `show` 核对任务，符合主动领取条件时可用 `show` 的 `own_deliveries` 查自己的原单。结果未知先查原单，不重发。

已知任务号的原生成员可用一次 `show {"task_id":"原号","handoff":true}` 在同一快照读取 `task` 和本任务的 `own_deliveries`。看不到本人原交接时不要领取。首次工作按建单要求办理，无需交接号。仅查自己的收件列表仍用 `show {"own_deliveries":true}`。
## 私有 offline 项目看板

在 `task_runtime` 或 `node task-runtime/cli.mjs <命令> --db <私库>` 使用当前项目身份。`show` 传 `{"board":true}` 获得按需快照，可按 `owner`、`task_id` 或已有 `stage_id` 筛选，下一页传 `offset`。每页最多 20 项。`steps: null` 表示暂无公开步骤。只读查询不确认结果。

- 执行者用 `board-update` 传本人的 `task_id`、`run_id`、`expected_revision`、`expected_step_version`（首次 0）和有序的 `steps`。每项含 `id`、`title`、`state`（`pending`、`active`、`done`、`blocked`），阻塞项补 `blocker`、`resume`。只填公开摘要。自报步骤不改变交验状态。
- 当前 parent 用 `board-grant` 传项目修订 `expected_revision`、`expected_grant_version`（首次 0）、完整 `member` 和两个独立布尔值 `summary`、`alerts`。替换即撤销旧委托，均为 false 撤销全部。授权不含执行、审批或签收权。
- 当前 parent 用 `board-check` 按 `control_epoch` 单次核对。`notices` 是本次新增的本地事项，`next_check_at` 仅表示下一个已知依赖期限，无期限返回 `null`。`show` 展示获权范围内未关闭事项。`board-ack` 传 `notice_id` 仅标记已读。无常驻监听或模型唤醒，`last_check_at` 只代表最近一次有变化的检查。离线身份用于私库验证，不能证明线上调用者身份。
- `board-check` 会按最高适用级别给事项标记 `tier`。只有闭环且全队没有可达下一步、在跑任务或有效外待时才升为 P0。P0 立即留下优先本地意图，协调者忙时意图保持 `interrupt:false`；P1 在忙时只保留待处理事项，可信的 `session_stop` 且无待结算或 TL 未结运行后把仍有效的事项合并为一次 `prompt_intents`；P2 只留在看板，不产生唤醒意图。`prompt_intents` 只描述本地待消费意图，包含 `recipient`、`basis` 和 `delivery:"local"`，不代表已发送、已送达或在线。`board-ack` 只记已读，不解除阻塞。授权提醒成员只看到自己可见任务的引用。`show` 的旧事项会标为 `freshness:"stale"`，不能据此推断实时状态。

当原投递处于 `dispatching` 或 `unknown` 时，不省略交接 ID 另领一次。换端后不能借新身份领取旧端的不明投递。先核原单，只有当前 parent 有明确未发出的依据时才用 `redeliver` 生成一次替代交接，随后沿新的 `delivery_id` 处理。

已收件的评审、返修和依赖续行须凭原交接号领取。期间如仅变更输入覆盖或约束，核对当前修订、版本、原合同和最新限制后，仍凭原号领取。完成后的 `parent_result` 如在发送前挂起，parent 可传原任务号、当前修订号、原 `delivery_id` 和 `evidence` 执行 `redeliver`。未知结果须由传输端按同一交接号核对。迟到的宿主收件回执可用于原单签收，明确未发出的宿主回执才允许生成替代单。替代单沿用原评审事件和版本，仍须实际收件和签收。没有宿主回执就保留原单，人工说明不能解除未知状态。

## OMP 停止回执迟到时

超时后原执行保持 `unknown`。原执行人或当前 parent 用 `show` 传 `task_id`、`run_id` 查看 `late_stop`。只有同进程、同会话、同轮次的停止回执才提供原事件引用。未找到时保留占用，不另启执行。

核实后本人或 parent 用 `end` 传原 `task_id`、`run_id`、当前 `expected_revision`、`control_epoch`、`reason: "natural"` 和 `late_stop` 中的 `source`、`settlement_event_id`。这一步只核对原执行的终态。仍有未知外部操作时按原 `operation_ref` 单独核实，再按原流程恢复。已取消的任务不会因此重开。

## 私有项目中的讨论与引用

以下操作限受信任的本机 offline 操作者。沿用已绑定身份、项目和控制代次。写入使用唯一 `operation_id`，重复提交用原 ID 和原参数。不得把数据库、完整成员身份或控制环境发给外部会话。所有通信仅供本地按需读取。

- `discuss` 传 `task_id`、`channel:"task"`、`text`，可带 `mentions` 地址数组。`direct` 频道必填收件人，只有作者和获权收件人能看到。`announcement` 仅当前 parent 发，省略 `task_id`。仅填写准许分享的文字。
- `refs` 为 `{kind,id}` 数组。`discussion` 用原讨论数字编号，`decision` 用生效决定编号，`delivery` 用交接 ID，`artifact` 和 `review` 分别用原交付和原评审的执行 ID。`show` 传 `discussion:true` 和 `task_id`，按 `discussion_id` 打开原文，需要复核引用时附原 `reference:{kind,id}`。读取时重新核权。
- `subscribe` 传 `task_id` 和 `events` 数组。选择 `discussion`、`mention`、`deliver`、`review`，传空数组取消。只有本人已获权的事实才进入本地 `reminders`，不会派工。公告查询与订阅均省略任务号。下一页传 `after` 为上一页的 `cursor`。
- `show` 传 `relations:true` 和 `task_id` 获取成员、点名、引用边和下一责任人。把该查询的 JSON 从标准输入交给 `node agentteam/lead/agentteam.mjs --relations` 可看文字关系图。编号只用于追溯，角色、承接和验收以原单为准。

## Lead 与临时 Swarm

在候选包根目录运行 `node agentteam/lead/agentteam.mjs --demo` 完成本地演练。单独传自然语言目标时只建议策略。已绑定私库的 parent 用 `show` 传 `lead:true`、`goal`，可补 `directions` 字符串数组、`continuity:true` 或原 `task_id`。单次协助选 Quick，多方向独立调查选 Swarm，需要接续或签收选 Project。已有任务保持 Project，`strategy` 表示当前做法。建议不自动执行。

1. 在原任务可领取且没有未核效果时，parent 用 `swarm-open` 传 `task_id`、`expected_revision`、`source`、`max_depth:1`、`max_parallel`、`budget_minor` 和至少两个 `directions`。每项包含新 `task_id`、`goal`、完整已绑定 `member`、`limit_minor`，可加 `resources` 和 `write_scope`。费用用同一币种的整数最小单位。开启时预留各方向上限之和，超出本次总额则整批拒绝。只支持一层，不授予付费模型调用。未分配独立资源时沿用原范围，重叠路径串行。未给 `write_scope` 时只允许交回文字证据。
2. 助手主动读取自己的分工并按普通任务 `claim`。用 `deliver` 传 `run_id`、`version`、`check`、`remaining:[]`、`conclusion`、`open_items` 数组、`cost_minor` 和可选 `changes:[{path,content}]`。费用按版本累计，含返修。`open_items` 是交回原任务继续解决的事项。由运行时生成报告引用，不能传其他 `artifact`。改动建议保存在私库，不直接写仓库。每个方向沿用独立 tester 的原单领取与同版 `review`。
3. `show` 传 `swarm:true` 和原 `task_id`，可用 `swarm_id` 读历史。所有方向终结、未结效果核清后，原责任人复核报告，用 `swarm-integrate` 传原任务号、修订、`swarm_id`、原查询的 `results`、`summary`、`next_action` 和 `source`。查看 `integration` 获取整合记录、各项报告和未结事项。原任务仍沿原交接提交真实版本并独立验收。
4. parent 需要停止分工时用 `swarm-cancel` 传原任务号、当前修订、`swarm_id` 和 `source`。取消不会冒充进程结束，未核效果继续保留占用。控制代次或合同变化后，先停止旧分工并核清后整合。实际终端回收仍须注册表证明归属、成果已交回及无未结义务。

## 独立核对研发候选

在 macOS 解压后的根目录运行 `bash agentteam/checks/p0.sh`。使用本机 Node.js 24、Python 3 和临时私库。测试用独立的宿主夹具，不启动模型、生产派发或常驻监督。`task-runtime/` 是研发代码，`agentteam/offline/` 保留原安装版及其清单，安装后不会得到本轮新增功能。检查通过只表示本地回归通过，独立 QA 仍须核对同一候选。

## 任务操作

| 谁 | 对当前助手说 | 原生操作与核对字段 |
|---|---|---|
| PM | 创建一个新任务，指定目标、验收项、研发和独立 QA。 | `show` 传 `{"include_tasks":true}` 查看有权读取的任务摘要、项目成员与 `control_epoch`。同一目标沿用原单。首次 `create` 无需 `claim`，填稳定的 `task_id`、`goal`、`source`、`acceptance` 数组、`resources`、`owner`、`reviewer`、`next_action` 和 `expected_revision: 0`。把返回的任务 ID 交给研发。 |
| 研发 | 查看并领取分配给我的任务。 | `show` 填 `task_id`。核对 `owner` 和 `ready`，`claim` 使用当前修订号，保存返回的 `current_run_id`。从交接通知领取时带原 `delivery_id`。 |
| 研发 | 将这个版本和产物交给 QA，附检查结果和剩余项。 | `deliver` 填本次 `run_id`、`version`、`artifact`、`check` 和 `remaining` 数组。`remaining` 只列合同内未完成项，全部完成时传 `[]`。合同外未测范围写入 `check` 和产物。把任务 ID、版本和已有交接引用交给 QA。 |
| QA | 领取交验，检查交付物，按验收项登记通过或退回。 | `show` 核对 `reviewer`、`review` 状态与版本；`claim` 领取 QA 自己的 run。`review` 填 QA 的 `run_id`、同一 `version`、`evidence`、`covered` 数组及 `result`。全部条件实测通过且无剩余项时用 `pass`；退回用 `fail` 并记录问题。退回后研发重新领取、交付新版本。 |
| QA | 上一回合已自然结束，尚无评审结论。 | 仅当 `own_deliveries` 返回带 `resume_run_id` 的原 `claimed` 评审时，按当前修订与代次、同一 `delivery_id`、`pull:true` 重新申请输入核准。原 PM 双审计后本人重新领取。核对 `review_binding.matches_request` 和版本，实测后登记结论。原领取保留在 `claim_history`，不重发交接。 |
| QA | 本版通过后核对原退回缺陷。 | `done` 后 `open_review_defects` 统计仅关联本任务、状态为 `open` 或 `review` 的 `review_failure` 档案。`--step` 只提示本版签发人。本人核对 `issue-show` 和复验证据后，逐条 `issue-update` 传档案修订、`action:"resolve"`、`result:"fixed"`、证据和 `verifications:[{task_id,version,review_run_id}]`。`--wait` 可等待档案处理，不重开任务或替代签收。 |
| PM | 处置异常后明确交还 Owner 继续执行。 | 本人先用原 reconcile 的 `delivery_id` 领取 coordination run；`coordinate` 传该 `run_id`、`source`、`next_action` 及 `disposition:"return_to_owner"`。整笔成功后从返回或 `show` 的 `coordination.delivery_id` 定位唯一 `coordinate_work`，关联 `coordination.run_id` / `original_delivery_id`。Owner 核对后用同 ID `claim`。只报告或记录下一步时省略 disposition，保持旧语义。 |
| 任一成员 | 刷新这条任务，告诉我谁接手、交了什么、QA 怎么判。 | 在新一次 `show` 里读取 `state`、`revision`、`owner`、`reviewer`、`runs`、`artifacts`、`reviews`。通过后为 `done`，退回后为 `ready`。 |

每个写请求提供唯一 `operation_id`、当前 `control_epoch` 与 `expected_revision`；任务内写操作都带 `task_id`。修订冲突时先 `show` 核对他人的更新。不要代填其他角色身份。`request` 是 JSON 对象序列化后的字符串。以下是研发领取操作中 `request` 的内容示例，使用时替换为真实任务的最新值：

`coordinate_work` 的原生通知只提示领取，不授予执行权。已获原宿主接受且 `attempt=1` 的交接，在本次输入导致覆盖失效时，Owner 通过 `input-await` 等 parent 对精确批次 `input-approve`，再带审批引用及同 `delivery_id` 领取。停调度时，原 PM 已领取并完成协调、尚未尝试发送的 queued 意图可从本人 `own_deliveries` 找回，在新输入回合以 `pull:true` 和原号分别申请和领取。不能走已接受输入审批。unknown/dispatching 先核原效果，禁止重发。managed RPC 本版对此 action 明确 held，不经 pipe 或 Core 文本消费。

```json
{"task_id":"team-mvp-live","expected_revision":11,"control_epoch":8,"operation_id":"mvp-r11-repair-claim"}
```

该请求已在无活动研发 run 时通过原生 `claim` 成功领取，任务由 r11 进入 r12。此前 `mvp-first-delivery` 通过 shell 启动 `team.mjs claim` 时曾触发 `TASK_RUNTIME_GATE: active_run`。因此受管 OMP 的日常任务流统一使用上表的原生入口。`node task-runtime/team.mjs --help` 提供辅助 CLI 说明；人工换端沿用既有 PM `rebind` 流程，保留原身份与交接核验。
