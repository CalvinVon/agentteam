---
title: Herdr Agent Team 独立实验与模块化观测
date: 2026-11-25
status: proposed
execution_mode: legacy
source: 本期独立实验 Herdr Agent Team；不改造或结合 CompoundPowers；Web 模块设计考虑未来并入插件主界面；memory 暂停
---

# Herdr Agent Team 独立实验与模块化观测

## Summary

本期在 herdr-agent-orchestration 项目内独立实验当前 Herdr Agent Team 方案，并建设只读观测 Web，验证团队通信、任务推进与成本是否可追溯。现有团队运行规则继续由 Herdr 与当前编排脚本承担；观测层不新增调度器，不控制 agent。

独立本地服务采集 Herdr 状态与 OMP/Codex 日志，写自己的 SQLite，通过 HTTP/SSE 提供真实实时与历史视图。Web 分离页面模块与独立运行外壳，未来可迁入 CompoundPowers 插件主 Web；本期不改、调用或依赖其 Gateway、事件库、鉴权、Kanban、发布链路，也不实施迁移适配。Memory 不在本期范围。

## Requirements

- R1：按团队、时间、角色和具体会话查看谁向谁通信多少次，计数可钻取证据。
- R2：区分发送尝试、宿主接受输入、开始工作与接收侧可见；汇报无可靠类型时保持未分类。
- R3：分别统计用户提问请求数、题目数和审批；回答、取消、未知不混淆。
- R4：展示当前任务、最近动作/结果、下一步和等待对象，逐字段注明来源和时间。
- R5：展示会话/角色/任务用量及有来源的费用；无法归因的消耗单列。
- R6：实时与历史共用本实验账本；重启不重复计数，缺口可见。
- R7：只读团队，不发送消息、不控制终端、不自动催办、不展示私有推理。
- R9：页面模块不绑定独立外壳的全局路由、导航、服务地址或全局样式；未来可由 CompoundPowers 主 Web 承载。本期独立启动与验收。

R8（memory）暂停。未来合并不是本期交付项，也不是本期前置条件。

## Scope Boundaries

源码归属本期实验仓 `herdr-agent-orchestration`。允许新增本地观测服务和独立 Web 入口；不改 CompoundPowers 源码、安装副本、配置、数据库或接口，不复活其旧 UI，不要求确认未来主 Web 接收仓。

当前只读观测目标保持：不顺带重写已有 Agent Team 协作、恢复或派发能力，不引入 LangGraph、执行协调器、质量评分、自动语义总结。远端日志不可达时显示覆盖不足。

## Context & Research

| 来源 | 核验事实 | 设计后果 |
|---|---|---|
| hc 0.1.18 schema | events.subscribe 仅 children_of/labels/terminal，快照后事实变化；missed 后新快照 | 无历史回放；断连不补造通信 |
| 真实 t19m 订阅 | seq、address、created_ms、parent、labels、foreground | 可关联终端，seq 不假设跨 core 稳定 |
| SendResult | turn、started、status、wait | started 不等于已读或业务完成 |
| OMP 固定 89 行样本 | 31 对 start/result ID 匹配，部分 eval 参数在 assistant.toolCall.arguments | 不能仅解析 start.args |
| Codex 固定 254 行样本 | 24 对 function_call/output，同时有其他工具类型和重复表示 | 以原生调用身份去重 |
| usage | OMP 记录级和辅助 usage；Codex 累计与单次记录并存 | 分来源统计，不能直接相加；OMP cost 只称日志记录费用 |
| 提问/审批、eval-send | 缺实际闭环正例 | 实施时补隔离样本，未支持来源公开缺口 |
| Node | v24.19.0 可导出 node:sqlite DatabaseSync | 本机可用标准库 SQLite，无需新增数据库依赖 |

现有 watcher 首次发现/替换文件跳 EOF，只采直属存活 OMP 与 bash.command，未核验发送结果，不能直接作为历史账本。此前 CompoundPowers 文档调查仅作为未来边界背景，不是本期运行契约；其 Web 交接 pending 不阻塞本实验。

## Key Technical Decisions

| 模块 | 本期职责 | 未来可替换边界 |
|---|---|---|
| 采集与归一化 | Herdr 状态、宿主日志、调用关联、覆盖诊断 | 后续由目标平台接入，现阶段无对应适配 |
| 实验存储与查询 | SQLite、增量游标、幂等事件、统计、HTTP/SSE | 明确 JSON 数据契约，不让页面依赖 SQL/文件路径 |
| 团队页面模块 | 成员卡、矩阵、时间线、提问、用量、证据详情 | 接收数据客户端、选择状态和导航回调，不拥有主站导航 |
| 独立运行外壳 | 本期入口、服务地址、URL 同步、连接状态、基础主题 | 合并时由插件主 Web 替换，不搬第二套主导航 |

采用 Node + node:sqlite、本地 HTTP/SSE、原生 ES modules；暂不增加通用插件 SDK、微前端、动态加载器或多后端接口层。页面模块只暴露实际用到的挂载/卸载、数据读取/订阅及选择变更边界，命名空间 CSS 与根容器内渲染避免污染外部页面。框架迁移若未来需要，另行评估，不承诺零改动合并。

## Architecture

Herdr 只读订阅 + OMP/Codex 文件 → 采集/归一化 → 实验 SQLite → 本地 HTTP/SSE → 数据客户端 → 团队页面模块；独立外壳提供 URL 状态与查看入口。

事件保留 event_id、来源记录 ID、文件代际/偏移、发生/观察时间、团队、会话、终端创建身份、发送者/接收者、类型、证据级别与 evidence_ref。身份缺失保持未知，不按 cwd/角色名强行合并。终端身份由 core/机器、address、created_ms 组成；角色按有效时间绑定，恢复关系须有证据。

一次可证实发送算一次；工具结果与接收记录补充观察，两次相同正文不同调用仍算两次。无稳定跨端键不自动合并：发送侧计数、接收侧列未关联观察；动态命令或循环不能根据字符串次数伪造精确统计。后续动作只显示关联，不宣称因果。

原始事件写入与游标前移同事务；完整行才提交，部分行等待，损坏行记录诊断。文件替换/截断记录代际和缺口，按原生记录 ID 幂等恢复；无稳定身份时保留歧义。SSE 用实验数据库事件游标续传，持久化后才发布；Herdr missed 和浏览器断线分开处理，新快照不填补中间历史。

usage 区分单次与累计，累计归零建立新计量段；缓存/推理子项不重复加到总量。辅助调用重叠未证实时分列。没有可靠价格显示不可用，不冒充账单。

仅监听 loopback，限制 Host/Origin 与服务端登记来源；客户端不能传任意路径读取文件。默认显示脱敏摘要及证据引用，原文按明确来源范围授权查看；不移植 CompoundPowers 的权限实现。日志、数据库和配置均归实验数据目录，停止服务不影响 agent。

## UX Design

本期独立页面顶部选择团队、时间范围与实时跟随，显示覆盖状态；正文依次是成员任务/动作/下一步、通信矩阵、汇报/提问/用量时间线。点击计数打开同一数据源的明细与证据抽屉。done 表示回合结束，未知与零分开；提问请求与题目数分开，取消不是已回答。

团队页面模块不读写 window.location、不注册全局快捷键、不硬编码端口和宿主路由；独立外壳负责 URL 序列化与前进后退，将选择状态传入模块。模块发出选择事件，未来主 Web 可接入自己的路由。卸载清理订阅和监听；样式限定在模块根下，颜色/间距通过少量 CSS 变量覆盖。保持键盘访问和窄屏布局。

现有 Herdr Office 仅可增加本实验页面的查看链接，未来替换目标即可；本期不改其布局和团队控制行为。是否添加链接须验证当前支持的原生入口，独立页面本身不能依赖 Office 存活。

## Implementation Units

所有文件相对本期实验仓；`observatory/` 为新目录。实施完成后更新 README，不触碰 CompoundPowers。

### U1. 通信证据纵向链路

**Goal / Acceptance:** R1、R2、R6、R7。导入真实脱敏样本，计数可查证；重启/重导不增加计数。

**Dependencies:** 无。**Files:** `observatory/collector.mjs`、`normalize.mjs`、`store.mjs`、`server.mjs`、`test/communication.test.mjs`。

**Approach:** 来源 allowlist、身份绑定、调用结果关联，SQLite 持久化与查询；先 OMP 后 Codex，共用规范化契约。

**Test scenarios:** TC1 [happy] 发送及结果重复导入仍一次；TC2 [edge] 同正文不同调用算两次；TC3 [error] 写入/游标中断恢复不重复；TC4 [edge] 无关联键接收记录不加总，动态脚本列候选。

**Verification:** `node --test observatory/test/communication.test.mjs`；真实脱敏来源逐项对账。Runtime route：none，V-level：数据集成。

### U2. 实时、提问、用量与覆盖恢复

**Goal / Acceptance:** R3、R5、R6。提问和用量有来源，截断/替换/断连不静默丢失。

**Dependencies:** U1。**Files:** 修改 U1 模块；新增 `observatory/test/recovery.test.mjs`、`usage-questions.test.mjs`。

**Approach:** 单次/累计用量分开，工具调用 ID 关联问答；缺宿主事件显示 unsupported；实现 SQLite 游标与 SSE 重连，不询问或发送消息给团队。

**Test scenarios:** TC1 [happy] 一次表单多题与回答关联；TC2 [edge] 取消/无结果不是已回答；TC3 [edge] 累计回退不产生负用量；TC4 [error] 文件截断/部分行/替换保持诊断；TC5 [integration] SSE 续传及 missed 缺口可见。

**Verification:** `node --test observatory/test/recovery.test.mjs observatory/test/usage-questions.test.mjs`；隔离数据源验证异常，不重启真实团队。Runtime route：none，V-level：数据集成。

### U3. 模块化 Web 与独立实验验收

**Goal / Acceptance:** R1—R7、R9。独立页面完成团队→矩阵→证据→历史复盘，模块可在简单不同外壳中挂载与卸载。

**Dependencies:** U2；不依赖 CompoundPowers 或其接收仓。

**Files:** `observatory/web/index.html`、`shell.mjs`、`client.mjs`、`team-view.mjs`、`team-view.css`；`observatory/test/views.test.mjs`；本仓 `README.md`。不为迁移添加未使用的适配文件。

**Approach:** shell 负责 URL/入口和连接设置，client 负责 HTTP/SSE，team-view 只接数据与选择事件。落实上述 UX 及空态；一次性嵌入检查验证容器隔离、卸载无残留和宿主路由不被修改，不制作另一个生产宿主。

**Test scenarios:** TC1 [happy] 矩阵计数与明细一致；TC2 [edge] done/unknown 正确显示；TC3 [integration] 刷新与前进后退保持团队/时间/会话；TC4 [error] 断连/权限失败保留旧数据并标状态；TC5 [integration] 换容器挂载/卸载不残留监听、不污染宿主样式；TC6 [integration] Herdr 查看入口打开正确团队。

**Verification:** `node --test observatory/test/views.test.mjs`；浏览器实际走实时、历史、证据、窄屏和键盘流程，加 Herdr 查看入口验证。Runtime route：browser，V-level：端到端。静态检查不代替可视验收。

## Risks & Dependencies

- 日志缺失、动态 shell 和跨端关联不足限制精确计数，必须可见。
- 实际提问/审批与 eval-send 正例尚缺，实施时用隔离样本补齐；不支持不能宣称该来源验收完成。
- 模块化降低未来迁移耦合，但不保证框架、鉴权或数据协议零改动；未来合并另开任务。

## Documentation / Operational Notes

本期独立启动/停止及数据目录在 README 说明，发布仅为实验交付。常态采集不用模型，独立服务停机不影响团队。后续合并时再决定存储/接口映射、主 Web 路由和组件复用；本期不生成迁移实现，不要求 CompoundPowers 改动。

## Sources & References

- [现有团队身份登记](../../scripts/team_registry.py)
- 本机 Office 集成记录（个人环境参考，不随公开仓库发布；实验无需安装 Office mod）。
- 本机 hc schema/订阅、OMP 89 行与 Codex 254 行固定样本核验，以及 Node SQLite 导入检查。
- 此前 CompoundPowers 调查仅作未来背景；不构成本期依赖或验收标准。

方案检查：当前独立实验与未来合并已分离；R9 只约束模块边界，不要求实现集成。U1—U3 均归实验仓，无 CompoundPowers 文件变更或接收仓前置。Memory 暂停。本次只修订文档，未实施产品。
