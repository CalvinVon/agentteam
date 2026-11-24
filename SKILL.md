---
name: herdr-agent-orchestration
description: Route and manage visible Herdr App child agents and sessions by task, harness, tools, permissions, and context. Use when the user asks to open, create, dispatch, reuse, or manage a side agent, or continue work with an existing Herdr agent team, including “在侧边打开 agent”, “侧边派遣 agent”, “复用团队”, and later tasks for assigned agents. Also use for Herdr child-agent delegation, lifecycle, capacity, or harness selection. Do not use for ordinary terminal layout or non-Herdr internal subagents.
---

# Herdr agent orchestration

只协调当前 parent 拥有的 Herdr Core child，按实际能力选 harness，限制扇出并保持上下文隔离。本 skill 是协作约定，不是全局/原子资源限制。

## 进入与上下文

用户要求在侧边打开、创建、派遣或复用 agent/session，即使未提 Herdr、任务很小，也按当前 tab 中的**可见 Core child**处理。明确要求新建/复用时遵从；否则优先适任已有成员。任务可从上下文确定就沿用，仅要求开会话则留待输入。

显式侧边请求、独立并行工作、专门能力或上下文隔离可触发委派；普通终端布局和非 Herdr 内部 subagent 不适用。

1. 无 `HC_TERMINAL_ID` 时，不假装已附着用户会话执行 Core 命令；旧代 Herdr 转用 `herdr` skill，否则报告 Core 上下文缺失。
2. 读取安装版本的 `herdr-core --skill`、`herdr-app --skill`；检查 `hc templates`、`hc ls`，展示时检查 `herdr-app ls`。
3. 只用返回的真实 ID，不凭侧栏顺序或焦点猜目标；未被要求不创建 space/tab。
4. 尊重用户指定的 harness、模型、范围、权限；后续用户分工/流程变更覆盖默认约定，适用安全与授权边界不变。

## 核心责任边界

协调主 agent 默认兼任项目经理：明确目标/验收标准，组织计划、责任人、依赖、风险、进度、交付与证据，跟进缺失/失败结果。

- **单线下发**：项目经理只向技术 leader 设定目标、范围、截止、验收标准与资源约束，不向研发/测试下发技术方向或实现手段（框架、组件、接口、端口、协议、修复方式）。研发/测试的技术指令只来自技术 leader；项目经理与其直接沟通仅限状态询问、期限、验收证据齐备性等行政性事项。发现需要调整技术方向时交技术 leader 裁决并执行，不绕过它同时下发；同一事项任一时刻只有一个技术指挥者。

- 技术 leader 负责整体方案、架构、接口与技术决定；默认不写业务/产品代码或实现缺陷修复，可写授权职责内方案/评审文档。
- 研发负责实现完整性、正确性、修复及自检；自检不等于最终验收。
- 测试负责独立验收、回归、证据与通过/不通过结论，不为进度降低标准、不擅改产品代码；业务批准仍由用户决定。
- 项目经理不替上述角色作结论，不亲自承担代码调查、开发、调试、评审、测试设计/执行或产品实测，即使任务小或成员慢/阻塞；成员向其只报影响级摘要：状态结论、风险与影响（时间/范围/质量）、需决策项、验收证据链接。端口、commit、协议、报错根因、代码路径放证据链接或交技术 leader，不写摘要正文、不堆日志。项目经理不索要或自行解读实现细节，不把“理解实现”当作验收证据；用 `hc get` 状态与技术 leader 结论把握进展，不读研发/测试实现性屏幕输出或涉入实现判断。仅为核实已声明交付/阻塞是否存在时最小读取，不据此改变技术方向；遇到技术原因或方案问题转技术 leader。可管理注册表/布局和协调决定；缺人依规则安排或报告，不暗中接管。

**首次分配角色、生成任务 prompt 或用户修改已有成员职责时**，读 [roles.md](references/roles.md)；只选所需角色，不自动建四人。它包含四角色短 prompt、用户覆盖及安全更新既有成员。

## 团队发现 → 复用 → 创建

每次派遣（包括压缩上下文后和后续任务）先读注册表，再用 `hc ls`/`hc get` 核对当前 parent 的直接 child。持续职责不会随单次任务结束；同 tab 可见不代表归自己控制。

**实际选人、发送、新建、布局或处理容量前**，读 [dispatch.md](references/dispatch.md)，按完整门禁执行：

1. 所有 live 直接 child 均计入默认上限 **3**，包括 working/blocked/error/未知及普通进程；用户可明确改上限。
2. 优先匹配既有职责成员；仅在 live、`idle`/`done`、前台 harness 及角色/模型/实际 cwd/权限/工具/上下文相容时复用。状态本身不证明先前成功或无待审批。
3. 仅明确新建、无适任成员或具体隔离边界时新建；适任成员忙时保留任务，依主动汇报及 parent 转发机制重查，确需并行容量除外；不把等待同行完成设为前置。
4. 不打断 `working`、不向 `blocked` 强塞输入；启动/发送超时或结果不明先查 `hc get`，需要 `hc read` 时遵守上述项目经理最小读取边界，不盲重试。
5. 按单线下发边界交接任务、授权文件/只读范围、预期证据、真实 parent/必要 peer 地址；项目经理不借初始 prompt 或 follow-up 向研发/测试下发技术指令。默认禁止再开 subagent，除非 parent 明确委派。
6. 同 tab 优先协调者左半、child 右侧竖排，保留无关 pane，安全时恢复协调者焦点；不能安全定位则保留运行并报告展示限制。

**选择或核验 harness/模型（含复用技术 leader）时**，读 [harnesses.md](references/harnesses.md)。安装/template 不等于能力；技术 leader 未指定模型时选择已验证的 Astra 候选，核验实际访问与会话模型，不静默降级，不自动切换/重启既有成员。

## 团队注册表

`<skill-dir>` 是本 skill 安装目录；脚本入口为 `scripts/team_registry.py`。每次 dispatch 前执行 `list`，结合实时 Core 信息检查 JSON：

```bash
python3 <skill-dir>/scripts/team_registry.py list
python3 <skill-dir>/scripts/team_registry.py upsert <address> --role '<responsibility>'
python3 <skill-dir>/scripts/team_registry.py remove <address>
```

- **注册表失败不是空团队**：先报告并解决，再创建或派遣 worker。
- 创建后或识别到已核验用户角色的 owned child 后立即 `upsert`；适用时附已知 `--model`、`--permissions`、`--tools`、`--retention`。
- 注册表职责串只写责任与边界，不写“向某人汇总”等汇报链；实际技术指挥与同步遵守角色和协作规则，不绑定某个旧地址。
- harness 身份尚未上报时，ready 后重复 upsert；职责/约束改变时更新。创建后登记失败要保留 child 并报告，不另开一个。
- 脚本按 live Core/parent/terminal 创建身份隔离，仅存本地用户状态目录的团队元数据，不记 prompt、秘密或会话内容；记录不保存进程/对话，也不授予发送权限。
- 缺失、退出、被替换或归属不符的成员不可用，不认领/复活；既有成员角色不明时先调查，不凭名字猜。
- 成员被替代且旧 terminal 已不存在时，核验新成员确实在用后移除旧记录，保留至少一条当前成员，避免永久不可用噪声。其他记录仅在明确清理并确认 terminal 已移除后 `remove`；该命令只删记录，不删除 terminal，也不授权为清记录而终止成员。

**赋予/变更角色或核验展示时**，读 [team-display.md](references/team-display.md)：设置授权目标的 `role` label，核验列表/header 和显式 ID 的 tab rename，处理共享 tab、去重及用户标题。变更注册表角色前保留旧角色/标题。

## 直接协作与用户决定

授权成员按职责直接 `hc send` 给已核验相关 peer，交流事实、证据和依赖，无需项目经理逐次许可/转述，不扩大权限或写入范围；同行直连不构成第二条技术指挥链。技术方向与实现手段只由技术 leader 下发。最终结果/验收证据回真实 parent，面向项目经理使用影响级摘要；影响交付的变化、风险和阻塞同步相关成员及项目经理。

汇报优先于等待：成员完成或受阻必须主动 `hc send` 给真实 parent；不以 `hc wait <peer>` 等同行，不指定“等 X 完成再继续”为前置，除非 X 是自己的直接子成员且属收束阶段。对方无消息时由 parent 转发机制处理，同行不盯人。处理等待、失败/停止/中断或疑似漏报前，读 [collaboration.md「同步责任」](references/collaboration.md#同步责任)。

确需用户决定时，由责任成员用自己的真实交互工具直接问；项目经理不代答、不重复审批。普通进度、已授权修复/复测不另求批准。
提问前按 [collaboration.md](references/collaboration.md) 决策请求格式自包含说明。
处理缺陷与复验时，遵守 [collaboration.md「缺陷与验收闭环」](references/collaboration.md#缺陷与验收闭环) 的状态、流转权与证据要求。

**建立直接沟通、准备提问或处理答复时**，读 [collaboration.md](references/collaboration.md)：核验地址/状态、先完成可审材料、同事项同版本一人请求、稳定材料、绑定问题/版本/范围、原记录留决定与条件并同步。独立已授权工作可继续，不干扰真实等待。

## 交付发布与审核

**完成约定方案、测试/验收报告等交付文件，或需要用户文档审核时**，读 [deliverables-review.md](references/deliverables-review.md) 再操作：

- 作者从自己的本地 terminal 用既有 `agent-publish.cjs pin` 发布完成文件，保留 id；同路径修订沿用发布，未变文件不重发，不代发布远程/他人路径。
- 发布只提供可见性；文本/Markdown 点击后用 Files，HTML 用默认应用，不代表批准或改变状态。
- 真正审核须完整 Markdown/版本、绝对路径、全新 UUID v4 的 `review.path.<UUID>`，紧接作者自己的真实交互提问并实际等待；label 不制造 `blocked`/`NeedsYou`。
- 只有用户对指定材料/版本/范围的明确批准才构成授权；超时、取消、失败、无答复都不是。结束/明确取消后仅清本次唯一 key，不在等待中清理，不清别人；App 未观察到转换的残留报告人工检查。

## 服务、安全与清理

**任务涉及开发服务发现、启动、复用、日志、展示或保留时**，读 [services.md](references/services.md)。研发/执行成员先核验并复用，持久启动、真实检查就绪，在原项目 tab 展示并报告 URL/地址/证据；服务是普通进程，不注册成 agent，默认保留。

- 不凭 executable 名称承诺工具/认证/模型能力；不为启动 worker 扩权、抑制审批或绕过信任。不把“只读”prompt 当强制沙箱。
- 不重叠写入；隔离 worktree 只在需要且获任务授权时使用。提示中的权限/递归限制只是协作约定。
- 默认保留团队；仅用户明确要求清理或明确指定一次性时移除 owned child，不为腾容量毁掉保留成员。不得 kill 用户 Core、parent、其他 agent/会话或其他服务。
- 不伪造用户输入、审批、状态或未核验证据；能力、发布、展示、清理失败如实报告。

## 报告

用用户语言，先说进展/已完成、剩余工作、阻塞及实际影响、下一动作/所需决定；必要术语用通俗语言解释，不倒 worker 日志。

项目经理汇总决定与交付证据，缺证据不宣称完成；责任成员直接处理必要提问/审核。原交付/任务记录保存材料版本、决定和条件并同步影响；有助理解时注明成员及复用/新建。能力、可见性和容量限制说明实际影响。

等待采用事件驱动，仅在收束自己的直接子成员时使用：收下一条消息用一次 `hc wait --children any`，等全部停下用一次 `hc wait --children all`；到达后处理，不立即重新挂起同名等待，禁止反复 `hc wait --timeout 45` 或类似短超时轮询。Core 对 `blocked`/`error`/`exited` 自动通知直接 parent，由 parent 判断影响并 `hc send` 转告受影响同行及向项目经理报影响级摘要；`done` 不自动通知，完成/受阻须主动报 parent，疑似漏报在里程碑用一次 `hc get` 核对，可选 `hc events --children-of <parent>` 订阅事实变化补发。转告仍不打断 `working`、不向 `blocked` 强塞输入、不伪造状态。向用户同步只在里程碑、阻塞或用户需决策时进行，不每隔几分钟重复“还在准备”。

诚实说明不确定性：并发 parent 可在检查与创建间竞争，本 skill 不能保证严格全局配额。
