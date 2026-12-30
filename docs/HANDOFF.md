# 项目交接

## 当前目标与边界

这是 Herdr Agent Team 的独立实验仓库，包含协作 skill 与本地只读 Observatory。用户希望先通过真实团队实验理解沟通、提问、等待与用量，再决定如何优化团队协作。协作规则不是运行时强制策略，Herdr 的回合结束状态也不是业务完成证据。

当前决定：不接入 CompoundPowers，不改其主 Web；观测页面保持模块化，未来可以迁移。Memory 暂停。不要把旧方案里的跨项目集成或 memory 方向当成本期待办。

## 从哪里开始

1. 按 [README](../README.md) 安装 skill 或启动空来源观测服务。只看页面不需要真实会话数据。
2. 阅读 [SKILL.md](../SKILL.md) 与按需引用的 references；角色原则以当前文件为准，历史复盘只解释演变。
3. 阅读 [独立实验方案](plans/2026-11-25-001-feat-herdr-observatory-plan.md)。它描述设计与验收目标，不代表所有目标已由独立测试通过。
4. 需要真实数据时，在忽略的 `.context/` 内创建来源配置，只登记自己明确授权的文件和终端。README 说明来源身份、roleFrom、覆盖限制与启动参数。

## 实现地图

| 模块 | 责任 |
|---|---|
| `scripts/team_registry.py` | 保存团队元数据，按 live Core、parent 与创建身份核验成员 |
| `scripts/relay_watch.mjs` | 漏报、停摆、全员阻塞提醒；不替代任务验收 |
| `observatory/collector.mjs` | 有界读取登记文件，保存游标/代际，订阅指定终端状态 |
| `observatory/normalize.mjs` | 将原生记录归一化为白名单结构化事实 |
| `observatory/store.mjs` | SQLite 事务、聚合查询、覆盖诊断与证据 |
| `observatory/server.mjs` | loopback HTTP/SSE，只读 API 与静态页面 |
| `observatory/web/team-view.mjs` | 可挂载/卸载的团队视图，注入 client 与 selection |
| `observatory/web/client.mjs` | HTTP/SSE 客户端，取消请求与订阅清理 |
| `observatory/web/shell.mjs` | 独立外壳、URL 与前进后退；未来迁移时由宿主替换 |

不要提前增加平台适配层。先验证当前视图边界能否满足实际接入，再决定新宿主的路由、鉴权和存储映射。

## 已有证据与未验收项

实施交付记录报告：采集/通信/恢复/用量/视图隔离测试通过；浏览器自检覆盖实时、历史筛选、前进后退、证据抽屉、断网保留数据、390px 窄屏、键盘及不同容器挂载/卸载。这是实施 agent 自检，不能写成独立 QA 验收。

真实来源目前只有实施会话及其 Herdr 状态，不能据此声称完整团队已覆盖。真实通信仍使用自然发生的调用；没有为验收向真实成员发送测试消息。真实提问/审批、Codex、eval-send 闭环尚缺完整现场证据；隔离样本覆盖不等于真实来源验收。

已知边界：动态/复合 shell 不精确计数，宿主审批未支持，missed 或断线不补造事件，身份无法确认保持未知；所有查询截断都应显示覆盖限制。用量来自日志，不是账单估算；无来源或零记录不等于团队没有发生该行为。

Herdr App 当前无原生 URL 查看入口，独立页面用浏览器打开；此仓库不附带个人 Office mod。服务 terminal 应在发起项目已有 tab 展示，执行方式见 references/services.md。

## 接手后的优先顺序

1. 独立 QA：对真实获授权来源做通信、提问与用量对账，覆盖断连/恢复、历史缺口和身份变化；明确无法验证的来源。
2. 真实小团队实验：以完成的任务和必要交接为证据，观察消息预算是否降噪、是否导致停摆。不要以消息数少或全部 done 判断成功。
3. 根据实验结果调整当前规则与可视信息；保持权限、关闭权和职责边界。
4. 用户明确决定迁入主插件后，再设计接入；不提前恢复 memory 或跨项目集成。

## 发布与本地状态

公共仓库只携带代码、隔离测试、方案与可移植文档。`.context/` 中的本机路径、来源配置、SQLite、会话证据不发布；新接手者需自行配置来源，不应复制旧终端地址或身份。历史观察数据不会随 git clone 恢复。

验证命令、依赖版本与来源格式以 README 为入口。修改归一化或统计口径时先运行相应隔离测试；修改 Web 时另做真实浏览器验证。不要把未运行的检查列为通过。

## 持久任务研发记录

执行合同：2026-11-26 continuity plan，legacy，U1→U6 串行；唯一产品写入者负责实现和自检，独立测试负责验收。共享 seam：task_id / revision / control_epoch / run_id / delivery_id。未提交、未 push；不接入 CompoundPowers。

### PRODUCT-ATLAS-1 研发承接

审定稿第 8 节 SHA-256 `511b7467c329a8fb07e66a9733baf1bf57cfc43ec5f4e672fba9ecf33141a22b`。研发任务 `product-atlas-1-development`，t1k4 已领取；原集成任务 `continuity-integrated-140` 保留版本历史。基线 `integrated-reviewed.0i1vzo9m` 的清单 SHA-256 为 `5599005441443af34ca419a96b495a55d4faabd92d46e00bae0687329d2ff446`。同版证据按原批、宿主及用例保留，新增修复另冻版本。

| 已承接批次 | 对应用例 | 下一交接（研发 t1k4 → 独立 QA t1k5） |
|---|---|---|
| 1 固定候选与受管执行 | TC3/5–8/14–18/23–27/34–35 | 交候选指纹及 `review-write.v8rrob1e` 的 bind、write、digest、deliver 与 reviewer 记录；有界早停接续另验。 |
| 2 输入与上下文 | TC9–13/40–43/47–48/51–54/62–65/72 | 交原事件归属样本、覆盖依据、各角色输出及旧包刷新拒绝结果。 |
| 3 事务、等待与恢复 | TC1–4/14–18/28–39/55–61/65–69，WT1–4 | 交两种到达顺序、旧交接、断流、退出、重启与期限变动的原 ID 和自检。 |
| 4 只读 UI | TC19–22/70–73，WT5–8 | 按批 3 公共事件交同快照页面、计数与真实浏览器证据；工具缺口限定在此轨。 |
| 5 迁移、问题闭环与交测 | TC18/23–27/39–61/69 | 交单写迁移与回退兼容依据、实际问题、修复版本及独立复验入口。 |

K 原失败 run 保全；QA 自主登记 E2E 结论，技术方案缺口直接交 t1mb。

验证风险：U1—U4/U6 涉及公共状态、权限与事务，按 ce-tdd V2 风险识别；本次派遣约束要求单元代码完成后才跑 focused 验证，未执行 RED，不声称 RED→GREEN、user-override 或 strict 凭证。跨进程、宿主与浏览器证据独立保留，QA 结果不由研发代写。

| 批次 | 版本/状态 | 改动与证据 | 下一动作/责任人 |
|---|---|---|---|
| U1 | u1-local-1，可交验 | task-runtime/store.mjs、cli.mjs、test/tasks.test.mjs；node --test task-runtime/test/tasks.test.mjs：4/4，291ms；包含真实 CLI 多进程创建→领取→交付→测试领取→同版本验收→新进程读取 | QA 复验 TC1—TC4；研发继续 U2。当前成员身份为显式绑定合同，真实宿主核验与 outbox 属 U2 |
| U2 | u2-local-1，可交验（现场部分） | delivery 同事务、claim/run 关联、进程退出释放的 OS flock、unknown 不重发；node --test task-runtime/test/delivery.test.mjs：8/8，607ms（含 U1 调用方）；host adapter 只允许已核身份 idle guarded send | QA 复验 TC5—TC8；研发继续 U3。复用 QA B01：Core 0.1.22 done 不匹配 if=idle；OMP 完整停止/指令/工具门禁未知、Codex 信任对话未完成；自动接续保持关闭 |
| U3 / D01 | u3-local-1，可交验；D01 done 待 QA 复验 | 新增 context.mjs、recovery.test.mjs；约束版本/指纹/大小门禁、未知副作用核实、显式会话/parent 重绑、分宿主能力事实；所有控制操作先验 epoch。node --test task-runtime/test/recovery.test.mjs task-runtime/test/delivery.test.mjs：17/17，692ms（共享fixture导入会重复U1案例） | QA 复验 D01、TC9—TC13；研发继续 U4。原生恢复/停止/工具前门禁仍待 QA 现场，未宣称自动能力通过 |
| U4 / D02 | u4-local-1，可交验；D02 done 待 QA | 持久停点、一次接续/协调、依赖请求/解除、修复复验链、Core事件订阅与两次传输重连上限；node --test task-runtime/test/continuation.test.mjs：9/9，1622ms。冻结候选 /tmp/herdr-continuity-u4.w6Mcll/ | QA 复验 TC14—TC18/D02；研发继续 U5。Core不提供原生session证据，adapter明确unknown/held；真实自动交接/接续未通过，需原生绑定与完整门禁支持。U3冻结候选 /tmp/herdr-continuity-u3.9OAVFd/ |
| U5 | u5-local-1，可交验 | SQLite只读采集public投影、独立游标、白名单归一化、任务/run/delivery分显；node --test observatory/test/task-runtime.test.mjs observatory/test/views.test.mjs：7/7，1824ms。Ego实际页面键盘打开版本证据，无PRIVATE泄漏；390px视口卡宽317.6px，无文档横溢。截图 /tmp/herdr-continuity-u5-{evidence,narrow}.png | QA 复验 TC19—TC22；冻结候选 /tmp/herdr-continuity-u5.PbXUOr/。预览 http://127.0.0.1:4329/，服务t1dz；herdr-app ls返回window did not answer，未宣称pane展示。真实浏览器自检不代替独立验收；研发继续 U6 |
| U6 | u6-local-1，迁移/回退候选可交验，现场闭环未完成 | 新增事务导入、来源幂等/冲突回滚、一致备份、全事实导出、证据约束的显式重发；更新 README、技能入口及六份操作 references。node --test task-runtime/test/cutover.test.mjs：9/9，498ms，包含真实CLI pause/disable/export/backup及重启读取；冻结 /tmp/herdr-continuity-u6.rOhAPm/ | QA 复验 TC23—TC25/TC27；研发继续 B02 原生适配、选定原台账迁移材料。TC26真实团队链路与原台账切换仍未完成，不标全功能完成 |
| B03 / D03 / D04 | native-b03，可交验；D03/D04研发done待QA复验 | OMP显式扩展与Codex公开hook候选接入原生session/PID、输入/停止事件、最新epoch/暂停/约束工具前门禁；私有恢复/导出保留原生输入。D03计同版本partial覆盖，真实浏览器显示1/2；D04指纹包含paused，控制改版拒绝。focused命令覆盖 native/recovery/delivery/continuation/cutover 与 Observatory task-runtime/views：52/52，561ms（共享fixture重复U1）。冻结 /tmp/herdr-continuity-native-b03.XBrm5j/；截图 /tmp/herdr-continuity-d03-partial.png | QA复验D03/D04与实际原生接线；原生现场未自称通过。OMP桥调用、Codex hosted tools/write_stdin及hook失败放行仍无完整门禁；full_gate=false，TC26未关闭。研发继续PM冻结M1实际来源转换，不切换旧台账权威 |
| M1 | 实际来源离线转换候选，未切换权威 | 使用PM冻结 .context/continuity-migration-source-v1/MIGRATION.md 的10份快照，SHA-256全部一致；转换为原目标+U1—U6共7个task，保留18项R/A原文、27项TC、限制与候选/QA证据。真实CLI init/import/repeat/export及逐字段断言通过；调度disabled、mode=offline、paused=false、无delivery。材料 .context/continuity-migration-m1/MAPPING.md、manifest.json、verification.json、projection.md | QA逐项对账；D01/D02保留M1 resolve，D03/D04保留M1 todo，B03及后续复验另作增量。native session显式unbound，未伪造live身份；PM实际cwd与仓库不同，切换前需修正其显式cwd绑定。D04 resolve且对账通过前不进入旧台账冻结窗口 |
| B04 / M1后续 | parent-b04，可交验；D03/D04独立resolve | CLI/CoreHost按显式parent.cwd校验协调者，其他成员仍绑定repo；新增原生身份回归覆盖正确PM目录、错误PM目录及不放宽研发目录。最后检查 node --test task-runtime/test/native.test.mjs task-runtime/test/delivery.test.mjs task-runtime/test/continuation.test.mjs：28/28，510ms。冻结 /tmp/herdr-continuity-parent-b04.6a5wF4/。QA在u5-report/u6-report的native-b03 retest已独立resolve D03/D04；U5 TC19—22获其明确范围内接受 | QA复验B04目录绑定并继续M1逐项对账；旧台账仍权威，M1源不回写，QA结论纳入切换前增量。t1ck确认全部工具×两宿主门禁需要宿主/桥改造，仓内不能补齐；原范围未缩、full_gate=false、TC26仍未通过 |
| M1 回退演练 | 实际候选备份/隔离恢复自检通过，未切换 | 对M1真实离线库执行CLI backup，备份与原库schema及全部数据表逐行一致；在独立临时目录恢复后执行真实CLI show→pause→disable→export，7个task与限制完整保留，恢复副本paused=true/disabled。原M1库逐表未变、paused=false；临时恢复库已删除。证据 .context/continuity-migration-m1/backup-receipt.json、rollback-verification.json、rollback-projection.md，完整备份backup.sqlite | QA可复核实际来源回退证据；仍待M1独立对账、切换窗口与原生全范围能力裁定。离线恢复不能代替真实团队TC26或业务验收 |
| B22 / U4 repair | scope-b22-settlement-outbox-1，研发定向通过，待独立原生复验 | OMP stop事件ID绑定原task/run/PID，session_stop结算后才判一次接续；10秒未结算转unknown/具名核对，晚到事件不结束后继run。过期未发queued转superseded，dispatching/host_accepted/unknown保留效果核对。最后定向命令覆盖continuation/native/omp-observation/recovery/delivery/cutover/codex-hook七文件：89/89，2383ms；含真实CLI/SQLite、宿主回调/计时器替身，不冒充原生停止实证。冻结/tmp/herdr-continuity-scope-b22.8bSCxR，六文件hash c69a99a1aa5b2aef884aa1b55b1885d94c49434fca0a48289fe0832d90a188bf；证据.context/continuity-live-preparation/b22/HANDOFF.json、focused.log | 原QA按批准隔离窗口复验结算/超时与TC16，不重跑旧失败、不enable；原生资格与完整S1/TC26仍开放。修正B21已过期U2 cwd描述，复用b20-u2-claim-pass.json；生产input_coverage=unknown、自动关闭不变 |
| B23 / U6 TC25 | scope-b23-parent-backup-1，研发定向通过，待原生parent复验 | OMP生命周期命令枚举开放backup，复用既有CLI parent/native身份校验与一致备份，无新增旁路。paused parent无需业务run；子成员伪填parent/UUID仍拒绝；unknown、控制及目标保护保留。最后检查node --test task-runtime/test/omp-observation.test.mjs task-runtime/test/cutover.test.mjs：29/29，2853ms，真实CLI/SQLite、宿主注册边界替身。冻结/tmp/herdr-continuity-scope-b23.RyC1e9，六文件hash 2412594e7d78fb24a879e4ac107a86d05e6492d0c4a96465ed4f26537fb67f69；交接.context/continuity-live-preparation/b23/HANDOFF.json | 原QA在已批准隔离窗口，用实际parent的task_runtime backup完成TC25增量，保持paused/disabled、不重放；真实宿主重启及同窗unknown/claimed仍须独立证据，未自验收 |
| B24 / U4 repair | scope-b24-native-order-1，研发定向通过，待独立原生复验 | 依据QA保留的B22 seq7 session_stop→seq8 agent_end失败，提前建立停止周期ID；SQLite按同run/PID/周期接收双向配对，早到结算必须紧接同run终止turn，后续活动失效。超时仍unknown、晚到不复活，保留B23 parent备份入口。最后定向验证continuation/native/omp-observation/recovery/delivery/cutover/codex-hook七文件94/94，3408ms，真实CLI/SQLite加宿主回调/计时器替身，不冒充原生复验。冻结/tmp/herdr-continuity-scope-b24.oxaqkw，六文件hash e42335e1a9bcb0a1cbd154707ac2a01fe5688183ac477676925d1a9fb6dcaf24；交接.context/continuity-live-preparation/b24/HANDOFF.json | 原QA复验新候选正常逆序及后台超时/晚到，并按批准窗口新建真实TC16 queued链；已有B22现场保持原封、不重跑。完整S1/自动链/TC26仍开放，生产自动与输入unknown不变 |
| B25 / U3 TC11–12 | scope-b25-input-continuation-lineage-1，定向通过待原生复验 | 当前 Core 文本通道的 live continue 转 parent 人工核对，旧发送和领取拒绝。晚到输入保留 revision，未发 held，已发和 unknown 保留证据。两恢复入口复用逐跳同 UUID lineage，旧原文与归因留存。最后定向 continuation/recovery/delivery/native/cutover/parent-recovery 六文件 90/90，1.71秒。固定 `/tmp/herdr-continuity-scope-b25.O7kPJq`，哈希与日志见 `.context/continuity-live-preparation/b25/HANDOFF.json` | QA 复验两入口原文、身份隔离与 Core 自动拒绝。生产保持 disabled，普通依赖、审核和修复交接沿用原条件 |
| B26 / U4核验 | u4-b25-reuse-native-api-assessment-1，只读核验及既有修复登记 | 原样引用B25候选、六文件/context哈希与90/90既有receipt，本轮只读复算一致；QA B25-NATIVE-LINEAGE-REVIEW限定原生恢复通过，原B24 fail保留。已安装OMP19.2.1的session_stop有agent隐藏下一轮continue返回值；无业务nonce排队/消费回执或SQLite+宿主共同事务。具体事件、受控停止、输入及unknown边界见.context/continuity-live-preparation/b26/FEASIBILITY.md | QA复核B25引用与API证据范围；同进程原型尚未实现或原生试跑，不授自动资格，Core文本拒绝保持，需具名人工核对的缺口仍开放 |
| B27 / U4消费核验 | u4-b27-native-consumption-gap-1，源码隔离反例待QA复核 | 从固定OMP v19.2.1原方法提取并以Bun去类型执行，四案例断言通过：无竞争可排程；其他hidden消息成为primary但接续标记仍prepend；失败恢复后旧标记随其他wake出现；generation变化丢弃排队。未执行已安装二进制原生唤醒，不将fixture升格资格。产品与B25哈希一致。固定/tmp/herdr-continuity-scope-b27.t3br5b，证据.context/continuity-live-preparation/b27/REPORT.md、isolated-proof.json | QA复核固定源码/脚本与唯一归属反例；需上游opaque continuation ID及admitted/consumed/cancelled回执，当前unknown具名人工、Core拒绝和生产自动关闭保留 |
| B29 / U4票据 | scope-b29-native-ticket-1，定向通过待独立原生复验 | 原生 session_stop 按同 run/PID/settlement 签发一次性票据；claim 消费并绑定 run，工具执行需已 claimed 票据；晚到输入/暂停失效，重复 stop 不增发。live 常规结算预检不再因票据分支回滚。定向六文件 103/103，3.46秒。冻结 `/tmp/herdr-continuity-scope-b29.epxHhb`，hash `ad44cff7afc06abc7fbef437530f6a7cc712bfe665d25d5b1b83d2bdde1055e1`，交接 `.context/continuity-live-preparation/b29/HANDOFF.json` | QA 复验原生票据签发/消费/失效和 live 回归；生产自动禁用、Core 文本拒绝保留。B27 缺上游消费回执仍开放，dispatched 不是宿主消费证明 |
| B31 / U4票据+RPC | scope-b31-ticket-and-rpc-1，定向通过待独立复验 | 修正无票据旧路径：所有 continue 均带 ticket，claim 必须 dispatched 并消费一次。原生票据握手与 live 回归定向 103/103。另用未修改 OMP RPC 原会话实测 prompt_result/session_settled、abort、输入顺序和工具前拒绝；证据在候选 evidence/。冻结 `/tmp/herdr-continuity-scope-b31.altF95`，hash `b59291de8c360f3e4db7ba6c0cc9d8fdcb99793fcdb18cdbe2ae7bf5b568c008` | QA 复核无票据路径闭合及 RPC 证据范围；生产自动禁用、Core 拒绝保持，完整原生/TC26 仍开放 |
| B32 / U4票据绑定修复 | scope-b32-bound-ticket-repair-1，待独立复验 | `end` 不签票据，接续 `redeliver` 转具名 parent 核对；派发、领取及工具执行核对交接版本、控制世代和当前原生 UUID/PID/session 文件。B31 无绑定旧票据和 PID 更换回归收录。定向六文件 105/105，3.39 秒。冻结 `/tmp/herdr-continuity-scope-b32.UWoUf2`，六文件 SHA-256 `b4adf4eed9196f99056aa12baa9b5ce181accc4ab8858dc6680fbc77b6896a1a`，证据 `.context/continuity-live-preparation/b32/HANDOFF.json` | QA 独立复验旧票据和普通结算；B27 宿主消费回执、完整 S1 与 TC26 仍待验证。TC6 已由 QA 通过 B24 既有初始化路径解除前置阻塞，崩溃恢复继续由 QA 验证。 |
| B33 / U2 runner 入口修复 | scope-b33-runner-entry-1，待独立复验 | Node 24 使用 `import.meta.main`，修复 macOS `/tmp` 等符号链接直接启动时跳过派发。`node --test task-runtime/test/delivery.test.mjs` 13/13，628ms。真实进程经符号链接启动后将隔离库在途记录持久化为 `unknown/attempt=1`，导入同模块不处理记录。冻结 `/tmp/herdr-continuity-scope-b33.XNZz9D`，runner 与六文件校验和见 `.context/continuity-live-preparation/b33/HANDOFF.json` | QA 按原 `/tmp` 命令复验并独立验证真实发送后回执丢失时的 unknown 与不重发。沿用 B24 发送前崩溃恢复证据。 |
| U3 / TC10、TC13 原证据交验 | u3-tc10-tc13-evidence-1，待原 QA 登记 | 原 B15 unknown/run/ref 在 B19 合法重绑后登记 confirmed，marker hash/mtime 保留；原 B15/B17 role 与 B19 parent mismatch 历史不变。TC13 分别引用 B05 D05 原生领取、B17 同 UUID parent 恢复及 W1 shell/前台恢复，精确版本和身份见 `.context/continuity-live-preparation/U3-TC10-TC13-EVIDENCE.md` | 原 QA 独立决定 TC10/TC13 covered；TC9/11/12、完整 S1、宿主消费回执和 TC26 仍开放。仅证据交验，不重跑旧效应。 |
| B34 / U3 TC11 权威引用 | scope-b34-authority-gap-1，待独立复验 | `context` 对明确本地的任务来源和有效约束来源检查文件可用性；缺失、目录或不可读返回 `context_gap`。相对路径基于 repo，保留原定位、非文件来源和已失效约束语义。最后定向 recovery/native/cutover/omp-observation 四文件 67/67，4040ms。冻结 `/tmp/herdr-continuity-scope-b34.DXBF6M`，context SHA-256 `d039a2264fa7e5ec21a7c2ad437b477aa1c4e84bb4b37a43165faf6815975511`，交接 `.context/continuity-live-preparation/b34/HANDOFF.json` | 原 QA 按 TC11-MISSING-AUTHORITY-CLI-FAIL 原步骤复验并保留失败史；原生启动及旧授权执行门禁仍待验证，不登记自动资格。 |
| B35 / U3 TC11 生命周期 | scope-b35-lifecycle-authority-1，待独立复验 | context/claim/recover 复用同一权威来源检查；缺失时普通领取、交接领取和恢复均明确返回 `context_gap`，事务保留任务/run/交接/unknown/操作历史。恢复文件后原未成功请求可重试。最后定向 recovery/delivery/continuation/native/cutover/omp-observation 六文件 109/109，3781ms。冻结 `/tmp/herdr-continuity-scope-b35.wc9XzJ`；hash 与证据 `.context/continuity-live-preparation/b35/HANDOFF.json` | 原 QA 按 B34-TC11-CLAIM-RECOVER-FAIL 原步骤复验，保留 B34 context 限定通过和失败史；完整原生 TC11/S1/TC26 仍开放。 |
| B36 / U3 TC11 来源兼容 | scope-b36-source-format-1，待独立复验 | 共享来源检查支持分号组合、无 `./` 的相对路径、后续同目录裸文件及完整相对路径；非文件 scheme/版本定位保留。对照实际 MIGRATION.md 同目录 acceptance.md 约定，回归加根目录同名文件防止错误兜底。定向六文件 110/110，5963ms。固定 `/tmp/herdr-continuity-scope-b36.mQWPiT`；hash 与边界见 `.context/continuity-live-preparation/b36/HANDOFF.json` | 原 QA 按实际来源目录约定复验 B35 组合格式缺陷，保留单文件限定通过和失败史。生产来源未改；完整原生 TC11/S1/TC26 仍开放。 |
| B37 / U3 TC11 opaque 来源 | scope-b37-opaque-source-1，待独立复验 | 仅收紧隐式文件 locator 条件，带斜线文字不再误判；明确路径仍支持中文/空格/@/括号，组合目录约定保留。六文件定向 111/111，6442ms。真实台账只读 requireAuthority 对账 10 任务/73 有效约束通过，total_changes=0。固定 `/tmp/herdr-continuity-scope-b37.X3KEVj`，证据和 hash 见 `.context/continuity-live-preparation/b37/HANDOFF.json` | 原 QA 按 B36 opaque 失败复验并保留明确文件/组合缺失门禁；原生 TC11/S1/TC26 仍开放，不改生产来源或权限。 |
| B38 / U4 RPC 消费回执 | scope-b38-rpc-receipts-1，待独立复验 | 公开 RPC 独占单回合回执：持久 receipt_id、同 ID 接纳/终态、取消、unknown、状态/会话/暂停门禁，不重发。定向 rpc-receipts 9/9 与相关回归 96/96；真实隔离 OMP（无工具/无扩展发现）完成、取消、丢终态三类实测通过。固定候选 `/tmp/herdr-continuity-scope-b38.lRU2AF`，receipt SHA-256 `724dfcf702cad8410dbc95f4941b067202045bb1e98511142e97eae04dd500c9`，证据 `.context/continuity-live-preparation/b38/HANDOFF.json` | 原 QA 独立复验中；消费后不触发业务、不授工具/生产自动。B27 的上游 opaque 唯一来源仍无；本模块只对显式持有的 RPC 请求 ID 证明接纳/终态，不能把隐藏下一轮归因给 SQLite 预算，故生产自动继续禁用。 |
| B39 / U4 受管 RPC 纵切 | scope-b39-managed-rpc-1，待独立复验 | 真实隔离 Core 终端 relay 绑定 + public OMP RPC：init→rpc-bind→coverage→claim→prompt_result→rpc-settle→continuation claim→第二次 prompt_result→coordination。`inspect.valid=true/transport=rpc`，同 receipt 绑定 delivery/ticket/run，ticket claimed，接续预算 1 后仅一次 reconcile，TC14/15 纵切实测通过。定向 107/107，真实受管探针两 prompt 均 attempt=1、无工具。隐藏 TUI 保持 fail-closed，生产自动/权限未改。固定候选/hash 见 `.context/continuity-live-preparation/b39/HANDOFF.json` | 原 QA 独立复核真实 Core 绑定、接续 delivery/ticket/receipt 链和 native fail-closed；B27 隐藏来源缺口仍未关闭，不能把该纵切当生产自动接续资格。 |
| B40 / U2 TC7 旧 epoch outbox | scope-b40-stale-epoch-outbox-1，待独立复验 | `runner.dispatch` 在 enabled/paused 判断前及宿主 inspect 前，按 revision/epoch/terminal 失效旧 queued 意图；attempt=0、输出语义不变、无重发。定向 108/108，4.83 秒。固定 `/tmp/herdr-continuity-scope-b40.NvUipf`，runner SHA-256 `0a045df73eded7275ff95a1e6969809fae159bd186559981009f57d4764b4aa9`，证据 `.context/continuity-live-preparation/b40/HANDOFF.json` | 原 QA 按 TC7-B37-PAUSED-QUEUED-FAIL 窗口复验 superseded、无发送/重放；B39 保持冻结，生产自动禁用。 |
| B41 / U4 RPC 接入原 outbox | scope-b41-managed-outbox-1，待独立验收 | 原 runner 的唯一 dispatcher 锁及 outbox 路径接入独占无工具 RPC；自动 claim 同 delivery/ticket/run，发送 recoveryContext 的真实目标/约束/证据/下一动作，同 ID 回执结算。一次 continue 后唯一 reconcile 实际承接，仍 needs_coordination；不从模型文本造业务完成。最终 focused 111/111（5.11秒）；真实 Core t1gz + OMP RPC 三次消费、接续/协调均 attempt1，精确 UUID 宿主重启及新 SQLite 进程读取后无重发。暂停/丢回执/失联保持核对。证据 `.context/continuity-live-preparation/b41/HANDOFF.json` | 原 QA 独立验收自动交接与唯一协调、重启/重复/失联不重发；真实无工具窗口中 owner=parent，分离身份仅定向边界覆盖。生产 disabled、隐藏 TUI fail-closed、未知工具与副作用门禁保持。 |
| B42 / U4 原生事件与分离收件人 | scope-b42-native-relays-1，待独立验收 | 单一原 runner/outbox 经成员私有 socket relay 消费确切 delivery ID；同 ID 原生结算提交后原子 wake 通知原 watcher，按真实 context 自动接续及唯一 parent 协调。focused 112/112（4.79秒）。真实 Core parent=t1h2、owner=t1h3、不同 OMP UUID，实际后台 CLI `runner --watch` 由 rpc-settlement 独立触发；happy 三回执 consumed、continue/reconcile fulfilled/attempt1。另在同一完整路径丢弃真实终态并结束 RPC 子进程，原回执 unknown/attempt1；happy/loss 两次 runner 重启无重发。证据 `.context/continuity-live-preparation/b42/HANDOFF.json`；初次 WAL 观察超时及最终证据均保留 | 原 QA 独立核验三缺口、socket身份门禁与重复/失联不重发；未把 lost 链的 claimed 当消费。仅隔离 no-tools，输入覆盖仍为专用窗口人工具名登记；生产 disabled、hidden TUI fail-closed、业务工具/用户停止资格未扩大。 |
| B43 / U3 S1 最小 RPC 逐工具准入 | scope-b43-manual-read-gate-1，待独立验收 | 显式手工隔离 RPC 扩展复用原 checkExecution；仅 disabled 项目的 read+单一 canonical file+精确 gate hash，RPC PID/UUID/receipt/原文摘要二次绑定。原文不匹配使 coverage 失效；范围外调用复用 native 的唯一具名人工交接。focused 71/71（5.32秒）；真实 t1h8 内置 read 准入并返回 fixture，内置 grep 真实执行前拒绝，回执 cancelled，needs_coordination/唯一 reconcile；两条 prompt 精确关联且 attribution unknown。证据 `.context/continuity-live-preparation/b43/HANDOFF.json` | 原 QA 独立核验同候选原门禁、输入来源和手工交接；不登记 verified_tools，不启用自动。启动失败与发现的宿主固定 report_issue 均保留；其未调用/未验证，完整 S1 仍开放。no-tools 默认、生产/Codex/TUI 限制保持。 |
| B44 / U4 TC16 持久问题等待 | scope-b44-persistent-question-1，已实现待集中原生验收 | 原 task_runtime 新 question 控制入口：先持久意图及一次展示预留，再调用公开 native input UI；不重开业务 run、不豁免普通 ask。原问题/原 run/epoch/host toolCallId 绑定，异步回答独立合并；provider 和问题两种顺序、自然结束、重启、暂停/取消、unknown 均不重问或误唤醒，queued provider 意图按新版本保留唯一待执行项。context 保留问题及来源；复用原权限/unknown 门禁。最后 questions/omp-observation/continuation/recovery 定向 72/72，5863.52ms。证据 `.context/continuity-live-preparation/b44/HANDOFF.json` | 原 QA 集中验证实际 UI、跨原生事件及TC16全判据；pending仅表示宿主API已发请求，不伪称可见或opaque原生ID。研发不等逐项现场复验，直接领取 continuity-u10 r2/e5。生产disabled，未验资格不启用。 |
| B45 / I1 U10 问题档案纵切 | scope-b45-issue-journal-1，已实现待批量验收 | 同库 issue/immutable issue-entry/来源问题键，独立 issue CAS 不改 task revision；四项摘要有条目依据、纠正/关闭/重开保留历史，同版本独立完整验收才可 fixed；SQL 项目/任务/状态/来源/字面关键词分页，稳定序号游标及私有全文导出/备份。新库 schema2；旧schema1显式停写声明+一致备份后升级，未知/降级拒绝。断线前实现保留，恢复后最后 issues/cutover/questions/recovery 55/55（4827.95ms）；修复 unknown/input 缺口优先于普通等待的回归。证据 `.context/continuity-live-preparation/b45/HANDOFF.json` | 原 QA 批量核验TC44–49及迁移；研发正式交U10后直接领取U11 r2/e5，不等下一通知。生产disabled，未切旧写入器或生产库，不启用live采集。 |
| B46 / I1 U11 来源接入 | scope-b46-issue-sources-1，已实现待批量验收 | 同库 issue 接入已纳管 native/rpc 结构化失败、用户问题原文及暂停期元数据；同源事件/问题键幂等、unknown 归因、不授授权/不派发。OMP gate 拒绝自动登记 blocker（记录失败不改原拒绝），RPC 由真实绑定外置协调者记档，Codex 未配置忽略、已纳管缺身份拒绝、read-only 代录须合法 parent 并保留原成员/denial。任务 context 仅带关联未关闭问题摘要。最后 issues/omp-observation/rpc-receipts/native/codex-hook 定向 61/61（5469.27ms）。证据 `.context/continuity-live-preparation/b46/HANDOFF.json` | 原 QA 集中核验 TC50–55 与真实宿主采集缺口；研发交 U11 后直接领取 U12 r2/e5，不等待逐项 QA。生产 disabled，未扩工具/信任/宿主。 |
| B47 / I1 U12 受管恢复语义 | scope-b47-recovery-semantics-1，已实现待批量验收 | run 记录 ownership/recovery 快照；取消只记原 run 停止意图并保留 running 占用，cancelled 状态允许原 run 迟到 operation/end 核对但不复活/不派发，settled 后仍保持 cancelled。wait 支持绝对 deadline，runner 单计时器到期只写一次具名 parent deadline_action/event，不 satisfy/唤醒/重试；recover 拒绝未知更高恢复格式并保留原记录。定向 u12/recovery/continuation/cutover/issues 86/86（5121.88ms）。证据 `.context/continuity-live-preparation/b47/HANDOFF.json` | 原 QA 批量核验 TC56–61 与真实宿主取消/结算；研发交 U12 后按依赖继续 U7。生产 disabled，未扩权、未重放 unknown。 |
| B48 / O1 U7 任务图 | scope-b48-task-graph-1，已实现待批量验收 | task 记录不可变 contract digest；graph-set 校验节点/合同/边，未知、自环、重复、多节点环整笔拒绝；新 graph version 提升下游 revision 且只 supersede 旧 queued input，历史保留。deliver 满足 delivered，独立同版本完整 review 满足 accepted；全部输入固定后唯一 graph_input 交接。定向 graph/tasks/delivery 26/26（684.52ms）。证据 `.context/continuity-live-preparation/b48/HANDOFF.json` | 原 QA 批量核验 TC28–31 与真实下游 claim；研发先补 U7 正式交付后 claim 已完成的 U8。生产 disabled。 |
| B49 / O1 U8 资源调度 | scope-b49-resource-scheduling-1，已实现待批量验收 | task 声明 repo 相对 resources，未声明按整仓；reservation 同库稳定记录，祖先/子路径冲突。runner 稳定顺序先 reserve 再 dispatch，claim 二次检查；waiting/deliver/review pass/cancel/held/superseded/failed 释放，unknown/在途保留。定向 u8/delivery/tasks/continuation 53/53（767.56ms）。证据 `.context/continuity-live-preparation/b49/HANDOFF.json` | 原 QA 批量核验 TC32–35 与真实隔离 worker；研发交 U8 后继续 U9。生产 disabled，资源边界不冒充 OS 沙箱。 |
| B51 / T1 U13 责任执行分离 | scope-b51-responsibility-1，已实现待批量验收 | task `responsible` 稳定责任、owner 实际执行；parent assign 仅限未执行任务，保留历史，executor=reviewer/未知 member/running 拒绝。旧 task 回退 owner。任务 context 只含自身合同/约束/依赖/问题/run，不含 sibling 正文。定向 u13/u8/recovery/tasks 38/38（5928.30ms）；同时修复 U8 旧任务未声明 resources 的兼容回归（仅显式 resources 参与预留）。证据 `.context/continuity-live-preparation/b51/HANDOFF.json` | 原 QA 批量核验 TC62–65；研发交 U13 后继续 U14。生产 disabled。 |
| B50 / O1 U9 决策与异常 | scope-b50-decisions-exceptions-1，已实现待批量验收 | decision-submit 仅 pending/unverified；parent 以 verified source + source evidence + project revision 消费为约束，支持 supersede/condition，普通成员与 agent 来源拒绝。condition 在全部 upstream delivered/accepted 后只解除目标约束；异常 exception 按 task/run/reason 去重，claim coordination 后 resolved。定向 u9/tasks/continuation/cutover 56/56（2936.95ms）。证据 `.context/continuity-live-preparation/b50/HANDOFF.json` | 原 QA 批量核验 TC36–43 与真实主控/专家答复；研发交 U9 后继续 T1。生产 disabled，不自动唤醒。 |
| B52 / T1 U14 独立推进 | scope-b52-independent-tasks-1，已实现待批量验收 | 复用 U13 responsible/executor、U4 持久等待、U7 图、U8 资源和 U12 恢复；新增定向验证：等待 user/provider 不阻塞另一任务交付，另一支 QA fail→repair→independent pass v2，等待支保持 waiting。定向 u14/u13/questions/u8 26/26（541.51ms）。证据 `.context/continuity-live-preparation/b52/HANDOFF.json` | 原 QA 批量核验 TC66–69 真实隔离 worker；研发交 U14 后继续 U15 视图。生产 disabled，现有三成员不动。 |
| B53 / T1 U15 任务中心 | scope-b53-task-center-1，已实现待批量浏览器验收 | 复用只读 snapshot/task-runtime 投影，normalize/team-view 增加 responsible/executor、等待/输入覆盖、下一动作、run/交接和证据缺口；无来源保持 unknown，不新增写接口或正文。定向 observatory task-runtime/views + u14/u13 19/19（446.85ms）。证据 `.context/continuity-live-preparation/b53/HANDOFF.json` | 原 QA 集中验 TC70–73 真实桌面/窄屏；研发完成实现交验。生产只读，不改宿主/成员。 |

实现环境身份：运行时模型标识 magpie/auto/gpt-6-astra；文件、shell、HC、浏览器工具可用，未配置 LSP；未将模型路由标签当作底层模型独立证明。宿主能力探针由独立测试提供，不重复执行。

通信记录（必要交付例外）：U1/u1-local-1 已直交 t1dx，Core returned started=true/turn=0（不等于验收）；U2/u2-local-1 本轮直交 t1dx。U2 新宿主能力缺口合批报 t19y，详见 QA 私有 .context/continuity-qa/host-capabilities.md；无需回执。
