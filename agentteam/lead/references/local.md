# 本机任务

适用于原生总监与本线成员已核实、调度关闭、用户明确委托研发和独验、当前会话没有 `task_runtime` 的情况。以目标 Git 仓库为工作目录，只用同一入口。每次只通知一个本人。项目有受管 RPC、未知投递或权限冲突时不得改用文字补发。

从 Alma 调用时只在当前对话展示 `--status`、`--progress` 或本次运行的摘要。Alma Lead 处于自主模式或无法确认模式时只查询，不启用、挂接、重发或改变其他会话。已有线程的报告不能代替原任务的验收。

新版研发席领取后用 `task_shell` 执行离线本地自检。系统命令、Node 和 Python 在 macOS 沙箱内运行，不能连接宿主、另开线程或联网。缺少必要工具或外部服务时说明受阻项，不改用通用 Shell。在线席位继续使用其启动版本，原会话下次按新版恢复后才加载新工具。

## 首次建单

入口自行核对总监、本线成员及 `enabled:false`。已有任务沿用原号。新目标由 Lead 确定稳定的英文任务号，不要求用户填写。

单线用 `agentteam --goal 任务号 --run`。多线用 `agentteam --goal 任务号 --line 线号 --run`，线号从 1 起。按已确认的分工选线，总监用 `show` 查重并核对对应 `line` 的两名成员，`create` 传 `line`、该线 `owner` 和 `reviewer`。目标、来源、验收条款、可读写范围、能力、禁止项和签收要求走标准输入。同号冲突或投递未知时只核原单。

跨线有先后关系时先省略 `--run` 依次建单。在上游交付前，由总监用 `graph-set` 绑定全部 `nodes` 和 `edges`，每条边给出 `from`、`to`、`input`、`output_key` 和 `required_stage`。依赖独验时用 `accepted`，仅需交付时才用 `delivered`。各线再按原号接续。并行写入先隔离资源，依赖产物固定版本、只读引用。下游凭 `graph_input` 原单领取，核对 `resolved_inputs`。汇总时 `--status` 的 `work` 只统计各线任务状态，仍核对同版独验和合同要求的签收。

本机 macOS 的独验需要运行获准的 Python 合成测试时，由 PM 在合同 `capabilities` 中明确列入 `{"name":"python-test","version":"1"}`。QA 领取后用 `task_check` 传仓库相对 `path`，仅执行读取范围内单个独立测试文件。进程不联网，写入限本次临时目录。工具或依赖缺失如实说明，禁止改用无约束 Shell。

设计任务另加 `--design`，如 `agentteam --goal spec --line 2 --design --run`。总监用共享 designer 作为 owner，第二线 tester 作为 reviewer。`resources`、`read_scope`、`write_scope` 逐项列明各版独立文件，额外输入只放在 `read_scope`。`task_design` 读取 UTF-8 文本或在已有目录新建文件，不覆盖。下游设计依赖只接受 `accepted`。

## 隔离研究

用户明确授权费用和资料后，才从项目用户入口提交。以下金额和资料仅作格式示例。资料可以是获准摘录，或把 `text` 换为 `url` 指向明确获准的公开 HTTPS 文本页面。授权意味着允许把选中的内容提供给本机 OMP 配置的模型。不要提供凭据、私有 URL、整个会话或仓库。

```bash
agentteam --research-budget <<'JSON'
{"tokens":40000,"seconds":300,"tools":6,"cost_minor":200,"sources":{"a":{"text":"候选 A 支持离线检索。"},"b":{"text":"候选 B 需要在线查价。"}}}
JSON
printf '%s' '比较 a 和 b 在断网环境的使用限制' | agentteam --research offline-fit
agentteam --research-status offline-fit
```

额度是项目累计上限，再授权会替换资料和上限，保留既有费用。无在途执行时可将四项总额都设为 0 且 `sources` 设为 `{}` 关闭。`max_parallel` 默认 2，范围 1 至 5。一次最多 480 秒、20 份资料，每份计一次读取，只允许公开 IPv4 直连，不跟随重定向。`cost_minor` 单位为美分，单次向上取整。用量和费用取自 OMP 回执，账单需另核。已发请求可能超出预留，按实际回执记账。未知用量保留占用。

`--research` 返回通知回执。研发、设计师也可按[原生动作](runtime.md)在本人任务上申请。总监对问题和资料逐一核准后发起。每题一个无工具进程，不加载团队历史。摘要采用 `o200k_base` 计数，上限 2,000 Token。总监按本版证据核准后，项目成员通过 `show` 传 `research:true` 与 `keyword` 查找，再按 `topic` 读结论。`--research-status` 查看总体用量和占用。私库旁 `research/<run_id>/` 保存资料、事件和收据，原始证据按资料编号和 SHA-256 核对。

## 继续到结果

已有原单，或 PM 已收到建单请求，调用 `agentteam --run 任务号`。每次只跟随这一个任务。按任务变化提示成员、PM 双审计、交验、返修、复验和缺陷核销。忙时等待原成员。正式记录只由本人写入。非交互工具给命令留 600 秒，退出后无常驻进程。

已授权并行推进的 2 至 5 个原单可用 `agentteam --swarm a b`。各单必须有不同业务线和负责人，写入范围不重叠，彼此没有直接依赖。逐单返回 `next`，不能用其中一个通过代表整批完成。

允许唤醒当前 Alma 会话时，可将 `agentteam --run 原号 --wake` 或 `agentteam --swarm a b --wake` 交宿主后台运行。新目标可用 `--goal 原号 --run --wake`。只向发起会话发送任务号、修订和下一动作，会触发该会话模型。`sent` 只表示 Alma 命令成功，`already_sent` 表示相同结果已通知，`unknown` 保留原单核查，不补发。命令中断或宿主不可用时不能保证唤醒。

`agentteam --stalls` 只读检查全队。全队等待成环立即报 `stalled`。其余任务静默三分钟后再核对席位，只有全员已核实空闲且没有执行中的任务才报空闲停滞。`recent` 表示近期有变化，`busy` 表示仍有工作，`waiting` 表示等待审批或签收，`unknown` 表示证据不足，`clear` 表示当前没有待推进项。停滞不授权重发、取消或签收。多线运行出现 `error` 时命令以非零状态退出，仍保留各线结果，先核对失败原单。

| 返回的 next | Lead 动作 |
|---|---|
| `complete` | 核对返回版本与通过版本，汇报证据范围。没有逐项回执时不推断通过数量。 |
| `confirmation_required` | 原合同需要签收，交有权接收者核实原结果并显式确认。不代签、不开调度。 |
| `resume` | 非交互单次 8 分钟，交互终端 30 分钟。返回值已有进度，授权仍有效时直接 `agentteam --run 任务号` 接续。若宿主提前断流，先只读查一次进度再接续，不重发目标或连续 `--wait`。 |
| `wait_dependency`、`wait_resource`、`wait_member` | 先推进无冲突的线。上游交接生成、资源释放或原成员可用后沿原号继续。建单尚无回执时先核实原通知，不更换任务号。 |
| `goal_required` | 未找到该任务或建单通知。先核仓库和原号，只有获权的新目标才建单。 |
| `inspect`、`reconcile`、`control_changed`、`cancelled` 或报错 | 停止接续。按[异常处理](recovery.md)核对原单、控制权、阻塞或不明效果。没有新事实不重复调用。 |

## 只在需要单步操作时

1. `agentteam --progress 任务号` 返回最小进度。`ready` 首次工作或返修、`review` 等待独验时用一次 `agentteam --step 任务号` 提示对应成员在原生工具里申请领取。该提示不消费交接。`approval_pending:true` 时再用一次 `--step` 提示 PM 本人审计和核准。领取、交付、评审、返修均按原单和实际修订确认。
2. 已通知未领取、正在执行、正在核准时用 `agentteam --wait 任务号` 有界等待变化。若批次已在等待核准，先通知 PM。看到角色忙时等本人结束。`already_requested` 或 `unknown` 时核实原回执，不重发。`done` 还需核实同版独验和合同签收要求。需要额外签收时保留原授权流程。
3. `needs_coordination` 且原执行因工具越界中断时用 `--step` 交给原 PM 核实。跨代保留且从未发出的协调单先由 PM 以原号 `redeliver`，待修订变化再 `--step`。PM 本人领取当前协调单，核清后明确交回原研发。研发按 `coordinate_work` 原交接申请、获批、领取和交付新版，独验仍由原 QA 完成。不能把中断或诊断上报计作验收。
4. 若 `review` 的独验回合自然结束且未登记结论，`--step` 只在原生停止回执、原单、原版本和资源预留均可核时提示原 QA 接续。仍须 PM 对新输入做双审计和核准。不得把已领取的原单重新投递。
5. `done` 后若 `open_review_defects` 大于零，用一次 `--step` 提示签发本版通过的 QA 逐条核对原退回缺陷。只处理本任务自动建档且已由本版复验证实修复的条目。用 `--wait` 和 `--progress` 核实剩余数量。档案独立计修订，不能靠任务修订或通知回执判断已关闭。未核清的条目保留并报告，不重发提示。
