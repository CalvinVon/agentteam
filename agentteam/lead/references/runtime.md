# 原生与离线边界

## 内部动作映射

主控优先调用宿主提供的 `task_runtime`。以下映射只供主控内部使用，不要求用户输入低层 JSON。

| Lead 目的 | 内部动作 |
|---|---|
| 读取项目与任务事实 | `show`、`context`、`own_deliveries` |
| 私有 offline 样本的进度与协调提示 | `show` 传 `board:true`，按授权显式执行 `board-check`、`board-ack`，不向成员自动发送 |
| 创建项目或任务 | 受信任的 `init`、`create` |
| 领取工作或交接 | `claim` |
| 交付产物 | `deliver` |
| 设计与验收 | `create` 带 `design:true`，owner 为唯一 designer，reviewer 为所选线 tester。`task_design` 按明列路径读写。 |
| 申请与调度 | `research-request` 传 `topic`、`question`、`control_epoch`、`expected_revision:0`。研发或设计师附本人当前 `task_id`、`run_id`。总监用 `show` 传 `research:true` 查额度和待办，按课题查看问题。`research-run` 传 `topic`、课题 `expected_revision`、`control_epoch`、额度 `budget_revision`、`sources` 编号数组、`tokens`、`seconds`、`cost_minor`。 |
| 核证与召回 | 总监 `research-review` 传 `topic`、本版 `run_id`、`expected_revision`、`control_epoch`、`result` 取 `accept` 或 `reject`、`evidence`。`show` 传 `research:true` 和 `keyword` 检索，按 `topic` 阅读。 |
| 独立验收 | `review` |
| 同版补充验收只读文件 | 原主控恢复后先核对 `show`、`issue-show` 和旧交接。跨代暂挂且从未发送的原单由当前主控用 `review-read-grant` 指明当前控制代次、任务修订、原版本、缺陷及修订、逐文件 `paths`。原 QA 仅凭新 `delivery_id` 在新输入回合以 `pull:true` 申请审批，主控完成双审计并批准后再 `claim`。只对该次 `task_check` 增读，不重发旧交接。 |
| 登记依赖或等待 | `wait`、`satisfy` |
| 记录产品决定 | `decision-submit`、`decision-consume` |
| 处理返修和异常 | 失败 `review` 生成的返修交接、`redeliver`、`exception-list`、`coordinate` |
| 只读核对本地交审 | 离线控制端的 `status` |

运行时拒绝、身份未知或能力未注册时，不用请求参数、环境变量、日志或文件路径伪造适配器。当前版本没有可信的生产 `leader-*` authority provider。遇到此边界时报告能力缺口，保持任务未完成，不能把拒绝改写成成功。

## 禁止事项

以下行为始终禁止。

- 伪造成员身份、本人输入、批准、领取、签收或原生会话归属
- 把提示词、项目名、角色名、PID、卡片状态或命令参数当作授权
- 将 `saved_only`、`submitted`、`queued`、`done` 或 `idle` 当成业务完成
- 对发送结果未知、冲突记录或旧代任务盲目重试
- 通过删除记录、改版本、换行键、替换文件或跳过 QA 绕过拒绝
- 把独立 QA、自检、模型输出或成员自报互相替代
- 把成员私有聊天、推理、凭据、票据、项目密钥或未授权路径放进共享摘要
- 为了“继续推进”启动无完成条件的循环、短间隔轮询或前台挂起等待
- 在真实身份、权限、外部效果或不可逆操作未核实前代表用户执行

## 当前实现边界

当前仓库已经提供持久任务事实库、项目控制代次、任务和交接记录、独立 QA 合同、离线交审核对、受管 Codex 席位和只读成员收件。这个 Skill 把这些底层能力组织成 Lead 行为，但它本身不会创建真实宿主能力。

以下能力仍需宿主适配和独立验证，不能由本 Skill 宣称已具备。

- 真实 Claude Code 会话主动加入
- 跨机器通信
- 可信的成员本人意愿和输入来源
- 超出当前合同、宿主和已核验工具范围的业务执行
- 有界命令结束后的常驻监督和无人值守重启。`--wake` 仅在本次命令返回时通知发起会话
- 生产注册、迁移、发布和正式签收
