# 选人、派遣与生命周期

每次实际派遣、复用、新建或处理容量/布局问题前读取。注册表命令见 [SKILL.md](../SKILL.md) 的“团队注册表”；工具能力/模型门禁在需要核验时读 [harnesses.md](harnesses.md)。

## 发现与容量

用 `hc ls` 和 `hc get <address>` 确认 `parent` 恰为当前 terminal 的直接 child。每个 live 直接 child 都计入默认上限 **3**，包括 `working`、`blocked`、`error`、未知状态和普通进程；用户明确指定其他上限时遵从。不占用其他 parent 的 agent。

每次派遣先读注册表和实时状态，包括上下文压缩后及后续请求。持续职责成员即使本次任务完成也仍属团队。记录未覆盖的已有直接 child，先检查 metadata；只有用户分配角色与归属经核验后，才注册并考虑复用，不凭名字认领。项目经理用 `hc get` 与技术 leader 结论确认状态，不为把握进展读研发/测试实现性屏幕；仅核实已声明交付/阻塞是否存在时最小读取，不涉入实现判断或据此改变技术方向。

注册表检查 live Core、parent 和 terminal 创建身份；其输出不是发送授权。缺失、退出、被替换、归属不符的成员视为不可用，不暗中认领或复活。parent 结束时普通 child 可能一起结束；记录保存团队配置，不保存进程或会话。

注册表职责串只写责任与边界，不写“向某人汇总”等汇报链。成员被替代且旧 terminal 已不存在时，确认新成员确实在用后移除旧记录，保留至少一条当前成员，避免永久不可用噪声；清记录不授权终止 terminal。

## 复用与安全 follow-up

优先匹配既有职责成员，职责内新的独立任务也不自动要求新会话。仅复用 live 直接 child，且同时满足：

- 上报状态为 `idle` 或 `done`，前台 harness 符合预期。
- 角色、harness/模型、实际 cwd、权限、工具和原上下文相容。
- 对照 `hc get` 与原任务确认可安全发送；`idle`/`done` 本身不证明上个任务成功或没有待审批，存疑先检查。

用 `hc send` 按下述单线交接规则发限定范围 follow-up；新消息不重置会话历史。不打断 `working`，不向 `blocked` 强塞输入，不代用户处理权限/问题。适任成员工作中时保留任务，依其主动汇报及 parent 转发机制重新检查，不把等待同行完成设为前置；确需并行容量时按新建门禁处理。仅自己的直接子成员在收束阶段可按 [collaboration.md](collaboration.md#同步责任) 使用一次 children 事件等待，禁止短超时循环轮询和同行互等。

## 新建与恢复

仅在用户明确要求新会话、无适任成员，或明确上下文、保密、权限、冲突指令边界不适合复用时新建。

```bash
hc run --bg --name <unique-name> --cwd <absolute-dir> -- <interactive-command> <args>
```

也可使用所选 template；支持时将初始任务放在启动中。按所选 harness 的真实 CLI 语法操作，尤其 OpenCode 用 `--prompt`，不把任务当项目路径。不编造 ID。

检查返回的 `first_message.sent`（如存在）。失败时先看 `hc get` 再恢复；必要的 `hc read` 由职责内成员执行，项目经理仍仅可最小核实已声明交付/阻塞是否存在，不借恢复过程读实现屏幕。超时不证明启动/发送没发生，结果不明不得盲重试。新建后立即登记；登记失败保留 child 并报告，不再建一个。

达到上限时收集结果、复用适任成员，不毁掉保留成员腾位置。全被阻塞、错误、未知或不相容保留成员占满时，检查并报告阻塞/容量影响，不杀用户工作。

## 任务交接

项目经理只向技术 leader 交接目标、范围、截止、验收标准与资源约束；研发/测试的技术任务与方向、实现手段只由技术 leader 下发。项目经理可创建成员、设置角色/权限边界和提供地址，但不借初始 prompt 或 follow-up 向研发/测试指定框架、组件、接口、端口、协议或修复方式；直接联系其仅限状态询问、期限、验收证据齐备性等行政性事项。需调整技术方向时交技术 leader 裁决并执行，不绕过它同时下发，确保同一事项任一时刻只有一个技术指挥者。

初始任务或 follow-up 包含：

- 精确任务、负责文件/只读范围、预期结果、所需证据、可用于 `hc send` 的真实 parent 地址。
- 按 [roles.md](roles.md) 选取适用角色 prompt，并遵从用户要求调整；确需直接协作时附经核验 peer 地址。
- 最终结果与验收证据回真实 parent；向项目经理只报状态结论、风险与影响（时间/范围/质量）、需决策项、验收证据链接。端口、commit、协议、报错根因、代码路径放证据链接或交技术 leader，不写摘要正文、不堆日志。各授权角色仍按 [collaboration.md](collaboration.md) 直接协作及提出必要用户决定；同行直连不增加技术指挥者。需文档审核时按 [deliverables-review.md](deliverables-review.md) 发布和交接。
- 完成或受阻时必须主动 `hc send` 给真实 parent（`done` 不会自动通知）；汇报优先于等待，对方无消息时由 parent 转发机制处理。成员间用 `hc send` 请求与汇报，不用 `hc wait <peer>` 互等，也不指定“等 X 完成再继续”为前置，除非 X 是自己的直接子成员且属收束阶段。
- 默认“不启动 subagents”；只有 parent 明确分配进一步委派时才允许。这是协作约定，不是强制限制。

避免重叠写入；仅在确有需要且任务授权时使用隔离 worktree。

## 同 tab 布局

让 Core child 展示在 parent 同一 tab。优先触发 parent 作为左半协调者，child 在右半竖排：第一个从 parent 向右 split，后续在已有 child 区域向下 split，不反复切协调者。原布局允许时保留协调者约半屏，不动无关 pane，不宣称未经核验的比例。

使用 `herdr-app ls`/`status` 的真实 ID。`terminal.keep` 相对当前聚焦 pane 放置，只有目标 tab 和焦点明确时才聚焦正确 parent/child pane 放置；安全时恢复协调者焦点，使用户可继续与其沟通，并用 `herdr-app ls` 核验。

不能安全确认目标/布局时，让 child 继续运行，报告展示或布局限制。无 Core terminal 地址的内部 subagent 不能这样放置。角色 label/tab 命名时读 [team-display.md](team-display.md)；不为命名另建/重排 tab。

## 收集结果与清理

成员工作期间继续项目协调，按 [collaboration.md「同步责任」](collaboration.md#同步责任) 收集真实结果：完成或受阻由成员主动 `hc send` 给 parent；Core 的 `blocked`/`error`/`exited` 自动通知只到直接 parent，由 parent 判断影响并用一条 `hc send` 向每个受影响同行转告暂停/重派/待命安排、给项目经理影响级摘要。`done` 不自动通知，怀疑漏报时 parent 在里程碑用一次 `hc get` 核对；可选 `hc events --children-of <parent>` 订阅事实变化补发，不要求脚本。收束自己的直接子成员时，下一条消息用一次 `hc wait --children any`，全部停下用一次 `hc wait --children all`；到达先处理，不立即重新挂起同名等待，不反复 `hc wait --timeout 45` 或类似短超时轮询，不与同行互等。项目经理不读研发/测试实现性屏幕以掌握进展，只在核实已声明交付/阻塞是否存在时最小读取，不涉入实现判断或据此改技术方向。向用户只在里程碑、阻塞或需用户决策时同步，不每隔几分钟重复“还在准备”。转告与恢复不打断 `working`、不向 `blocked` 强塞输入，不伪造状态；权限/问题遵从当前用户审批规则。

验收结果后，包括本次新建成员，均默认继续运行供后续任务。仅在用户明确要求清理或明确指定为一次性时，才 kill/remove 自己拥有的 child；确认移除后更新注册表。不得 kill 用户 Core、parent、其他 agent 或会话。

这些是协作容量规则，不是原子/全局配额：并发 parent 可在检查与创建间竞争；仅靠 prompt 的递归限制不构成强制执行。
