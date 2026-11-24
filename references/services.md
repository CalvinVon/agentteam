# 开发服务

任务涉及 dev 服务发现、启动、复用、展示、日志或生命周期时读取。项目经理将这些执行与就绪检查交给研发或负责执行的成员，自己协调并检查证据。

## 先发现与复用

先看 `hc ls`/`hc get`、日志及项目已有就绪/端口检查，核对项目、机器、实际 cwd，加上命令或端口，复用已验证适任的服务。名字相同或端口被占用，均不证明服务身份或可用性。冲突和启动结果不明时先检查再恢复，不重复启动、不杀其他服务腾端口。

## 持久启动与身份

```bash
hc run --bg --name <unique-name> --cwd <absolute-dir> -- <actual-command> <args>
```

远程工作加 `--on <machine>`，记录返回 terminal 地址及机器。不用 `--rm` 或自动 kill/remove 清理；必须跨启动成员退出存活时用 `--outlive-parent`。

服务是普通进程，不是 agent/团队成员：不伪造 `idle`、`done`、`NeedsYou`，不作为 agent 注册。它若是当前 parent 的 live 直接 child，仍计入 [dispatch.md](dispatch.md) 的容量。

## 日志与真实就绪

- `hc read <address>` 读取日志；用 `hc wait <address> --output <ready-text>` 或项目已有就绪/端口检查核验实际可用。
- 输出匹配只覆盖 wait 开始**以后**打印的文本；若启动信息已打印，检查已有日志/检查项。
- 普通生命周期 `hc wait <address>` 通常等进程退出，不是等就绪。超时、启动回复或 agent 状态均不能证明服务可用。

## 在原项目 tab 展示

本规则允许在发起项目已有 tab 的合理 split 中展示服务，不自动新建 tab/space。

1. 用 `herdr-app ls` 和经核验 Core 身份解析项目、发起 terminal、目标 tab/pane ID，不根据 UI 当前焦点推断目的地。
2. 已有可见 pane 就复用。没有 pane 时，先明确聚焦该 tab 中已核验 pane，再查焦点并放置：

   ```bash
   herdr-app do pane.focus --pane <pane-id>
   herdr-app status
   herdr-app do terminal.keep --terminal <address> --place down
   ```

   适当时可用 `--place right`。保留协调者区域，安全时恢复其焦点，不改无关 pane/窗口。
3. 用 `herdr-app ls` 确认服务 pane 在该 tab。无 GUI 或无法安全确认目标时，让服务继续运行，报告展示限制，不宣称已展示。

## 报告与保留

报告经核验的访问 URL、terminal 地址、就绪和展示证据；失败时提供真实失败与相关日志。已验证可用的服务留给后续任务。

仅在明确要求停止，或确需重启时，停止/重启属于本任务的服务；不杀用户其他服务。工作结束、dev 服务就绪都不等于 agent 任务完成，须另行检查其交付物。
