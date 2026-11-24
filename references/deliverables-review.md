# 交付发布与真实审核

完成约定交付文件、替换发布记录或确需用户审阅文档时读取。普通沟通和决定去重见 [collaboration.md](collaboration.md)。发布使交付可见；只有实际需要用户决定时才发起审核。

## 发布到 office

作者完成用户要求的技术方案、测试/验收报告或其他约定文档后，在**自己的本地 Herdr terminal** 发布这个已完成文件：

```bash
node ~/.config/herdr-app/mods/agent-office/agent-publish.cjs pin --title "技术方案 / 测试验收报告" --file "/absolute/path/to/deliverable.md"
```

替换成真实标题、绝对路径；保持 `HC_TERMINAL_ID` 不变，供发布器核验作者 terminal 创建身份、项目和工位。发布器只支持本地：不得传远程路径，不得用本地发布器代其他成员发布。

- 只发布约定交付物，不发布任意仓库文件、聊天或终端日志。
- 将返回的 publication `id` 保存在交付记录；向项目经理交接时包含标题、路径、id。
- 失败时报告实际失败与路径，不宣称已上墙。墙面和经核验作者的黄色工位文件袋展示同一文件；无独立工位的 child 使用经核验 parent 的工位。
- 文件只在用户点击后打开：文本/Markdown 用 Files，HTML 用系统默认应用。
- 发布本身不是审核请求、批准或修改 agent 状态的理由，不替代作者真实等待或用户明确答复。

## 发布去重与替换

未变交付物不逐轮重发，保留原 id；同路径修订文件可通过已有发布访问。改用新路径时仅发布替代文件一次；确认旧记录不再需要后才移除：

```bash
node ~/.config/herdr-app/mods/agent-office/agent-publish.cjs remove --room <returned-roomKey> --id <old-id>
```

使用真实返回的 roomKey/id。移除发布记录不删除源文件。

## 发起唯一文档审核

责任作者直接在自己的 terminal 发起，无需项目经理额外派发或许可；项目经理跟踪待决项、依赖和结果，不代发布别人的路径、不代用户回答、不重复提问。技术协调/评审也须守职责权限，不能绕过确需用户审阅的流程。

1. 先保存完整 Markdown 材料，在既有交付/任务记录中标明当前版本，确定**该 terminal 所在机器**的绝对路径，并按上节发布完成文件。
2. 仅为一次真实用户审核生成全新随机 UUID v4，记住完整 key `review.path.<UUID>`。即使路径相同也不得复用 key。替换以下 UUID 与路径后发布 label：

   ```bash
   hc label "$HC_TERMINAL_ID" "review.path.<UUID>=<absolute Markdown path>"
   ```

3. 紧接着用作者**自己的真实交互提问/审批工具**询问准备好的问题，明确材料/版本、推荐方案及实际影响，请求批准或修改，并实际等待用户回答。

Files/NeedsYou 流程依赖有效 label 和真实交互造成的 `blocked` 等待；label 自身不会创建等待或改变状态。不得伪造 `blocked`/`NeedsYou` 来打开 Files。旧 key `review.path` 不是审核请求，不展示、也不自动清理。

## 答复、失败与权限底线

只接受用户对已标识材料/版本及范围的**明确批准**，将决定和条件保留在原记录。修改意见、取消、超时、失败、工具不可用或无答复均不是批准；报告实际结果，不把依赖工作当作已获批继续。

发布失败或展示无法打开时，报告失败并提供可定位文件的路径，不宣称发布/展示成功。不得伪造阻塞、代用户发输入、自动批准，或修改权限、其他成员及其工作。

## 结束与清理

审核结束或明确取消后，以 finally 风格清理**本次唯一 key**：

```bash
hc label "$HC_TERMINAL_ID" "review.path.<UUID>="
```

- 不复用、不清除其他 key；等待中不移除本次 key，agent 状态交给正常生命周期。
- App 也会观察真实 `blocked` → 非 `blocked` 转换并清除此唯一 key，涵盖取消使作者来不及清理的情形。
- 清理失败须报告。若 App 当时未运行或无法观察状态转换，它无法推断残留请求已结束；报告并留待人工检查，不自动移除。
