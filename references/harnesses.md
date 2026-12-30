# Harness 与模型选择

创建成员、变更 harness/模型，或核验待复用成员能力时读取；产品技术负责人及拆分后承担技术方案的技术负责人均须遵守下述 Astra 门禁。

## 选择顺序与能力核验

先明确任务实际 cwd、交付物、工具、写权限、模型约束及是否需要干净会话。先查 `hc templates`，检查相关 template 与安装版本 CLI 帮助。

1. 用户明确选择的 harness/模型优先。
2. 否则优先适任的已有 template，或满足要求的当前 parent harness；仍须遵守技术方案负责人的模型规则。
3. 仅因具体已验证能力或已配置偏好，才选择其他已安装 harness。除下述 Astra 门禁外，不编造任务到品牌/模型的排名。
4. 除用户或任务需要外，保留 harness 的正常模型与权限。

创建本 skill 时曾观察到 `omp`、`codex`、`claude`、`pi`、`opencode`、`gemini`；安装和版本会变，重新核对所选 executable。当时本地 `hc templates` 为空也不是当前结论，每次重新发现。

安装命令只证明可执行文件可用，不证明认证、模型访问、MCP 连接、浏览器访问或会话就绪。按实际配置/运行会话核验所需能力；未知时报告缺口，不捏造工具或模型。template 仅配置命令和开场指令，不是能力注册表或安装器；不得因派遣安装、改写或覆盖 template。

## 技术方案负责人的 Astra 门禁

- 优先适合实际任务、经验证的强 Astra 级模型；用户未指定模型时，选择已验证 Astra 候选，优先本地已配置且可用的路由。用户明确指定其他模型时遵从用户。
- OMP 要查当前 catalog 的**精确 provider/model ID**，验证认证与实际访问，再验证会话实际使用模型。仅 catalog 条目不能证明访问或会话身份。
- `magpie/auto/gpt-6-astra` 是已知候选，不代表当前可用或能在其他 harness 使用；能力须在所选 harness/会话验证，不假定可移植。
- 复用已有技术方案负责人前，也核验其实际会话模型符合适用要求。未验证/不可用时保留会话，报告并解决缺口后再派依赖该能力的任务，不静默退回普通模型。
- 不修改全局配置，不自动切换或重启正在运行的成员。

## 技术方案负责人的交互形态

- 技术方案负责人需要长期参与讨论、答疑和交接，优先选择**支持侧边持续交互对话**的 harness，例如 `codex --no-daemon`、`omp`、`claude`；选择依据是能在 Herdr 侧边 pane 里持续收发消息、可恢复会话，而不是一次性脚本。
- 不使用 print/headless 模式启动技术方案负责人；只读判定用交互式只读权限，不能用"只读提示词"冒充沙箱。
- 长任务避免启用没有明确完成条件的 goal/自动继续模式：它会反复自唤醒并产生无进展回合（本机 OMP 实测过）。若使用 OMP，先给出可判定的完成条件，或改成等待具体事件。
- 无论选哪个 harness，仍须满足上面的 Astra 模型门禁，并在注册表记录实际 harness 与模型、核验会话身份；不得因换 harness 降低模型档位。

## 各 CLI 注意

| Harness | 可见交互 worker 的规则 |
| --- | --- |
| OMP / Claude / Pi / Gemini | 支持交互式位置参数初始 prompt；以已安装 `--help` 确认当前语法，不用 print/headless 模式。 |
| Codex | 在 `hc` 下使用交互式 `codex --no-daemon`，让命令留在 Core。适当时可用 `--sandbox read-only`，但核验所需汇报通道仍可用。 |
| OpenCode | 位置参数是项目路径；初始任务使用交互式 `--prompt`，不把任务文本当项目路径。 |

## 权限与外部工具

“只读”等角色提示不构成沙箱。要求强制只读时，用已验证且允许必要汇报的 harness/runtime 限制；否则不得宣称强制隔离。

浏览器、手机、MCP 或外部服务任务，必须核验所选 harness 的具体工具和访问能力；executable 名称不保证这些能力。不得为启动 worker 扩权、压制审批或绕过信任边界。

## 持久任务的能力证据

按原生宿主及版本分别登记 session identity、natural end、user stop、instruction stream、before-tool 和 resume 的 confirmed/unknown/unsupported 与探针来源。Core 创建身份只证明终端归属，原生会话必须有 hook/CLI 的精确 ID；OMP 的 aborted 只证明中断，不能仅凭 errorMessage 断言真实用户操作。启动 prompt、Core 输入与人类输入的来源缺口必须保留。

工具前门禁须在执行时读取最新 task revision/control_epoch、暂停与取消状态；仅提示词或合成拦截探针不证明产品接线完成。普通 shell、MCP、浏览器/电脑桥及 Codex 分别核验，不能由一条 bash 拦截推及全部工具。能力不全时自动接续关闭并保留具体核对责任人；这不是完整功能验收。恢复命令使用明确 session ID，不使用 latest/restore 猜测，不自动重启现有成员。
