# 服务启动与展示

适用于任何角色启动或复用的开发服务、预览服务、测试服务及其他持续运行的服务。谁启动/复用，谁负责就绪检查与 layout 展示，不因角色是测试、UI、运维或其他角色而省略。实现所需服务由研发处理，测试所需服务由测试在授权内处理；TL 只跟踪进度影响，不接管执行。

## 先发现与复用

先看 `hc ls`/`hc get`、日志及项目已有就绪/端口检查，核对项目、机器、实际 cwd，加上命令或端口，复用已验证适任的服务。名字相同或端口被占用，均不证明服务身份或可用性。冲突和启动结果不明时先检查再恢复，不重复启动、不杀其他服务腾端口。

## 持久启动与身份

```bash
hc run --bg --name <unique-name> --cwd <absolute-dir> -- <actual-command> <args>
```

远程工作加 `--on <machine>`，记录返回 terminal 地址及机器。不用 `--rm` 或自动 kill/remove 清理；必须跨启动成员退出存活时用 `--outlive-parent`。

服务是普通进程，不是 agent/团队成员：不伪造 `idle`、`done`、`NeedsYou`，不作为 agent 注册。它若是当前 parent 的 live 直接 child，仍计入 [dispatch.md](dispatch.md) 的容量。

## 日志与真实就绪

- `hc read <address>` 读取日志；用 `hc wait <address> --output <ready-text> --timeout <seconds>` 或项目已有就绪/端口检查核验实际可用。ready 必须来自服务实际检查；relay watcher 的 ready 来自事件流初始快照，不能用进程启动回复代替。
- 输出匹配只覆盖 wait 开始**以后**打印的文本；若启动信息已打印，检查已有日志/检查项。
- 普通生命周期 `hc wait <address>` 通常等进程退出，不是等就绪。超时、启动回复或 agent 状态均不能证明服务可用。
- 服务就绪后从交付等待对象中排除；不能因为它仍在运行就调用宿主通用 wait 或等待所有后台 job 结束。混合 children 收束按 [同步责任](collaboration.md#同步责任) 选明确待交付成员；临时日志跟随任务由创建者在用完后取消，服务本身继续保留。

## 在原项目 tab 展示

服务必须在发起项目已有 tab 的 layout 中显示为可见 terminal pane，让用户能查看日志并接管；仅后台运行或给出 URL 不算完成展示。服务启动后即安排展示，并独立核验就绪；不自动新建 tab/space，不为展示重复启动服务。无 HTTP 地址的服务同样展示其 terminal。

1. 用 `herdr-app ls` 和经核验 Core 身份解析项目、发起 terminal、目标 tab/pane ID，不根据 UI 当前焦点推断目的地。
2. 已有可见 pane 就复用。没有 pane 时，先用 `herdr-app commands` 确认 `terminal.keep` 支持 `pane`、`focus`，直接向该 Tab 中已核验 pane 后台放置：

   ```bash
   herdr-app do terminal.keep --terminal <address> --place down --pane <pane-id> --focus false
   ```

   适当时可用 `--place right`。保留协调者区域以及用户当前窗口、选中 Tab 和焦点；不先聚焦目标，也不事后恢复旧焦点。版本不支持显式后台放置时保留服务并报告展示限制，不退回前台 pane 创建。
3. 用 `herdr-app ls` 确认服务 pane 在该 tab。无 GUI 或无法安全确认目标时，让服务继续运行，报告展示限制，不宣称已展示。

## 报告与保留

在本次任务的正常结果中合并报告 terminal 地址、就绪与实际 pane/tab 证据；有访问 URL 时附上。展示或启动失败时说明具体限制及相关日志，不为展示成功单独广播或索要回执。已验证可用的服务留给后续任务。

仅在明确要求停止，或确需重启时，停止/重启属于本任务的服务；不杀用户其他服务。工作结束、dev 服务就绪都不等于 agent 任务完成，须另行检查其交付物。

## 任务 runner

`node task-runtime/runner.mjs DATABASE PROJECT_ID --watch` 持有单项目进程锁，消费已登记项目事件与 outbox；重启不会清除暂停、接续预算或 unknown 发送。先核对源项目与能力，再按上述规则展示 terminal；ready 仅代表服务启动，健康缺口仍须读取。事件断线最多两次传输重连，不循环调用模型。

停用先由 parent 执行任务 CLI disable，导出完整任务/依赖/交接事实并 backup，再停止自己创建的 runner/订阅。不要停止成员、Core 或业务服务。恢复前核实在途副作用、原生会话和当前 epoch；未确认的发送不能自动重放。Observatory 故障不阻断任务事务，非纳管项目不受 runner 启停影响。
