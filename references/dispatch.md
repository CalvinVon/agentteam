# 选人、派遣与生命周期

首次实际派遣、复用、新建或处理容量/布局问题前读取，规则已加载且未变时复用，不为每条消息重读。注册表命令见 [SKILL.md](../SKILL.md) 的“团队注册表”；工具能力/模型门禁在需要核验时读 [harnesses.md](harnesses.md)。

## 发现与容量

用 `hc ls` 和 `hc get <address>` 确认 `parent` 恰为当前 terminal 的直接 child。每个 live 直接 child 都计入默认上限 **3**，包括 `working`、`blocked`、`error`、未知状态和普通进程；用户明确指定其他上限时遵从。不占用其他 parent 的 agent。

每次派遣先读注册表和实时状态，包括上下文压缩后及后续请求。持续职责成员即使本次任务完成也仍属团队。记录未覆盖的已有直接 child，先检查 metadata；只有用户分配角色与归属经核验后，才注册并考虑复用，不凭名字认领。TL 用台账、责任成员结论与必要的 `hc get` 确认进度，不要求产品技术负责人代收状态，不读实现性屏幕；仅核实已声明交付/阻塞是否存在时最小读取，不涉入实现判断。

注册表检查 live Core、parent 和 terminal 创建身份；其输出不是发送授权。缺失、退出、被替换、归属不符的成员视为不可用，不暗中认领或复活。parent 结束时普通 child 可能一起结束；记录保存团队配置，不保存进程或会话。

注册表职责串只写责任与边界，不写“向某人汇总”等汇报链。成员被替代且旧 terminal 已不存在时，确认新成员确实在用后移除旧记录，保留至少一条当前成员，避免永久不可用噪声；清记录不授权终止 terminal。

## 复用与安全 follow-up

派发新任务或变更角色时，优先匹配既有职责成员，仅复用 live 直接 child，且同时满足下列条件；已有任务的结果回传按本节后述消息规则处理：

- 上报状态为 `idle` 或 `done`，前台 harness 符合预期。
- 角色、harness/模型、实际 cwd、权限、工具和原上下文相容。
- 对照 `hc get` 与原任务确认可安全发送；`idle`/`done` 本身不证明上个任务成功或没有待审批，存疑先检查。

用 `hc send` 按下述职责域交接规则发限定范围 follow-up；新消息不重置会话历史。不打断 `working`，不向 `blocked` 强塞输入，不代用户处理权限/问题。适任成员工作中时保留任务，依主动汇报或已有状态事件重查，不凭角色顺序制造等待；真实依赖按 [推进与必要交接](collaboration.md#推进与必要交接) 处理。确需并行容量时按新建门禁处理；仅收束自己的直接子成员时一次 children 事件等待，禁止短超时轮询和同行互等。

**结果回传不等于新任务派发。** 已请求的结果、约定交付和解除当前依赖所必需的信息，在身份/上下文相容且正常消息通道已确认可供 harness 安全接收时，可用普通 `hc send` 合批发送，即使接收者 `working`；不要求它立即处理或回执。不能仅因 working 把结果留在台账、反复查询 idle，造成双方互等。禁止 `--force`、Ctrl-C、模拟按键、替换当前任务或代答审批；`blocked`/未知前台或通道能力未确认时仍保留待交接记录及具体恢复事件，不推定任意终端都能安全收消息。发送成功仅证明投递，不证明已读或验收；结果不明先核对，不盲重发。

## 项目成员登记与回收

本机直接 child 使用 `scripts/team_registry.py`。按项目设置 `HERDR_TASK_PROJECT`、`HERDR_TASK_DB`，沿用本机真实 `HC_TERMINAL_ID`。先确认用户授权、角色、预算和容量，核对 `list` 与未登记 child。以下命令从仓库根目录执行。`prepare` 会落盘，只有确认要派遣时才调用。

```bash
python3 scripts/team_registry.py prepare --role developer --harness omp --retention temporary
```

- `reuse` 给出可复用候选。核对实际模型、工具、权限、上下文和原交接后使用。`wait` 等工作或交接完成。`reconcile` 按原 `launch`、地址和任务事实核对，禁止重复启动、重发或清除登记。
- `create` 只表示注册表已预留一次创建。确认派遣后必须让注册表自己执行一次 `hc run`。启动前后核对原父级、进程和项目授权。子终端创建时间必须晚于实际启动下界。若收到旧地址、首次观测失败或期间换端，原单保留回执等待核对，禁止重发。`--` 后是实际 harness 命令。

```bash
python3 scripts/team_registry.py launch --launch <launch> --role developer \
  --cwd <absolute-cwd> [--name <unique-name>] -- <interactive-command> <args>
```

`hc run --bg --json` 回执至少必须包含 `address`。它可能没有 `created_ms`、Core 或 parent，注册表会立即用该 address 执行一次 `hc get`，把首个 child 观测和原始回执一并保存，并从观测核对 Core、真实 parent、项目/space/tab、address 和 `created_ms`。成功只会返回 `action=launched`、`address` 和 `created_ms`。失败、超时、无 address、非 JSON、Core/parent 不符或 child 标签/创建代次不符都会把回执记为未知，原 launch 只能核对，禁止重发。成功后按原合同绑定项目成员与原生会话：

```bash
python3 scripts/team_registry.py upsert "$address" --role developer --launch "$launch"
python3 scripts/team_registry.py release "$address" --launch "$launch"
```

绑定只接受该 launch 的注册表回执、当前 Core、真实 parent、项目/space/tab、address 和 `created_ms` 全部一致的 child。复制标签、同名替身、已有 pending 或旧 bound 记录都不能获得临时回收权。收件不明时保留原记录待核，不重建。空间不匹配、无原生身份或登记失败时保留原记录待核。

第二条只在创建前已明确获准一次性使用且已交回成果时单独执行。`keep` 常驻、`stage` 阶段和不带 `--launch` 登记的已有 child 均保留。只有创建时约定 `temporary`、同版独评通过、必要签收完成、无其他义务、原生身份及空闲状态仍匹配时才定向关闭，保留后代。结果不明时再次调用只核对原实例，确认结束才记 `released`。非直接 child、未绑定的外部会话与服务不在本入口关停范围。Core 尚无原子条件关停，收尾期间不得另向该成员派工。

## 新建与恢复

仅在用户明确要求新会话、无适任成员，或明确上下文、保密、权限、冲突指令边界不适合复用时新建。

```bash
hc run --bg --name <unique-name> --cwd <absolute-dir> -- <interactive-command> <args>
```

也可使用所选 template；支持时将初始任务放在启动中。按所选 harness 的真实 CLI 语法操作，尤其 OpenCode 用 `--prompt`，不把任务当项目路径。不编造 ID。

检查返回的 `first_message.sent`（如存在）。失败时先看 `hc get` 再恢复；必要的 `hc read` 由职责内成员执行，TL 仍仅可最小核实已声明交付/阻塞是否存在，不借恢复过程读实现屏幕。超时不证明启动/发送没发生，结果不明不得盲重试。新建后立即登记；登记失败保留 child 并报告，不再建一个。

达到上限时收集结果、复用适任成员，不毁掉保留成员腾位置。全被阻塞、错误、未知或不相容保留成员占满时，检查并报告阻塞/容量影响，不杀用户工作。

## 任务交接

TL 协调进度、依赖与交付，可直接交接既定任务、里程碑与资源安排。产品技术负责人分别交付产品范围、验收条件与技术方案的依据，研发自主实现并自检，独立 QA 签发验收结论。初始任务就明确职责、授权及必要交接点，之后各自推进，不反复确认分工。各角色均可直接与用户沟通职责内事项，无需层层转述。

初始任务包含以下契约；后续 follow-up 只传变化和台账定位，不重贴角色全文。实时身份、归属和安全发送核验不能省略。

- 精确任务、负责文件/只读范围、完成条件、预期结果、所需证据、真实 parent 地址；同时约定批次 ID、既有台账位置、任务责任人、下游交接对象及下个里程碑/截止。任务未完成时按 [推进与必要交接](collaboration.md#推进与必要交接) 继续或落实具体依赖，不能用调查摘要替代完成。
- 按 [roles.md](roles.md) 只选适用角色并附一次共用通信契约；确需直接协作时提供经核验 peer 地址，不默认抄送全员。
- 消息使用状态/证据/动作三要素，无动作写“无需回复”；禁纯回执、逐条编号核对。普通消息同一发送者到同一接收人 ≤2 条/滚动 10 分钟、全队 ≤12 条/滚动小时；批次、去重、超额合并及必要例外统一见 [消息预算与批次台账](collaboration.md#消息预算与批次台账)。
- 可交验候选、复验结果、方案裁定及新依赖按批次及时直交下一动作负责人，不等整个任务结束；最终结果与新阻塞报真实 parent，进度影响直报 TL，地址重合合并。无下游动作变化的内部进展才只记台账；台账落盘与 `done` 都不证明消息已送达。不等回执，不用 `hc wait <peer>` 互等。必要用户决定仍由责任人直接提出，文档审核见 [deliverables-review.md](deliverables-review.md)。
- 默认“不启动 subagents”；只有 parent 明确分配进一步委派时才允许。这是协作约定，不是强制限制。

避免重叠写入；仅在确有需要且任务授权时使用隔离 worktree。

纳管任务在交接中携带 `project_id/task_id/revision/control_epoch/delivery_id`；接收方先通过任务 CLI claim，发送被宿主接受不等于承接。会话恢复需显式 native session ID 与创建身份，不能按 cwd、标题或最后会话猜测。原子投递意图交给唯一 runner，人工不再发送同一意图；unknown 先核实结果，不盲重发。暂停/取消/旧世代或身份不符的消息即使已到达，也不能执行。命令和停用步骤见 [README](../README.md#持久任务运行时独立实验)。

## 同 tab 布局

让 Core child 展示在 parent 同一 tab。优先触发 parent 作为左半协调者，child 在右半竖排：第一个从 parent 向右 split，后续在已有 child 区域向下 split，不反复切协调者。原布局允许时保留协调者约半屏，不动无关 pane，不宣称未经核验的比例。

用 `HC_TERMINAL_ID` 与 `herdr-app ls` 的真实 ID 定位发起 terminal 所属 Tab；布局目标可以是该 Tab 内已核验的 parent/child pane。先用 `herdr-app commands` 确认 `terminal.keep` 支持 `pane`、`focus`，再执行 `herdr-app do terminal.keep --terminal <address> --place right --pane <target-pane-id> --focus false`（后续 child 用 `--place down`）。已有可见 pane 则复用。创建全程保留用户当前窗口、选中 Tab、pane 焦点；不先执行 focus/select，也不事后恢复协调者或请求前的焦点。仅用户明确要求切换目标时才激活，并用 `herdr-app ls` 核验归属。

不能安全确认目标/布局或安装版本不支持显式后台放置时，让 child 继续运行并报告展示限制；不退回前台窗口放置。无 Core terminal 地址的内部 subagent 不能这样放置。角色 label/tab 命名时读 [team-display.md](team-display.md)；不为命名另建/重排 tab。

恢复已有成员（会话恢复或重启后重新出现）沿用同一布局规则，并额外遵守：

- 先 `herdr-app ls` 确认该 terminal 是否已有可见 pane；已有就复用，不重复 `terminal.keep`，避免同一成员出现两个窗格。
- 放回 parent 当前所在的 tab，按右侧竖排续接；原 tab 已关闭时用 parent 当前 tab，不因此新建 tab 或 space。
- 恢复后核对三件事：`role` label 是否还在、tab 名是否仍准确、实际会话模型是否符合角色要求；发现漂移就修正并报告，不要默认继承旧状态。
- 恢复不改变人员规模或职责；不要借恢复之机重排无关 pane 或切换用户焦点。

## 收集结果与清理

按 [同步责任](collaboration.md#同步责任) 收集最终结果与新阻塞；Core 失败通知先与台账/主动汇报去重，仅转告下一动作受影响且尚不知情者，计划变化才给 TL 摘要。疑似漏报在里程碑用一次 `hc get` 核对。等待先绑定具体任务与解除条件，不能直接等待所有后台进程；监听仅是通知来源，生命周期与有限等待统一按同步责任执行。TL 不读实现屏幕掌握进展，仅最小核实已声明交付/阻塞；发送与恢复仍遵守安全门禁及用户审批规则。

验收结果后，包括本次新建成员，均默认继续运行供后续任务。仅在用户明确要求清理或明确指定为一次性时，才 kill/remove 自己拥有的 child；确认移除后更新注册表。不得 kill 用户 Core、parent、其他 agent 或会话。

成员保留不等于临时监听保留：本次任务完成/取消后，创建者取消自己记录的临时监听和已失效的等待 job；停止的是监听进程，不是它观察的 terminal。产品/预览服务按 [服务规则](services.md#报告与保留) 保留。

这些是协作容量规则，不是原子/全局配额：并发 parent 可在检查与创建间竞争；仅靠 prompt 的递归限制不构成强制执行。
