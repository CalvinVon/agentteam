---
title: "侧边 agent 的触发与布局约定：让协调者留在左边"
date: "2026-11-24"
category: "docs/solutions"
module: "Herdr Agent 编排"
problem_type: "convention"
component: "development_workflow"
severity: "medium"
applies_when:
  - "用户说在侧边打开、创建、派遣或复用 agent"
  - "需要决定子 agent 放在哪个 tab、哪个位置"
  - "多人或多 agent 同时使用同一个 Herdr 窗口"
tags: ["herdr", "layout", "trigger", "coordination"]
---

# 侧边 agent 的触发与布局约定：让协调者留在左边

## Context

用户不想每次说一长串要求才触发侧边 agent。真实使用里，最短的说法是“在侧边打开/创建/派遣/复用 agent”，甚至不点名 Herdr。同时，一旦子 agent 多了，分屏方式决定了人还能不能顺畅地跟协调者说话。

## Guidance

- **触发等价**：把“在侧边打开 / 创建 / 派遣 / 复用 agent 或会话”视为“在发起对话的 `HC_TERMINAL_ID` 对应 terminal 所属 Tab 创建一个可见的 Herdr Core 子 agent”。即使没提 Herdr、即使任务很简单，也照此处理。
- **默认复用优于新建**：没有明确要求新建时，先看是否已有职责匹配、状态空闲的直接子成员。
- **协调者留左半**：父 agent 占左侧约一半，子 agent 在右侧竖向堆叠；第一个子 agent 从父窗格向右切，后续在子区域向下切，不要反复切父窗格。
- **不擅自新建 tab 或 space**：布局变化严格限于发起 terminal 所属 Tab；需要新 Tab 须有用户授权，不能按用户前台窗口或 cwd 猜目标。
- **保持用户焦点**：用显式目标与 `focus: false` 后台摆放；不先聚焦目标、不事后恢复父 agent 或请求前的焦点。只有用户明确要求切换时才激活；接口不支持时保留后台运行并报告展示限制。
- **内部 subagent 不假装可见**：没有 Core 地址的内部 subagent 无法用 `terminal.keep` 显示，必须如实说明限制。
- **可见性要核验**：用 `herdr-app ls` 确认子 agent 的窗格确实落在预期 tab，而不是只凭操作成功回复。

## Why This Matters

协调者是人和团队之间的接口。如果它被挤到窄栏，人要不断切换窗格才能下指令，沟通成本上升，最后又变成“人盯着每个 agent”。

把子 agent 竖向堆叠而不是继续横切，是因为宽度比高度更稀缺：终端文本按列换行，宽度不足会立刻毁掉可读性。

## When to Apply

- 任何“在侧边开个 agent”的请求；
- 需要临时增加并行能力；
- 多 agent 同 tab 协作时的布局调整。

## Examples

- 坏：为每个子 agent 都从父窗格向右切，父窗格被压成一条。
- 好：第一个向右切，后续在右侧区域向下切，父窗格保持约半屏。
- 坏：为了“看得清楚”新建一个 tab 放子 agent。
- 好：放在发起 terminal 所属 Tab，用户继续使用原来选中的窗口；确实需要新 Tab 时先征求用户同意。

## Related

- `references/dispatch.md`：按发起 terminal 定位与后台布局
- `SKILL.md`「进入与上下文」
