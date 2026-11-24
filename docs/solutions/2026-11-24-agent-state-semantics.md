---
title: "Agent 状态只是调度信号：done、blocked 与等待语义的正确用法"
date: "2026-11-24"
category: "docs/solutions"
module: "Herdr Agent 编排"
problem_type: "convention"
component: "tooling"
severity: "high"
applies_when:
  - "用 hc 状态决定派活、等待、复用或收尾"
  - "把 done/idle 当成任务完成"
  - "需要判断失败、中断或漏报"
tags: ["herdr", "agent-state", "hcmd", "wait", "reliability"]
---

# Agent 状态只是调度信号：done、blocked 与等待语义的正确用法

## Context

在真实团队里反复出现三类误判：

1. 看到 `done` 就认为任务完成、验收通过；
2. 用 `hc label` 伪造“待审核”，却没有真的等待；
3. 用 `hc wait` 互相盯进度，超时后再重发，造成重复派活。

这些都不是状态机本身的问题，而是把“可调度”当成了“已完成”。

## Guidance

- **状态含义**：`idle` 与 `done` 都表示“可以接收输入”，`done` 只是尚未被查看的 idle；`blocked` 表示确实在等人；`error` 表示失败；`unknown` 不代表成功。
- **完成必须靠证据**：任务完成 = 约定产物 + 证据链接。状态只是触发器，不是验收结论。
- **Core 只自动通知三类**：子成员 `blocked`、`error`、`exited`。`done` **不会**通知父级，所以任务契约必须要求成员完成时 `hc send`；需要兜底就挂只读监听。
- **等待只用于收束**：一次 `hc wait --children any` 收下一条消息，或 `all` 等全部停下；禁止短超时循环，禁止同行互等。
- **超时不是失败证据**：超时只说明“还没结果”，不代表没送达、没执行；先 `hc get`/`hc read` 再决定，不盲目重发。
- **label 不是状态**：`hc label` 只能作为路径或标记；它不会制造 `blocked`，也不会让 Needs You 出现。真实等待必须来自作者自己的交互。
- **地址复用会变身份**：终端地址可能被复用，判断同一成员要同时核对 `created_ms` 与 `parent`，不能只看名字。
- **会话恢复会带旧语境**：恢复的会话可能仍是研发语境却挂到技术负责人角色上，出现“技术负责人在写代码”的错觉；恢复后要重新对齐标题、角色与模型，并核验实际会话模型。
- **模型目录 ≠ 可用**：catalog 有条目不代表有认证或实际会话使用该模型；要查实际会话参数与一次真实调用结果。

## Why This Matters

调度与验收是两套信号：调度问“现在能不能发”，验收问“结果是否满足标准”。把两者混用，会产生两种系统性错误——提前宣布完成，或在等待里空转。

`done` 不通知是刻意的：它表示“这一轮结束了”，不等于任务结束。把通知责任放在任务契约（完成即汇报），再用只读监听补漏，比事后猜测状态更可靠。

## When to Apply

- 设计任务交接与收尾条件；
- 判断某个成员是否真的卡住；
- 决定要不要新建成员或重发消息；
- 恢复旧会话后重新指派角色。

## Examples

- 坏：`hc get` 显示 `done` → 宣布验收通过。
- 好：`done` → 核对交付物与证据 → 由测试给出 `resolve`。
- 坏：`hc wait t176 --timeout 45` 连续十几次。
- 好：发完任务停下；t176 在里程碑或阻塞时 `hc send`；父级一次 `hc wait --children any`。
- 坏：`hc label role=pending_review` 后声称在等用户。
- 好：发布文件 + 唯一 `review.path.<UUID>` + 作者真实交互等待，只有明确同意才算批准。

## Related

- `references/collaboration.md`：同步责任、缺陷闭环、自决边界
- `references/deliverables-review.md`：唯一审核交接
- `scripts/relay_watch.mjs`：漏报提醒
