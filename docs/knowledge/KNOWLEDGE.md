# 项目知识库

长期参考随协作协议和代码维护；历史问题复盘见 `../solutions/`，具体实施方案见 `../plans/`。

## Architecture

- [AgentTeam 共享任务看板与按需唤醒](agentteam-shared-board.md) 是任务进度、专业交接、通知和协调唤醒的唯一现行技术方案。[固定业务线、共享设计师与临时研究员](agentteam-shared-board.md#固定业务线共享设计师与临时研究员)列出上下文隔离、预算、回收和验收路线。其余架构条目为背景参考。

### 产品方向与跨宿主参考

- [AgentTeam 产品定位与双入口组队](agentteam-product-model.md) 说明 Lead 入口、Team、Quick / Swarm / Project 选型、常驻与临时角色、研究成果复用和研发优先级。
- [AgentTeam 多方调研与宿主能力对照](agentteam-host-comparison.md) — Alma Lead、Alma Swarm 与 AgentTeam 的分工、唤醒和验收差异，以及 Codex、Claude Code、agy、Herdr、A2A、ACP 和 LangGraph 的能力边界。
- [AgentTeam 跨宿主通信与唤醒](agentteam-cross-host-communication.md) — 讨论收件箱、会话绑定、原生通知和受管回合的实现选项与验证场景，不修改现行合同。

### 既有协作与架构背景

- [Agent Team 协作机制与 HTML 导览](agent-team-collaboration.md) — 八份 HTML 的统一入口、五类职责、交接/验收、失败回退与问题档案；标明旧图冲突及设计/实现/验收边界。
- [独立协调者与 Agent 间通信](coordinator-and-agent-communication.md) — OMP 通用主 Agent 与独立 PM 的职责取舍、Agent Hub 可借鉴机制及一次引介后直连的协议/实现/验收边界。
- [Agent 与用户的沟通模式](agent-user-communication.md) — 单入口与成员直达的优劣、适用条件、统一决策记录及 orchestrator 编排建议；区分现行协议与待落地能力。
- [任务中心化 Team 架构](task-centric-team-architecture.md) — 按后续产品分工维护责任与执行分离、Worker 复用、多条件等待和上下文隔离；保留 TC16 历史证据与旧线框入口，不代替当前验收。
