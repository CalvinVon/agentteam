# Herdr 默认角色与工具路由

用户为具体任务指定的角色和工具优先。创建或复用会话时，先确定本次职责，再核对 harness、Magpie 分配、项目插件和会话启动参数。以下清单覆盖本团队管理的共享工具。

| Harness | 职责 | MCP | Magpie Skill |
|---|---|---|---|
| Pi | 主协调器 | CooperMCP、`dc_openapi_mcp_server`、DDP、wendao | `herdr-agent-orchestration`、`herdr`、`epower-integration-release` |
| OMP | 代码实现 | gitnexus、Figma、`mastergo-magic-mcp` | `mini-program-build`、`ego-browser`、`frontend-render-diff-visualizer` |
| Claude Code | 代码实现、技术产品顾问 | 实现与 OMP 相同，顾问上传文档时加 CooperMCP | 实现与 OMP 相同，顾问加 `human-writing`、`html-ppt`、`source-evidence-visualizer` |
| Codex | 设计、代码审查 | gitnexus、Figma、`mastergo-magic-mcp` | `design-taste-frontend`、`color-for-designers`、`ui-ux-pro-max`、`huashu-design`、`product-design-pen-collaboration`、`source-evidence-visualizer`、`frontend-render-diff-visualizer`、`ego-browser` |

- DDP 和 wendao 在 Magpie 库中只分配给 Pi。OE、omega 按既有分配保留，Pi 除外。核对插件声明的额外服务器，例如 Claude Code 的 DDP 插件。
- Claude Code 顾问上传文档时，在启动命令中加 `--mcp-config ~/.claude/herdr-advisor-mcp.json`。确认配置存在且 CooperMCP 可用，再安排上传任务。实现会话使用默认启动方式。Magpie 的 Skill 分配以客户端为单位，Claude Code 根据本次角色选择使用的技能。
- 用 `magpie-skills` 按需加载已分配的共享技能。`iphone-use`、`phone-harness`、`luy-drn-adapt` 随真机任务分配，`iphone-use-setup` 用于设备配置。按任务开放 `pencil` 和 `shadcn`。项目自带技能继续由项目配置提供。
- 修改路由时使用 `magpie library mcp agents` 或 `magpie library skill agents`。这两个命令设置完整客户端列表，更新前先读取现有分配并保留本次范围之外的客户端。修改后核对 Magpie 库和目标会话的实际可用工具。
