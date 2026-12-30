# AgentTeam 专业交接 v1 · U14-D1

2026-12-25，产品技术负责人。状态为方案，供隔离实施与独验。[流程导览](2026-12-25-001-feat-agentteam-direct-handoff-plan.html)。

## 产品范围与验收目标

依据 [用户要求与分工](../../.context/leader-replacement-coordination-20261205/project-delivery-priority.md#agentteam-直接交接与-tl-非中转技术化)、[共用契约](../../references/roles.md#共用通信契约与所选角色一起交接)、[任务中心架构](../knowledge/task-centric-team-architecture.md)、[协作参考](../knowledge/agent-team-collaboration.md)、[G2/G3/G5](../../../p0-validation.UBLBIM/evidence/agentteam-product-goal-baseline-20261212.md#L18)。在一次用户目标已合法拆分和分配后，TL 即使不读消息，专业成员也能知道轮到谁、依据哪版、做完交给谁。TL 在进度记录中看到每次承接、阻塞及解除条件。保留依法必须的输入批准、变更授权、结果消费。这些控制动作不要求 TL 转发方案或验收材料。

## 已有能力与差距

以 a04eb826 为参考，仅依赖提示改动获独验。以下定位相对 task-runtime。store.mjs:1893–1919 的 create 保存 responsible、owner、reviewer，直接 ready，没有专业方案的待领凭证。2651–2658 的 handoff 是 parent 记录失联，coordinate_work 只退原 owner。2358–2394、2772–2789 已把 deliver→review、fail→repair、pass→可选 parent_result 串起来，partial 没有直达方案负责人的下一步。task-read.mjs:22–37 仅枚举三类主动领取。缺少首交、方案澄清回程及其进度投影。地址引介、HC 发送、宿主受理和运行时领取分别记证。

## 技术合同 · 一个可独验单元

**适用面与授权。** 从普通 schema 2、停调度、未暂停、无 file_access 的新隔离项目开始。沿既有 create 增加显式 direct_plan=true，仅已核当前 parent 可选，须有目标来源、完整合同、资源与验收项。固定 responsible 为已登记的产品技术成员（leader），owner 为 developer，reviewer 为 tester，三者与协调 parent 四方身份及会话独立。不得从显示名称、HC 标签或调用参数推定授权。任务进入 ready 但首领受限。既有任务不自动加入，无全局默认变更。未接入的宿主或调度模式拒绝新增路径，不能借 enable、自动续作、replan、assign、redeliver 或通用无 ID claim 绕过未结义务。不得阻止紧急暂停、停用、取消。已有正式通知、签收和 cc03 不改。

**共同证据。** 复用任务、delivery、事件、操作回执，按现有队列和 Store 事务写入。新增动作只在本范围本人主动发现，不交通用发送器。操作沿用 project/task、当前成员绑定、operation_id、expected_revision、control_epoch。接收人由任务映射产生。保存原事件、交接 ID、双方身份、任务修订、合同版本与摘要、限制代次和材料摘要；后继引用前一交接和实际 run。每个来源事件和去向至多一项。原请求重取原回执，改参冲突，异键竞争仅一胜，失败回滚。原受权 show own_deliveries 返回本人的最小提示，详情限业务范围，不能把其他任务正文、原生输入、私有证据放进提示或 TL 摘要。

1. **方案→研发。** 增加 plan-submit，仅当前 responsible 在首个 work 前按原合同提交非空方案版本、正文和自检要求。首版正文直接持久化，规范化摘要由 Store 生成，绑定目标、验收、资源及合同，避免外部可变路径。生成唯一 plan_work 给 owner。未发方案不能开工。研发本人核原件，沿原 input-await(pull)、合法 input-approve、claim 原 ID 取得唯一 work 和预留。批准绑定当次批次、材料和交接，批准修订按原规则推进。run 固定方案引用，deliver 必带同一引用、自检证据和实际版本化产物；核实原件后履约并直排 review。初次交付不能套用 repair 必有失败版本的前提。旧方案不可原位改写。变更先停止旧领取，走既有合法重规划，重新定版、重新批准；若无安全重规划入口则保留阻塞和原历史。
2. **研发→QA→研发。** 复用 review/repair 的原 ID、本人输入批准、独立领取、字节校验、覆盖项、返修和资源规则。QA 通过原 review 读到同版方案、自检、候选摘要及验收范围。实现缺陷 fail 由既有路径回 owner，新产物产生新 review；复验须核旧失败点及全部验收。研发不能指定接收人或替 QA 签。最终 pass 保留 parent_result 选项；queued 仍未消费，只有合法原收件人经原投递证据和 result-confirm 才能签收。
3. **QA→产品技术→QA。** 仅当前独立评审者在原 review run 上显式 review(partial, reason=plan_question, question, evidence)。原子保存 partial，完成该评审尝试并标记原 review 交接已处理为待澄清，绝不记作通过。保留原候选和预留保护，等待不计 executing。生成 plan_question 指向 responsible，禁止另领评审跳过答复。普通 partial 不改。产品技术本人通过同一受权列表发现，用 plan-take 按原 ID 独占领取此元数据义务，保存领取事件和身份；不授业务工具、不创建虚假执行 run。仅领取者可 plan-answer 引用问题、方案摘要、候选摘要和原条款给出不改变合同的解释。答复完成问题交接并新排一条 review 给原独立 QA。新评审必须按同一候选重核字节及答复引用、本批批准、新 run、最终结论显式引用该答复，才能证明使用。适配 pullCurrent 对最新 run 与预留的检查，仅放行可追溯至原产物、历次 partial 和完整问答的本链，不把 partial 当失败或新产物。无结论、未领取、旧版答复不能续评。变更范围或标准由责任人直接向用户提问，已有待答不重问；仅原合法控制入口可应用授权，聊天与 plan-answer 无控制效力。无适用入口时保留待决定，不允许解释覆盖合同。
4. **进度与异常。** 为合法协调 parent 的 show 增加 direct_progress 只读摘要，按任务 ID 返回目标引用、三方、方案和产物版本、当前环节、原交接/领取/处理事件、待办人、阻点与解除条件、独评结果和签收状态。依据实际记录投影，不要求 TL 点击确认。无人承接、身份失效、资源冲突、超期、来源不清才需协调；沿现有异常与核对入口，不自动代领、改派或催发。重开按原 ID 查未结义务。换人沿合法重绑，旧身份拒绝，保留历史；无法证明安全迁移则停并明确当前 parent 核对。拒绝失效代次、越权、暂停、取消和未结风险，未知发送或写入先查原回执，不重放。主动发现不产生发送 attempt，不承诺自动唤醒。

## 实施与独验

**U14-D1 · V2 项目内隔离验证。** 依赖 U2、U13/U14、现有本人批准和同版交验。只改 store.mjs、task-read.mjs、cli.mjs、omp-extension.mjs 的必要命令与校验、受影响的出站过滤、README 和定向测试；无需新服务、数据库表、通用邮箱或授权角色。新增 action 必须覆盖命令白名单、读取投影、申请/批准/领取/交付、状态恢复、调度排除与取消。不要让新命令成为通用 Bash 例外。研发交候选、清单、父版差量、可复现入口及已知限制，直接交独立 QA。建议定向命令 `node --test task-runtime/test/direct-handoff.test.mjs`，复用已有 first-chain-wiring 夹具；修改共享门禁时补对应原 review/repair 定向用例。原项目 disabled，禁止使用在用库、正式宿主或 runner。

- D1 正向。新私有四身份，目标只登记一次。产品技术发布，研发领取后重开、交实物和自检，QA 提方案疑问，负责人领取并答复，QA 再领后发现实现缺陷，研发返修，QA 同版完整通过。逐环对账 delivery、actor、revision、epoch、run、材料摘要、原回执与消费。换成直接通过的短链不强制提问。除既有强制批准外删除所有 TL 中转步骤仍能完成；另一个样本只读查看 TL 每阶段投影，读前后业务记录不变。
- D2 拒绝。无合同或无首交、无 ID、绕过批准、自问自签、错收件人、错版或篡改、冒领答复、未答续评、无覆盖通过均失败。并发领取、重开重取、提交中断、重复问题、暂停/取消、重绑定和 unknown 分别核唯一性及历史保全。未启用任务与普通 partial 对照不变。核 launch/dispatch 不会处理新动作，使用隔离函数断言，不跑实际服务。
- D3 证据边界。离线只签合成身份下实际执行的逻辑。真实宿主须另证排他、原生绑定、当次输入与原投递、当事人承接及正式消费；不沿用本次团队 HC 交接充数。未改变前置票、现场许可或其他验收范围。
