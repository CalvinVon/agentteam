# herdr-agent-orchestration

Herdr 里的多 agent 团队协作技能：角色边界、直接沟通、缺陷闭环、交付审核与可靠性兜底。

A Herdr skill for running a small agent team without a manager becoming the bottleneck — and without agents polling each other.

## 是什么

给 Herdr（herdr-core + herdr-app）里的 coding agent 团队一套可执行的协作约定：

- **角色分工**：项目经理管进度与交付，技术负责人管方案与架构（不写产品代码），研发管实现，测试管验收。
- **单线技术指挥**：技术指令只来自技术负责人；项目经理不直接指挥研发测试。
- **自决与升级**：职责内、可回滚、不花钱、不动别人的事自己包掉；只有影响方向、范围、承诺、成本或验收标准才升级。
- **消息驱动**：成员靠 `hc send` 汇报，不互相计时等待；失败由 Core 通知父级转发。
- **缺陷闭环**：`todo → done → resolve / reopen / block / reject`，每步带证据，关闭权分离。
- **交付审核**：文件发布到办公室信息墙与工位档案袋；审核用唯一 `review.path.<UUID>` 与真实等待，取消不算批准。
- **对用户说人话**：决策请求必须过 ELI5 自检（背景、现状、选项影响与成本、推荐、业界参照、不决定的后果）。

## 安装

```bash
git clone https://github.com/<you>/herdr-agent-orchestration.git
ln -s "$PWD/herdr-agent-orchestration" ~/.agents/skills/herdr-agent-orchestration
```

技能从仓库根目录读取 `SKILL.md`，`references/` 按需加载。

依赖：

- `herdr-core`（`hc`）与 Herdr App；
- Python 3（团队注册表）；
- Node.js 20+（漏报监听脚本）。

## 组成

| 路径 | 内容 |
|---|---|
| `SKILL.md` | 入口：责任边界、派遣门禁、注册表、安全底线 |
| `references/roles.md` | 四角色提示、用户覆盖、成员更新 |
| `references/collaboration.md` | 自决与升级、技术信息路由、缺陷闭环、决策模板 |
| `references/deliverables-review.md` | 交付发布、唯一审核交接、批准边界 |
| `references/dispatch.md` | 选人、复用、新建、布局、结果收集 |
| `references/harnesses.md` | harness 选择、技术负责人 Astra 门禁 |
| `references/team-display.md` | 角色标签与标签页命名 |
| `references/services.md` | 开发服务启动、复用与可见性 |
| `scripts/team_registry.py` | 团队元数据持久化与实时核验 |
| `scripts/relay_watch.mjs` | 只读漏报监听：结束未汇报、团队停摆、全员阻塞时提醒父级（默认 600 秒无人在工作时提醒，`--stall 0` 关闭） |
| `docs/solutions/` | 复盘：这套规则为什么长成这样 |
| `docs/pitfalls.md` | 已知的坑与对应修法 |
| `docs/diagrams/` | 缺陷闭环与消息驱动机制图 |

## 延伸阅读

- [协作规则复盘](docs/solutions/2026-11-24-agent-team-collaboration-retrospective.md)：这些规则是怎么被真实失败逼出来的
- [Agent 状态语义](docs/solutions/2026-11-24-agent-state-semantics.md)：`done`、`blocked`、等待与漏报
- [Herdr App mod 经验](docs/solutions/2026-11-24-herdr-app-mod-practices.md)：抽屉、悬停、渲染与验证
- [侧边 agent 的触发与布局](docs/solutions/2026-11-24-side-agent-trigger-and-layout.md)：协调者留左半、子 agent 竖排
- [角色用什么模型](docs/solutions/2026-11-24-model-routing-decisions.md)：技术负责人固定强档
- [交付物数据模型](docs/solutions/2026-11-24-artifact-display-data-model.md)：发布记录、身份与墙面展示
- [已知的坑](docs/pitfalls.md)

## 设计取舍

- 不让项目经理成为唯一沟通口：技术问题归技术负责人，成员直接协作。
- 也不让技术负责人成为新的唯一中转：日常实现、复现、复测仍同行直连。
- 不做秒级轮询：`hc wait --children any/all` 一次收束；失败靠 Core 通知。
- 不用聊天当状态机：状态与证据写进任务或交付记录。
- 关闭权分离：研发不能自己宣布验收通过；业务口径只能由用户或其授权角色裁定。

## 测试

```bash
python3 -m unittest discover -s tests -q
node --test tests/relay-watch.test.mjs
```

## 状态图

- `docs/diagrams/defect-loop.html` — 缺陷与验收闭环
- `docs/diagrams/message-loop.html` — 消息驱动与漏报兜底

## License

MIT
