---
name: herdr-agent-orchestration
description: Route and manage visible Herdr App child agents and sessions by task, harness, tools, permissions, and context. Use when the user asks to open, create, dispatch, reuse, or manage a side agent, or continue work with an existing Herdr agent team, including “在侧边打开 agent”, “侧边派遣 agent”, “复用团队”, and later tasks for assigned agents. Also use for Herdr child-agent delegation, lifecycle, capacity, or harness selection. Do not use for ordinary terminal layout or non-Herdr internal subagents.
---

# Herdr agent orchestration

只协调当前 parent 拥有的 Herdr Core child，按实际能力选 harness，限制扇出并保持上下文隔离。本 skill 是协作约定，不是全局/原子资源限制。

## 进入与上下文

用户要求在侧边打开、创建、派遣或复用 agent/session，即使未提 Herdr、任务很小，也按发起本次对话的 `HC_TERMINAL_ID` 对应 terminal 所属 Tab 中的**可见 Core child**处理。明确要求新建/复用时遵从；否则优先适任已有成员。任务可从上下文确定就沿用，仅要求开会话则留待输入。

显式侧边请求、独立并行工作、专门能力或上下文隔离可触发委派；普通终端布局和非 Herdr 内部 subagent 不适用。

1. 无 `HC_TERMINAL_ID` 时，不假装已附着用户会话执行 Core 命令；旧代 Herdr 转用 `herdr` skill，否则报告 Core 上下文缺失。
2. 读取安装版本的 `herdr-core --skill`、`herdr-app --skill`；检查 `hc templates`、`hc ls`，展示时检查 `herdr-app ls`。
3. 用 `HC_TERMINAL_ID` 和 `herdr-app ls` 解析发起 terminal 所属 space/tab/pane，只用真实 ID，不凭用户前台窗口、侧栏顺序、cwd 或焦点猜目标；未被要求不创建 space/tab。
4. 尊重用户指定的 harness、模型、范围、权限；后续用户分工/流程变更覆盖默认约定，适用安全与授权边界不变。

创建、展示、复用和布局默认保持用户当前窗口、选中 Tab 与键盘焦点。只有用户明确要求“切换到/聚焦/激活”目标时才调用 `space.select`、`tab.select`、`pane.focus` 或 `agent.focus`；“打开/创建/确保存在”本身不要求激活。不要先切过去再恢复协调者或旧焦点，用户可能已切到别处。先检查 `herdr-app commands` 是否支持显式目标和 `focus: false`；不支持时保留后台进程并报告展示限制，不用切焦点绕过，也不回退到用户前台 pane。

入口只读一次；references 按当前动作加载，已读且未变不逐轮重读。首次角色交接只附所需角色与共用通信契约，后续仅传批次变化、证据定位和下一动作，不重贴完整规则或历史。

## 核心责任边界

协调主 agent 默认担任 TL，按需组队。复杂项目或需要独立架构评审时可拆分产品与技术职责，仍遵守容量、模型和权限门禁。分工调整不改变 Core 归属、持久身份、工作权限或正式首链四方的独立要求。

- **TL** 协调进度、依赖、资源与交付，跟踪里程碑与延期影响。可管理团队注册表与布局，不代定产品范围或技术方案，不指挥实现或测试手段，不代签验收。依据任务记录与责任成员结论掌握进度，不索要实现上下文；仅为核实已声明交付/阻塞是否存在时最小读取屏幕，不涉入实现判断。
- **产品技术负责人**在已定目标内澄清产品范围和验收条件，设计技术方案、架构与接口。产品范围、验收条件与技术方案分别记录依据，不接管实现或独立验收。
- **研发**仅对按照约定方案实现负责，包括实现正确性、缺陷修复与自检；方案内细节自行决定，产品疑问或方案变更交产品技术负责人。自检不等于最终验收。
- **独立 QA** 负责测试并独立签发验收结论，掌握测试设计、用例、环境、工具、设备、账号、数据、脚本、执行、复现、回归和证据。授权内自行处理测试问题，不擅改产品代码、不为进度降低标准。

各角色均可在职责内直接与用户沟通、交付结果、澄清或请求必要决定，无需其他角色许可或转述。业务批准及已定目标、范围或验收标准的变更由用户决定。默认独立推进，只有必要交接、无法自解的依赖或用户决定才沟通，禁止纯回执和重复汇报。

**持续推进与停止条件**：任务未完成且授权内仍可行动，就继续；“排除一个假设/证据不足”不是交付。真实依赖须明确所需证据、提供者、下一动作和解除条件，必要交付直接交下游，不以向用户展示代替交接。TL 负责接住无人推进的依赖；Herdr `done` 不等于任务完成。详见 [推进与必要交接](references/collaboration.md#推进与必要交接)。

**显式纳管的持久任务**：先读 [README 持久任务运行时](README.md#持久任务运行时独立实验)。以 SQLite 的 task/revision/epoch/run/delivery 为权威，原 Markdown 改为只读导出；通过任务 CLI 登记产物与交接、下游 claim 承接，不能再手动发送同一 outbox 意图。未纳管团队沿用原协议。宿主能力未知只进入明确核对，不把关闭自动能力当完成验收；用户暂停、取消及来源约束始终优先。

**首次分配角色、生成任务 prompt 或用户修改已有成员职责时**，读 [roles.md](references/roles.md)；只选所需角色，不自动建四人。它包含四角色短 prompt、用户覆盖及安全更新既有成员。

## 团队发现 → 复用 → 创建

每次派遣（包括压缩上下文后和后续任务）先读注册表，再用 `hc ls`/`hc get` 核对当前 parent 的直接 child。持续职责不会随单次任务结束；同 tab 可见不代表归自己控制。

**实际选人、发送、新建、布局或处理容量前**，读 [dispatch.md](references/dispatch.md)，按完整门禁执行：

1. 所有 live 直接 child 均计入默认上限 **3**，包括 working/blocked/error/未知及普通进程；用户可明确改上限。
2. 优先匹配既有职责成员；仅在 live、`idle`/`done`、前台 harness 及角色/模型/实际 cwd/权限/工具/上下文相容时复用。状态本身不证明先前成功或无待审批。
3. 仅明确新建、无适任成员或具体隔离边界时新建；适任成员忙时保留任务，依主动汇报及事件机制重查，确需并行容量除外；不凭角色顺序制造等待，真实依赖按推进与必要交接处理。
4. 不中断执行、不向 `blocked` 强塞输入；已请求结果与必要依赖消息按 dispatch 的“结果回传”规则处理，不因接收方 working 一律搁置。启动/发送超时或结果不明先查 `hc get`，需要 `hc read` 时遵守上述 TL 最小读取边界，不盲重试。
5. 按职责域交接任务、授权文件/只读范围、预期证据、真实 parent/必要 peer 地址；TL 可直接交接进度安排与既定任务，研发按方案自主实现，独立 QA 自行组织验收。默认禁止再开 subagent，除非 parent 明确委派。
6. 发起 terminal 所属 Tab 中优先协调者左半、child 右侧竖排，保留无关 pane 和用户当前焦点；不能安全定位则保留运行并报告展示限制。

**选择或核验 harness/模型（含复用成员）时**，读 [harnesses.md](references/harnesses.md) 和 [tool-routing.md](references/tool-routing.md)，按任务角色核对实际可用的 MCP 和 Skill。安装/template 不等于能力；产品技术负责人及拆分后的技术负责人未指定模型时选择已验证的 Astra 候选，核验实际访问与会话模型，不静默降级，不自动切换/重启既有成员。

## 团队注册表

`<skill-dir>` 是本 skill 安装目录；脚本入口为 `scripts/team_registry.py`。每次 dispatch 前执行 `list`，结合实时 Core 信息检查 JSON：

```bash
python3 <skill-dir>/scripts/team_registry.py list
python3 <skill-dir>/scripts/team_registry.py upsert <address> --role '<responsibility>'
python3 <skill-dir>/scripts/team_registry.py remove <address>
```

已绑定 `HERDR_TASK_PROJECT` 的本机 Herdr 项目走 [项目成员登记与回收](references/dispatch.md#项目成员登记与回收)。先核 `list`，再以 `prepare` 选人。只有 `create` 可按原授权调用一次注册表 `launch`，用其实际返回的地址和原单 `upsert --launch`。不要另跑 `hc run` 后凭标签认领。`reuse` 仍需核实际能力，`wait` 保留待办，`reconcile` 先核原单。不得清空环境变量绕过检查。项目成员保留原登记，禁止用 `remove` 清历史。

- **注册表失败不是空团队**：先报告并解决，再创建或派遣 worker。
- 创建后或识别到已核验用户角色的 owned child 后立即 `upsert`；适用时附已知 `--model`、`--permissions`、`--tools`、`--retention`。
- 注册表职责串只写责任与边界，不写“向某人汇总”等汇报链；实际协作按事项归属，不绑定某个旧地址。
- harness 身份尚未上报时，ready 后重复 upsert；职责/约束改变时更新。创建后登记失败要保留 child 并报告，不另开一个。
- 脚本按 live Core/parent/terminal 创建身份隔离，仅存本地用户状态目录的团队元数据，不记 prompt、秘密或会话内容；记录不保存进程/对话，也不授予发送权限。
- 缺失、退出、被替换或归属不符的成员不可用，不认领/复活；既有成员角色不明时先调查，不凭名字猜。
- 成员被替代且旧 terminal 已不存在时，核验新成员确实在用后移除旧记录，保留至少一条当前成员，避免永久不可用噪声。其他记录仅在明确清理并确认 terminal 已移除后 `remove`；该命令只删记录，不删除 terminal，也不授权为清记录而终止成员。

**赋予/变更角色或核验展示时**，读 [team-display.md](references/team-display.md)：设置授权目标的 `role` label，核验列表/header 和显式 ID 的 tab rename，处理共享 tab、去重及用户标题。变更注册表角色前保留旧角色/标题。

## 直接协作与用户决定

授权成员按职责直接联系已核验 peer；产品与技术方案问题找产品技术负责人，实现与修复找研发，测试与验收找独立 QA，进度及交付影响找 TL。通信统一按 [collaboration.md「消息预算与批次台账」](references/collaboration.md#消息预算与批次台账)：先更新既有台账，再按批次状态变化通知下一动作负责人；一条消息只含**状态 / 证据 / 需要对方做什么（无则无需回复）**，禁止纯回执和逐条编号核对。

普通消息默认同一发送者到同一接收人 ≤2 条/滚动 10 分钟、全队 ≤12 条/滚动小时；超额合并到已有里程碑，不设定时催发。新阻塞、风险和最终结果按协议例外处理，不因限流丢失必要交接；这是协作预算，不是运行时强制限制。

整个获派任务完成或出现新阻塞时主动报真实 parent 一次；与 TL 地址重合时合并，其他人只收影响其动作的变化。无新事实不发言、不索要回执、不用 `hc wait <peer>` 盯同行；失败通知去重、漏报核对与等待见 [同步责任](references/collaboration.md#同步责任)。

各角色均可直接与用户沟通各自职责内的事项；确需用户决定时，由责任成员用自己的真实交互工具直接问，不经其他角色许可、代答或重复审批。普通进度、已授权修复/复测不另求批准。
提问前按 [collaboration.md](references/collaboration.md) 决策请求格式自包含说明。
处理缺陷与复验时，遵守 [collaboration.md「缺陷与验收闭环」](references/collaboration.md#缺陷与验收闭环) 的状态、流转权与证据要求。

**首次建立直接沟通、准备提问或处理答复时**，读 [collaboration.md](references/collaboration.md)：通信预算、批次状态机、用户决定与版本绑定。后续只定位当前相关段落，不因每次发送重新加载所有 references；独立已授权工作继续，不干扰真实等待。

## 交付发布与审核

**完成约定方案、测试/验收报告等交付文件，或需要用户文档审核时**，读 [deliverables-review.md](references/deliverables-review.md) 再操作：

- 作者从自己的本地 terminal 用既有 `agent-publish.cjs pin` 发布完成文件，保留 id；同路径修订沿用发布，未变文件不重发，不代发布远程/他人路径。
- 发布只提供可见性；文本/Markdown 点击后用 Files，HTML 用默认应用，不代表批准或改变状态。
- 用户决定先遵循 [ELI5 决策规则](references/collaboration.md#决策请求必备格式)：30 秒可理解的短说明与必要选择；复杂事项先制作简短 HTML＋有助选择的图解，完整方案/日志只作可选依据，不默认打开长文件。按需复用 CompoundPowers `ce-diagram` 制图，不将插件变为运行时必需依赖。制作可委派受限 SubAgent，原责任人核对并亲自提问/签发。
- 文档审核只交可读决策简报和当前版本；`review.path.<UUID>` 使用已验证的宿主支持格式，尚未确认 HTML 支持时仅指向一屏 Markdown 简报并附 HTML 入口，不得回退为全文。紧接作者自己的真实交互提问并等待；label、文件打开和图解播放均不构成批准。
- 只有用户对指定材料/版本/范围的明确批准才构成授权；超时、取消、失败、无答复都不是。结束/明确取消后仅清本次唯一 key，不在等待中清理，不清别人；App 未观察到转换的残留报告人工检查。

## 服务、安全与清理

**任何角色启动或复用开发服务、预览服务、测试服务或其他持续运行的服务时**，读 [services.md](references/services.md)。谁启动/复用，谁负责核验就绪，并将服务 terminal 展示在发起项目已有 tab 的 layout 中；已有 pane 则复用，不能仅留在后台或只报 URL。用 `herdr-app ls` 核验实际窗格；无法展示时保留运行并明确报告限制。服务是普通进程，不注册成 agent，默认保留。

- 不凭 executable 名称承诺工具/认证/模型能力；不为启动 worker 扩权、抑制审批或绕过信任。不把“只读”prompt 当强制沙箱。
- 不重叠写入；隔离 worktree 只在需要且获任务授权时使用。提示中的权限/递归限制只是协作约定。
- 默认保留团队；仅用户明确要求清理或明确指定一次性时移除 owned child，不为腾容量毁掉保留成员。不得 kill 用户 Core、parent、其他 agent/会话或其他服务。
- 不伪造用户输入、审批、状态或未核验证据；能力、发布、展示、清理失败如实报告。

## 报告

用用户语言报告变化：状态/实际影响、证据链接、下一动作或所需决定；每轮默认最多 6 行、300 个汉字（链接不计），必要用户决策按决策请求格式。无变化不输出，不倒日志、重贴台账或复述历史。

TL 汇总项目进度、依赖、交付与延期影响，依据责任成员结论和证据，不代作产品、技术或验收结论；各角色直接交付职责内结果、处理必要提问/审核。原交付/任务记录保存材料版本、决定和条件并同步影响；有助理解时注明成员及复用/新建。能力、可见性和容量限制说明实际影响。

等待前按 [同步责任](references/collaboration.md#同步责任) 核验具体待交付任务、执行者与可达的解除条件；后台 job 存活本身不是等待理由。`hc events`、relay watcher、日志跟随及服务不进入交付等待；仅有这些后台进程时结束当前回合，不调用宿主通用 wait。临时监听由创建者在任务结束/取消时清理，保留成员和产品服务。`done` 不自动通知也不证明任务完成；最终结果主动报 parent，失败通知去重后仅转告需行动者。

诚实说明不确定性：并发 parent 可在检查与创建间竞争，本 skill 不能保证严格全局配额。
